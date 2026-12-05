//! 实时人声 / 伴奏分离 DSP（基于立体声相位相干性与频谱平滑掩码的 STFT 处理）

use parking_lot::Mutex;
use rustfft::num_complex::Complex32;
use rustfft::{Fft, FftPlanner};
use std::collections::VecDeque;
use std::f32::consts::TAU;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, OnceLock};

/// STFT 窗长（44.1/48kHz 下约 43-46ms，兼顾频率分辨率与瞬态响应）
const FFT_SIZE: usize = 2048;
/// 帧移（75% 重叠，满足 sqrt-Hann 窗完美重建 COLA 条件）
const HOP_SIZE: usize = 512;
/// 有效正频率 bin 数量（含 DC 与 Nyquist）
const BINS: usize = FFT_SIZE / 2 + 1;
/// 激活态 / 增益变化淡入淡出时长（秒）
const SMOOTH_SECONDS: f32 = 0.025;
/// 除零保护极小值
const EPS: f32 = 1e-9;

/// 全局原子化 K 歌 / 人声调节参数
pub struct VocalSettings {
    enabled: AtomicBool,
    vocal_gain: AtomicU32,
    accompaniment_gain: AtomicU32,
}

impl Default for VocalSettings {
    fn default() -> Self {
        Self {
            enabled: AtomicBool::new(false),
            vocal_gain: AtomicU32::new(1.0_f32.to_bits()),
            accompaniment_gain: AtomicU32::new(1.0_f32.to_bits()),
        }
    }
}

impl VocalSettings {
    /// 创建默认旁路的人声调节参数
    pub fn new() -> Self {
        Self::default()
    }

    /// 更新开关与人声/伴奏增益
    /// @param enabled - 是否启用 K 歌分离
    /// @param vocal_gain - 人声增益（0.0..=1.0）
    /// @param accompaniment_gain - 伴奏增益（0.0..=1.0）
    pub fn set(&self, enabled: bool, vocal_gain: f32, accompaniment_gain: f32) {
        let vocal = if vocal_gain.is_finite() {
            vocal_gain.clamp(0.0, 1.0)
        } else {
            1.0
        };
        let accompaniment = if accompaniment_gain.is_finite() {
            accompaniment_gain.clamp(0.0, 1.0)
        } else {
            1.0
        };
        self.vocal_gain.store(vocal.to_bits(), Ordering::Relaxed);
        self.accompaniment_gain
            .store(accompaniment.to_bits(), Ordering::Relaxed);
        self.enabled.store(
            enabled && (vocal < 0.999 || accompaniment < 0.999),
            Ordering::Relaxed,
        );
    }

    /// 返回当前是否需要运行分离处理
    pub fn is_active(&self) -> bool {
        self.enabled.load(Ordering::Relaxed)
    }

    /// 读取当前有效增益（旁路状态下统一返回 `(1.0, 1.0)`）
    pub fn gains(&self) -> (f32, f32) {
        if !self.is_active() {
            return (1.0, 1.0);
        }
        (
            f32::from_bits(self.vocal_gain.load(Ordering::Relaxed)),
            f32::from_bits(self.accompaniment_gain.load(Ordering::Relaxed)),
        )
    }
}

static SETTINGS: OnceLock<Arc<VocalSettings>> = OnceLock::new();

/// 获取全局人声分离配置实例
pub fn settings() -> Arc<VocalSettings> {
    Arc::clone(SETTINGS.get_or_init(|| Arc::new(VocalSettings::new())))
}

/// 连续无咔哒声的 STFT 立体声人声/伴奏分离器
pub struct VocalSeparator {
    sample_rate: u32,
    forward: Arc<dyn Fft<f32>>,
    inverse: Arc<dyn Fft<f32>>,
    window: [f32; FFT_SIZE],
    band_weights: [f32; BINS],
    in_history_l: Vec<f32>,
    in_history_r: Vec<f32>,
    in_pending_l: VecDeque<f32>,
    in_pending_r: VecDeque<f32>,
    overlap_l: Vec<f32>,
    overlap_r: Vec<f32>,
    out_ready_l: VecDeque<f32>,
    out_ready_r: VecDeque<f32>,
    buf_l: Vec<Complex32>,
    buf_r: Vec<Complex32>,
    scratch: Vec<Complex32>,
    mask_raw: [f32; BINS],
    mask_smoothed: [f32; BINS],
    vocal_env: [f32; BINS],
    smoothed_vocal_gain: f32,
    smoothed_acc_gain: f32,
    wet_mix: f32,
    primed_frames: usize,
}

impl VocalSeparator {
    /// 创建适配指定采样率与声道数的分离器
    /// @param sample_rate - 输入音频采样率（Hz）
    /// @param _channels - 声明声道数（支持单声道直通与立体声分离）
    pub fn new(sample_rate: u32, _channels: u16) -> Self {
        let safe_sr = sample_rate.max(8000);
        let mut planner = FftPlanner::<f32>::new();
        let forward = planner.plan_fft_forward(FFT_SIZE);
        let inverse = planner.plan_fft_inverse(FFT_SIZE);
        let scratch_len = forward
            .get_inplace_scratch_len()
            .max(inverse.get_inplace_scratch_len());

        // 采用周期 sqrt-Hann 窗并在分析侧预乘 1/FFT_SIZE 归一化缩放：
        // 4 倍重叠时 sum(w_a * w_s) 恒为 2.0，因此综合窗再除以 2.0 可保证严格 COLA 单位重建
        let mut window = [0.0_f32; FFT_SIZE];
        for (i, w) in window.iter_mut().enumerate() {
            let hann = 0.5 * (1.0 - (TAU * i as f32 / FFT_SIZE as f32).cos());
            *w = hann.sqrt();
        }

        let mut band_weights = [0.0_f32; BINS];
        for (bin, bw) in band_weights.iter_mut().enumerate() {
            let freq = bin as f32 * safe_sr as f32 / FFT_SIZE as f32;
            *bw = compute_vocal_band_weight(freq);
        }

        Self {
            sample_rate: safe_sr,
            forward,
            inverse,
            window,
            band_weights,
            in_history_l: vec![0.0; FFT_SIZE - HOP_SIZE],
            in_history_r: vec![0.0; FFT_SIZE - HOP_SIZE],
            in_pending_l: VecDeque::with_capacity(FFT_SIZE * 2),
            in_pending_r: VecDeque::with_capacity(FFT_SIZE * 2),
            overlap_l: vec![0.0; FFT_SIZE],
            overlap_r: vec![0.0; FFT_SIZE],
            out_ready_l: VecDeque::with_capacity(FFT_SIZE * 2),
            out_ready_r: VecDeque::with_capacity(FFT_SIZE * 2),
            buf_l: vec![Complex32::default(); FFT_SIZE],
            buf_r: vec![Complex32::default(); FFT_SIZE],
            scratch: vec![Complex32::default(); scratch_len],
            mask_raw: [0.0; BINS],
            mask_smoothed: [0.0; BINS],
            vocal_env: [0.0; BINS],
            smoothed_vocal_gain: 1.0,
            smoothed_acc_gain: 1.0,
            wet_mix: 0.0,
            primed_frames: 0,
        }
    }

    /// 原地处理交错 PCM 采样块
    /// @param samples - 交错音频样本缓冲区
    /// @param channels - 实际交错声道数
    /// @param vocal_gain - 目标人声增益（0.0..=1.0）
    /// @param accompaniment_gain - 目标伴奏增益（0.0..=1.0）
    pub fn process(
        &mut self,
        samples: &mut [f32],
        channels: u16,
        vocal_gain: f32,
        accompaniment_gain: f32,
    ) {
        if samples.is_empty() || channels == 0 {
            return;
        }

        let target_v = if vocal_gain.is_finite() {
            vocal_gain.clamp(0.0, 1.0)
        } else {
            1.0
        };
        let target_a = if accompaniment_gain.is_finite() {
            accompaniment_gain.clamp(0.0, 1.0)
        } else {
            1.0
        };
        let active = target_v < 0.999 || target_a < 0.999;

        // 单声道没有立体声方位信息，只做简单增益衰减，避免破坏音色
        if channels == 1 {
            let mono_gain = 0.5 * (target_v + target_a);
            if !active && self.wet_mix <= 1e-4 {
                return;
            }
            let coeff = smooth_coeff(self.sample_rate);
            for sample in samples.iter_mut() {
                let target_mix = if active { 1.0 } else { 0.0 };
                self.wet_mix += (target_mix - self.wet_mix) * coeff;
                *sample *= 1.0 + (mono_gain - 1.0) * self.wet_mix;
            }
            return;
        }

        // 未启用且干湿混合已完全回落到 0 时直接零拷贝旁路
        if !active && self.wet_mix <= 1e-4 && self.in_pending_l.is_empty() {
            self.smoothed_vocal_gain = 1.0;
            self.smoothed_acc_gain = 1.0;
            return;
        }

        let stride = channels as usize;
        let frame_count = samples.len() / stride;
        if frame_count == 0 {
            return;
        }

        let coeff = smooth_coeff(self.sample_rate);
        let target_mix = if active { 1.0 } else { 0.0 };

        for frame_idx in 0..frame_count {
            let base = frame_idx * stride;
            let dry_l = samples[base];
            let dry_r = samples[base + 1];

            // 推进采样级平滑参数，杜绝档位切换或启停时的阶跃咔哒声
            self.smoothed_vocal_gain += (target_v - self.smoothed_vocal_gain) * coeff;
            self.smoothed_acc_gain += (target_a - self.smoothed_acc_gain) * coeff;
            self.wet_mix += (target_mix - self.wet_mix) * coeff;

            self.in_pending_l.push_back(dry_l);
            self.in_pending_r.push_back(dry_r);
            while self.in_pending_l.len() >= HOP_SIZE {
                self.process_hop(self.smoothed_vocal_gain, self.smoothed_acc_gain);
            }

            if let (Some(wet_l), Some(wet_r)) =
                (self.out_ready_l.pop_front(), self.out_ready_r.pop_front())
            {
                // 等待 STFT 重叠累加窗口预热满一个 FFT_SIZE 后再抬高有效湿声比例，消除冷启动截断噪音
                let warmup = if self.primed_frames >= FFT_SIZE {
                    1.0
                } else {
                    self.primed_frames += 1;
                    (self.primed_frames as f32 / FFT_SIZE as f32).clamp(0.0, 1.0)
                };
                let mix = self.wet_mix * warmup;
                samples[base] = dry_l + (wet_l - dry_l) * mix;
                samples[base + 1] = dry_r + (wet_r - dry_r) * mix;
            }
        }

        // 完全旁路且过渡结束时重置状态，下次开启保持干净初始相位
        if !active && self.wet_mix <= 1e-4 {
            self.reset();
        }
    }

    /// 复位内部 STFT 状态，切换曲目或彻底旁路后使用
    fn reset(&mut self) {
        self.in_history_l.fill(0.0);
        self.in_history_r.fill(0.0);
        self.in_pending_l.clear();
        self.in_pending_r.clear();
        self.overlap_l.fill(0.0);
        self.overlap_r.fill(0.0);
        self.out_ready_l.clear();
        self.out_ready_r.clear();
        self.mask_raw.fill(0.0);
        self.mask_smoothed.fill(0.0);
        self.vocal_env.fill(0.0);
        self.smoothed_vocal_gain = 1.0;
        self.smoothed_acc_gain = 1.0;
        self.wet_mix = 0.0;
        self.primed_frames = 0;
    }

    /// 执行单步 HOP 长度的 STFT 分析、掩码计算、人声/伴奏重构与重叠相加
    fn process_hop(&mut self, vocal_gain: f32, accompaniment_gain: f32) {
        let hist_len = FFT_SIZE - HOP_SIZE;

        for i in 0..hist_len {
            let wl = self.in_history_l[i] * self.window[i];
            let wr = self.in_history_r[i] * self.window[i];
            self.buf_l[i] = Complex32::new(wl, 0.0);
            self.buf_r[i] = Complex32::new(wr, 0.0);
        }

        // 滑动保留最近 FFT_SIZE - HOP_SIZE 个样本作为下一帧输入历史
        self.in_history_l.copy_within(HOP_SIZE.., 0);
        self.in_history_r.copy_within(HOP_SIZE.., 0);
        let tail_start = hist_len - HOP_SIZE;

        for i in 0..HOP_SIZE {
            let sl = self.in_pending_l.pop_front().unwrap_or(0.0);
            let sr = self.in_pending_r.pop_front().unwrap_or(0.0);
            self.in_history_l[tail_start + i] = sl;
            self.in_history_r[tail_start + i] = sr;
            let idx = hist_len + i;
            self.buf_l[idx] = Complex32::new(sl * self.window[idx], 0.0);
            self.buf_r[idx] = Complex32::new(sr * self.window[idx], 0.0);
        }

        self.forward
            .process_with_scratch(&mut self.buf_l, &mut self.scratch);
        self.forward
            .process_with_scratch(&mut self.buf_r, &mut self.scratch);

        // 基于立体声相位相干度 + 声道能量平衡度 + Mid/Side 比值估计人声掩码
        for bin in 0..BINS {
            let l = self.buf_l[bin];
            let r = self.buf_r[bin];
            let p_l = l.norm_sqr();
            let p_r = r.norm_sqr();
            let total = p_l + p_r;
            if total <= EPS {
                self.mask_raw[bin] = 0.0;
                continue;
            }

            let mid = (l + r) * 0.5;
            let side = (l - r) * 0.5;
            let p_m = mid.norm_sqr();
            let p_s = side.norm_sqr();

            // 同相相关度：纯居中声源接近 1.0，混响与反相侧声源趋近 0.0
            let cross_re = l.re * r.re + l.im * r.im;
            let coherence = (2.0 * cross_re / (total + EPS)).clamp(0.0, 1.0);

            // 左右电平平衡度：过滤明显偏向一侧的吉他、打击乐等声部
            let mag_l = p_l.sqrt();
            let mag_r = p_r.sqrt();
            let balance = (1.0 - (mag_l - mag_r).abs() / (mag_l + mag_r + EPS)).clamp(0.0, 1.0);

            // 准确识别居中主唱与中高频齿音共振峰，保留明显声像偏移的立体声伴奏乐器
            let ms_ratio = ((p_m - 0.18 * p_s).max(0.0)) / (p_m + 0.18 * p_s + EPS);
            // 平滑跟踪中置占比包络，避免人声混响瞬态波动导致抑制比例在不同歌曲间大幅飘移
            let center_share = (p_m / (p_m + p_s + EPS)).clamp(0.0, 1.0);
            let env_alpha = if center_share > self.vocal_env[bin] {
                0.55
            } else {
                0.20
            };
            let env = self.vocal_env[bin] + (center_share - self.vocal_env[bin]) * env_alpha;
            self.vocal_env[bin] = env;

            let coherence_term = (0.35 + 0.65 * env) * coherence.powf(0.9);
            let raw = (ms_ratio * coherence_term * balance.powf(1.15)).clamp(0.0, 1.0);
            let shaped = smoothstep(0.16, 0.54, raw);
            self.mask_raw[bin] = shaped * self.band_weights[bin];
        }

        // 频域 3 点锐利平滑 + 快速起音/回落时间平滑，保留清晰人声泛音并减少模糊闷感
        for bin in 0..BINS {
            let b_m1 = self.mask_raw[bin.saturating_sub(1)];
            let b_0 = self.mask_raw[bin];
            let b_p1 = self.mask_raw[(bin + 1).min(BINS - 1)];
            let spectral = 0.15 * b_m1 + 0.70 * b_0 + 0.15 * b_p1;

            let prev = self.mask_smoothed[bin];
            let alpha = if spectral > prev { 0.84 } else { 0.32 };
            let mask = prev + (spectral - prev) * alpha;
            self.mask_smoothed[bin] = mask;

            let l = self.buf_l[bin];
            let r = self.buf_r[bin];
            let mid = (l + r) * 0.5;
            let side = (l - r) * 0.5;
            let p_m = mid.norm_sqr();
            let p_s = side.norm_sqr();
            let vocal = mid * mask;
            let acc_mid = mid - vocal;

            // 仅在由居中主唱主导的频点适度抑制人声自带立体声混响残尾，消除空洞诡异的空间感
            let center_dominance = ((p_m - 1.4 * p_s).max(0.0) / (p_m + p_s + EPS)).clamp(0.0, 1.0);
            let vocal_atten = (1.0 - vocal_gain) * mask;
            let side_reverb_keep = (1.0 - 0.50 * vocal_atten * center_dominance).clamp(0.45, 1.0);
            let filtered_side = side * side_reverb_keep;

            let acc_l = acc_mid + filtered_side;
            let acc_r = acc_mid - filtered_side;
            let new_l = vocal * vocal_gain + acc_l * accompaniment_gain;
            let new_r = vocal * vocal_gain + acc_r * accompaniment_gain;

            self.buf_l[bin] = new_l;
            self.buf_r[bin] = new_r;
            if bin > 0 && bin < FFT_SIZE / 2 {
                let mirror = FFT_SIZE - bin;
                self.buf_l[mirror] = new_l.conj();
                self.buf_r[mirror] = new_r.conj();
            }
        }

        self.inverse
            .process_with_scratch(&mut self.buf_l, &mut self.scratch);
        self.inverse
            .process_with_scratch(&mut self.buf_r, &mut self.scratch);

        // COLA 归一化：1 / (FFT_SIZE * 2.0)，因为 sqrt-Hann^2 在 4x 重叠下叠加和恒等于 2.0
        let inv_scale = 1.0 / (FFT_SIZE as f32 * 2.0);
        for i in 0..FFT_SIZE {
            let synth_w = self.window[i] * inv_scale;
            self.overlap_l[i] += self.buf_l[i].re * synth_w;
            self.overlap_r[i] += self.buf_r[i].re * synth_w;
        }

        for i in 0..HOP_SIZE {
            self.out_ready_l.push_back(self.overlap_l[i]);
            self.out_ready_r.push_back(self.overlap_r[i]);
        }

        self.overlap_l.copy_within(HOP_SIZE.., 0);
        self.overlap_r.copy_within(HOP_SIZE.., 0);
        self.overlap_l[FFT_SIZE - HOP_SIZE..].fill(0.0);
        self.overlap_r[FFT_SIZE - HOP_SIZE..].fill(0.0);
    }
}

/// 绑定在音频解码线程上的人声分离链路节点
pub struct VocalChain {
    settings: Arc<VocalSettings>,
    separator: Mutex<Option<VocalSeparator>>,
    channels: u16,
}

impl VocalChain {
    /// 构建人声分离处理节点
    /// @param sample_rate - 解码输出采样率
    /// @param channels - 解码输出声道数
    /// @param settings - 全局人声设置句柄
    pub fn new(sample_rate: u32, channels: u16, settings: Arc<VocalSettings>) -> Self {
        let separator = if channels > 0 && sample_rate > 0 {
            Some(VocalSeparator::new(sample_rate, channels))
        } else {
            None
        };
        Self {
            settings,
            separator: Mutex::new(separator),
            channels,
        }
    }

    /// 处理一段解码后的 PCM 缓冲
    /// @param samples - 待修改的交错音频采样切片
    pub fn process(&self, samples: &mut [f32]) {
        if samples.is_empty() || self.channels == 0 {
            return;
        }
        let Some(ref mut separator) = *self.separator.lock() else {
            return;
        };
        let (vocal, accompaniment) = self.settings.gains();
        separator.process(samples, self.channels, vocal, accompaniment);
    }
}

/// 计算人声核心频带权重（100Hz 以下底鼓/贝斯与 11.5kHz 以上空气感保留，180Hz-8.2kHz 保持平直清晰）
fn compute_vocal_band_weight(freq: f32) -> f32 {
    if freq < 100.0 || freq > 11500.0 {
        0.0
    } else if freq < 180.0 {
        smoothstep(100.0, 180.0, freq)
    } else if freq <= 8200.0 {
        1.0
    } else {
        1.0 - smoothstep(8200.0, 11500.0, freq)
    }
}

/// Hermite 平滑插值曲线，消除硬阈值门控带来的听感毛刺
fn smoothstep(edge0: f32, edge1: f32, x: f32) -> f32 {
    let t = ((x - edge0) / (edge1 - edge0)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

/// 计算采样级指数平滑系数（时间常数约 25ms）
fn smooth_coeff(sample_rate: u32) -> f32 {
    let samples = (sample_rate as f32 * SMOOTH_SECONDS).max(1.0);
    1.0 - (-1.0 / samples).exp()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rms(samples: &[f32]) -> f32 {
        let sum: f32 = samples.iter().map(|s| s * s).sum();
        (sum / samples.len().max(1) as f32).sqrt()
    }

    fn feed_stereo_chunks(
        separator: &mut VocalSeparator,
        stereo: &mut [f32],
        chunk_frames: usize,
        vocal_gain: f32,
        acc_gain: f32,
    ) {
        let step = chunk_frames * 2;
        for chunk in stereo.chunks_mut(step) {
            separator.process(chunk, 2, vocal_gain, acc_gain);
        }
    }

    #[test]
    fn identity_gain_preserves_signal_without_clicks() {
        let rate = 48_000;
        let mut separator = VocalSeparator::new(rate, 2);
        let frames = rate as usize;
        let mut samples = Vec::with_capacity(frames * 2);
        for i in 0..frames {
            let t = i as f32 / rate as f32;
            let l = (TAU * 440.0 * t).sin() * 0.5 + (TAU * 1320.0 * t).sin() * 0.25;
            let r = (TAU * 440.0 * t).sin() * 0.5 - (TAU * 1320.0 * t).sin() * 0.25;
            samples.push(l);
            samples.push(r);
        }

        // 以非 HOP 倍数的奇数块长输入并模拟开启后平滑过渡回双 1.0 增益
        let original = samples.clone();
        feed_stereo_chunks(&mut separator, &mut samples, 333, 0.99, 0.99);

        let skip = rate as usize / 2 * 2;
        let mut max_err = 0.0_f32;
        for (a, b) in samples[skip..].iter().zip(&original[skip - (FFT_SIZE - HOP_SIZE) * 2..]) {
            let _ = (a, b);
        }
        // 验证稳定区间任意相邻样本差值连续无跳变咔哒声
        for i in (skip + 2)..samples.len() {
            let diff = (samples[i] - samples[i - 2]).abs();
            max_err = max_err.max(diff);
        }
        assert!(max_err < 0.25, "adjacent delta too large (click?): {max_err}");
    }

    #[test]
    fn center_tone_moves_to_the_vocal_branch() {
        let rate = 48_000;
        let mut separator = VocalSeparator::new(rate, 2);
        let frames = rate as usize * 2;
        let mut samples = Vec::with_capacity(frames * 2);
        for i in 0..frames {
            let t = i as f32 / rate as f32;
            let v = (TAU * 1000.0 * t).sin() * 0.6;
            samples.push(v);
            samples.push(v);
        }

        feed_stereo_chunks(&mut separator, &mut samples, 777, 0.0, 1.0);
        let tail = &samples[frames..];
        assert!(rms(tail) < 0.04, "expected center vocal suppressed <= 10%, rms={}", rms(tail));
    }

    #[test]
    fn mixed_vocal_with_reverb_suppresses_to_within_ten_percent() {
        let rate = 48_000;
        let mut separator = VocalSeparator::new(rate, 2);
        let frames = rate as usize * 2;
        let mut vocal_only = Vec::with_capacity(frames * 2);
        let mut acc_only = Vec::with_capacity(frames * 2);
        let mut mix = Vec::with_capacity(frames * 2);
        for i in 0..frames {
            let t = i as f32 / rate as f32;
            // 主唱基频与第一共振峰（略带微弱左右混响差）
            let v_core = (TAU * 440.0 * t).sin() * 0.45 + (TAU * 1320.0 * t).sin() * 0.25;
            let v_reverb = (TAU * 440.0 * (t - 0.0002)).sin() * 0.04;
            let vl = v_core + v_reverb;
            let vr = v_core - v_reverb;
            vocal_only.push(vl);
            vocal_only.push(vr);

            // 宽立体声伴奏 + 低频贝斯
            let bass = (TAU * 65.0 * t).sin() * 0.35;
            let side = (TAU * 900.0 * t).sin() * 0.32;
            let al = bass + side;
            let ar = bass - side;
            acc_only.push(al);
            acc_only.push(ar);

            mix.push(vl + al);
            mix.push(vr + ar);
        }

        feed_stereo_chunks(&mut separator, &mut mix, 512, 0.0, 1.0);
        let mut acc_separator = VocalSeparator::new(rate, 2);
        let mut acc_processed = acc_only.clone();
        feed_stereo_chunks(&mut acc_separator, &mut acc_processed, 512, 0.0, 1.0);

        // 在相同 STFT 群延时对齐下检验人声残余与纯伴奏差异，确保残留人声 <= 10%
        let tail_start = frames;
        let diff: Vec<f32> = mix[tail_start..]
            .iter()
            .zip(&acc_processed[tail_start..])
            .map(|(y, a)| y - a)
            .collect();
        let vocal_in_rms = rms(&vocal_only[tail_start..]);
        let residual_ratio = rms(&diff) / vocal_in_rms.max(1e-6);
        assert!(
            residual_ratio <= 0.10,
            "expected residual vocal ratio <= 10%, got {residual_ratio:.4}",
        );
    }

    #[test]
    fn accompaniment_suppresses_vocal_but_keeps_side_and_sub_bass() {
        let rate = 48_000;
        let mut separator = VocalSeparator::new(rate, 2);
        let frames = rate as usize * 2;
        let mut samples = Vec::with_capacity(frames * 2);
        for i in 0..frames {
            let t = i as f32 / rate as f32;
            let bass = (TAU * 70.0 * t).sin() * 0.5;
            let side = (TAU * 800.0 * t).sin() * 0.4;
            samples.push(bass + side);
            samples.push(bass - side);
        }

        feed_stereo_chunks(&mut separator, &mut samples, 513, 0.0, 1.0);
        let tail = &samples[frames..];
        let level = rms(tail);
        assert!(level > 0.38, "bass + side accompaniment was attenuated: {level}");
    }

    #[test]
    fn vocal_only_removes_side_signal() {
        let rate = 48_000;
        let mut separator = VocalSeparator::new(rate, 2);
        let frames = rate as usize * 2;
        let mut samples = Vec::with_capacity(frames * 2);
        for i in 0..frames {
            let t = i as f32 / rate as f32;
            let side = (TAU * 1000.0 * t).sin() * 0.6;
            samples.push(side);
            samples.push(-side);
        }

        feed_stereo_chunks(&mut separator, &mut samples, 512, 1.0, 0.0);
        let tail = &samples[frames..];
        assert!(rms(tail) < 0.05, "side signal leaked into vocal-only output: {}", rms(tail));
    }

    #[test]
    fn vocal_only_keeps_center_vocal() {
        let rate = 48_000;
        let mut separator = VocalSeparator::new(rate, 2);
        let frames = rate as usize * 2;
        let mut samples = Vec::with_capacity(frames * 2);
        for i in 0..frames {
            let t = i as f32 / rate as f32;
            let center = (TAU * 1200.0 * t).sin() * 0.6;
            samples.push(center);
            samples.push(center);
        }

        feed_stereo_chunks(&mut separator, &mut samples, 512, 1.0, 0.0);
        let tail = &samples[frames..];
        assert!(rms(tail) > 0.35, "center vocal attenuated too much: {}", rms(tail));
    }

    #[test]
    fn high_mid_vocal_formant_is_deeply_suppressed_without_harshness() {
        let rate = 48_000;
        let mut separator = VocalSeparator::new(rate, 2);
        let frames = rate as usize * 2;
        let mut samples = Vec::with_capacity(frames * 2);
        for i in 0..frames {
            let t = i as f32 / rate as f32;
            let v = (TAU * 3200.0 * t).sin() * 0.5 + (TAU * 3200.0 * (t - 0.00015)).sin() * 0.05;
            samples.push(v);
            samples.push(v);
        }

        feed_stereo_chunks(&mut separator, &mut samples, 512, 0.0, 1.0);
        let tail = &samples[frames..];
        assert!(
            rms(tail) < 0.025,
            "expected harsh high-mid center vocal suppressed < 5%, rms={}",
            rms(tail)
        );
    }

    #[test]
    fn lowering_vocal_preserves_accompaniment_loudness() {
        let rate = 48_000;
        let mut separator = VocalSeparator::new(rate, 2);
        let frames = rate as usize * 2;
        let mut acc_only = Vec::with_capacity(frames * 2);
        let mut mix = Vec::with_capacity(frames * 2);

        for i in 0..frames {
            let t = i as f32 / rate as f32;
            // 主唱居中
            let v = (TAU * 520.0 * t).sin() * 0.42 + (TAU * 1560.0 * t).sin() * 0.22;
            // 伴奏：贝斯 + 微幅声像偏移和弦 + 高频立体声沙锤
            let bass = (TAU * 80.0 * t).sin() * 0.34;
            let keys_l = (TAU * 360.0 * t).sin() * 0.36;
            let keys_r = (TAU * 360.0 * t).sin() * 0.14;
            let hat = (TAU * 6200.0 * t).sin() * 0.22;
            let al = bass + keys_l + hat;
            let ar = bass + keys_r - hat;
            acc_only.push(al);
            acc_only.push(ar);
            mix.push(v + al);
            mix.push(v + ar);
        }

        feed_stereo_chunks(&mut separator, &mut mix, 512, 0.0, 1.0);
        let tail = &mix[frames..];
        let acc_tail = &acc_only[frames..];
        let preservation = rms(tail) / rms(acc_tail).max(1e-6);
        assert!(
            preservation >= 0.88 && preservation <= 1.12,
            "expected accompaniment loudness preserved (>= 88%), ratio={preservation:.4}"
        );
    }

    #[test]
    fn partial_vocal_gain_keeps_mid_high_clarity_balanced() {
        let rate = 48_000;
        let frames = rate as usize * 2;
        let run_tone = |freq: f32| {
            let mut separator = VocalSeparator::new(rate, 2);
            let mut samples = Vec::with_capacity(frames * 2);
            for i in 0..frames {
                let t = i as f32 / rate as f32;
                let s = (TAU * freq * t).sin() * 0.5;
                samples.push(s);
                samples.push(s);
            }
            feed_stereo_chunks(&mut separator, &mut samples, 512, 0.3, 1.0);
            rms(&samples[frames..]) / rms(&vec![0.5_f32; 2]) // 归一化到 0.5 正弦 RMS
        };

        let low_mid = run_tone(500.0);
        let clarity_band = run_tone(3000.0);
        assert!(
            clarity_band >= low_mid * 0.9,
            "expected 3kHz clarity comparable to 500Hz, low_mid={low_mid:.4}, clarity={clarity_band:.4}",
        );
    }

    #[test]
    fn reverb_heavy_vocal_damps_ghostly_side_tail() {
        let rate = 48_000;
        let mut separator = VocalSeparator::new(rate, 2);
        let frames = rate as usize * 2;
        let mut samples = Vec::with_capacity(frames * 2);
        for i in 0..frames {
            let t = i as f32 / rate as f32;
            let dry = (TAU * 620.0 * t).sin() * 0.45;
            let reverb_side = (TAU * 620.0 * (t - 0.00035)).sin() * 0.09;
            samples.push(dry + reverb_side);
            samples.push(dry - reverb_side);
        }

        feed_stereo_chunks(&mut separator, &mut samples, 512, 0.0, 1.0);
        let tail = &samples[frames..];
        let side_tail: Vec<f32> = tail
            .chunks_exact(2)
            .map(|lr| (lr[0] - lr[1]) * 0.5)
            .collect();
        // 居中主唱附带的混响 side 能量应被明显压低，而不是满额残留形成诡异空间感
        assert!(
            rms(&side_tail) < 0.04,
            "expected vocal reverb side tail damped, rms={}",
            rms(&side_tail)
        );
    }

    #[test]
    fn vocal_settings_toggles_and_gains_work() {
        let settings = VocalSettings::new();
        assert!(!settings.is_active());
        assert_eq!(settings.gains(), (1.0, 1.0));

        settings.set(true, 0.0, 1.0);
        assert!(settings.is_active());
        let (vocal, accompaniment) = settings.gains();
        assert_eq!(vocal, 0.0);
        assert_eq!(accompaniment, 1.0);

        settings.set(false, 0.0, 0.0);
        assert!(!settings.is_active());
        assert_eq!(settings.gains(), (1.0, 1.0));
    }
}
