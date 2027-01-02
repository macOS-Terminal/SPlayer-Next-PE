use std::f32::consts::{FRAC_1_SQRT_2, FRAC_PI_2, TAU};

use crate::decoder::transition_source::MixEnvelope;

/// 软限幅的拐点，低于此电平完全透明
const SOFT_KNEE: f32 = 0.9;

/// 采样率无关的相关度平滑时长（毫秒），用于估计两路信号是否来自同一母带
const CORRELATION_SMOOTH_MS: f32 = 20.0;

/// S 型平滑步进曲线，两端斜率为零且严格保持 0 / 0.5 / 1 不动点，消除声部边界突变
#[inline]
pub(crate) fn smooth_step(x: f32) -> f32 {
    x * x * (3.0 - 2.0 * x)
}

/// 廉价软限幅：拐点以下完全透明，以上按有界有理曲线压缩到 1
///
/// 旧实现使用 `exp`，每个输出采样一次指数运算，且在拐点处二阶导数不连续，
/// 高频密集段落会听出"发毛"。这里换成 `s / (1 + s)`，在拐点处值与一阶导都连续，
/// 单调、有界、无过冲，代价是一次除法。
/// @param sample - 混音后的单个采样
/// @returns 保持符号且不超过 1 的采样
#[inline]
pub(crate) fn soft_clip(sample: f32) -> f32 {
    if !sample.is_finite() {
        return 0.0;
    }
    let level = sample.abs();
    if level <= SOFT_KNEE {
        return sample;
    }
    let span = 1.0 - SOFT_KNEE;
    let over = (level - SOFT_KNEE) / span;
    (SOFT_KNEE + span * over / (1.0 + over)).copysign(sample)
}

/// 相关度自适应的交叉曲线
///
/// 等功率曲线（cos/sin）假设两路信号不相关，功率相加恒定；但同专辑、同母带、
/// 同一录音的不同段落高度相关，此时幅度相加，中点为 +3dB，是过载爆音的主要来源。
/// 这里用短时归一化互相关在两条曲线之间连续插值：不相关走等功率，相关走线性。
pub(crate) struct MixCurve {
    cross: f32,
    energy: f32,
    coefficient: f32,
}

impl MixCurve {
    /// 创建无历史的相关度估计
    /// @param sample_rate - 输出采样率
    pub(crate) fn new(sample_rate: u32) -> Self {
        let rate = sample_rate.max(8_000) as f32;
        Self {
            cross: 0.0,
            energy: 0.0,
            coefficient: 1.0 - (-1.0 / (rate * CORRELATION_SMOOTH_MS / 1000.0)).exp(),
        }
    }

    /// 用同一时刻的两路采样更新相关度估计
    /// @param outgoing - 当前曲采样
    /// @param incoming - 下一曲采样
    #[inline]
    pub(crate) fn observe(&mut self, outgoing: f32, incoming: f32) {
        let alpha = self.coefficient;
        self.cross += (outgoing * incoming - self.cross) * alpha;
        self.energy += ((outgoing * outgoing + incoming * incoming) * 0.5 - self.energy) * alpha;
    }

    /// 当前估计的相关系数，0 为不相关，1 为同相
    /// @returns 零到一之间的相关系数
    #[inline]
    fn correlation(&self) -> f32 {
        if self.energy <= 1e-7 {
            return 0.0;
        }
        (self.cross / self.energy).clamp(0.0, 1.0)
    }

    /// 按总进度计算两路增益，相关时向线性曲线靠拢以避免中点过载
    /// @param progress - 总进度
    /// @returns 当前曲与下一曲的增益
    #[inline]
    pub(crate) fn gains(&self, progress: f32) -> [f32; 2] {
        let p = progress.clamp(0.0, 1.0);
        let (sin, cos) = (p * FRAC_PI_2).sin_cos();
        // 留出 10% 余量，避免估计抖动导致曲线跳变
        let weight = self.correlation() * 0.9;
        [
            cos * (1.0 - weight) + (1.0 - p) * weight,
            sin * (1.0 - weight) + p * weight,
        ]
    }
}

/// 按总进度计算两路鼓、贝斯、人声、伴奏增益，贝斯先衰减旧曲低频再平滑切入新曲低频以免冲突
/// @param envelopes - 当前曲与下一曲各四路的交接区间
/// @param progress - 总交接进度
/// @returns 两路鼓、贝斯、人声、伴奏与底鼓增益
pub(crate) fn stem_gains(envelopes: &[MixEnvelope; 8], progress: f32) -> [[f32; 5]; 2] {
    let mut gains = [[0.0; 5]; 2];
    for index in 0..4 {
        let out_phase = smooth_step(envelopes[index].phase(progress));
        let in_phase = smooth_step(envelopes[index + 4].phase(progress));
        let cos_out = (out_phase * FRAC_PI_2).cos().max(0.0);
        let sin_in = (in_phase * FRAC_PI_2).sin().max(0.0);
        let (outgoing, incoming) = match index {
            // 贝斯与低频采用柔和余弦/正弦等功率平滑，避免低端能量凹陷或重叠浊音（cos/sin 必须非负防 powf 产生 NaN）
            1 => (cos_out.powf(1.2), sin_in.powf(1.2)),
            // 下一曲鼓采用 1.25 次正弦：早期融合可闻，又不会像线性曲线那样让两套鼓过早满功率叠加
            0 => (cos_out, sin_in.powf(1.25)),
            _ => (cos_out, sin_in),
        };
        let norm = outgoing.hypot(incoming).max(1.0);
        gains[0][index] = (outgoing / norm).clamp(0.0, 1.0);
        gains[1][index] = (incoming / norm).clamp(0.0, 1.0);
    }
    // 底鼓换手系数与 B 鼓包络同源：旧实现用 A 鼓包络驱动 g[1][4]，当其与 B 鼓包络错开时
    // (g[1][4]-g[1][0]) 会变成大负值，经低通后反相抵消 B 的底鼓（听感为 B 鼓中途凹陷/消失）。
    // 模型鼓声部本身已含完整底鼓，令附加换手系数归零即可由 g[1][0] 干净控制。
    gains[0][4] = gains[0][0];
    gains[1][4] = gains[1][0];
    gains
}

/// 轻量化双二阶分频滤波器（~170Hz），用于在无分轨或普通交叉过渡下实现清晰低频切换，零堆内存分配
pub(crate) struct BandCrossover {
    coefficients: [f32; 5],
    history: Vec<[f32; 4]>,
}

impl BandCrossover {
    /// 按自定义分频点预分配低高频分裂状态（供默认 170Hz 与 AutoMix Pro 150Hz Sub-Bass Swap 复用）
    /// @param sample_rate - 输出采样率
    /// @param channels - 输出声道数
    /// @param cutoff_hz - 分频截止频率（Hz）
    pub(crate) fn with_cutoff(sample_rate: u32, channels: usize, cutoff_hz: f32) -> Self {
        let sr = sample_rate.max(8_000) as f32;
        let omega = TAU * cutoff_hz.clamp(60.0, sr * 0.25) / sr;
        let alpha = omega.sin() / (2.0 * FRAC_1_SQRT_2);
        let b0 = (1.0 + omega.cos()) / 2.0 / (1.0 + alpha);
        Self {
            coefficients: [
                b0,
                -2.0 * b0,
                b0,
                -2.0 * omega.cos() / (1.0 + alpha),
                (1.0 - alpha) / (1.0 + alpha),
            ],
            history: vec![[0.0; 4]; channels.max(1)],
        }
    }

    /// 拆出当前样本的高频段，低频部分通过 `sample - high` 直接获得且保持全通相位一致
    /// @param sample - 输入采样
    /// @param channel - 声道索引
    /// @returns `(low, high)` 低频与中高频分量
    #[inline]
    pub(crate) fn split(&mut self, sample: f32, channel: usize) -> (f32, f32) {
        let len = self.history.len();
        let [b0, b1, b2, a1, a2] = self.coefficients;
        let slot = &mut self.history[channel % len];
        let [x1, x2, y1, y2] = *slot;
        let high = b0 * sample + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
        *slot = [sample, x1, high, y1];
        (sample - high, high)
    }
}

/// 预分配高通立体声扩散尾音效果器，滤除低频后提供干净空间余韵，避免底鼓进入混响导致浑浊
pub(crate) struct TransitionTailFx {
    delays: Vec<Vec<f32>>,
    indices: Vec<usize>,
    lp_state: Vec<f32>,
    hp_in: Vec<f32>,
    hp_out: Vec<f32>,
    hp_coeff: f32,
    channels: usize,
    active: bool,
}

impl TransitionTailFx {
    /// 在控制线程按采样率预分配多组互质延迟线与 280Hz 高通状态，音频回调内零分配
    /// @param sample_rate - 输出采样率
    /// @param channels - 输出声道数
    pub(crate) fn new(sample_rate: u32, channels: usize) -> Self {
        let ch = channels.max(1);
        if sample_rate < 8_000 {
            return Self {
                delays: Vec::new(),
                indices: Vec::new(),
                lp_state: Vec::new(),
                hp_in: Vec::new(),
                hp_out: Vec::new(),
                hp_coeff: 0.0,
                channels: ch,
                active: false,
            };
        }
        // 互质毫秒延迟线配合交替极性模拟柔和立体声扩散，消除金属梳状共振
        let tap_ms = [37.0_f32, 59.0, 97.0, 149.0];
        let mut delays = Vec::with_capacity(tap_ms.len() * ch);
        for &ms in &tap_ms {
            let len = ((sample_rate as f32 * ms / 1000.0).round() as usize).max(16);
            for c in 0..ch {
                delays.push(vec![0.0_f32; len + c * 11]);
            }
        }
        let count = delays.len();
        let sr = sample_rate as f32;
        let hp_coeff = (-TAU * 280.0 / sr).exp();
        Self {
            delays,
            indices: vec![0; count],
            lp_state: vec![0.0; count],
            hp_in: vec![0.0; ch],
            hp_out: vec![0.0; ch],
            hp_coeff,
            channels: ch,
            active: true,
        }
    }

    /// 吸收淡出曲目中高频能量并输出柔和立体声尾音；即使原曲提前结束仍持续衰减消散
    /// @param dry_send - 当前送入效果器的中高频/旋律样本（已静音或停止输入时传 0）
    /// @param channel - 当前输出声道
    /// @param wet_gain - 湿声混合权重
    /// @returns 应叠加到混音输出的柔和尾音样本
    #[inline]
    pub(crate) fn process(&mut self, dry_send: f32, channel: usize, wet_gain: f32) -> f32 {
        if !self.active {
            return 0.0;
        }
        let ch = channel % self.channels;
        // 一阶 280Hz 高通隔离低频，防止底鼓与贝斯进入延迟线引起浑浊轰鸣
        let filtered = self.hp_coeff * (self.hp_out[ch] + dry_send - self.hp_in[ch]);
        self.hp_in[ch] = dry_send;
        self.hp_out[ch] = filtered;

        let mut sum = 0.0_f32;
        for tap in 0..4 {
            let idx = tap * self.channels + ch;
            let buf = &mut self.delays[idx];
            let pos = self.indices[idx];
            let delayed = buf[pos];
            // 温暖低通阻尼反射，高音自然衰减，避免刺耳亮尾音
            let lp = self.lp_state[idx] * 0.48 + delayed * 0.52;
            self.lp_state[idx] = lp;
            let sign = if (tap & 1) == 0 { 1.0_f32 } else { -1.0_f32 };
            buf[pos] = filtered * 0.30 + lp * 0.56;
            self.indices[idx] = if pos + 1 >= buf.len() { 0 } else { pos + 1 };
            sum += lp * sign;
        }
        (sum * 0.25) * wet_gain
    }
}

/// 下一曲鼓轨的底鼓分频，按声道保存二阶高通历史
pub(crate) struct KickSplit {
    coefficients: [f32; 5],
    history: Vec<[f32; 4]>,
}

impl KickSplit {
    /// 在控制线程按输出格式分配滤波状态
    /// @param sample_rate - 输出采样率
    /// @param channels - 输出声道数
    pub(crate) fn new(sample_rate: u32, channels: usize) -> Self {
        let sr = sample_rate.max(8_000) as f32;
        let omega = TAU * 150.0 / sr;
        let alpha = omega.sin() / (2.0 * FRAC_1_SQRT_2);
        let b0 = (1.0 + omega.cos()) / 2.0 / (1.0 + alpha);
        Self {
            coefficients: [
                b0,
                -2.0 * b0,
                b0,
                -2.0 * omega.cos() / (1.0 + alpha),
                (1.0 - alpha) / (1.0 + alpha),
            ],
            history: vec![[0.0; 4]; channels.max(1)],
        }
    }

    /// 取出鼓轨 150 Hz 以下的底鼓部分，与剩余高频相加仍是原信号
    /// @param sample - 鼓轨采样
    /// @param channel - 声道
    /// @returns 低频部分
    pub(crate) fn low(&mut self, sample: f32, channel: usize) -> f32 {
        let [b0, b1, b2, a1, a2] = self.coefficients;
        let len = self.history.len();
        let slot = &mut self.history[channel % len];
        let [x1, x2, y1, y2] = *slot;
        let high = b0 * sample + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
        *slot = [sample, x1, high, y1];
        sample - high
    }
}

/// 零外部模型的实时四声部分频器（180 Hz / 3 kHz 双二阶分频 + 低高频瞬态检测）
/// 严格满足 drums + bass + vocals + other == input，等增益时零误差透明还原原始信号，音频回调零分配
pub(crate) struct StemSplitter {
    low_split: BandCrossover,
    high_split: BandCrossover,
    vocal_split: BandCrossover,
    low_fast: Vec<f32>,
    low_slow: Vec<f32>,
    high_fast: Vec<f32>,
    high_slow: Vec<f32>,
    alpha_low_fast: f32,
    alpha_low_slow: f32,
    alpha_high_fast: f32,
    alpha_high_slow: f32,
    channels: usize,
    active: bool,
    enhanced: bool,
}

impl StemSplitter {
    /// 在控制线程按采样率与声道数预分配双二阶滤波与包络状态
    /// @param sample_rate - 输出采样率
    /// @param channels - 输出声道数
    /// @param enabled - 是否启用纯 DSP 声部近似分频
    pub(crate) fn new(sample_rate: u32, channels: usize, enabled: bool, enhanced: bool) -> Self {
        let ch = channels.max(1);
        let active = enabled && sample_rate >= 8_000;
        let sr = sample_rate.max(8_000) as f32;
        let coeff = |ms: f32| 1.0 - (-1.0 / (sr * ms / 1000.0)).exp();
        Self {
            low_split: BandCrossover::with_cutoff(sample_rate, ch, 180.0),
            high_split: BandCrossover::with_cutoff(sample_rate, ch, 3_000.0),
            vocal_split: BandCrossover::with_cutoff(sample_rate, ch, if enhanced { 330.0 } else { 360.0 }),
            low_fast: vec![0.0; if active { ch } else { 0 }],
            low_slow: vec![0.0; if active { ch } else { 0 }],
            high_fast: vec![0.0; if active { ch } else { 0 }],
            high_slow: vec![0.0; if active { ch } else { 0 }],
            alpha_low_fast: coeff(3.0),
            alpha_low_slow: coeff(55.0),
            alpha_high_fast: coeff(2.0),
            alpha_high_slow: coeff(30.0),
            channels: ch,
            active,
            enhanced,
        }
    }

    /// 实时拆解单采样为 [drums, bass, vocals]（余项 other = sample - drums - bass - vocals，严格恒等）
    /// @param sample - 输入采样
    /// @param channel - 声道索引
    /// @returns 鼓、贝斯、人声三路近似分量
    #[inline]
    pub(crate) fn split(&mut self, sample: f32, channel: usize) -> [f32; 3] {
        if !self.active {
            return [0.0; 3];
        }
        let ch = channel % self.channels;
        // 180 Hz 与 3 kHz 级联分裂：low + mid + high == sample 严格恒等
        let (low, above_180) = self.low_split.split(sample, ch);
        let (mid, high) = self.high_split.split(above_180, ch);

        let abs_low = low.abs();
        self.low_fast[ch] += (abs_low - self.low_fast[ch]) * self.alpha_low_fast;
        self.low_slow[ch] += (abs_low - self.low_slow[ch]) * self.alpha_low_slow;
        let kick_ratio = ((self.low_fast[ch] - self.low_slow[ch] * 1.15)
            / (self.low_fast[ch] + 1e-6))
            .clamp(0.0, if self.enhanced { 0.90 } else { 0.85 });
        let low_drums = low * kick_ratio;
        let bass = low - low_drums;

        let abs_high = high.abs();
        self.high_fast[ch] += (abs_high - self.high_fast[ch]) * self.alpha_high_fast;
        self.high_slow[ch] += (abs_high - self.high_slow[ch]) * self.alpha_high_slow;
        let hat_ratio = ((self.high_fast[ch] - self.high_slow[ch] * 1.2)
            / (self.high_fast[ch] + 1e-6))
            .clamp(0.0, if self.enhanced { 0.80 } else { 0.75 });
        let drums = low_drums + high * hat_ratio;

        // 360 Hz–3 kHz 中频核心带抽取人声能量，其余中高频自然落入 other
        let (_low_mid, vocal_core) = self.vocal_split.split(mid, ch);
        let vocals = vocal_core * if self.enhanced { 0.86 } else { 0.65 };
        [drums, bass, vocals]
    }
}

/// AutoMix Pro 实时 DSP 链配置（控制线程构建，音频回调零分配读取）
#[derive(Clone, Copy, Debug)]
pub struct AutoMixProDspConfig {
    pub sub_bass_swap: bool,
    pub sub_bass_crossover_hz: f32,
    pub sub_bass_depth: f32,
    pub filter_sweep: bool,
    pub sweep_start_hz: f32,
    pub sweep_end_hz: f32,
    pub sweep_q: f32,
    pub loop_enabled: bool,
    pub loop_beat_ms: f32,
    pub loop_repetitions: u8,
    pub reverb_wet: f32,
    pub delay_wet: f32,
    pub delay_ms: f32,
    /// 前导效果窗占总过渡跨度的比例（0~0.5，对应 Section 6.1 动态前导窗）
    pub effect_lead_ratio: f32,
    /// Outgoing 释放尾段占总过渡跨度的比例（0~0.35，对应 Section 6.2 的 endTime 后 1 小节尾段）
    pub outgoing_tail_ratio: f32,
    /// 重叠起点后 300ms 高频衔接区占总过渡跨度的比例（0~0.15）
    pub pre_roll_handoff_ratio: f32,
    /// Section 6.2 拍同步 outgoing 回声反馈系数（0.32）
    pub outgoing_delay_feedback: f32,
    /// Section 6.2 拍同步 outgoing 回声湿声权重（ios27=0.14 / ios27_pro=0.12 / ios26=0）
    pub outgoing_delay_wet: f32,
    /// Section 6.2 拍同步 outgoing 回声延迟毫秒（110–900ms）
    pub outgoing_delay_ms: f32,
    /// iOS 27 Pro 专属增强开关（仅该预设为 true，其余预设行为完全不变）
    pub enhanced: bool,
    /// iOS 27 Pro 交接段局部响度匹配增益：overlap 起点乘在下一曲总线上的额外增益，
    /// 随整个 overlap 平滑回到 1.0（非增强预设恒为 1.0 完全透明）
    pub incoming_entry_gain: f32,
}

/// AutoMix Pro Section 6.1 前导效果窗处理器（零回调堆分配，严格保护 B 曲前奏零丢帧）：
/// - 捕获 B 曲起始 2 秒进入预分配环形缓冲，在前导窗内通过 2.5 kHz 高通往返播放 0→0.18 空气/踩镲层；
/// - 同步对 A 曲 10 kHz 以上高频做 0→35% 温和滚降，并为 280 Hz 扩散尾音提供 0→0.12 渐起发送量；
/// - 进入双曲乐句交接后按原序逐样本回放已捕获的 B 曲前奏样本，确保 B 曲播放指针零偏移
pub(crate) struct TransitionPreRoll {
    air_buf: Vec<f32>,
    stem_buf: Vec<f32>,
    stem_valid: Vec<u8>,
    channels: usize,
    cap_frames: usize,
    captured_frames: usize,
    drain_pos: usize,
    ping_frame: usize,
    ping_forward: bool,
    a_shelf: BandCrossover,
    b_air_hp: BandCrossover,
    lead_ratio: f32,
    active: bool,
}

impl TransitionPreRoll {
    /// 在控制线程按采样率预分配 2 秒往返前奏缓冲与 10 kHz / 2.5 kHz 分频状态
    /// @param sample_rate - 输出采样率
    /// @param channels - 声道数
    /// @param lead_ratio - 前导窗占总过渡跨度比例（<= 0.02 时关闭）
    pub(crate) fn new(sample_rate: u32, channels: usize, lead_ratio: f32) -> Self {
        let ch = channels.max(1);
        let ratio = if lead_ratio.is_finite() {
            lead_ratio.clamp(0.0, 0.5)
        } else {
            0.0
        };
        let active = sample_rate >= 8_000 && ratio > 0.02;
        let cap_frames = if active {
            (sample_rate as usize * 2).clamp(2_048, 384_000)
        } else {
            0
        };
        Self {
            air_buf: if active {
                vec![0.0; cap_frames * ch]
            } else {
                Vec::new()
            },
            stem_buf: if active {
                vec![0.0; cap_frames * ch * 3]
            } else {
                Vec::new()
            },
            stem_valid: if active {
                vec![0; cap_frames]
            } else {
                Vec::new()
            },
            channels: ch,
            cap_frames,
            captured_frames: 0,
            drain_pos: 0,
            ping_frame: 0,
            ping_forward: true,
            a_shelf: BandCrossover::with_cutoff(sample_rate, ch, 10_000.0),
            b_air_hp: BandCrossover::with_cutoff(sample_rate, ch, 2_500.0),
            lead_ratio: if active { ratio } else { 0.0 },
            active,
        }
    }

    /// 前导窗占总跨度的归一化终点（未启用时为 0）
    #[inline]
    pub(crate) fn lead_ratio(&self) -> f32 {
        self.lead_ratio
    }

    /// 是否仍需从 B 曲拉取前 2 秒前奏样本填满往返窗
    #[inline]
    pub(crate) fn needs_capture(&self) -> bool {
        self.active && self.captured_frames < self.cap_frames
    }

    /// 将 B 曲前奏样本压入预分配缓冲，并按通道推进捕获计数
    /// @param sample - B 曲原始样本
    /// @param channel - 声道索引
    #[inline]
    pub(crate) fn push_capture(&mut self, sample: f32, channel: usize) {
        self.push_capture_with_stems(sample, None, channel);
    }

    /// 捕获 B 曲前奏样本的同时缓存同帧模型声部（无模型声部时传 None，回放走同源分频兜底）
    /// @param sample - B 曲原始样本
    /// @param stems - 同帧模型三路声部（鼓/贝斯/人声）
    /// @param channel - 声道索引
    #[inline]
    pub(crate) fn push_capture_with_stems(
        &mut self,
        sample: f32,
        stems: Option<[f32; 3]>,
        channel: usize,
    ) {
        if !self.active || self.captured_frames >= self.cap_frames {
            return;
        }
        let ch = channel % self.channels;
        let frame = self.captured_frames;
        let idx = frame * self.channels + ch;
        if idx < self.air_buf.len() {
            self.air_buf[idx] = sample;
            let sbase = idx * 3;
            if let Some(values) = stems {
                for lane in 0..3 {
                    self.stem_buf[sbase + lane] = values[lane];
                }
                self.stem_valid[frame] = self.stem_valid[frame].saturating_add(1);
            }
        }
        if ch + 1 == self.channels {
            self.captured_frames += 1;
        }
    }

    /// 进入正式乐句交接后按原序吐出已捕获的 B 曲前奏样本，吐尽后返回 None 交还实时流
    /// @returns 待交接的 B 曲原始样本
    #[inline]
    pub(crate) fn pop_captured(&mut self) -> Option<f32> {
        self.pop_captured_with_stems().map(|item| item.0)
    }

    /// 与 pop_captured 同步吐出同帧模型声部，保证回放段干声与声部严格对齐
    #[inline]
    pub(crate) fn pop_captured_with_stems(&mut self) -> Option<(f32, Option<[f32; 3]>)> {
        let total = self.captured_frames * self.channels;
        if !self.active || self.drain_pos >= total {
            return None;
        }
        let pos = self.drain_pos;
        let sample = self.air_buf[pos];
        let frame = pos / self.channels;
        let ch = pos % self.channels;
        let stems = if usize::from(self.stem_valid[frame]) >= self.channels {
            let sbase = (frame * self.channels + ch) * 3;
            Some([
                self.stem_buf[sbase],
                self.stem_buf[sbase + 1],
                self.stem_buf[sbase + 2],
            ])
        } else {
            None
        };
        self.drain_pos += 1;
        Some((sample, stems))
    }

    /// 前导窗单样本处理：A 曲 >10 kHz 缓降 0→35%，B 曲 2 秒往返 >2.5 kHz 空气层 0→0.18 渗入
    /// @param a_sample - 当前曲原始样本
    /// @param channel - 声道索引
    /// @param pre_progress - 前导窗局部进度（0~1）
    /// @returns `(processed_a_plus_air, tail_wet)` 处理后样本与扩散尾音湿声权重
    #[inline]
    pub(crate) fn process_preroll(
        &mut self,
        a_sample: f32,
        channel: usize,
        pre_progress: f32,
    ) -> (f32, f32) {
        let p = smooth_step(pre_progress.clamp(0.0, 1.0));
        let ch = channel % self.channels;
        let (a_body, a_top) = self.a_shelf.split(a_sample, ch);
        let a_shaped = a_body + a_top * (1.0 - 0.35 * p);

        let air_sample = if self.captured_frames > 0 {
            let frame = self.ping_frame.min(self.captured_frames - 1);
            let raw_b = self.air_buf[frame * self.channels + ch];
            if ch + 1 == self.channels {
                if self.ping_forward {
                    if self.ping_frame + 1 >= self.captured_frames {
                        self.ping_forward = false;
                        self.ping_frame = self.captured_frames.saturating_sub(2);
                    } else {
                        self.ping_frame += 1;
                    }
                } else if self.ping_frame == 0 {
                    self.ping_forward = true;
                    self.ping_frame = 1.min(self.captured_frames - 1);
                } else {
                    self.ping_frame -= 1;
                }
            }
            let (_b_low, b_air) = self.b_air_hp.split(raw_b, ch);
            b_air * (0.18 * p)
        } else {
            0.0
        };
        (a_shaped + air_sample, 0.12 * p)
    }

    /// Section 6.2 前导衔接（重叠起点后 300ms）：将前导窗的 -35% 顶端扫频与 B 曲 2.5 kHz 空气层等功率淡出，避免高频跳变
    /// @param a_sample - 当前曲样本
    /// @param b_sample - 下一曲样本
    /// @param channel - 声道索引
    /// @param handoff_progress - 300ms 衔接段局部进度（0~1）
    /// @returns `(shaped_a, residual_b_air)` 衔接后的 A 曲样本与渐退的 B 空气层余量
    #[inline]
    pub(crate) fn process_handoff(
        &mut self,
        a_sample: f32,
        b_sample: f32,
        channel: usize,
        handoff_progress: f32,
    ) -> (f32, f32) {
        if !self.active {
            return (a_sample, 0.0);
        }
        let p = smooth_step(handoff_progress.clamp(0.0, 1.0));
        let remain = (p * FRAC_PI_2).cos().max(0.0);
        let ch = channel % self.channels;
        let (a_body, a_top) = self.a_shelf.split(a_sample, ch);
        let a_shaped = a_body + a_top * (1.0 - 0.35 * remain);
        let (_b_low, b_air) = self.b_air_hp.split(b_sample, ch);
        (a_shaped, b_air * (0.18 * remain))
    }
}

/// 预分配双二阶扫频低通滤波器（用于 iOS 26 / iOS 27 经典与增强预设的淡出滤波）
pub(crate) struct ProSweepFilter {
    sample_rate: f32,
    start_hz: f32,
    end_hz: f32,
    q: f32,
    coefficients: [f32; 5],
    history: Vec<[f32; 4]>,
    last_progress: f32,
    active: bool,
}

impl ProSweepFilter {
    /// 在控制线程预分配声道历史并初始化起始截止频率
    /// @param sample_rate - 输出采样率
    /// @param channels - 声道数
    /// @param start_hz - 起始截止频率
    /// @param end_hz - 结束截止频率
    /// @param q - 谐振 Q 值
    /// @param active - 是否启用扫频
    pub(crate) fn new(
        sample_rate: u32,
        channels: usize,
        start_hz: f32,
        end_hz: f32,
        q: f32,
        active: bool,
    ) -> Self {
        let mut filter = Self {
            sample_rate: sample_rate.max(8_000) as f32,
            start_hz: start_hz.clamp(200.0, 22_000.0),
            end_hz: end_hz.clamp(200.0, 22_000.0),
            q: q.clamp(0.5, 4.0),
            coefficients: [1.0, 0.0, 0.0, 0.0, 0.0],
            history: vec![[0.0; 4]; channels.max(1)],
            last_progress: -1.0,
            active: active && sample_rate >= 8_000,
        };
        if filter.active {
            filter.update(0.0);
        }
        filter
    }

    /// 按对数频率轨迹更新扫频系数（每 64 帧更新一次避免逐采样三角函数开销）
    /// @param progress - 归一化过渡进度（0~1）
    #[inline]
    pub(crate) fn update(&mut self, progress: f32) {
        if !self.active {
            return;
        }
        let p = progress.clamp(0.0, 1.0);
        if (p - self.last_progress).abs() < 0.008 && self.last_progress >= 0.0 {
            return;
        }
        self.last_progress = p;
        let ratio = (self.end_hz / self.start_hz).max(0.02);
        let cutoff = (self.start_hz * ratio.powf(p)).min(self.sample_rate * 0.44);
        let omega = TAU * cutoff / self.sample_rate;
        let cos_w = omega.cos();
        let alpha = omega.sin() / (2.0 * self.q);
        let a0 = 1.0 + alpha;
        let b1 = (1.0 - cos_w) / a0;
        let b0 = b1 * 0.5;
        self.coefficients = [b0, b1, b0, (-2.0 * cos_w) / a0, (1.0 - alpha) / a0];
    }

    /// 对当前采样执行低通扫频
    /// @param sample - 输入采样
    /// @param channel - 声道索引
    /// @returns 滤波后的采样
    #[inline]
    pub(crate) fn process(&mut self, sample: f32, channel: usize) -> f32 {
        if !self.active {
            return sample;
        }
        let [b0, b1, b2, a1, a2] = self.coefficients;
        let len = self.history.len();
        let slot = &mut self.history[channel % len];
        let [x1, x2, y1, y2] = *slot;
        let y = b0 * sample + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
        *slot = [sample, x1, y, y1];
        y
    }
}

/// 预分配节拍细分循环器（1 → 1/2 → 1/4 拍，4 次重复，边界 3ms 微淡防爆音）
pub(crate) struct ProBarLoop {
    buffer: Vec<f32>,
    channels: usize,
    beat_frames: usize,
    fade_frames: usize,
    captured_frames: usize,
    capturing: bool,
    replaying: bool,
    play_frame: usize,
    segment_frames: usize,
    repeats_done: u8,
    max_repeats: u8,
    active: bool,
}

impl ProBarLoop {
    /// 在控制线程按一拍长度预分配循环缓冲，回调内零分配
    /// @param sample_rate - 输出采样率
    /// @param channels - 声道数
    /// @param beat_ms - 单拍毫秒数
    /// @param repetitions - 重复次数
    /// @param enabled - 是否启用节拍循环
    pub(crate) fn new(
        sample_rate: u32,
        channels: usize,
        beat_ms: f32,
        repetitions: u8,
        enabled: bool,
    ) -> Self {
        let ch = channels.max(1);
        let active = enabled && repetitions > 0 && sample_rate >= 8_000;
        let beat_frames = if active {
            ((sample_rate as f32 * beat_ms.clamp(220.0, 950.0) / 1000.0).round() as usize)
                .clamp(256, (sample_rate as usize).min(192_000))
        } else {
            0
        };
        let fade_frames = ((sample_rate as f32 * 0.003).round() as usize).clamp(8, 256);
        Self {
            buffer: if active {
                vec![0.0; beat_frames * ch]
            } else {
                Vec::new()
            },
            channels: ch,
            beat_frames,
            fade_frames,
            captured_frames: 0,
            capturing: false,
            replaying: false,
            play_frame: 0,
            segment_frames: beat_frames,
            repeats_done: 0,
            max_repeats: repetitions,
            active,
        }
    }

    /// 在过渡后半段采集一拍干净节拍并以 1 → 1/2 → 1/4 细分回放消散
    /// @param sample - 当前淡出曲采样
    /// @param channel - 声道索引
    /// @param progress - 归一化过渡进度
    /// @returns 经过节拍微循环处理后的淡出样本
    #[inline]
    pub(crate) fn process(&mut self, sample: f32, channel: usize, progress: f32) -> f32 {
        if !self.active || self.beat_frames == 0 {
            return sample;
        }
        let ch = channel % self.channels;
        if !self.capturing && !self.replaying && progress >= 0.48 && ch == 0 {
            self.capturing = true;
            self.captured_frames = 0;
        }
        if self.capturing {
            let idx = self.captured_frames * self.channels + ch;
            if idx < self.buffer.len() {
                self.buffer[idx] = sample;
            }
            if ch + 1 == self.channels {
                self.captured_frames += 1;
                if self.captured_frames >= self.beat_frames {
                    self.capturing = false;
                    self.replaying = true;
                    self.play_frame = 0;
                    self.segment_frames = self.beat_frames;
                    self.repeats_done = 0;
                }
            }
            return sample;
        }
        if !self.replaying || self.repeats_done >= self.max_repeats {
            return sample;
        }
        let idx = self.play_frame * self.channels + ch;
        let raw = self.buffer.get(idx).copied().unwrap_or(sample);
        // 段首尾施加 3ms 线性微淡消除循环接缝喀哒声
        let env = if self.play_frame < self.fade_frames {
            (self.play_frame + 1) as f32 / self.fade_frames as f32
        } else if self.play_frame + self.fade_frames >= self.segment_frames {
            (self.segment_frames.saturating_sub(self.play_frame)) as f32 / self.fade_frames as f32
        } else {
            1.0
        };
        let decay = 1.0 - (self.repeats_done as f32 / (self.max_repeats as f32 + 1.0)) * 0.55;
        let out = raw * env.clamp(0.0, 1.0) * decay;
        if ch + 1 == self.channels {
            self.play_frame += 1;
            if self.play_frame >= self.segment_frames {
                self.play_frame = 0;
                self.repeats_done = self.repeats_done.saturating_add(1);
                // 严格按 1 -> 1/2 -> 1/4 拍递进切分
                let div = match self.repeats_done {
                    0 | 1 => 1,
                    2 => 2,
                    _ => 4,
                };
                self.segment_frames = (self.beat_frames / div).max(self.fade_frames * 2);
            }
        }
        out
    }
}

/// 预分配节拍同步立体声延迟线（支持自定义反馈系数与 110–900ms 有效拍长区间）
pub(crate) struct ProTempoDelay {
    buffers: Vec<Vec<f32>>,
    indices: Vec<usize>,
    lp_state: Vec<f32>,
    feedback: f32,
    channels: usize,
    active: bool,
}

impl ProTempoDelay {
    /// 在控制线程按节拍延迟毫秒与反馈系数预分配环形缓冲，回调内零分配
    /// @param sample_rate - 输出采样率
    /// @param channels - 声道数
    /// @param delay_ms - 延迟时间（毫秒，限幅 110–900ms）
    /// @param feedback - 反馈系数（默认 0.32，限幅 0.0–0.75）
    /// @param enabled - 是否启用延迟
    pub(crate) fn new(
        sample_rate: u32,
        channels: usize,
        delay_ms: f32,
        feedback: f32,
        enabled: bool,
    ) -> Self {
        let ch = channels.max(1);
        let active = enabled && sample_rate >= 8_000;
        let mut buffers = Vec::new();
        if active {
            let base = ((sample_rate as f32 * delay_ms.clamp(110.0, 900.0) / 1000.0).round()
                as usize)
                .max(64);
            for c in 0..ch {
                // 左右声道错开 12% 产生立体声宽度
                let len = if c % 2 == 1 {
                    (base * 112 / 100).max(base + 16)
                } else {
                    base
                };
                buffers.push(vec![0.0; len]);
            }
        }
        Self {
            buffers,
            indices: vec![0; if active { ch } else { 0 }],
            lp_state: vec![0.0; if active { ch } else { 0 }],
            feedback: feedback.clamp(0.0, 0.75),
            channels: ch,
            active,
        }
    }

    /// 吸收淡出曲中高频能量并输出节拍同步回声；释放尾段传入 dry_send = 0 时继续沿反馈衰减消散
    /// @param dry_send - 送入延迟的淡出样本（释放尾段为 0）
    /// @param channel - 声道索引
    /// @param wet_gain - 湿声比例
    /// @returns 叠加到混音的延迟样本
    #[inline]
    pub(crate) fn process(&mut self, dry_send: f32, channel: usize, wet_gain: f32) -> f32 {
        if !self.active || wet_gain <= 0.0 {
            return 0.0;
        }
        let ch = channel % self.channels;
        let buf = &mut self.buffers[ch];
        let pos = self.indices[ch];
        let delayed = buf[pos];
        let damped = self.lp_state[ch] * 0.42 + delayed * 0.58;
        self.lp_state[ch] = damped;
        buf[pos] = dry_send * 0.55 + damped * self.feedback;
        self.indices[ch] = if pos + 1 >= buf.len() { 0 } else { pos + 1 };
        damped * wet_gain
    }
}

/// 电平匹配从交接起点线性回到原始增益
/// @param ratio - 下一曲与当前曲的电平比
/// @param progress - 总交接进度
/// @returns 两路电平增益
pub(crate) fn level_curve(ratio: f32, progress: f32) -> [f32; 2] {
    let incoming = (1.0 / ratio).min(1.0);
    [
        1.0 + (ratio.min(1.0) - 1.0) * progress,
        incoming + (1.0 - incoming) * progress,
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    /// 软限幅在小信号上完全透明，大信号单调且有界
    fn soft_clip_is_transparent_below_the_knee_and_bounded_above() {
        assert_eq!(soft_clip(0.5), 0.5);
        assert_eq!(soft_clip(-0.9), -0.9);
        let mut previous = 0.9_f32;
        for step in 1..=200 {
            let value = soft_clip(0.9 + step as f32 * 0.02);
            assert!(value >= previous, "{value} < {previous}");
            assert!(value <= 1.0);
            assert!(previous - value < 0.02);
            previous = value;
        }
        assert!(soft_clip(f32::INFINITY).abs() <= 1.0);
    }

    #[test]
    /// 拐点两侧的一阶导连续，避免硬拐角产生高频互调
    fn soft_clip_keeps_the_first_derivative_continuous() {
        let left = 0.9_f32;
        let above = 0.9 + 1e-4;
        let below = 0.9 - 1e-4;
        let slope_below = (soft_clip(left) - soft_clip(below)) / 1e-4;
        let slope_above = (soft_clip(above) - soft_clip(left)) / 1e-4;
        assert!((slope_below - slope_above).abs() < 0.01);
    }

    #[test]
    /// 不相关信号保持等功率，相关信号收敛到线性曲线
    fn mix_curve_tracks_signal_correlation() {
        let mut independent = MixCurve::new(48_000);
        let mut correlated = MixCurve::new(48_000);
        for index in 0..48_000 {
            let a = (TAU * 220.0 * index as f32 / 48_000.0).sin();
            let b = (TAU * 317.0 * index as f32 / 48_000.0).sin();
            independent.observe(a, b);
            correlated.observe(a, a);
        }
        let uncorrelated_gains = independent.gains(0.5);
        let correlated_gains = correlated.gains(0.5);
        let uncorrelated_power = uncorrelated_gains[0] * uncorrelated_gains[0]
            + uncorrelated_gains[1] * uncorrelated_gains[1];
        assert!(
            (uncorrelated_power - 1.0).abs() < 0.02,
            "{uncorrelated_power}"
        );
        // 相关信号在中点的幅度和应接近 1，而不是等功率曲线的 √2
        let correlated_sum = correlated_gains[0] + correlated_gains[1];
        assert!(correlated_sum < 1.05, "{correlated_sum}");
        assert!(correlated_sum > 0.95, "{correlated_sum}");
    }

    #[test]
    /// 新 Pro 分层包络在 stem_gains 下保持 A 单调退出、B 单调叠入，且底鼓附加换手系数不为负
    fn pro_stem_gains_keep_b_monotonic_and_kick_term_nonnegative() {
        // phrase10_lead2 对应的真实归一化包络（D=10000ms, lead=2240ms, tail=1680ms）
        let total_ms = 13_920.0_f32;
        let lead_ms = 2_240.0_f32;
        let raw = [
            (640.0, 7600.0),
            (860.0, 8100.0),
            (1800.0, 9300.0),
            (800.0, 8800.0),
            (0.0, 7000.0),
            (1950.0, 7000.0),
            (4750.0, 9000.0),
            (0.0, 5000.0),
        ];
        let envelopes: [MixEnvelope; 8] = std::array::from_fn(|i| {
            let (s, e) = raw[i];
            MixEnvelope {
                start: (s + lead_ms) / total_ms,
                end: (e + lead_ms) / total_ms,
            }
        });
        let mut prev = stem_gains(&envelopes, 0.0);
        for step in 1..=4000 {
            let p = step as f32 / 4000.0;
            let cur = stem_gains(&envelopes, p);
            for stem in 0..4 {
                assert!(
                    cur[1][stem] >= prev[1][stem] - 1e-4,
                    "B stem {stem} dropped at p={p}: {} -> {}",
                    prev[1][stem],
                    cur[1][stem]
                );
                assert!(
                    cur[0][stem] <= prev[0][stem] + 1e-4,
                    "A stem {stem} rose at p={p}: {} -> {}",
                    prev[0][stem],
                    cur[0][stem]
                );
            }
            assert!((cur[1][4] - cur[1][0]).abs() < 1e-6);
            prev = cur;
        }
        let end = stem_gains(&envelopes, 0.92);
        assert!(end[1].iter().all(|g| *g > 0.99));
        assert!(end[0].iter().all(|g| *g < 0.01));
    }

    #[test]
    /// iOS 27 Pro 成对等功率包络：鼓/贝斯/伴奏从 overlap 起点到 endTime 全程换手，
    /// 中点两路同时可闻，endTime 时 A 归零、B 满电平（提交切歌零跳变）
    fn enhanced_paired_envelopes_keep_outgoing_audible_until_handover_end() {
        let total_ms = 13_920.0_f32;
        let lead_ms = 2_240.0_f32;
        let handover_ms = 10_000.0_f32;
        let raw = [
            (0.0, handover_ms),
            (0.0, handover_ms),
            (5_008.0, handover_ms),
            (0.0, handover_ms),
            (0.0, handover_ms),
            (0.0, handover_ms),
            (5_680.0, handover_ms),
            (0.0, handover_ms),
        ];
        let envelopes: [MixEnvelope; 8] = std::array::from_fn(|i| {
            let (s, e) = raw[i];
            MixEnvelope {
                start: (s + lead_ms) / total_ms,
                end: (e + lead_ms) / total_ms,
            }
        });
        // 重叠中点：A/B 的鼓、贝斯、伴奏均处于可闻电平
        let half = stem_gains(&envelopes, (lead_ms + handover_ms * 0.5) / total_ms);
        for stem in [0usize, 1, 3] {
            assert!(half[0][stem] > 0.65, "A stem {stem} too quiet at half: {}", half[0][stem]);
            assert!(half[1][stem] > 0.58, "B stem {stem} too quiet at half: {}", half[1][stem]);
        }
        // 重叠 75%：A 鼓/贝斯/伴奏仍明显可闻，不会提前消失
        let late = stem_gains(&envelopes, (lead_ms + handover_ms * 0.75) / total_ms);
        assert!(
            late[0][0] > 0.2 && late[0][3] > 0.2,
            "A vanished before handover end: {:?}",
            late[0]
        );
        // endTime：A 四路全部归零、B 四路全部到位
        let end = stem_gains(&envelopes, (lead_ms + handover_ms) / total_ms);
        assert!(end[0].iter().all(|g| *g < 0.01), "A not silent at endTime: {:?}", end[0]);
        assert!(end[1].iter().all(|g| *g > 0.99), "B not full at endTime: {:?}", end[1]);
    }

    #[test]
    /// 前导窗捕获段同步缓存并回放模型声部；缺模型声部的帧返回 None 走同源分频兜底
    fn preroll_captures_and_replays_model_stems_aligned() {
        let mut pre = TransitionPreRoll::new(48_000, 2, 0.2);
        assert!(pre.needs_capture());
        let frames = 480usize; // 10ms 立体声
        for f in 0..frames {
            let left_stems = if f == 7 { None } else { Some([f as f32 * 0.1, 0.0, 0.0]) };
            let right_stems = if f == 7 { None } else { Some([f as f32 * 0.2, 2.0, 2.0]) };
            pre.push_capture_with_stems(f as f32, left_stems, 0);
            pre.push_capture_with_stems(f as f32 + 0.5, right_stems, 1);
        }
        let mut popped = 0usize;
        while let Some((l, stems)) = pre.pop_captured_with_stems() {
            let frame = popped / 2;
            let r = popped % 2;
            let expected_sample = if r == 0 { frame as f32 } else { frame as f32 + 0.5 };
            assert!((l - expected_sample).abs() < 1e-6);
            if frame == 7 {
                assert!(stems.is_none(), "第 7 帧右声道缺模型声部，整帧声部应判为无效");
            } else if r == 0 {
                assert_eq!(stems, Some([frame as f32 * 0.1, 0.0, 0.0]));
            } else {
                assert_eq!(stems, Some([frame as f32 * 0.2, 2.0, 2.0]));
            }
            popped += 1;
        }
        assert_eq!(popped, frames * 2);
        assert!(pre.pop_captured_with_stems().is_none());
    }

    #[test]
    /// 底鼓分频保留 60 Hz 而滤掉踩镲频段
    fn kick_split_keeps_the_kick_band_only() {
        let energy = |frequency: f32| {
            let mut split = KickSplit::new(44_100, 1);
            (0..44_100)
                .map(|index| {
                    let sample = (TAU * frequency * index as f32 / 44_100.0).sin();
                    split.low(sample, 0).powi(2)
                })
                .skip(4410)
                .sum::<f32>()
                / 39_690.0
        };
        assert!(energy(60.0) > 0.4, "{}", energy(60.0));
        assert!(energy(5000.0) < 0.001, "{}", energy(5000.0));
    }

    #[test]
    /// 零模型声部分频器严格保持 drums + bass + vocals + other == input，并能区分稳态贝斯与底鼓瞬态
    fn stem_splitter_reconstructs_exact_input_and_separates_bass_and_kick() {
        let mut splitter = StemSplitter::new(48_000, 2, true, false);
        let mut steady_bass_energy = 0.0_f32;
        let mut steady_drums_energy = 0.0_f32;
        for frame in 0..4800 {
            let sample = (TAU * 60.0 * frame as f32 / 48_000.0).sin() * 0.6
                + (TAU * 1000.0 * frame as f32 / 48_000.0).sin() * 0.2;
            let [drums, bass, vocals] = splitter.split(sample, 0);
            let other = sample - drums - bass - vocals;
            assert!(((drums + bass + vocals + other) - sample).abs() < 1e-6);
            if frame > 2400 {
                steady_bass_energy += bass * bass;
                steady_drums_energy += drums * drums;
            }
        }
        assert!(steady_bass_energy > steady_drums_energy * 4.0);
    }

    #[test]
    /// iOS 27 Pro 增强分频器：人声带抽取更贴近 Demucs 三路模型，且残差恒等关系不被破坏
    fn stem_splitter_enhanced_raises_vocal_weight_without_breaking_identity() {
        let mut plain = StemSplitter::new(48_000, 2, true, false);
        let mut enhanced = StemSplitter::new(48_000, 2, true, true);
        let mut plain_vocal_energy = 0.0_f32;
        let mut enhanced_vocal_energy = 0.0_f32;
        for frame in 0..4800 {
            let sample = (TAU * 900.0 * frame as f32 / 48_000.0).sin() * 0.5
                + (TAU * 60.0 * frame as f32 / 48_000.0).sin() * 0.3;
            let [pd, pb, pv] = plain.split(sample, 0);
            let [ed, eb, ev] = enhanced.split(sample, 0);
            let p_other = sample - pd - pb - pv;
            let e_other = sample - ed - eb - ev;
            assert!(((pd + pb + pv + p_other) - sample).abs() < 1e-6);
            assert!(((ed + eb + ev + e_other) - sample).abs() < 1e-6);
            if frame > 1200 {
                plain_vocal_energy += pv * pv;
                enhanced_vocal_energy += ev * ev;
            }
        }
        assert!(
            enhanced_vocal_energy > plain_vocal_energy * 1.4,
            "增强分频器人声占比应更接近模型声部：{enhanced_vocal_energy} vs {plain_vocal_energy}"
        );
    }

    #[test]
    /// Section 6.1 前导效果窗在 0..lead_ratio 内保持 B 曲前奏零丢帧，并在回放时逐样本原序还原
    fn transition_preroll_preserves_b_intro_samples_and_shapes_air_layer() {
        let mut pre = TransitionPreRoll::new(48_000, 2, 0.35);
        assert!((pre.lead_ratio() - 0.35).abs() < 1e-6);
        let mut pushed = Vec::new();
        for frame in 0..480 {
            let l = (TAU * 5_000.0 * frame as f32 / 48_000.0).sin() * 0.5;
            let r = (TAU * 6_000.0 * frame as f32 / 48_000.0).sin() * 0.5;
            assert!(pre.needs_capture());
            pre.push_capture(l, 0);
            pre.push_capture(r, 1);
            pushed.push(l);
            pushed.push(r);
            let (out_l, tail_w) = pre.process_preroll(0.25, 0, frame as f32 / 480.0);
            let (out_r, _) = pre.process_preroll(0.25, 1, frame as f32 / 480.0);
            assert!(out_l.is_finite() && out_r.is_finite());
            assert!(tail_w >= 0.0 && tail_w <= 0.121);
        }
        let mut drained = Vec::new();
        while let Some(s) = pre.pop_captured() {
            drained.push(s);
        }
        assert_eq!(drained, pushed);
        // Section 6.2 300ms 衔接段在末尾应完全恢复 A 原始高频且 B 空气余量归零
        let (a_end, air_end) = pre.process_handoff(0.5, 0.5, 0, 1.0);
        assert!(a_end.is_finite());
        assert!(air_end.abs() < 1e-5, "{air_end}");
    }

    #[test]
    /// Section 6.2 拍同步回声在 dry_send=0 的释放尾段持续输出平滑衰减的余韵
    fn outgoing_beat_delay_decays_smoothly_during_release_tail() {
        let mut delay = ProTempoDelay::new(48_000, 2, 120.0, 0.32, true);
        let delay_frames = (48_000.0 * 0.12) as usize;
        for frame in 0..delay_frames {
            let s = (TAU * 880.0 * frame as f32 / 48_000.0).sin() * 0.6;
            let _ = delay.process(s, 0, 0.14);
        }
        let mut tail_energy = 0.0_f32;
        for _ in 0..delay_frames {
            let out = delay.process(0.0, 0, 0.14);
            assert!(out.is_finite());
            tail_energy += out * out;
        }
        assert!(tail_energy > 1e-3, "release tail echo energy too low: {tail_energy}");
    }
}
