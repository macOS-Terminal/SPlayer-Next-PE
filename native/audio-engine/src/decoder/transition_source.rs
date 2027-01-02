use std::f32::consts::FRAC_PI_2;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU8, Ordering};
use std::sync::Arc;

use anyhow::{anyhow, Result};
use crossbeam_queue::ArrayQueue;

use super::buffer::Shared;
use super::source::DecoderSampleReader;
use crate::dsp::fft::FftAnalyzer;
use crate::dsp::transition_mix::{
    level_curve, smooth_step, soft_clip, stem_gains, AutoMixProDspConfig, BandCrossover, KickSplit,
    MixCurve, ProBarLoop, ProSweepFilter, ProTempoDelay, StemSplitter, TransitionPreRoll,
    TransitionTailFx,
};

pub const TRANSITION_DECISION_QUIET: u8 = 1;
const TRANSITION_DECISION_DEADLINE: u8 = 2;
const TRANSITION_DECISION_SOURCE_END: u8 = 3;
pub const TRANSITION_DECISION_BEAT: u8 = 4;

/// 把回调测得的交接点来源转成事件名
/// @param decision - 输出回调写入的决策码
/// @returns 稳定的事件名，未知码按最迟边界处理
pub fn transition_reason(decision: u8) -> &'static str {
    match decision {
        TRANSITION_DECISION_QUIET => "quiet",
        TRANSITION_DECISION_BEAT => "planned",
        TRANSITION_DECISION_SOURCE_END => "eof",
        _ => "deadline",
    }
}

/// 前导静音每个输出帧最多扫描的下一曲帧数，长静音可在过渡起点前跳完
const INTRO_SCAN_FRAMES: u64 = 8;

/// 待提交到输出回调的过渡命令，所有内存均在控制线程分配
struct TransitionCommand {
    next: Box<DecoderSampleReader>,
    intro_frame: Vec<f32>,
    earliest_sample: u64,
    latest_sample: u64,
    fade_samples: u64,
    quiet_threshold_sq: f32,
    quiet_windows_required: u8,
    started: Arc<AtomicBool>,
    completed: Arc<AtomicBool>,
    decision: Arc<AtomicU8>,
    auto_start_sample: Option<u64>,
    cancelled: Arc<AtomicBool>,
    level_ratio: f32,
    envelopes: Option<[MixEnvelope; 8]>,
    kick: KickSplit,
    crossover_a: BandCrossover,
    crossover_b: BandCrossover,
    tail_fx: TransitionTailFx,
    pro_dsp: Option<AutoMixProDspConfig>,
    pro_sweep: ProSweepFilter,
    /// 模型声部（鼓/贝斯/人声）各自经同参数线性扫频，保证与干声扫频严格等价
    pro_stems_sweep_a: [ProSweepFilter; 3],
    pro_loop: ProBarLoop,
    pro_delay: ProTempoDelay,
    pro_stems_a: StemSplitter,
    pro_stems_b: StemSplitter,
    pro_preroll: TransitionPreRoll,
    gain_smooth_alpha: f32,
    sample_rate: u32,
    real_audio: bool,
    gapless: bool,
}

pub struct TransitionSignals {
    pub started: Arc<AtomicBool>,
    pub completed: Arc<AtomicBool>,
    pub decision: Arc<AtomicU8>,
    pub cancelled: Arc<AtomicBool>,
}

/// 归一化到交接长度的单路增益区间，控制线程负责验证
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct MixEnvelope {
    pub start: f32,
    pub end: f32,
}

impl MixEnvelope {
    /// 将当前进度映射到该声部独立的交接相位
    /// @param progress - 总混音进度
    /// @returns 零到一之间的局部进度
    pub(crate) fn phase(self, progress: f32) -> f32 {
        ((progress - self.start) / (self.end - self.start)).clamp(0.0, 1.0)
    }
}

/// 输出回调使用的有限交接计划
#[derive(Default)]
pub struct TransitionPlan {
    pub earliest_sample: u64,
    pub latest_sample: u64,
    pub fade_samples: u64,
    pub quiet_threshold: f32,
    pub quiet_windows_required: u8,
    pub auto_start_sample: Option<u64>,
    pub level_ratio: Option<f32>,
    pub envelopes: Option<[MixEnvelope; 8]>,
    /// AutoMix Pro 实时 DSP 效果链配置，省略时沿用原有路径
    pub pro_dsp: Option<AutoMixProDspConfig>,
    /// 提交时输出流的实际采样率，用于校验预载格式是否仍与设备一致
    pub output_sample_rate: u32,
    /// 接续点为源音频终点
    pub gapless: bool,
}

struct ActiveTransition {
    command: TransitionCommand,
    elapsed: u64,
    faded: u64,
    timeline_elapsed: f64,
    fade_progress: f64,
    energy_sum: f32,
    energy_samples: u64,
    quiet_windows: u8,
    intro_scanned: u64,
    intro_done: bool,
    head_index: usize,
    gains: [[f32; 5]; 2],
    smoothed_gains: [[f32; 5]; 2],
    levels: [f32; 2],
    /// iOS 27 Pro 交接段局部响度匹配：下一曲总线在 overlap 起点的额外增益，随时间平滑回到 1.0
    b_entry: f32,
    curve: MixCurve,
    last_a: [f32; 8],
    eof_hold: f32,
    cancelling: u64,
    cancel_gains: [[f32; 5]; 2],
    cancel_levels: [f32; 2],
}

struct RetiredSource {
    _reader: Box<DecoderSampleReader>,
    _intro_frame: Vec<f32>,
}

/// 切歌后继续自然消散的 outgoing 余韵（扩散尾音 + 拍同步回声）
/// 固件 `transitionPlaybackEndState` 在 `endTime` 提交下一曲，尾韵属于切歌后的
/// 输出来，不再拖延播放状态切换。
struct OutgoingWash {
    tail_fx: TransitionTailFx,
    pro_delay: ProTempoDelay,
    wet_scale: f32,
    delay_scale: f32,
    fade_progress: f64,
    fade_samples: u64,
    overlap_end: f32,
    elapsed: u64,
    channels: usize,
}

/// 控制线程向同一条输出流提交下一曲，并回收退役的读取器
#[derive(Clone)]
pub struct TransitionControl {
    speed_ratio: Arc<AtomicU32>,
    commands: Arc<ArrayQueue<TransitionCommand>>,
    retired: Arc<ArrayQueue<RetiredSource>>,
    cancel_requested: Arc<AtomicBool>,
}

impl Default for TransitionControl {
    fn default() -> Self {
        Self {
            speed_ratio: Arc::new(AtomicU32::new(1.0f32.to_bits())),
            commands: Arc::new(ArrayQueue::new(2)),
            retired: Arc::new(ArrayQueue::new(4)),
            cancel_requested: Arc::new(AtomicBool::new(false)),
        }
    }
}

impl TransitionControl {
    /// 请求实时回调平滑取消自动混音，保留当前曲输出
    pub fn cancel(&self) {
        self.cancel_requested.store(true, Ordering::Release);
    }
    /// 调速后按同一比例推进搜索边界和淡化进度，保留当前增益
    pub fn set_speed_ratio(&self, ratio: f32) {
        self.speed_ratio.store(ratio.to_bits(), Ordering::Release);
    }
    /// 将已就绪的下一曲提交到实时输出回调
    /// @param shared - 下一曲的 PCM 缓冲
    /// @param plan - 输出帧、能量阈值及持续窗口构成的交接计划
    /// @returns 回调开始和完成交接时置位的状态
    pub fn queue(&self, shared: Arc<Shared>, plan: TransitionPlan) -> Result<TransitionSignals> {
        let started = Arc::new(AtomicBool::new(false));
        let completed = Arc::new(AtomicBool::new(false));
        let decision = Arc::new(AtomicU8::new(0));
        let cancelled = Arc::new(AtomicBool::new(false));
        self.cancel_requested.store(false, Ordering::Release);
        self.set_speed_ratio(1.0);
        let sample_rate = shared.sample_rate();
        // 混音固定跑在输出采样率上，预载格式与设备不一致时宁可放弃过渡，也不要用错误的滤波系数出声
        let output_rate = if plan.output_sample_rate == 0 {
            sample_rate
        } else {
            plan.output_sample_rate
        };
        anyhow::ensure!(
            output_rate == sample_rate,
            "下一曲采样率与输出流不一致，放弃自动混音"
        );
        let ch = shared.channels() as usize;
        let pro = plan.pro_dsp;
        let crossover_hz = pro
            .filter(|cfg| cfg.sub_bass_swap)
            .map(|cfg| cfg.sub_bass_crossover_hz)
            .unwrap_or(170.0);
        let command = TransitionCommand {
            intro_frame: vec![0.0; ch],
            kick: KickSplit::new(sample_rate, ch),
            crossover_a: BandCrossover::with_cutoff(sample_rate, ch, crossover_hz),
            crossover_b: BandCrossover::with_cutoff(sample_rate, ch, crossover_hz),
            tail_fx: TransitionTailFx::new(sample_rate, ch),
            pro_dsp: pro,
            pro_sweep: match pro {
                Some(cfg) => ProSweepFilter::new(
                    sample_rate,
                    ch,
                    cfg.sweep_start_hz,
                    cfg.sweep_end_hz,
                    cfg.sweep_q,
                    cfg.filter_sweep,
                ),
                None => ProSweepFilter::new(sample_rate, ch, 18_000.0, 3_500.0, 0.9, false),
            },
            pro_stems_sweep_a: match pro {
                Some(cfg) => std::array::from_fn(|_| {
                    ProSweepFilter::new(
                        sample_rate,
                        ch,
                        cfg.sweep_start_hz,
                        cfg.sweep_end_hz,
                        cfg.sweep_q,
                        cfg.filter_sweep,
                    )
                }),
                None => std::array::from_fn(|_| {
                    ProSweepFilter::new(sample_rate, ch, 18_000.0, 3_500.0, 0.9, false)
                }),
            },
            pro_loop: match pro {
                Some(cfg) => ProBarLoop::new(
                    sample_rate,
                    ch,
                    cfg.loop_beat_ms,
                    cfg.loop_repetitions,
                    cfg.loop_enabled,
                ),
                None => ProBarLoop::new(sample_rate, ch, 500.0, 0, false),
            },
            pro_delay: match pro {
                Some(cfg) => {
                    let active_wet = cfg.outgoing_delay_wet.max(cfg.delay_wet);
                    let delay_ms = if cfg.outgoing_delay_ms >= 110.0 {
                        cfg.outgoing_delay_ms
                    } else {
                        cfg.delay_ms
                    };
                    ProTempoDelay::new(
                        sample_rate,
                        ch,
                        delay_ms,
                        cfg.outgoing_delay_feedback,
                        active_wet > 0.0,
                    )
                }
                None => ProTempoDelay::new(sample_rate, ch, 250.0, 0.32, false),
            },
            pro_stems_a: StemSplitter::new(
                sample_rate,
                ch,
                pro.is_some() && plan.envelopes.is_some(),
                pro.is_some_and(|cfg| cfg.enhanced),
            ),
            pro_stems_b: StemSplitter::new(
                sample_rate,
                ch,
                pro.is_some() && plan.envelopes.is_some(),
                pro.is_some_and(|cfg| cfg.enhanced),
            ),
            pro_preroll: TransitionPreRoll::new(
                sample_rate,
                ch,
                pro.map(|cfg| cfg.effect_lead_ratio).unwrap_or(0.0),
            ),
            gain_smooth_alpha: if sample_rate >= 8_000 {
                1.0 - (-1.0 / (sample_rate as f32 * 0.004)).exp()
            } else {
                1.0
            },
            sample_rate,
            real_audio: sample_rate >= 8_000,
            next: Box::new(DecoderSampleReader::new(shared)),
            earliest_sample: plan.earliest_sample,
            latest_sample: plan.latest_sample,
            fade_samples: plan.fade_samples.max(1),
            quiet_threshold_sq: plan.quiet_threshold * plan.quiet_threshold,
            quiet_windows_required: plan.quiet_windows_required,
            started: Arc::clone(&started),
            completed: Arc::clone(&completed),
            decision: Arc::clone(&decision),
            auto_start_sample: plan.auto_start_sample,
            cancelled: Arc::clone(&cancelled),
            level_ratio: plan.level_ratio.unwrap_or(1.0),
            envelopes: plan.envelopes,
            gapless: plan.gapless,
        };
        self.commands
            .push(command)
            .map_err(|_| anyhow!("已有播放过渡正在等待提交"))?;
        Ok(TransitionSignals {
            started,
            completed,
            decision,
            cancelled,
        })
    }

    /// 在控制线程回收已经退出混音的旧音源
    pub fn drain_retired(&self) {
        while self.retired.pop().is_some() {}
    }
}

/// 一条设备输出流中的双槽位混音源
pub struct TransitionSource {
    speed_ratio: f64,
    fft: Arc<FftAnalyzer>,
    fft_enabled: bool,
    fft_buffer: [f32; 256],
    fft_len: usize,
    output_channel: u64,
    output_frame: [f32; 2],
    active: Box<DecoderSampleReader>,
    transition: Option<ActiveTransition>,
    /// 切歌完成、尚未消散完的 outgoing 尾韵
    wash: Option<OutgoingWash>,
    control: TransitionControl,
    channels: u64,
    energy_window_samples: u64,
    max_intro_samples: u64,
    cancel_samples: u64,
}

impl TransitionSource {
    /// 创建单设备输出流中的有限双路混音器
    /// @param shared - 当前曲目的音频队列
    /// @param fft - 混音后频谱分析器
    /// @returns 尚未安排过渡的混音器
    pub fn new(shared: Arc<Shared>, fft: Arc<FftAnalyzer>) -> Self {
        let channels = u64::from(shared.channels());
        let energy_window_samples = (u64::from(shared.sample_rate()) / 20).max(1) * channels;
        let max_intro_samples = u64::from(shared.sample_rate()) * u64::from(shared.channels()) * 8;
        let cancel_samples = (u64::from(shared.sample_rate()) / 20).max(1) * channels;
        fft.set_sample_rate(shared.sample_rate());
        Self {
            speed_ratio: 1.0,
            fft_enabled: fft.is_enabled(),
            fft,
            fft_buffer: [0.0; 256],
            fft_len: 0,
            output_channel: 0,
            output_frame: [0.0; 2],
            active: Box::new(DecoderSampleReader::new(shared)),
            transition: None,
            wash: None,
            control: TransitionControl {
                speed_ratio: Arc::new(AtomicU32::new(1.0_f32.to_bits())),
                commands: Arc::new(ArrayQueue::new(1)),
                retired: Arc::new(ArrayQueue::new(1)),
                cancel_requested: Arc::new(AtomicBool::new(false)),
            },
            channels,
            energy_window_samples,
            max_intro_samples,
            cancel_samples,
        }
    }

    pub fn control(&self) -> TransitionControl {
        self.control.clone()
    }

    pub fn begin_callback(&mut self) {
        self.speed_ratio = f64::from(f32::from_bits(
            self.control.speed_ratio.load(Ordering::Acquire),
        ));
        if self.fft_len > 0 {
            self.fft
                .push_interleaved_samples(&self.fft_buffer[..self.fft_len]);
            self.fft_len = 0;
        }
        self.fft_enabled = self.fft.is_enabled();
        self.active.begin_callback();
        if let Some(transition) = &mut self.transition {
            transition.command.next.begin_callback();
        }
    }

    /// 完成换手并将旧读取器与效果缓冲交回控制线程回收
    fn finish_transition(&mut self) {
        let Some(mut transition) = self.transition.take() else {
            return;
        };
        transition.command.next.sync_position();
        let old = std::mem::replace(&mut self.active, transition.command.next);
        let _ = self.control.retired.push(RetiredSource {
            _reader: old,
            _intro_frame: transition.command.intro_frame,
        });
        transition.command.completed.store(true, Ordering::Release);
    }

    /// 取消时只回收下一曲，当前曲解码和输出继续使用
    fn cancel_transition(&mut self) {
        let Some(transition) = self.transition.take() else {
            return;
        };
        let _ = self.control.retired.push(RetiredSource {
            _reader: transition.command.next,
            _intro_frame: transition.command.intro_frame,
        });
        transition.command.cancelled.store(true, Ordering::Release);
    }
}

impl TransitionSource {
    /// 按源位置执行自动混音，或沿用低能量交叉过渡的搜索逻辑
    /// @returns 下一条输出采样，全部播放完成时为空
    fn next_sample(&mut self) -> Option<f32> {
        if self.transition.is_none() {
            // 新的过渡排队时丢弃上一条尾韵，避免两段尾韵叠加
            if self.wash.is_some() && !self.control.commands.is_empty() {
                self.wash = None;
            }
            if self.wash.is_none() {
                if let Some(command) = self.control.commands.pop() {
                    let automix = command.auto_start_sample.is_some();
                    let passthrough = automix || command.gapless;
                    let head_index = if passthrough {
                        command.intro_frame.len()
                    } else {
                        0
                    };
                    self.speed_ratio = f64::from(f32::from_bits(
                        self.control.speed_ratio.load(Ordering::Acquire),
                    ));
                    // 曲线在命令移动进过渡状态前按同一采样率建好，避免二次读取已移出的字段
                    let curve = MixCurve::new(command.sample_rate);
                    let mut next = ActiveTransition {
                        command,
                        elapsed: 0,
                        faded: 0,
                        timeline_elapsed: 0.0,
                        fade_progress: 0.0,
                        energy_sum: 0.0,
                        energy_samples: 0,
                        quiet_windows: 0,
                        intro_scanned: 0,
                        intro_done: passthrough,
                        head_index,
                        gains: [[1.0; 5], [0.0; 5]],
                        smoothed_gains: [[1.0; 5], [0.0; 5]],
                        levels: [1.0; 2],
                        b_entry: 1.0,
                        curve,
                        last_a: [0.0; 8],
                        eof_hold: 1.0,
                        cancelling: 0,
                        cancel_gains: [[1.0; 5], [0.0; 5]],
                        cancel_levels: [1.0; 2],
                    };
                    next.command.next.begin_callback();
                    self.transition = Some(next);
                }
            }
        }

        let Some(transition) = &mut self.transition else {
            if self.wash.is_some() {
                return self.next_wash_sample();
            }
            return self.active.next();
        };
        let source_position = self.active.source_sample_position();
        let a = self.active.next();
        let stems_a = self.active.current_stems();
        let has_model_stems_a = self.active.has_model_stems();
        let cancel_requested = self.control.cancel_requested.load(Ordering::Acquire);
        if cancel_requested && transition.faded == 0 {
            self.cancel_transition();
            return a;
        }
        transition.elapsed = transition.elapsed.saturating_add(1);
        transition.timeline_elapsed += self.speed_ratio;
        let frame_start = (transition.elapsed - 1) % self.channels == 0;
        if !transition.intro_done && frame_start {
            let intro_limit = self
                .max_intro_samples
                .min((transition.command.latest_sample * INTRO_SCAN_FRAMES).max(self.channels));
            for _ in 0..INTRO_SCAN_FRAMES {
                let mut audible = false;
                let mut complete = true;
                for sample in &mut transition.command.intro_frame {
                    let Some(value) = transition.command.next.next() else {
                        complete = false;
                        break;
                    };
                    if transition.command.next.is_underrun() {
                        complete = false;
                        break;
                    }
                    *sample = value;
                    audible |= value.abs() >= 0.0015;
                }
                if !complete {
                    break;
                }
                transition.intro_scanned += self.channels;
                transition.intro_done =
                    audible || a.is_none() || transition.intro_scanned >= intro_limit;
                if transition.intro_done {
                    break;
                }
            }
        }
        if !transition.command.gapless
            && transition.command.auto_start_sample.is_none()
            && transition.timeline_elapsed < transition.command.earliest_sample as f64
        {
            return a;
        }

        let channel_idx = ((transition.elapsed - 1) % self.channels) as usize;
        let slot_idx = channel_idx % 8;
        let raw_sample = match a {
            Some(v) => {
                transition.last_a[slot_idx] = v;
                transition.eof_hold = 1.0;
                v
            }
            None => {
                // 原曲提前到达文件尾时用指数微衰减兜底，配合空间尾音防止样本硬切“戛然而止”
                if transition.command.real_audio
                    && !transition.command.gapless
                    && transition.eof_hold > 0.0001
                {
                    if channel_idx == 0 {
                        transition.eof_hold *= 0.9985;
                    }
                    transition.last_a[slot_idx] * transition.eof_hold
                } else {
                    0.0
                }
            }
        };
        let sample = raw_sample;
        let gapless = transition.command.gapless;
        if self.active.is_underrun() {
            transition.energy_sum = 0.0;
            transition.energy_samples = 0;
            transition.quiet_windows = 0;
        } else if a.is_some() && transition.faded == 0 && !gapless {
            transition.energy_sum += sample * sample;
            transition.energy_samples += 1;
            if transition.energy_samples >= self.energy_window_samples {
                if transition.energy_sum
                    < transition.command.quiet_threshold_sq * transition.energy_samples as f32
                {
                    transition.quiet_windows = transition.quiet_windows.saturating_add(1);
                } else {
                    transition.quiet_windows = 0;
                }
                transition.energy_sum = 0.0;
                transition.energy_samples = 0;
            }
        }
        let quiet_found = transition.quiet_windows >= transition.command.quiet_windows_required;
        let due = if gapless {
            a.is_none()
        } else if let Some(target) = transition.command.auto_start_sample {
            source_position >= target || a.is_none()
        } else {
            quiet_found
                || transition.timeline_elapsed >= transition.command.latest_sample as f64
                || a.is_none()
        };
        let start = transition.faded > 0 || (due && (gapless || frame_start));
        if !start || !transition.intro_done {
            return a;
        }

        let lead_ratio = transition.command.pro_preroll.lead_ratio();
        let pre_progress_now = if !cancel_requested && lead_ratio > 0.0 {
            (transition.fade_progress / transition.command.fade_samples as f64).min(1.0) as f32
        } else {
            1.0
        };
        let in_preroll = !cancel_requested
            && transition.command.real_audio
            && !gapless
            && a.is_some()
            && lead_ratio > 0.0
            && pre_progress_now < lead_ratio;

        if in_preroll {
            // Section 6.1 前导效果窗：仅捕获前 2 秒前奏做 2.5 kHz 空气层往返渗入，不推进 B 曲主播放指针
            if transition.command.pro_preroll.needs_capture() {
                let cap_b = if transition.head_index < transition.command.intro_frame.len() {
                    let s = transition.command.intro_frame[transition.head_index];
                    transition.head_index += 1;
                    (Some(s), None)
                } else {
                    let next_s = transition.command.next.next();
                    if transition.command.next.is_underrun() {
                        (None, None)
                    } else {
                        let stems = if transition.command.next.has_model_stems() {
                            Some(transition.command.next.current_stems())
                        } else {
                            None
                        };
                        (next_s, stems)
                    }
                };
                if let (Some(s), stems) = cap_b {
                    transition
                        .command
                        .pro_preroll
                        .push_capture_with_stems(s, stems, channel_idx);
                }
            }
            if transition.faded == 0 {
                let reason = if transition.command.auto_start_sample.is_some() {
                    TRANSITION_DECISION_BEAT
                } else {
                    TRANSITION_DECISION_DEADLINE
                };
                transition.command.decision.store(reason, Ordering::Release);
                transition.command.started.store(true, Ordering::Release);
            }
            let local_pre = (pre_progress_now / lead_ratio).clamp(0.0, 1.0);
            let (shaped, tail_wet) = transition
                .command
                .pro_preroll
                .process_preroll(sample, channel_idx, local_pre);
            let tail_out = transition
                .command
                .tail_fx
                .process(sample, channel_idx, tail_wet);
            transition.faded += 1;
            transition.fade_progress += self.speed_ratio;
            return Some(soft_clip(shaped + tail_out));
        }

        let popped_captured = transition.command.pro_preroll.pop_captured_with_stems();
        let captured_stems_b = popped_captured.and_then(|item| item.1);
        let from_captured = popped_captured.map(|item| item.0);
        let from_intro = from_captured.is_none()
            && transition.head_index < transition.command.intro_frame.len();
        let b = if let Some(captured) = from_captured {
            captured
        } else if from_intro {
            let sample = transition.command.intro_frame[transition.head_index];
            transition.head_index += 1;
            sample
        } else {
            transition.command.next.next().unwrap_or(0.0)
        };
        let stems_b = transition.command.next.current_stems();
        let has_model_stems_b = transition.command.next.has_model_stems();
        // 相关度估计按采样推进，帧末选增益；同母带素材自动靠向线性曲线，避免中点过载。
        // 任一侧静音时相关度无定义，此时不更新估计：否则下一曲断流期间会被拖回等功率曲线，
        // 恢复出声的那一帧增益会突然抬高，听感就是交接中途“被推了一下”。
        // 声部包络路径不读取 curve，跳过逐样本估计可节省回调里的乘加
        if transition.command.envelopes.is_none() && sample.abs() > 1e-4 && b.abs() > 1e-4 {
            transition.curve.observe(sample, b);
        }
        if from_captured.is_none() && !from_intro && transition.command.next.is_underrun() {
            // 下一曲暂时断流时保留当前曲的完整声部，不能只留下主干导致音色突变
            let g = &transition.smoothed_gains;
            let mut mixed = sample * g[0][3] * transition.levels[0];
            if transition.command.envelopes.is_some() {
                let fallback_stems = if transition.command.real_audio
                    && transition.command.pro_dsp.is_some()
                    && !has_model_stems_a
                {
                    transition.command.pro_stems_a.split(sample, channel_idx)
                } else {
                    stems_a
                };
                for index in 0..3 {
                    mixed += fallback_stems[index] * (g[0][index] - g[0][3]) * transition.levels[0];
                }
            }
            return Some(soft_clip(mixed));
        }
        if a.is_none() && transition.faded == 0 && (gapless || !transition.command.real_audio) {
            if transition.command.next.is_underrun() {
                return Some(0.0);
            }
            transition
                .command
                .decision
                .store(TRANSITION_DECISION_SOURCE_END, Ordering::Release);
            self.finish_transition();
            return Some(b);
        }
        if transition.faded == 0 {
            let reason = if a.is_none() {
                TRANSITION_DECISION_SOURCE_END
            } else if transition.command.auto_start_sample.is_some() {
                TRANSITION_DECISION_BEAT
            } else if transition.timeline_elapsed < transition.command.latest_sample as f64
                && quiet_found
            {
                TRANSITION_DECISION_QUIET
            } else {
                TRANSITION_DECISION_DEADLINE
            };
            transition.command.decision.store(reason, Ordering::Release);
            transition.command.started.store(true, Ordering::Release);
        }
        let mut progress_now = 0.0_f32;
        if cancel_requested {
            if transition.cancelling == 0 {
                transition.cancel_gains = transition.gains;
                transition.cancel_levels = transition.levels;
            }
            let progress = (transition.cancelling as f32 / self.cancel_samples as f32).min(1.0);
            for side in 0..2 {
                transition.levels[side] = transition.cancel_levels[side]
                    + (1.0 - transition.cancel_levels[side]) * progress;
            }
            transition.cancelling += 1;
            for index in 0..5 {
                transition.gains[0][index] = transition.cancel_gains[0][index]
                    + (1.0 - transition.cancel_gains[0][index]) * progress;
                transition.gains[1][index] = transition.cancel_gains[1][index] * (1.0 - progress);
            }
            transition.smoothed_gains = transition.gains;
        } else {
            progress_now =
                (transition.fade_progress / transition.command.fade_samples as f64).min(1.0) as f32;
            if transition.faded % self.channels == 0 {
                // 实际音频采用 S 型等功率曲线，确保旧歌真正归零且新歌由 0 柔缓渗入
                let p = if transition.command.real_audio {
                    progress_now * progress_now * (3.0 - 2.0 * progress_now)
                } else {
                    progress_now
                };
                if let Some(spans) = transition.command.envelopes {
                    transition.gains = stem_gains(&spans, progress_now);
                } else {
                    // 相关度自适应的双路曲线：不相关走等功率，相关走线性，避免叠加中点 +3dB
                    let curve = transition.curve.gains(p);
                    transition.gains[0][3] = curve[0];
                    transition.gains[1][3] = curve[1];
                }
                if transition.command.real_audio {
                    // 采样率无关的 4ms 一阶增益平滑，近零误差直接吸附目标值，防止切换尾端残留微弱爆音
                    let alpha = transition.command.gain_smooth_alpha;
                    for side in 0..2 {
                        for idx in 0..5 {
                            let target = transition.gains[side][idx];
                            if target.is_finite() {
                                let prev = transition.smoothed_gains[side][idx];
                                let diff = target - prev;
                                transition.smoothed_gains[side][idx] = if diff.abs() < 1e-5 {
                                    target
                                } else {
                                    prev + diff * alpha
                                };
                            }
                        }
                    }
                } else {
                    transition.smoothed_gains = transition.gains;
                }
                // 人声包络不能连带改变已选伴奏的电平曲线；前奏效应窗期间保持 A 原电平，重叠结束进入释放尾段后保持 1.0
                let tail_ratio = transition
                    .command
                    .pro_dsp
                    .map(|cfg| cfg.outgoing_tail_ratio.clamp(0.0, 0.35))
                    .unwrap_or(0.0);
                let overlap_end = (1.0 - tail_ratio).max(lead_ratio + 0.05);
                let level_p = ((progress_now - lead_ratio) / (overlap_end - lead_ratio)).clamp(0.0, 1.0);
                transition.levels = level_curve(transition.command.level_ratio, level_p);
                // iOS 27 Pro 交接段局部响度匹配：在 overlap 起点乘上贴合上一曲尾奏电平的额外增益，
                // 在整个 overlap 内以 S 曲线平滑回到 1.0（与声部等功率包络同相，避免 B 提前满电平
                // 把 A 盖住）；提交切歌时恒为 1.0，无跳变
                let entry_target = transition
                    .command
                    .pro_dsp
                    .map(|cfg| cfg.incoming_entry_gain)
                    .unwrap_or(1.0);
                transition.b_entry = if (entry_target - 1.0).abs() > 1e-4 {
                    1.0 + (entry_target - 1.0) * (1.0 - smooth_step(level_p))
                } else {
                    1.0
                };
            }
        }
        let (tail_ratio, handoff_ratio) = transition
            .command
            .pro_dsp
            .map(|cfg| {
                (
                    cfg.outgoing_tail_ratio.clamp(0.0, 0.35),
                    cfg.pre_roll_handoff_ratio.clamp(0.0, 0.15),
                )
            })
            .unwrap_or((0.0, 0.0));
        let overlap_end = (1.0 - tail_ratio).max(lead_ratio + 0.05);
        let in_release_tail = tail_ratio > 0.005 && progress_now >= overlap_end;
        let handover_p = ((progress_now - lead_ratio) / (overlap_end - lead_ratio)).clamp(0.0, 1.0);
        // Section 6.2：重叠起点后 300ms 平滑淡出前导窗高频滚降与 B 空气层，消除高频跳变
        let mut handoff_air = 0.0_f32;
        let shaped_sample = if transition.command.real_audio
            && !cancel_requested
            && !in_release_tail
            && lead_ratio > 0.0
            && handoff_ratio > 0.001
            && progress_now < lead_ratio + handoff_ratio
        {
            let hp = ((progress_now - lead_ratio) / handoff_ratio).clamp(0.0, 1.0);
            let (sa, air) = transition
                .command
                .pro_preroll
                .process_handoff(sample, b, channel_idx, hp);
            handoff_air = air;
            sa
        } else {
            sample
        };
        let g = &transition.smoothed_gains;
        // 下一曲总线电平 = 原电平匹配曲线 × iOS 27 Pro 局部响度匹配增益（非增强预设 b_entry 恒为 1.0）
        let b_level = transition.levels[1] * transition.b_entry;
        let use_pro_stems = transition.command.real_audio
            && transition.command.pro_dsp.is_some()
            && transition.command.envelopes.is_some()
            && !cancel_requested;
        let mut active_stems_a = stems_a;
        let mut active_stems_b = stems_b;
        let mut effective_a = shaped_sample;
        let mut mixed = if transition.command.real_audio && !cancel_requested {
            if use_pro_stems {
                // AutoMix Pro Section 6 声部错开交接：Beat This!/Demucs 模型声部存在时
                // 直接使用模型鼓/贝斯/人声三路，缺失时回退零模型 180Hz/3kHz 分频器。
                // 微循环无法逐路重排模型声部，模型模式保持原速以保证三路与干声对齐
                let looped_a = if has_model_stems_a {
                    shaped_sample
                } else {
                    transition
                        .command
                        .pro_loop
                        .process(shaped_sample, channel_idx, handover_p)
                };
                if frame_start {
                    transition.command.pro_sweep.update(handover_p);
                    if has_model_stems_a {
                        for sweep in &mut transition.command.pro_stems_sweep_a {
                            sweep.update(handover_p);
                        }
                    }
                }
                effective_a = transition.command.pro_sweep.process(looped_a, channel_idx);
                // 扫频是线性低通：三路模型声部各自经过同参数扫频后相加，与整体扫频等价，
                // 残差 effective_a - Σstems 即已扫频的伴奏层
                active_stems_a = if has_model_stems_a {
                    let s0 =
                        transition.command.pro_stems_sweep_a[0].process(stems_a[0], channel_idx);
                    let s1 =
                        transition.command.pro_stems_sweep_a[1].process(stems_a[1], channel_idx);
                    let s2 =
                        transition.command.pro_stems_sweep_a[2].process(stems_a[2], channel_idx);
                    [s0, s1, s2]
                } else {
                    transition.command.pro_stems_a.split(effective_a, channel_idx)
                };
                // 前导窗捕获回放（pop_captured）与 intro_frame 回放期间 command.next 并未推进，
                // current_stems 停留在捕获末尾的同一帧；若直接使用会与 b 错位 0~2 秒。
                // 这两段改用与 b 严格同源的频段分频，回放结束后模型声部与 b 的源位置自然对齐。
                active_stems_b = if let Some(cached) = captured_stems_b {
                    cached
                } else if has_model_stems_b && from_captured.is_none() && !from_intro {
                    stems_b
                } else {
                    transition.command.pro_stems_b.split(b, channel_idx)
                };
                effective_a * g[0][3] * transition.levels[0]
                    + b * g[1][3] * b_level
                    + handoff_air * b_level
            } else if transition.command.envelopes.is_none() {
                if let Some(pro) = transition.command.pro_dsp {
                    // AutoMix Pro 无包络兜底：ios27_pro 150Hz Sub-Bass Swap + 微循环，ios26/ios27 低通扫频
                    let looped_a = transition
                        .command
                        .pro_loop
                        .process(shaped_sample, channel_idx, handover_p);
                    if frame_start {
                        transition.command.pro_sweep.update(handover_p);
                    }
                    let swept_a = transition.command.pro_sweep.process(looped_a, channel_idx);
                    if pro.sub_bass_swap {
                        let (low_a, high_a) =
                            transition.command.crossover_a.split(swept_a, channel_idx);
                        let (low_b, high_b) = transition.command.crossover_b.split(b, channel_idx);
                        let depth = pro.sub_bass_depth.clamp(0.0, 1.0);
                        let low_out_p = ((handover_p - 0.14) / 0.36).clamp(0.0, 1.0);
                        let low_in_p = ((handover_p - 0.48) / 0.36).clamp(0.0, 1.0);
                        let swap_a = (low_out_p * FRAC_PI_2).cos();
                        let swap_b = (low_in_p * FRAC_PI_2).sin();
                        let low_a_gain = g[0][3] * (1.0 - depth) + swap_a * depth;
                        let low_b_gain = g[1][3] * (1.0 - depth) + swap_b * depth;
                        (high_a * g[0][3] + low_a * low_a_gain) * transition.levels[0]
                            + (high_b * g[1][3] + low_b * low_b_gain) * b_level
                            + handoff_air * b_level
                    } else {
                        swept_a * g[0][3] * transition.levels[0]
                            + b * g[1][3] * b_level
                            + handoff_air * b_level
                    }
                } else {
                    // 无分轨回退路径（含普通交叉过渡）：执行 170Hz 低频先后切换，防止双轨底鼓低音打架
                    let (low_a, high_a) = transition.command.crossover_a.split(sample, channel_idx);
                    let (low_b, high_b) = transition.command.crossover_b.split(b, channel_idx);
                    let low_out_p = ((progress_now - 0.12) / 0.44).clamp(0.0, 1.0);
                    let low_in_p = ((progress_now - 0.44) / 0.44).clamp(0.0, 1.0);
                    let low_a_gain = (low_out_p * FRAC_PI_2).cos();
                    let low_b_gain = (low_in_p * FRAC_PI_2).sin();
                    (high_a * g[0][3] + low_a * low_a_gain) * transition.levels[0]
                        + (high_b * g[1][3] + low_b * low_b_gain) * b_level
                }
            } else {
                sample * g[0][3] * transition.levels[0] + b * g[1][3] * b_level
            }
        } else {
            sample * g[0][3] * transition.levels[0] + b * g[1][3] * b_level
        };
        if transition.command.envelopes.is_some() {
            // iOS 27 Pro 纯 DSP 模式：零模型分频器的声部边界只是统计近似，修正项略收幅度可避免
            // 近似误差在不同包络之间"抽动"中频/低频；模型声部分离准确，保持 1.0 不做衰减
            let enhanced_pro = transition.command.pro_dsp.is_some_and(|cfg| cfg.enhanced);
            let model_b = captured_stems_b.is_some()
                || (has_model_stems_b && from_captured.is_none() && !from_intro);
            let confidence_a = if enhanced_pro && !has_model_stems_a {
                0.9
            } else {
                1.0
            };
            let confidence_b = if enhanced_pro && !model_b { 0.9 } else { 1.0 };
            for index in 0..3 {
                mixed += active_stems_a[index]
                    * (g[0][index] - g[0][3])
                    * transition.levels[0]
                    * confidence_a;
                mixed += active_stems_b[index] * (g[1][index] - g[1][3]) * b_level * confidence_b;
            }
            mixed += transition.command.kick.low(active_stems_b[0], channel_idx)
                * (g[1][4] - g[1][0]).max(0.0)
                * b_level
                * confidence_b;
        }
        if transition.command.real_audio && !gapless && !cancel_requested {
            // Section 6.2：重叠段从预淡出 mid 层送入 280Hz 扩散尾音与拍同步回声；进入释放尾段后停止新干声送入并沿 1 小节尾段平滑衰减至零
            let (wet_scale, delay_scale) = if let Some(pro) = transition.command.pro_dsp {
                (
                    pro.reverb_wet.max(0.08).clamp(0.0, 0.5),
                    pro.outgoing_delay_wet.max(pro.delay_wet).clamp(0.0, 0.5),
                )
            } else if transition.command.envelopes.is_some() {
                (0.12, 0.0)
            } else {
                (0.18, 0.0)
            };
            let fx_source = if transition.command.envelopes.is_some() {
                effective_a - active_stems_a[0] - active_stems_a[1] - active_stems_a[2]
            } else {
                raw_sample
            };
            let (dry_for_fx, tail_fade) = if in_release_tail {
                let tail_local = ((progress_now - overlap_end) / tail_ratio).clamp(0.0, 1.0);
                let decay = (tail_local * FRAC_PI_2).cos().max(0.0);
                (0.0, decay)
            } else {
                let send_gain = ((handover_p - 0.25) / 0.45).clamp(0.0, 1.0);
                let fade = if tail_ratio > 0.005 {
                    1.0
                } else {
                    1.0 - ((handover_p - 0.72) / 0.28).clamp(0.0, 1.0)
                };
                (fx_source * transition.levels[0] * send_gain, fade)
            };
            if wet_scale > 0.0 {
                mixed += transition
                    .command
                    .tail_fx
                    .process(dry_for_fx, channel_idx, tail_fade * wet_scale);
            }
            if delay_scale > 0.0 {
                mixed += transition
                    .command
                    .pro_delay
                    .process(dry_for_fx, channel_idx, tail_fade * delay_scale);
            }
        }
        if cancel_requested {
            // 先在仍持有过渡状态时算出本采样，再交还借用去做取消，避免同一时刻两次可变借用
            let out = soft_clip(mixed);
            if transition.cancelling >= self.cancel_samples
                && transition.cancelling % self.channels == 0
            {
                self.cancel_transition();
            }
            return Some(out);
        }
        transition.faded += 1;
        transition.fade_progress += self.speed_ratio;
        let frame_done = transition.faded % self.channels == 0;
        let fade_done = transition.fade_progress >= transition.command.fade_samples as f64
            && frame_done;
        // 固件 `transitionPlaybackEndState`：outgoing 干声在 `endTime`
        // （overlap 结束）归零，此时就必须提交下一曲；剩余 tail 只作为
        // 切歌后的尾韵继续衰减，不阻塞播放状态切换。
        let wash_switch = if frame_done
            && transition.command.real_audio
            && !transition.command.gapless
            && !cancel_requested
        {
            let tail_ratio = transition
                .command
                .pro_dsp
                .map(|cfg| cfg.outgoing_tail_ratio.clamp(0.0, 0.35))
                .unwrap_or(0.0);
            let enhanced = transition.command.pro_dsp.is_some_and(|cfg| cfg.enhanced);
            let lead_ratio = transition.command.pro_preroll.lead_ratio();
            let overlap_end = (1.0 - tail_ratio).max(lead_ratio + 0.05);
            // iOS 27 Pro：再以 outgoing 声部包络的实际归零进度为上限，保证"上一首干声消失"
            // 与"提交切歌"同一时刻发生，绝不出现上一首已经听不见却仍在等 overlap 结束
            let switch_end = if enhanced {
                transition
                    .command
                    .envelopes
                    .map(|spans| {
                        spans[..4]
                            .iter()
                            .map(|span| span.end)
                            .fold(0.0_f32, f32::max)
                            .clamp(0.0, overlap_end)
                    })
                    .unwrap_or(overlap_end)
            } else {
                overlap_end
            };
            if tail_ratio > 0.005 || switch_end < 0.999 {
                let switch_at = f64::from(switch_end) * transition.command.fade_samples as f64;
                (transition.fade_progress >= switch_at).then_some(switch_end)
            } else {
                None
            }
        } else {
            None
        };
        let out = soft_clip(mixed);
        if fade_done {
            self.finish_transition();
        } else if let Some(overlap_end) = wash_switch {
            self.switch_to_next_with_wash(overlap_end);
        }
        Some(out)
    }

    /// 在 `endTime` 提交下一曲，同时保留 outgoing 尾韵作为切歌后的衰减层
    /// @param overlap_end - outgoing 干声归零时的总线进度
    fn switch_to_next_with_wash(&mut self, overlap_end: f32) {
        let Some(mut transition) = self.transition.take() else {
            return;
        };
        transition.command.next.sync_position();
        let old = std::mem::replace(&mut self.active, transition.command.next);
        let _ = self.control.retired.push(RetiredSource {
            _reader: old,
            _intro_frame: transition.command.intro_frame,
        });
        let (wet_scale, delay_scale) = if let Some(pro) = transition.command.pro_dsp {
            (
                pro.reverb_wet.max(0.08).clamp(0.0, 0.5),
                pro.outgoing_delay_wet.max(pro.delay_wet).clamp(0.0, 0.5),
            )
        } else if transition.command.envelopes.is_some() {
            (0.12, 0.0)
        } else {
            (0.18, 0.0)
        };
        self.wash = Some(OutgoingWash {
            tail_fx: transition.command.tail_fx,
            pro_delay: transition.command.pro_delay,
            wet_scale,
            delay_scale,
            fade_progress: transition.fade_progress,
            fade_samples: transition.command.fade_samples,
            overlap_end,
            elapsed: 0,
            channels: self.channels as usize,
        });
        transition.command.completed.store(true, Ordering::Release);
    }

    /// 切歌后的尾韵输出：下一曲按正常满电平读取，扩散尾音与拍同步回声
    /// 沿 `tail_ratio` 平滑衰减，尾段结束时自动释放。
    fn next_wash_sample(&mut self) -> Option<f32> {
        let decoded = self.active.next();
        if self.control.cancel_requested.load(Ordering::Acquire) {
            self.wash = None;
            return decoded;
        }
        let speed = self.speed_ratio;
        let Some(wash) = self.wash.as_mut() else {
            return decoded;
        };
        let channels = wash.channels.max(1) as u64;
        let channel_idx = (wash.elapsed % channels) as usize;
        let progress =
            (wash.fade_progress / wash.fade_samples.max(1) as f64).min(1.0) as f32;
        let span = (1.0 - wash.overlap_end).max(1e-4);
        let tail_local = ((progress - wash.overlap_end) / span).clamp(0.0, 1.0);
        let tail_fade = (tail_local * FRAC_PI_2).cos().max(0.0);
        let wash_out = wash
            .tail_fx
            .process(0.0, channel_idx, tail_fade * wash.wet_scale)
            + wash
                .pro_delay
                .process(0.0, channel_idx, tail_fade * wash.delay_scale);
        let out = soft_clip(decoded.unwrap_or(0.0) + wash_out);
        wash.fade_progress += speed;
        wash.elapsed += 1;
        let done =
            wash.fade_progress >= wash.fade_samples as f64 && wash.elapsed % channels == 0;
        if done {
            self.wash = None;
        }
        if decoded.is_none() && self.wash.is_none() {
            return None;
        }
        Some(out)
    }
}

impl Iterator for TransitionSource {
    type Item = f32;

    fn next(&mut self) -> Option<f32> {
        let sample = self.next_sample()?;
        if self.fft_enabled {
            if self.output_channel < 2 {
                self.output_frame[self.output_channel as usize] = sample;
            }
            self.output_channel += 1;
            if self.output_channel == self.channels {
                self.output_channel = 0;
                self.fft_buffer[self.fft_len] = self.output_frame[0];
                self.fft_buffer[self.fft_len + 1] = if self.channels == 1 {
                    self.output_frame[0]
                } else {
                    self.output_frame[1]
                };
                self.fft_len += 2;
                if self.fft_len == self.fft_buffer.len() {
                    self.fft.push_interleaved_samples(&self.fft_buffer);
                    self.fft_len = 0;
                }
            }
        }
        Some(sample)
    }
}

#[cfg(test)]
#[path = "tests/transition_source.rs"]
mod tests;
