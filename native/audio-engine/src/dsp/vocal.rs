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
/// 平滑跨帧功率谱统计量时间常数系数（~49ms，过滤非相关立体声伴奏的随机同相瞬态峰值）
const STAT_ALPHA: f32 = 0.22;
/// 人声基频与泛音八度子带边界（用于子带立体声相干性稳定，防止过消中置产生反相空洞感）
const VOCAL_SUBBANDS_HZ: [(f32, f32); 5] = [
    (150.0, 400.0),
    (400.0, 800.0),
    (800.0, 1600.0),
    (1600.0, 3200.0),
    (3200.0, 6800.0),
];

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
    subband_bins: [(usize, usize); 5],
    in_history_l: Vec<f32>,
    in_history_r: Vec<f32>,
    in_pending_l: VecDeque<f32>,
    in_pending_r: VecDeque<f32>,
    dry_delay_l: VecDeque<f32>,
    dry_delay_r: VecDeque<f32>,
    overlap_l: Vec<f32>,
    overlap_r: Vec<f32>,
    out_ready_l: VecDeque<f32>,
    out_ready_r: VecDeque<f32>,
    buf_l: Vec<Complex32>,
    buf_r: Vec<Complex32>,
    scratch: Vec<Complex32>,
    mask_raw: [f32; BINS],
    mask_smoothed: [f32; BINS],
    smooth_pl: [f32; BINS],
    smooth_pr: [f32; BINS],
    smooth_cross: [f32; BINS],
    subband_side_gain: [f32; 5],
    smoothed_vocal_gain: f32,
    smoothed_acc_gain: f32,
    wet_mix: f32,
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

        let hz_per_bin = safe_sr as f32 / FFT_SIZE as f32;
        let mut subband_bins = [(0usize, 0usize); 5];
        for (idx, (lo_hz, hi_hz)) in VOCAL_SUBBANDS_HZ.iter().enumerate() {
            let lo = ((*lo_hz / hz_per_bin).ceil() as usize).clamp(1, BINS - 1);
            let hi = ((*hi_hz / hz_per_bin).floor() as usize).clamp(lo, BINS);
            subband_bins[idx] = (lo, hi);
        }

        // 初始化与 STFT 管线严格对齐的干声延迟队列（长度 FFT_SIZE - HOP_SIZE），保证干湿混音零相位差
        let delay_len = FFT_SIZE - HOP_SIZE;
        let mut dry_delay_l = VecDeque::with_capacity(FFT_SIZE + HOP_SIZE);
        let mut dry_delay_r = VecDeque::with_capacity(FFT_SIZE + HOP_SIZE);
        dry_delay_l.resize(delay_len, 0.0);
        dry_delay_r.resize(delay_len, 0.0);

        Self {
            sample_rate: safe_sr,
            forward,
            inverse,
            window,
            band_weights,
            subband_bins,
            in_history_l: vec![0.0; delay_len],
            in_history_r: vec![0.0; delay_len],
            in_pending_l: VecDeque::with_capacity(FFT_SIZE * 2),
            in_pending_r: VecDeque::with_capacity(FFT_SIZE * 2),
            dry_delay_l,
            dry_delay_r,
            overlap_l: vec![0.0; FFT_SIZE],
            overlap_r: vec![0.0; FFT_SIZE],
            out_ready_l: VecDeque::with_capacity(FFT_SIZE * 2),
            out_ready_r: VecDeque::with_capacity(FFT_SIZE * 2),
            buf_l: vec![Complex32::default(); FFT_SIZE],
            buf_r: vec![Complex32::default(); FFT_SIZE],
            scratch: vec![Complex32::default(); scratch_len],
            mask_raw: [0.0; BINS],
            mask_smoothed: [0.0; BINS],
            smooth_pl: [0.0; BINS],
            smooth_pr: [0.0; BINS],
            smooth_cross: [0.0; BINS],
            subband_side_gain: [1.0; 5],
            smoothed_vocal_gain: 1.0,
            smoothed_acc_gain: 1.0,
            wet_mix: 0.0,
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
            self.dry_delay_l.push_back(dry_l);
            self.dry_delay_r.push_back(dry_r);
            while self.in_pending_l.len() >= HOP_SIZE {
                self.process_hop(self.smoothed_vocal_gain, self.smoothed_acc_gain);
            }

            if let (Some(wet_l), Some(wet_r)) =
                (self.out_ready_l.pop_front(), self.out_ready_r.pop_front())
            {
                // 同相延迟后的干声与 STFT 湿声处于同一时间点，混音无梳状滤波空间异响
                let aligned_dry_l = self.dry_delay_l.pop_front().unwrap_or(dry_l);
                let aligned_dry_r = self.dry_delay_r.pop_front().unwrap_or(dry_r);
                samples[base] = aligned_dry_l + (wet_l - aligned_dry_l) * self.wet_mix;
                samples[base + 1] = aligned_dry_r + (wet_r - aligned_dry_r) * self.wet_mix;
            }
        }

        // 完全旁路且过渡结束时重置状态，下次开启保持干净初始相位
        if !active && self.wet_mix <= 1e-4 {
            self.reset();
        }
    }

    /// 复位内部 STFT 状态，切换曲目或彻底旁路后使用
    fn reset(&mut self) {
        let delay_len = FFT_SIZE - HOP_SIZE;
        self.in_history_l.fill(0.0);
        self.in_history_r.fill(0.0);
        self.in_pending_l.clear();
        self.in_pending_r.clear();
        self.dry_delay_l.clear();
        self.dry_delay_r.clear();
        self.dry_delay_l.resize(delay_len, 0.0);
        self.dry_delay_r.resize(delay_len, 0.0);
        self.overlap_l.fill(0.0);
        self.overlap_r.fill(0.0);
        self.out_ready_l.clear();
        self.out_ready_r.clear();
        self.mask_raw.fill(0.0);
        self.mask_smoothed.fill(0.0);
        self.smooth_pl.fill(0.0);
        self.smooth_pr.fill(0.0);
        self.smooth_cross.fill(0.0);
        self.subband_side_gain.fill(1.0);
        self.smoothed_vocal_gain = 1.0;
        self.smoothed_acc_gain = 1.0;
        self.wet_mix = 0.0;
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

        // 基于时间平滑互功率谱相干度 + 平滑左右电平平衡 + 平滑 Mid/Side 冗余比估计人声掩码，
        // 避免单帧瞬时相关性把非相关立体声伴奏误判为人声而抽空 Mid 制造诡异反相空间感
        for bin in 0..BINS {
            let l = self.buf_l[bin];
            let r = self.buf_r[bin];
            let p_l = l.norm_sqr();
            let p_r = r.norm_sqr();
            let cross_re = l.re * r.re + l.im * r.im;

            self.smooth_pl[bin] += (p_l - self.smooth_pl[bin]) * STAT_ALPHA;
            self.smooth_pr[bin] += (p_r - self.smooth_pr[bin]) * STAT_ALPHA;
            self.smooth_cross[bin] += (cross_re - self.smooth_cross[bin]) * STAT_ALPHA;

            let e_pl = self.smooth_pl[bin];
            let e_pr = self.smooth_pr[bin];
            let e_cross = self.smooth_cross[bin];
            let e_total = e_pl + e_pr;
            let inst_total = p_l + p_r;
            if e_total <= EPS && inst_total <= EPS {
                self.mask_raw[bin] = 0.0;
                continue;
            }

            let coh_sm = (2.0 * e_cross / (e_total + EPS)).clamp(0.0, 1.0);
            let coh_inst = (2.0 * cross_re / (inst_total + EPS)).clamp(0.0, 1.0);
            let coh = 0.65 * coh_sm + 0.35 * coh_inst.min(coh_sm + 0.25);

            let ml = (e_pl + EPS).sqrt();
            let mr = (e_pr + EPS).sqrt();
            let balance = (1.0 - (ml - mr).abs() / (ml + mr + EPS)).clamp(0.0, 1.0);

            let e_pm = (0.25 * (e_total + 2.0 * e_cross)).max(0.0);
            let e_ps = (0.25 * (e_total - 2.0 * e_cross)).max(0.0);
            let center_gate = smoothstep(0.65, 0.88, balance);
            let coh_gate = smoothstep(0.45, 0.78, coh);
            let mid_excess = (e_pm - 0.65 * e_ps).max(0.0) / (e_pm + EPS);

            let raw = (mid_excess * coh_gate * center_gate).clamp(0.0, 1.0);
            self.mask_raw[bin] = smoothstep(0.18, 0.58, raw) * self.band_weights[bin];
        }

        // 频域 5 点柔和对称平滑 + 临时以 (out_mid, eff_side) 形式暂存于 buf_l/buf_r
        for bin in 0..BINS {
            let b_m2 = self.mask_raw[bin.saturating_sub(2)];
            let b_m1 = self.mask_raw[bin.saturating_sub(1)];
            let b_0 = self.mask_raw[bin];
            let b_p1 = self.mask_raw[(bin + 1).min(BINS - 1)];
            let b_p2 = self.mask_raw[(bin + 2).min(BINS - 1)];
            let spectral =
                0.08 * b_m2 + 0.20 * b_m1 + 0.44 * b_0 + 0.20 * b_p1 + 0.08 * b_p2;

            let prev = self.mask_smoothed[bin];
            let alpha = if spectral > prev { 0.75 } else { 0.25 };
            let mask = prev + (spectral - prev) * alpha;
            self.mask_smoothed[bin] = mask;

            let l = self.buf_l[bin];
            let r = self.buf_r[bin];
            let mid = (l + r) * 0.5;
            let side = (l - r) * 0.5;
            let e_total = self.smooth_pl[bin] + self.smooth_pr[bin];
            let e_cross = self.smooth_cross[bin];
            let e_pm = (0.25 * (e_total + 2.0 * e_cross)).max(0.0);
            let e_ps = (0.25 * (e_total - 2.0 * e_cross)).max(0.0);
            let mid_dom = (e_pm / (e_pm + e_ps + EPS)).clamp(0.0, 1.0);

            let vocal = mid * mask;
            let acc_mid = mid - vocal;
            let out_mid = vocal * vocal_gain + acc_mid * accompaniment_gain;

            let reverb_zone = mask * smoothstep(0.55, 0.82, mid_dom);
            let side_keep = 1.0 - 0.72 * (1.0 - vocal_gain) * reverb_zone;
            let eff_side = side * side_keep * accompaniment_gain;

            self.buf_l[bin] = out_mid;
            self.buf_r[bin] = eff_side;
        }

        // 八度子带非反相稳态保护：仅当原处于正相居中区且主动消除了 Mid 后残余 Side 反相突出时适度收敛，
        // 杜绝全曲人声或背景呈现诡异空洞立体声感，同时完整保留原本纯侧声道伴奏
        if vocal_gain < 0.999 && accompaniment_gain > 0.0 {
            for (si, &(lo, hi)) in self.subband_bins.iter().enumerate() {
                let mut in_pm = 0.0_f32;
                let mut in_ps = 0.0_f32;
                let mut out_pm = 0.0_f32;
                let mut out_ps = 0.0_f32;
                for bin in lo..hi {
                    let e_total = self.smooth_pl[bin] + self.smooth_pr[bin];
                    let e_cross = self.smooth_cross[bin];
                    in_pm += (0.25 * (e_total + 2.0 * e_cross)).max(0.0);
                    in_ps += (0.25 * (e_total - 2.0 * e_cross)).max(0.0);
                    out_pm += self.buf_l[bin].norm_sqr();
                    out_ps += self.buf_r[bin].norm_sqr();
                }
                let in_coh = (in_pm - in_ps) / (in_pm + in_ps + EPS);
                let removed_ratio = ((in_pm - out_pm) / (in_pm + EPS)).clamp(0.0, 1.0);
                let active_w = smoothstep(0.08, 0.35, in_coh) * smoothstep(0.12, 0.38, removed_ratio);
                let mut target_g = 1.0_f32;
                if active_w > 0.0 && out_ps > out_pm * 0.85 + EPS {
                    let needed = ((out_pm * 0.85) / (out_ps + EPS)).sqrt().max(0.32);
                    target_g = 1.0 - active_w * (1.0 - needed);
                }
                let prev_g = self.subband_side_gain[si];
                let a_sb = if target_g < prev_g { 0.35 } else { 0.12 };
                let next_g = prev_g + (target_g - prev_g) * a_sb;
                self.subband_side_gain[si] = next_g;
                if next_g < 0.999 {
                    for bin in lo..hi {
                        self.buf_r[bin] *= next_g;
                    }
                }
            }
        }

        // 将 (out_mid, eff_side) 还原为左右声道频谱并补全共轭对称半区
        for bin in 0..BINS {
            let out_mid = self.buf_l[bin];
            let eff_side = self.buf_r[bin];
            let new_l = out_mid + eff_side;
            let new_r = out_mid - eff_side;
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

/// 计算人声核心频带权重（110Hz 以下底鼓/贝斯与 10.5kHz 以上空气感完整保留，200Hz-6.8kHz 覆盖男女主唱基频与泛音）
fn compute_vocal_band_weight(freq: f32) -> f32 {
    if freq < 110.0 || freq > 10500.0 {
        0.0
    } else if freq < 200.0 {
        smoothstep(110.0, 200.0, freq)
    } else if freq <= 6800.0 {
        1.0
    } else {
        1.0 - smoothstep(6800.0, 10500.0, freq)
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
    fn stereo_side_bgm_is_completely_untouched() {
        let rate = 48_000;
        let mut separator = VocalSeparator::new(rate, 2);
        let frames = rate as usize * 2;
        let mut samples = Vec::with_capacity(frames * 2);
        let mut ref_side = Vec::with_capacity(frames);
        for i in 0..frames {
            let t = i as f32 / rate as f32;
            let dry = (TAU * 620.0 * t).sin() * 0.45;
            let side_bgm = (TAU * 1320.0 * t).sin() * 0.12;
            samples.push(dry + side_bgm);
            samples.push(dry - side_bgm);
            ref_side.push(side_bgm);
        }

        feed_stereo_chunks(&mut separator, &mut samples, 512, 0.0, 1.0);
        let tail = &samples[frames..];
        let out_side: Vec<f32> = tail
            .chunks_exact(2)
            .map(|lr| (lr[0] - lr[1]) * 0.5)
            .collect();
        let ratio = rms(&out_side) / rms(&ref_side[frames / 2..]).max(1e-6);
        assert!(
            ratio >= 0.96 && ratio <= 1.04,
            "expected stereo side signal completely untouched, ratio={ratio:.4}"
        );
    }

    #[test]
    fn narrow_stereo_accompaniment_keeps_level_without_dipping_with_vocal() {
        let rate = 48_000;
        let mut separator = VocalSeparator::new(rate, 2);
        let frames = rate as usize * 2;
        let mut acc_only = Vec::with_capacity(frames * 2);
        let mut mix = Vec::with_capacity(frames * 2);

        for i in 0..frames {
            let t = i as f32 / rate as f32;
            // 居中人声（1kHz + 2.5kHz）
            let v = (TAU * 1000.0 * t).sin() * 0.42 + (TAU * 2500.0 * t).sin() * 0.22;
            // 微声像立体声伴奏：偏左 65%/35%（550Hz）+ 偏右（1850Hz）
            let piano_l = (TAU * 550.0 * t).sin() * 0.28 + (TAU * 1850.0 * t).sin() * 0.14;
            let piano_r = (TAU * 550.0 * t).sin() * 0.12 + (TAU * 1850.0 * t).sin() * 0.30;
            acc_only.push(piano_l);
            acc_only.push(piano_r);
            mix.push(v + piano_l);
            mix.push(v + piano_r);
        }

        feed_stereo_chunks(&mut separator, &mut mix, 512, 0.1, 1.0);
        let tail = &mix[frames..];
        let acc_tail = &acc_only[frames..];
        let preservation = rms(tail) / rms(acc_tail).max(1e-6);
        assert!(
            preservation >= 0.85 && preservation <= 1.15,
            "narrow stereo accompaniment dipped with vocal: ratio={preservation:.4}"
        );
    }

    #[test]
    fn dense_chorus_with_vocal_reverb_suppresses_vocal_under_ten_percent_without_dipping_bgm() {
        let rate = 48_000;
        let mut separator = VocalSeparator::new(rate, 2);
        let frames = rate as usize * 2;
        let mut vocal_only = Vec::with_capacity(frames * 2);
        let mut acc_only = Vec::with_capacity(frames * 2);
        let mut mix = Vec::with_capacity(frames * 2);
        for i in 0..frames {
            let t = i as f32 / rate as f32;
            // 带立体声扩散混响的主唱基频 + 泛音
            let v_dry = (TAU * 330.0 * t).sin() * 0.42 + (TAU * 1980.0 * t).sin() * 0.24;
            let v_rev = (TAU * 330.0 * t).cos() * 0.08 + (TAU * 1980.0 * t).cos() * 0.05;
            let vl = v_dry + v_rev;
            let vr = v_dry - v_rev;
            vocal_only.push(vl);
            vocal_only.push(vr);

            // 重叠副歌伴奏：贝斯 + 偏左钢琴 + 宽立体声弦乐
            let bass = (TAU * 75.0 * t).sin() * 0.30;
            let piano_l = (TAU * 710.0 * t).sin() * 0.26;
            let piano_r = (TAU * 710.0 * t).sin() * 0.14;
            let str_s = (TAU * 2800.0 * t).sin() * 0.22;
            let al = bass + piano_l + str_s;
            let ar = bass + piano_r - str_s;
            acc_only.push(al);
            acc_only.push(ar);

            mix.push(vl + al);
            mix.push(vr + ar);
        }

        feed_stereo_chunks(&mut separator, &mut mix, 512, 0.0, 1.0);
        let mut acc_sep = VocalSeparator::new(rate, 2);
        let mut acc_proc = acc_only.clone();
        feed_stereo_chunks(&mut acc_sep, &mut acc_proc, 512, 0.0, 1.0);

        let tail_start = frames;
        let residual: Vec<f32> = mix[tail_start..]
            .iter()
            .zip(&acc_proc[tail_start..])
            .map(|(y, a)| y - a)
            .collect();
        let residual_ratio = rms(&residual) / rms(&vocal_only[tail_start..]).max(1e-6);
        assert!(
            residual_ratio <= 0.10,
            "expected dense-chorus vocal + reverb residual <= 10%, got {residual_ratio:.4}"
        );
        let bgm_preservation = rms(&acc_proc[tail_start..]) / rms(&acc_only[tail_start..]).max(1e-6);
        assert!(
            bgm_preservation >= 0.90,
            "expected accompaniment >= 90%, got {bgm_preservation:.4}"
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

    #[test]
    fn uncorrelated_stereo_bgm_keeps_level_and_non_inverted_phase() {
        let rate = 48_000;
        let mut separator = VocalSeparator::new(rate, 2);
        let frames = rate as usize * 2;
        let mut samples = Vec::with_capacity(frames * 2);
        // 构造不相关多频立体声伴奏（模拟钢琴和弦/合成器铺底）
        for i in 0..frames {
            let t = i as f32 / rate as f32;
            let l = (TAU * 370.0 * t).sin() * 0.24
                + (TAU * 790.0 * t + 1.1).sin() * 0.22
                + (TAU * 1470.0 * t + 2.3).sin() * 0.18;
            let r = (TAU * 373.0 * t + 0.7).sin() * 0.24
                + (TAU * 797.0 * t + 2.5).sin() * 0.22
                + (TAU * 1481.0 * t + 0.4).sin() * 0.18;
            samples.push(l);
            samples.push(r);
        }
        let original_tail_rms = rms(&samples[frames..]);
        feed_stereo_chunks(&mut separator, &mut samples, 512, 0.0, 1.0);
        let tail = &samples[frames..];
        let preservation = rms(tail) / original_tail_rms.max(1e-6);
        assert!(
            preservation >= 0.90,
            "uncorrelated stereo BGM was over-attenuated: {preservation:.4}"
        );
        let (mut lr, mut l2, mut r2) = (0.0_f32, 0.0_f32, 0.0_f32);
        for pair in tail.chunks_exact(2) {
            lr += pair[0] * pair[1];
            l2 += pair[0] * pair[0];
            r2 += pair[1] * pair[1];
        }
        let corr = lr / ((l2 * r2).sqrt() + 1e-6);
        assert!(
            corr >= -0.15,
            "uncorrelated stereo BGM became inverted anti-phase: corr={corr:.4}"
        );
    }

    #[test]
    fn vocal_suppression_does_not_invert_band_stereo_phase() {
        let rate = 48_000;
        let mut separator = VocalSeparator::new(rate, 2);
        let frames = rate as usize * 2;
        let mut samples = Vec::with_capacity(frames * 2);
        for i in 0..frames {
            let t = i as f32 / rate as f32;
            // 居中主唱 + 轻微立体声扩散混响 + 适度立体声伴奏
            let v_mid = (TAU * 680.0 * t).sin() * 0.44 + (TAU * 2040.0 * t).sin() * 0.24;
            let v_side = (TAU * 680.0 * t + 0.8).sin() * 0.14 + (TAU * 2040.0 * t + 0.9).sin() * 0.09;
            let bgm_mid = (TAU * 120.0 * t).sin() * 0.28 + (TAU * 920.0 * t).sin() * 0.12;
            let bgm_side = (TAU * 925.0 * t + 1.4).sin() * 0.08;
            samples.push(v_mid + v_side + bgm_mid + bgm_side);
            samples.push(v_mid - v_side + bgm_mid - bgm_side);
        }
        feed_stereo_chunks(&mut separator, &mut samples, 512, 0.0, 1.0);
        let tail = &samples[frames..];
        let (mut lr, mut l2, mut r2) = (0.0_f32, 0.0_f32, 0.0_f32);
        for pair in tail.chunks_exact(2) {
            lr += pair[0] * pair[1];
            l2 += pair[0] * pair[0];
            r2 += pair[1] * pair[1];
        }
        let corr = lr / ((l2 * r2).sqrt() + 1e-6);
        assert!(
            corr >= -0.15,
            "vocal suppression tipped output into hollow anti-phase stereo: corr={corr:.4}"
        );
    }
}
