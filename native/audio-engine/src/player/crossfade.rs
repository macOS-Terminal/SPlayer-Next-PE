use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::Arc;

use anyhow::{ensure, Result};

use super::preload::PreparedPlayback;
use super::{InnerPlayer, PlayerState};
use crate::decoder::buffer::Shared;
use crate::decoder::transition_source::{MixEnvelope, TransitionPlan};
use crate::dsp::{
    equalizer::Equalizer, tempo::StretchProcessor, transition_mix::AutoMixProDspConfig,
};
use crate::metadata::AudioMetadata;
use parking_lot::Mutex;

/// 在途过渡的种类，决定事件名与调速时的处理方式
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum TransitionKind {
    Crossfade,
    AutoMix,
    Gapless,
}

impl TransitionKind {
    /// 推送事件时使用的模式名
    /// @returns 与渲染端过渡模式一致的稳定字符串
    pub(super) fn label(self) -> &'static str {
        match self {
            Self::Crossfade => "crossfade",
            Self::AutoMix => "automix",
            Self::Gapless => "gapless",
        }
    }
}

/// 在途过渡的第二路 DSP，供用户调整音效时同步两路参数
pub(super) struct TransitionDsp {
    pub id: String,
    pub start_position: f64,
    pub keep_vocal_balance: bool,
    pub initial_speed: f32,
    pub shared: Arc<Shared>,
    pub equalizer: Arc<Mutex<Equalizer>>,
    pub tempo: Arc<Mutex<StretchProcessor>>,
    pub kind: TransitionKind,
}

/// 已分析的自动混音参数，源时间使用秒
pub struct AutoMixSettings {
    pub out_start: f64,
    pub in_start: f64,
    pub duration: f64,
    pub rate: f32,
    pub level_ratio: f32,
    pub envelopes: Vec<MixEnvelope>,
    pub pro_dsp: Option<AutoMixProDspConfig>,
}

/// 已交给输出回调、等待音频边界完成的备用槽位
pub struct ArmedTransition {
    pub ready: PreparedPlayback,
    pub started: Arc<AtomicBool>,
    pub completed: Arc<AtomicBool>,
    pub decision: Arc<AtomicU8>,
    pub fade_seconds: f64,
    pub token: u64,
    pub cancelled: Arc<AtomicBool>,
}

impl InnerPlayer {
    /// 绑定当前曲唯一的有限分离窗口，偏移以当前解码起点为基准
    /// @param path - 临时声部文件
    /// @param start - 源时间起点秒数
    /// @param frames - 有效帧数
    /// @param source - 分析时的音源身份
    /// @returns 音源仍匹配时安装窗口
    pub fn install_stems(&self, path: &str, start: f64, frames: u32, source: &str) -> Result<bool> {
        if self.current_source.as_deref() != Some(source) {
            return Ok(false);
        }
        if let Some(shared) = &self.shared {
            shared.set_stems(Some(crate::decoder::stems::StemWindow::load(
                path,
                start - self.seek_base,
                frames,
            )?));
            return Ok(true);
        }
        Ok(false)
    }
    /// 在同一输出流中安排曲尾接续、交叉过渡或自动混音
    /// @param id - 预载槽位标识
    /// @param source - 本地预载音源
    /// @param remaining_secs - 当前曲目剩余墙钟秒数
    /// @param preference - 交叉过渡偏好
    /// @param gapless - 是否在源音频结束时直接接续
    /// @param next_end_seconds - 下一曲 CUE 结束位置
    /// @param current_end_seconds - 当前曲 CUE 结束位置
    /// @param automix - 已分析的自动混音参数
    /// @returns 已提交的过渡资源，状态不适用时为空
    #[allow(clippy::too_many_arguments)]
    pub fn arm_prepared_transition(
        &mut self,
        id: &str,
        source: &str,
        remaining_secs: f64,
        preference: &str,
        gapless: bool,
        next_end_seconds: Option<f64>,
        current_end_seconds: Option<f64>,
        automix: Option<AutoMixSettings>,
    ) -> Result<Option<ArmedTransition>> {
        if self.state != PlayerState::Playing
            || self.is_finished()
            || self.transitioning.load(Ordering::Acquire)
            || self.preload.id.as_deref() != Some(id)
        {
            return Ok(None);
        }
        if automix.is_some() && ((self.speed() - 1.0).abs() >= 0.0001 || self.pitch() != 0) {
            return Ok(None);
        }
        let Some(output) = &self.output else {
            return Ok(None);
        };
        // 输出格式先取值，后面 take_prepared 需要可变借用，不能再持有 self.output 的引用
        let output_sample_rate = output.sample_rate();
        let output_channels = output.channels();
        let sample_rate = u64::from(output_sample_rate);
        let channels = u64::from(output_channels);
        let rate = sample_rate * channels;
        let Some(playback) = self.playback.as_ref().map(Arc::clone) else {
            return Ok(None);
        };
        if !remaining_secs.is_finite()
            || remaining_secs <= 0.0
            || (!gapless && remaining_secs < 1.0)
        {
            return Ok(None);
        }
        let Some(ready) = self.take_prepared(Some(id), source) else {
            return Ok(None);
        };
        // 预载格式与当前输出流不一致时放弃过渡：混音必须跑在同一采样率上，否则滤波器系数全错
        if u64::from(ready.shared.sample_rate()) != sample_rate {
            return Ok(None);
        }
        ensure!(ready.shared.output_ready(), "下一曲尚未准备好音频样本");
        let next_end = next_end_seconds
            .unwrap_or(ready.metadata.duration_secs)
            .min(ready.metadata.duration_secs);
        let next_remaining = next_end - ready.start_position;
        if !next_remaining.is_finite()
            || next_remaining <= 0.0
            || (!gapless && next_remaining < 2.0)
        {
            return Ok(None);
        }
        // 注意：end_position 会真实截断当前曲读取器，必须在所有 AutoMix 校验通过后才能写入；
        // 旧实现先缩短 A 的 end_position 再校验，校验失败返回时 A 已被提前截断，导致 A 突然消失。
        let mut current_end = current_end_seconds.unwrap_or(self.duration());
        let mut raised_current_end = false;
        let (fade_limit, quiet_threshold, quiet_windows_required, search_secs) = if gapless {
            (0.0_f64, 0.04_f32, 4_u8, 0.0_f64)
        } else {
            match preference {
                "conservative" => (3.0_f64, 0.04_f32, 4_u8, 1.0_f64),
                "eager" => (5.0, 0.06, 3, 3.0),
                _ => (3.6, 0.04, 4, 2.0),
            }
        };
        let mut fade_secs = fade_limit
            .min(remaining_secs)
            .min(next_remaining / f64::from(self.speed()) / 2.0);
        let mut auto_start_sample = None;
        let mut auto_rate = 1.0;
        let mut enhanced_level_ratio = None;
        let mut enhanced_envelopes = None;
        let mut enhanced_pro_dsp = None;
        if let Some(plan) = &automix {
            let enhanced = plan.pro_dsp.is_some_and(|cfg| cfg.enhanced);
            let max_rate = if plan.pro_dsp.is_some() { 1.16 } else { 1.08 };
            let min_rate = if plan.pro_dsp.is_some() { 0.84 } else { 0.92 };
            // iOS 27 Pro 的总过渡跨度上限为 30s，原生校验上限同步放宽到 32s
            let max_duration = if enhanced {
                32.0
            } else if plan.pro_dsp.is_some() {
                28.0
            } else {
                18.0
            };
            let lead_ratio = plan
                .pro_dsp
                .map(|cfg| f64::from(cfg.effect_lead_ratio.clamp(0.0, 0.5)))
                .unwrap_or(0.0);
            let handover_secs = plan.duration * (1.0 - lead_ratio);
            // outgoing 干声在 overlap 结束（endTime）归零，之后只有切歌后的尾韵；
            // 因此当前曲音源只需覆盖到 endTime，不需要为尾段预留 A 曲时长。
            let tail_ratio = plan
                .pro_dsp
                .map(|cfg| f64::from(cfg.outgoing_tail_ratio.clamp(0.0, 0.35)))
                .unwrap_or(0.0);
            let outgoing_secs = plan.duration * (1.0 - tail_ratio);
            // 区间判断已拒绝 NaN 与无穷，起点只参与可能放过 NaN 的比较，需单独校验
            ensure!(
                plan.out_start.is_finite()
                    && plan.in_start.is_finite()
                    && (0.5..=2.0).contains(&plan.level_ratio)
                    && (min_rate..=max_rate).contains(&plan.rate)
                    && (1.0..=max_duration).contains(&plan.duration),
                "无效的 AutoMix 计划"
            );
            ensure!(
                (plan.pro_dsp.is_some() && plan.envelopes.is_empty())
                    || (plan.envelopes.len() == 8
                        && plan
                            .envelopes
                            .iter()
                            .all(|span| span.start >= 0.0 && span.end <= 1.0 && span.end > span.start)),
                "无效的混音声部包络"
            );
            // iOS 27 Pro 专属：模型分析在低配机上偶尔耗时较长，提交时可能已略微越过 out_start。
            // 落后不超过 0.8s 时不放弃整段过渡，而是把包络与前导窗按已越过的秒数平移并缩短剩余跨度，
            // 仍从当前位置平滑起混，避免"上一首听感没了却停在原曲不切歌"。
            let skip_secs = if enhanced {
                (self.position() - plan.out_start).clamp(0.0, 0.8)
            } else {
                0.0
            };
            let effective_duration = (plan.duration - skip_secs).max(1.0);
            if skip_secs > 0.0 {
                let scale = plan.duration / effective_duration;
                let shift = |span: MixEnvelope| {
                    let start = ((f64::from(span.start) * plan.duration - skip_secs)
                        / effective_duration)
                        .clamp(0.0, 1.0) as f32;
                    let end = ((f64::from(span.end) * plan.duration - skip_secs)
                        / effective_duration)
                        .clamp(0.0, 1.0) as f32;
                    MixEnvelope {
                        start: start.min(end - 1e-4),
                        end: end.max(start + 1e-4),
                    }
                };
                enhanced_envelopes = Some(plan.envelopes.as_slice().try_into().ok().map(|envs: [MixEnvelope; 8]| {
                    envs.map(shift)
                }));
                enhanced_pro_dsp = plan.pro_dsp.map(|mut cfg| {
                    cfg.effect_lead_ratio = ((f64::from(cfg.effect_lead_ratio) * plan.duration
                        - skip_secs)
                        / effective_duration)
                        .clamp(0.0, 0.5) as f32;
                    cfg.pre_roll_handoff_ratio =
                        (f64::from(cfg.pre_roll_handoff_ratio) * scale).clamp(0.0, 0.15) as f32;
                    cfg
                });
            }
            let required_end = plan.out_start + outgoing_secs * f64::from(plan.rate);
            // 曲尾静音分析（tailEndMs）可能与 lastAudibleMs 阈值相差数百毫秒；只要曲目本身还有足够
            // 音频覆盖计划重叠段，就抬升本次交接终点而不是放弃计划或让 A 在 endTime 前耗尽。
            if required_end > current_end + 0.001
                && required_end <= self.duration() + 0.05
                && (self.position() + 0.25 <= plan.out_start || skip_secs > 0.0)
            {
                current_end = required_end.min(self.duration());
                raised_current_end = true;
            }
            let too_early = if enhanced {
                self.position() - plan.out_start > 0.8
            } else {
                plan.out_start < self.position() + 0.25
            };
            let past_end = required_end > current_end + 0.001;
            let in_mismatch = (plan.in_start - ready.start_position).abs() > 0.001;
            let next_short = handover_secs + 0.25 > next_remaining;
            if too_early || past_end || in_mismatch || next_short {
                tracing::warn!(
                    enhanced,
                    too_early,
                    past_end,
                    in_mismatch,
                    next_short,
                    out_start = plan.out_start,
                    position = self.position(),
                    required_end,
                    current_end,
                    duration = self.duration(),
                    in_start = plan.in_start,
                    ready_start = ready.start_position,
                    "AutoMix 提交校验未通过，保留原曲完整终点并放弃本次过渡"
                );
                return Ok(None);
            }
            if enhanced {
                // 对称响度匹配：把 A/B 的 RMS 比例固化为下一曲解码增益，过渡期与提交后完全一致，
                // 引擎不再随时间改变 levels，消除提交点 B 曲突然变大声的跳变。
                // 正常情况下该增益已在预载开始解码前写入（playerPreload 传 normalizationGain），
                // 这里兜底设置并强制固定，保证即使旧调用路径也不会退回动态归一化。
                ready
                    .shared
                    .set_normalization_gain(plan.level_ratio.clamp(0.65, 1.55));
                ready.shared.set_normalization_forced(true);
                enhanced_level_ratio = Some(1.0);
            }
            fade_secs = if enhanced { effective_duration } else { plan.duration };
            auto_rate = plan.rate;
            auto_start_sample = if skip_secs > 0.0 {
                Some(0)
            } else {
                Some(
                    (((plan.out_start - self.seek_base) * sample_rate as f64).round() as u64)
                        * channels,
                )
            };
        }
        let remaining_secs =
            remaining_secs.min((current_end - self.position()).max(0.0) / f64::from(self.speed()));
        if remaining_secs <= 0.0 || (!gapless && remaining_secs < 1.0) {
            tracing::warn!(
                remaining_secs,
                current_end,
                position = self.position(),
                "AutoMix 提交前剩余可播时长不足，放弃本次过渡"
            );
            return Ok(None);
        }
        if current_end_seconds.is_some() || raised_current_end {
            if let Some(shared) = &self.shared {
                shared.set_end_position(current_end - self.seek_base);
            }
        }
        if next_end_seconds.is_some() {
            ready.shared.set_end_position(next_remaining);
        }
        let fade_samples = ((fade_secs * sample_rate as f64).round() as u64) * channels;
        let latest_sample =
            (((remaining_secs - fade_secs).max(0.0) * sample_rate as f64) as u64) * channels;
        let earliest_sample = latest_sample
            .saturating_sub(((search_secs * rate as f64) as u64) / channels * channels);
        ready.shared.set_preloading(false);
        self.transitioning.store(true, Ordering::Release);
        let signals = playback.queue_transition(
            Arc::clone(&ready.shared),
            TransitionPlan {
                earliest_sample,
                latest_sample,
                fade_samples,
                quiet_threshold,
                quiet_windows_required,
                auto_start_sample,
                level_ratio: enhanced_level_ratio.or_else(|| automix.as_ref().map(|plan| plan.level_ratio)),
                envelopes: enhanced_envelopes.flatten().or_else(|| {
                    automix.as_ref().and_then(|plan| {
                        if plan.envelopes.len() == 8 {
                            plan.envelopes.as_slice().try_into().ok()
                        } else {
                            None
                        }
                    })
                }),
                pro_dsp: enhanced_pro_dsp.or_else(|| automix.as_ref().and_then(|plan| plan.pro_dsp)),
                output_sample_rate,
                gapless,
            },
        );
        let signals = match signals {
            Ok(signals) => signals,
            Err(error) => {
                self.transitioning.store(false, Ordering::Release);
                return Err(error);
            }
        };
        if let Some(plan) = &automix {
            // 变速器需要足够的预热时间，太晚插入会吞掉旧曲尾部的一小段，最快也要 0.8 秒
            let lead_secs = (plan.out_start - self.position() - 0.25).clamp(0.8, 2.4) as f32;
            self.tempo
                .lock()
                .set_automix_ramp(1.0, auto_rate, lead_secs, false);
        } else {
            self.tempo.lock().set_automix_rate(auto_rate);
        }
        self.transition_dsp = Some(TransitionDsp {
            id: id.to_owned(),
            start_position: ready.start_position,
            keep_vocal_balance: ready.keep_vocal_balance,
            initial_speed: ready.config.speed,
            shared: Arc::clone(&ready.shared),
            equalizer: Arc::clone(&ready.equalizer),
            tempo: Arc::clone(&ready.tempo),
            kind: if automix.is_some() {
                TransitionKind::AutoMix
            } else if gapless {
                TransitionKind::Gapless
            } else {
                TransitionKind::Crossfade
            },
        });
        Ok(Some(ArmedTransition {
            ready,
            started: signals.started,
            completed: signals.completed,
            decision: signals.decision,
            fade_seconds: fade_secs,
            token: self.load_token.load(Ordering::Acquire),
            cancelled: signals.cancelled,
        }))
    }

    /// 用户改变速度或音调时撤回自动混音，交叉过渡维持原有行为
    pub(super) fn cancel_automix(&self) {
        self.tempo.lock().set_automix_rate(1.0);
        if let Some(dsp) = &self.transition_dsp {
            dsp.tempo.lock().set_automix_rate(1.0);
            if dsp.kind == TransitionKind::AutoMix {
                if let Some(playback) = &self.playback {
                    playback.cancel_transition();
                }
            }
        }
    }

    /// 实时回调撤回混音后恢复当前曲的普通播放状态
    pub fn finish_cancelled_transition(&mut self) {
        self.cancel_automix();
        self.transitioning.store(false, Ordering::Release);
        self.transition_dsp = None;
        if let Some(playback) = &self.playback {
            playback.drain_retired();
        }
    }

    /// 输出回调完成交接后，切换播放器的曲目状态和解码资源
    pub fn commit_prepared_transition(
        &mut self,
        mut transition: ArmedTransition,
    ) -> Option<AudioMetadata> {
        if transition.token != self.load_token.load(Ordering::Acquire)
            || !transition.completed.load(Ordering::Acquire)
        {
            return None;
        }
        self.stop_position_timer();
        if let Some(handle) = self.pending_load_handle.take() {
            handle.cancel();
        }
        if let Some(shared) = self.shared.replace(Arc::clone(&transition.ready.shared)) {
            shared.stop();
        }
        self.decoder_thread = transition.ready.decoder.take();
        self.pending_load_handle = transition.ready.cancel.take();
        self.replace_dsp(
            Arc::clone(&transition.ready.equalizer),
            Arc::clone(&transition.ready.tempo),
        );
        self.seek_base = transition.ready.start_position;
        self.current_source = Some(transition.ready.source.clone());
        self.audio_duration = transition.ready.metadata.duration_secs;
        self.original_sample_rate = transition.ready.metadata.original_sample_rate;
        self.original_bits = transition.ready.metadata.bits_per_sample;
        self.cover_raw = transition.ready.metadata.cover_raw.take();
        self.playback.as_ref()?.drain_retired();
        self.transitioning.store(false, Ordering::Release);
        self.transition_dsp = None;
        self.load_token.fetch_add(1, Ordering::AcqRel);
        self.start_position_timer();
        self.start_fft_timer();
        Some(transition.ready.metadata.clone())
    }
}
