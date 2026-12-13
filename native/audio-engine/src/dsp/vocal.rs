//! 实时人声 / 伴奏分离 DSP（基于复数相干性 ITD 相位对齐、双支路逐采样平滑与空间混响抑制的 STFT 处理）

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
/// STFT 固有群延迟（采样数）
const DELAY_LEN: usize = FFT_SIZE - HOP_SIZE;
/// 旁路环形缓冲长度（覆盖完整 STFT 历史 + 3 帧重叠预热，约 64ms）
const BYPASS_RING_LEN: usize = DELAY_LEN + 3 * HOP_SIZE;
/// 有效正频率 bin 数量（含 DC 与 Nyquist）
const BINS: usize = FFT_SIZE / 2 + 1;
/// 人声/伴奏增益二级平滑时间常数（秒，45ms 临界阻尼感，兼顾跟手与无阶梯感）
const GAIN_SMOOTH_SECONDS: f32 = 0.045;
/// 启停干湿跨接淡入淡出时间常数（秒）
const MIX_SMOOTH_SECONDS: f32 = 0.020;
/// 除零保护极小值
const EPS: f32 = 1e-9;
/// 跨帧互功率谱平滑系数（兼顾颤音跟踪与非相关立体声伴奏去相关）
const STAT_ALPHA: f32 = 0.19;
/// 人声基频与泛音八度子带边界（用于子带非反相保护，杜绝空间感空洞）
const VOCAL_SUBBANDS_HZ: [(f32, f32); 5] = [
    (140.0, 380.0),
    (380.0, 800.0),
    (800.0, 1600.0),
    (1600.0, 3400.0),
    (3400.0, 7200.0),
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
    /// @param enabled - 是否启用 K 歌分离（开启期间拖动滑块到 1.0 亦保持管线预热，杜绝重置咔哒声）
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
        self.enabled.store(enabled, Ordering::Relaxed);
    }

    /// 返回当前是否启用分离管线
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

/// 连续无咔哒声的 STFT 立体声 / 杜比全景声双耳人声分离器
pub struct VocalSeparator {
    sample_rate: u32,
    forward: Arc<dyn Fft<f32>>,
    inverse: Arc<dyn Fft<f32>>,
    window: [f32; FFT_SIZE],
    omega: [f32; BINS],
    band_weights: [f32; BINS],
    subband_bins: [(usize, usize); 5],
    b_low_lo: usize,
    b_low_hi: usize,
    b_itd_lo: usize,
    b_itd_hi: usize,
    b_f23_lo: usize,
    b_f23_hi: usize,
    b_perc_lo: usize,
    b_perc_hi: usize,
    /// 旁路态超轻量环形历史缓冲，开启 K 歌瞬间零静音无缝预热 STFT 历史
    bypass_ring_l: Vec<f32>,
    bypass_ring_r: Vec<f32>,
    bypass_ring_pos: usize,
    pipeline_primed: bool,
    in_history_l: Vec<f32>,
    in_history_r: Vec<f32>,
    in_pending_l: VecDeque<f32>,
    in_pending_r: VecDeque<f32>,
    dry_delay_l: VecDeque<f32>,
    dry_delay_r: VecDeque<f32>,
    overlap_voc_l: Vec<f32>,
    overlap_voc_r: Vec<f32>,
    out_voc_l: VecDeque<f32>,
    out_voc_r: VecDeque<f32>,
    buf_l: Vec<Complex32>,
    buf_r: Vec<Complex32>,
    scratch: Vec<Complex32>,
    /// 频域预分配工作缓冲区（热路径零堆分配）
    mask_raw: [f32; BINS],
    mask_smoothed: [f32; BINS],
    reverb_env: [f32; BINS],
    vocal_energy_env: [f32; BINS],
    smooth_pl: [f32; BINS],
    smooth_pr: [f32; BINS],
    smooth_cross_re: [f32; BINS],
    smooth_cross_im: [f32; BINS],
    prev_mid_mag: [f32; BINS],
    bin_e_pm: [f32; BINS],
    bin_e_ps: [f32; BINS],
    bin_ipd: [f32; BINS],
    bin_cos_ipd: [f32; BINS],
    bin_coh_cplx: [f32; BINS],
    bin_center_gate: [f32; BINS],
    bin_rot_c: [f32; BINS],
    bin_rot_s: [f32; BINS],
    bin_v_cand_l: Vec<Complex32>,
    bin_v_cand_r: Vec<Complex32>,
    bin_s_orth_l: Vec<Complex32>,
    bin_s_orth_r: Vec<Complex32>,
    bin_acc_mid: Vec<Complex32>,
    bin_acc_side: Vec<Complex32>,
    subband_side_gain: [f32; 5],
    /// 状态跟踪量
    est_itd_sec: f32,
    itd_conf: f32,
    spatial_detect: f32,
    perc_guard_smooth: f32,
    inst_guard_smooth: f32,
    /// 二级平滑人声/伴奏增益（S 曲线逐采样过渡，消除阶梯与拉链声）
    v_gain_stage1: f32,
    v_gain_stage2: f32,
    a_gain_stage1: f32,
    a_gain_stage2: f32,
    wet_mix: f32,
}

impl VocalSeparator {
    /// 创建适配指定采样率与声道数的分离器
    /// @param sample_rate - 输入音频采样率（Hz）
    /// @param _channels - 声明声道数（支持单声道直通与立体声/双耳分离）
    pub fn new(sample_rate: u32, _channels: u16) -> Self {
        let safe_sr = sample_rate.max(8000);
        let mut planner = FftPlanner::<f32>::new();
        let forward = planner.plan_fft_forward(FFT_SIZE);
        let inverse = planner.plan_fft_inverse(FFT_SIZE);
        let scratch_len = forward
            .get_inplace_scratch_len()
            .max(inverse.get_inplace_scratch_len());

        // 采用周期 sqrt-Hann 窗：4 倍重叠时 sum(w^2) 恒为 2.0，保证严格 COLA 单位重建
        let mut window = [0.0_f32; FFT_SIZE];
        for (i, w) in window.iter_mut().enumerate() {
            let hann = 0.5 * (1.0 - (TAU * i as f32 / FFT_SIZE as f32).cos());
            *w = hann.sqrt();
        }

        let hz_per_bin = safe_sr as f32 / FFT_SIZE as f32;
        let mut omega = [0.0_f32; BINS];
        let mut band_weights = [0.0_f32; BINS];
        for bin in 0..BINS {
            let freq = bin as f32 * hz_per_bin;
            omega[bin] = TAU * freq;
            band_weights[bin] = compute_vocal_band_weight(freq);
        }

        let mut subband_bins = [(0usize, 0usize); 5];
        for (idx, (lo_hz, hi_hz)) in VOCAL_SUBBANDS_HZ.iter().enumerate() {
            let lo = ((*lo_hz / hz_per_bin).ceil() as usize).clamp(1, BINS - 1);
            let hi = ((*hi_hz / hz_per_bin).floor() as usize).clamp(lo, BINS);
            subband_bins[idx] = (lo, hi);
        }

        let b_low_lo = ((150.0 / hz_per_bin) as usize).clamp(1, BINS - 1);
        let b_low_hi = ((750.0 / hz_per_bin) as usize).clamp(b_low_lo + 1, BINS);
        let b_itd_lo = ((200.0 / hz_per_bin) as usize).clamp(1, BINS - 1);
        let b_itd_hi = ((2200.0 / hz_per_bin) as usize).clamp(b_itd_lo + 1, BINS);
        let b_f23_lo = ((1050.0 / hz_per_bin) as usize).clamp(1, BINS - 1);
        let b_f23_hi = ((4200.0 / hz_per_bin) as usize).clamp(b_f23_lo + 1, BINS);
        let b_perc_lo = ((400.0 / hz_per_bin) as usize).clamp(1, BINS - 1);
        let b_perc_hi = ((7200.0 / hz_per_bin) as usize).clamp(b_perc_lo + 1, BINS);

        let mut dry_delay_l = VecDeque::with_capacity(FFT_SIZE + HOP_SIZE);
        let mut dry_delay_r = VecDeque::with_capacity(FFT_SIZE + HOP_SIZE);
        dry_delay_l.resize(DELAY_LEN, 0.0);
        dry_delay_r.resize(DELAY_LEN, 0.0);

        Self {
            sample_rate: safe_sr,
            forward,
            inverse,
            window,
            omega,
            band_weights,
            subband_bins,
            b_low_lo,
            b_low_hi,
            b_itd_lo,
            b_itd_hi,
            b_f23_lo,
            b_f23_hi,
            b_perc_lo,
            b_perc_hi,
            bypass_ring_l: vec![0.0; BYPASS_RING_LEN],
            bypass_ring_r: vec![0.0; BYPASS_RING_LEN],
            bypass_ring_pos: 0,
            pipeline_primed: false,
            in_history_l: vec![0.0; DELAY_LEN],
            in_history_r: vec![0.0; DELAY_LEN],
            in_pending_l: VecDeque::with_capacity(FFT_SIZE * 2),
            in_pending_r: VecDeque::with_capacity(FFT_SIZE * 2),
            dry_delay_l,
            dry_delay_r,
            overlap_voc_l: vec![0.0; FFT_SIZE],
            overlap_voc_r: vec![0.0; FFT_SIZE],
            out_voc_l: VecDeque::with_capacity(FFT_SIZE * 2),
            out_voc_r: VecDeque::with_capacity(FFT_SIZE * 2),
            buf_l: vec![Complex32::default(); FFT_SIZE],
            buf_r: vec![Complex32::default(); FFT_SIZE],
            scratch: vec![Complex32::default(); scratch_len],
            mask_raw: [0.0; BINS],
            mask_smoothed: [0.0; BINS],
            reverb_env: [0.0; BINS],
            vocal_energy_env: [0.0; BINS],
            smooth_pl: [0.0; BINS],
            smooth_pr: [0.0; BINS],
            smooth_cross_re: [0.0; BINS],
            smooth_cross_im: [0.0; BINS],
            prev_mid_mag: [0.0; BINS],
            bin_e_pm: [0.0; BINS],
            bin_e_ps: [0.0; BINS],
            bin_ipd: [0.0; BINS],
            bin_cos_ipd: [0.0; BINS],
            bin_coh_cplx: [0.0; BINS],
            bin_center_gate: [0.0; BINS],
            bin_rot_c: [1.0; BINS],
            bin_rot_s: [0.0; BINS],
            bin_v_cand_l: vec![Complex32::default(); BINS],
            bin_v_cand_r: vec![Complex32::default(); BINS],
            bin_s_orth_l: vec![Complex32::default(); BINS],
            bin_s_orth_r: vec![Complex32::default(); BINS],
            bin_acc_mid: vec![Complex32::default(); BINS],
            bin_acc_side: vec![Complex32::default(); BINS],
            subband_side_gain: [1.0; 5],
            est_itd_sec: 0.0,
            itd_conf: 0.0,
            spatial_detect: 0.0,
            perc_guard_smooth: 1.0,
            inst_guard_smooth: 1.0,
            v_gain_stage1: 1.0,
            v_gain_stage2: 1.0,
            a_gain_stage1: 1.0,
            a_gain_stage2: 1.0,
            wet_mix: 0.0,
        }
    }

    /// 原地处理交错 PCM 采样块（标准立体声兼容接口）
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
        let enabled = vocal_gain < 0.999 || accompaniment_gain < 0.999;
        self.process_with_options(samples, channels, enabled, vocal_gain, accompaniment_gain, false);
    }

    /// 原地处理交错 PCM 采样块（支持显式启停态与 Dolby Atmos 空间音频提示）
    /// @param samples - 交错音频样本缓冲区
    /// @param channels - 实际交错声道数
    /// @param enabled - K 歌管线是否处于启用状态
    /// @param vocal_gain - 目标人声增益（0.0..=1.0）
    /// @param accompaniment_gain - 目标伴奏增益（0.0..=1.0）
    /// @param is_spatial - 当前是否处于 Dolby Atmos JOC 空间双耳渲染
    pub fn process_with_options(
        &mut self,
        samples: &mut [f32],
        channels: u16,
        enabled: bool,
        vocal_gain: f32,
        accompaniment_gain: f32,
        is_spatial: bool,
    ) {
        if samples.is_empty() || channels == 0 {
            return;
        }

        let target_v = if enabled && vocal_gain.is_finite() {
            vocal_gain.clamp(0.0, 1.0)
        } else {
            1.0
        };
        let target_a = if enabled && accompaniment_gain.is_finite() {
            accompaniment_gain.clamp(0.0, 1.0)
        } else {
            1.0
        };

        // 单声道没有立体声方位信息，只做平滑增益调节，避免破坏音色
        if channels == 1 {
            let active = enabled && (target_v < 0.999 || target_a < 0.999);
            if !active && self.wet_mix <= 1e-4 {
                return;
            }
            let mono_gain = 0.5 * (target_v + target_a);
            let coeff = smooth_coeff(self.sample_rate, GAIN_SMOOTH_SECONDS);
            let target_mix = if active { 1.0 } else { 0.0 };
            for sample in samples.iter_mut() {
                self.wet_mix += (target_mix - self.wet_mix) * coeff;
                *sample *= 1.0 + (mono_gain - 1.0) * self.wet_mix;
            }
            return;
        }

        let stride = channels as usize;
        let frame_count = samples.len() / stride;
        if frame_count == 0 {
            return;
        }

        // 未启用且干湿跨接已完全回落：仅更新极低开销环形历史缓冲，原始样本原样透传
        if !enabled && self.wet_mix <= 1e-4 && !self.pipeline_primed {
            for frame_idx in 0..frame_count {
                let base = frame_idx * stride;
                self.bypass_ring_l[self.bypass_ring_pos] = samples[base];
                self.bypass_ring_r[self.bypass_ring_pos] = samples[base + 1];
                self.bypass_ring_pos += 1;
                if self.bypass_ring_pos >= BYPASS_RING_LEN {
                    self.bypass_ring_pos = 0;
                }
            }
            self.v_gain_stage1 = 1.0;
            self.v_gain_stage2 = 1.0;
            self.a_gain_stage1 = 1.0;
            self.a_gain_stage2 = 1.0;
            return;
        }

        // 首次从旁路切入 K 歌：用旁路环形缓冲中的真实前置音频预热 STFT 历史与干声延迟，杜绝 32ms 静音断层
        if enabled && !self.pipeline_primed {
            self.prime_from_bypass_ring(is_spatial);
        }

        let gain_coeff = smooth_coeff(self.sample_rate, GAIN_SMOOTH_SECONDS * 0.55);
        let mix_coeff = smooth_coeff(self.sample_rate, MIX_SMOOTH_SECONDS);
        let target_mix = if enabled { 1.0 } else { 0.0 };

        for frame_idx in 0..frame_count {
            let base = frame_idx * stride;
            let dry_l = samples[base];
            let dry_r = samples[base + 1];

            // 同步维护旁路环，保证随时关闭再开启都能无缝衔接
            self.bypass_ring_l[self.bypass_ring_pos] = dry_l;
            self.bypass_ring_r[self.bypass_ring_pos] = dry_r;
            self.bypass_ring_pos += 1;
            if self.bypass_ring_pos >= BYPASS_RING_LEN {
                self.bypass_ring_pos = 0;
            }

            // 二级级联指数平滑（临界阻尼 S 曲线手感），逐采样推进无任何 HOP 量化阶梯
            self.v_gain_stage1 += (target_v - self.v_gain_stage1) * gain_coeff;
            self.v_gain_stage2 += (self.v_gain_stage1 - self.v_gain_stage2) * gain_coeff;
            self.a_gain_stage1 += (target_a - self.a_gain_stage1) * gain_coeff;
            self.a_gain_stage2 += (self.a_gain_stage1 - self.a_gain_stage2) * gain_coeff;

            self.in_pending_l.push_back(dry_l);
            self.in_pending_r.push_back(dry_r);
            self.dry_delay_l.push_back(dry_l);
            self.dry_delay_r.push_back(dry_r);
            while self.in_pending_l.len() >= HOP_SIZE {
                self.process_hop(is_spatial);
            }

            if let (Some(voc_l), Some(voc_r)) =
                (self.out_voc_l.pop_front(), self.out_voc_r.pop_front())
            {
                self.wet_mix += (target_mix - self.wet_mix) * mix_coeff;
                let aligned_dry_l = self.dry_delay_l.pop_front().unwrap_or(dry_l);
                let aligned_dry_r = self.dry_delay_r.pop_front().unwrap_or(dry_r);

                // 时域双支路逐采样混合：out = aligned_dry * g_acc + voc * (g_voc - g_acc)
                // 当 g_voc = g_acc = 1.0 时数学恒等于 aligned_dry（零染色、零相位畸变）
                let g_v = self.v_gain_stage2;
                let g_a = self.a_gain_stage2;
                let diff_g = g_v - g_a;
                let wet_l = aligned_dry_l * g_a + voc_l * diff_g;
                let wet_r = aligned_dry_r * g_a + voc_r * diff_g;

                samples[base] = dry_l + (wet_l - dry_l) * self.wet_mix;
                samples[base + 1] = dry_r + (wet_r - dry_r) * self.wet_mix;
            }
        }

        // 彻底关闭且平滑过渡归零后复位 STFT 状态（保留 bypass_ring 继续追踪干声）
        if !enabled && self.wet_mix <= 1e-4 {
            self.reset_stft_keep_ring();
        }
    }

    /// 用旁路期间缓存的真实前置音频预热 STFT 历史、3 帧重叠相加状态与干声延迟队列
    fn prime_from_bypass_ring(&mut self, is_spatial: bool) {
        self.in_pending_l.clear();
        self.in_pending_r.clear();
        self.overlap_voc_l.fill(0.0);
        self.overlap_voc_r.fill(0.0);
        self.out_voc_l.clear();
        self.out_voc_r.clear();

        let pos = self.bypass_ring_pos;
        // 装载最旧的 DELAY_LEN 样本作为预热起始历史
        for i in 0..DELAY_LEN {
            let idx = (pos + i) % BYPASS_RING_LEN;
            self.in_history_l[i] = self.bypass_ring_l[idx];
            self.in_history_r[i] = self.bypass_ring_r[idx];
        }
        // 将最近 3 * HOP_SIZE 样本送入 3 次预热 hop，使 COLA 4x 重叠与互功率谱瞬间进入稳态
        for i in DELAY_LEN..BYPASS_RING_LEN {
            let idx = (pos + i) % BYPASS_RING_LEN;
            self.in_pending_l.push_back(self.bypass_ring_l[idx]);
            self.in_pending_r.push_back(self.bypass_ring_r[idx]);
        }
        while self.in_pending_l.len() >= HOP_SIZE {
            self.process_hop(is_spatial);
        }
        self.out_voc_l.clear();
        self.out_voc_r.clear();

        // 干声延迟队列严格对齐到最近 DELAY_LEN 样本
        self.dry_delay_l.clear();
        self.dry_delay_r.clear();
        let tail_offset = BYPASS_RING_LEN - DELAY_LEN;
        for i in 0..DELAY_LEN {
            let idx = (pos + tail_offset + i) % BYPASS_RING_LEN;
            self.dry_delay_l.push_back(self.bypass_ring_l[idx]);
            self.dry_delay_r.push_back(self.bypass_ring_r[idx]);
        }
        self.pipeline_primed = true;
    }

    /// 复位内部 STFT 状态，保留 bypass_ring 以便下次秒开
    fn reset_stft_keep_ring(&mut self) {
        self.pipeline_primed = false;
        self.in_history_l.fill(0.0);
        self.in_history_r.fill(0.0);
        self.in_pending_l.clear();
        self.in_pending_r.clear();
        self.dry_delay_l.clear();
        self.dry_delay_r.clear();
        self.dry_delay_l.resize(DELAY_LEN, 0.0);
        self.dry_delay_r.resize(DELAY_LEN, 0.0);
        self.overlap_voc_l.fill(0.0);
        self.overlap_voc_r.fill(0.0);
        self.out_voc_l.clear();
        self.out_voc_r.clear();
        self.mask_raw.fill(0.0);
        self.mask_smoothed.fill(0.0);
        self.reverb_env.fill(0.0);
        self.vocal_energy_env.fill(0.0);
        self.smooth_pl.fill(0.0);
        self.smooth_pr.fill(0.0);
        self.smooth_cross_re.fill(0.0);
        self.smooth_cross_im.fill(0.0);
        self.prev_mid_mag.fill(0.0);
        self.subband_side_gain.fill(1.0);
        self.est_itd_sec = 0.0;
        self.itd_conf = 0.0;
        self.spatial_detect = 0.0;
        self.perc_guard_smooth = 1.0;
        self.inst_guard_smooth = 1.0;
        self.v_gain_stage1 = 1.0;
        self.v_gain_stage2 = 1.0;
        self.a_gain_stage1 = 1.0;
        self.a_gain_stage2 = 1.0;
        self.wet_mix = 0.0;
    }

    /// 执行单步 HOP 长度的 STFT 分析、ITD 相位对齐、纯音乐/打击乐保护与人声支路重叠相加
    fn process_hop(&mut self, is_spatial: bool) {
        for i in 0..DELAY_LEN {
            let wl = self.in_history_l[i] * self.window[i];
            let wr = self.in_history_r[i] * self.window[i];
            self.buf_l[i] = Complex32::new(wl, 0.0);
            self.buf_r[i] = Complex32::new(wr, 0.0);
        }

        // 滑动保留最近 FFT_SIZE - HOP_SIZE 个样本作为下一帧输入历史
        self.in_history_l.copy_within(HOP_SIZE.., 0);
        self.in_history_r.copy_within(HOP_SIZE.., 0);
        let tail_start = DELAY_LEN - HOP_SIZE;

        for i in 0..HOP_SIZE {
            let sl = self.in_pending_l.pop_front().unwrap_or(0.0);
            let sr = self.in_pending_r.pop_front().unwrap_or(0.0);
            self.in_history_l[tail_start + i] = sl;
            self.in_history_r[tail_start + i] = sr;
            let idx = DELAY_LEN + i;
            self.buf_l[idx] = Complex32::new(sl * self.window[idx], 0.0);
            self.buf_r[idx] = Complex32::new(sr * self.window[idx], 0.0);
        }

        self.forward
            .process_with_scratch(&mut self.buf_l, &mut self.scratch);
        self.forward
            .process_with_scratch(&mut self.buf_r, &mut self.scratch);

        // 第一遍：更新平滑复数互功率谱，计算复数相干度、声像平衡与耳间相位差（IPD）
        for bin in 0..BINS {
            let l = self.buf_l[bin];
            let r = self.buf_r[bin];
            let p_l = l.norm_sqr();
            let p_r = r.norm_sqr();
            let cross_re = l.re * r.re + l.im * r.im;
            let cross_im = l.im * r.re - l.re * r.im;

            self.smooth_pl[bin] += (p_l - self.smooth_pl[bin]) * STAT_ALPHA;
            self.smooth_pr[bin] += (p_r - self.smooth_pr[bin]) * STAT_ALPHA;
            self.smooth_cross_re[bin] += (cross_re - self.smooth_cross_re[bin]) * STAT_ALPHA;
            self.smooth_cross_im[bin] += (cross_im - self.smooth_cross_im[bin]) * STAT_ALPHA;

            let e_pl = self.smooth_pl[bin];
            let e_pr = self.smooth_pr[bin];
            let e_cre = self.smooth_cross_re[bin];
            let e_cim = self.smooth_cross_im[bin];

            let cross_mag = (e_cre * e_cre + e_cim * e_cim + EPS * EPS).sqrt();
            let geom_p = (e_pl * e_pr + EPS * EPS).sqrt();
            self.bin_coh_cplx[bin] = (cross_mag / (geom_p + EPS)).clamp(0.0, 1.0);
            self.bin_ipd[bin] = e_cim.atan2(e_cre);
            self.bin_cos_ipd[bin] = (e_cre / (cross_mag + EPS)).clamp(-1.0, 1.0);

            let ml = (e_pl + EPS).sqrt();
            let mr = (e_pr + EPS).sqrt();
            let balance = (1.0 - (ml - mr).abs() / (ml + mr + EPS)).clamp(0.0, 1.0);
            self.bin_center_gate[bin] = smoothstep(0.65, 0.86, balance);
        }

        // 第二遍：200..2200Hz 粗到细 GCC-PHAT 风格线性相位 ITD 估计
        // 自动识别 Dolby Atmos 双耳 HRTF 或微延时拓宽人声，同时对反相伴奏和常相混响保持免疫
        let mut w_sum = 0.0_f32;
        let mut zero_acc = 0.0_f32;
        for bin in self.b_itd_lo..self.b_itd_hi {
            let e_total = self.smooth_pl[bin] + self.smooth_pr[bin];
            let w = e_total
                * smoothstep(0.45, 0.80, self.bin_coh_cplx[bin])
                * self.bin_center_gate[bin];
            w_sum += w;
            zero_acc += w * self.bin_ipd[bin].cos();
        }
        if w_sum > 1e-6 {
            let zero_score = zero_acc / w_sum;
            let mut best_tau = 0.0_f32;
            let mut best_score = -1.0_f32;

            // 9 点粗搜索 [-0.28ms, +0.28ms]（步长 0.07ms）
            for k in -4_i32..=4_i32 {
                let cand = k as f32 * 0.00007;
                let mut acc = 0.0_f32;
                for bin in self.b_itd_lo..self.b_itd_hi {
                    let e_total = self.smooth_pl[bin] + self.smooth_pr[bin];
                    let w = e_total
                        * smoothstep(0.45, 0.80, self.bin_coh_cplx[bin])
                        * self.bin_center_gate[bin];
                    if w > 0.0 {
                        acc += w * (self.bin_ipd[bin] - self.omega[bin] * cand).cos();
                    }
                }
                let sc = acc / w_sum;
                if sc > best_score {
                    best_score = sc;
                    best_tau = cand;
                }
            }

            // 两级细搜索（0.035ms / 0.015ms）
            for step in [0.000035_f32, 0.000015_f32] {
                for dir in [-1.0_f32, 1.0_f32] {
                    let cand = (best_tau + dir * step).clamp(-0.00032, 0.00032);
                    let mut acc = 0.0_f32;
                    for bin in self.b_itd_lo..self.b_itd_hi {
                        let e_total = self.smooth_pl[bin] + self.smooth_pr[bin];
                        let w = e_total
                            * smoothstep(0.45, 0.80, self.bin_coh_cplx[bin])
                            * self.bin_center_gate[bin];
                        if w > 0.0 {
                            acc += w * (self.bin_ipd[bin] - self.omega[bin] * cand).cos();
                        }
                    }
                    let sc = acc / w_sum;
                    if sc > best_score {
                        best_score = sc;
                        best_tau = cand;
                    }
                }
            }

            let gain_over_zero = best_score - zero_score;
            let fit_ok =
                smoothstep(0.72, 0.92, best_score) * smoothstep(0.012, 0.06, gain_over_zero);
            let conf_now = fit_ok * smoothstep(0.00002, 0.00007, best_tau.abs());
            self.est_itd_sec += (best_tau * fit_ok - self.est_itd_sec) * 0.25;
            self.itd_conf += (conf_now - self.itd_conf) * 0.25;
        } else {
            self.est_itd_sec *= 0.96;
            self.itd_conf *= 0.94;
        }

        // 第三遍：酉相位对齐分解、微声像人声投影与初始掩码估计
        let mut perc_sum = 0.0_f32;
        let mut perc_log_sum = 0.0_f32;
        let mut perc_flux_sum = 0.0_f32;
        let perc_count = (self.b_perc_hi - self.b_perc_lo).max(1) as f32;

        for bin in 0..BINS {
            let l = self.buf_l[bin];
            let r = self.buf_r[bin];
            let p_l = l.norm_sqr();
            let p_r = r.norm_sqr();
            let cross_re = l.re * r.re + l.im * r.im;
            let cross_im = l.im * r.re - l.re * r.im;

            let e_pl = self.smooth_pl[bin];
            let e_pr = self.smooth_pr[bin];
            let e_cre = self.smooth_cross_re[bin];
            let e_cim = self.smooth_cross_im[bin];
            let e_total = e_pl + e_pr;
            let inst_total = p_l + p_r;

            let cross_mag = (e_cre * e_cre + e_cim * e_cim + EPS * EPS).sqrt();
            let coh_cplx = self.bin_coh_cplx[bin];
            let coh_re_sm = (2.0 * e_cre / (e_total + EPS)).clamp(0.0, 1.0);
            let coh_re_inst = (2.0 * cross_re / (inst_total + EPS)).clamp(0.0, 1.0);

            let inst_cross_mag = (cross_re * cross_re + cross_im * cross_im + EPS * EPS).sqrt();
            let inst_geom_p = (p_l * p_r + EPS * EPS).sqrt();
            let coh_inst_cplx = (inst_cross_mag / (inst_geom_p + EPS)).clamp(0.0, 1.0);

            let ipd = self.bin_ipd[bin];
            let cos_ipd = self.bin_cos_ipd[bin];
            let theta_pred = self.omega[bin] * self.est_itd_sec;
            let phase_diff = ipd - theta_pred;
            let phase_err = phase_diff.sin().atan2(phase_diff.cos());
            let cos_aligned = phase_err.cos();

            // 反相保护：严禁将纯反相立体声伴奏（L = -R）误判为 ITD 卷绕人声
            let not_pure_antiphase = if theta_pred.abs() > 1.5 {
                smoothstep(-0.80, -0.35, cos_ipd)
            } else {
                1.0
            };
            let itd_active = self.itd_conf * not_pure_antiphase;

            let coh_stereo = 0.66 * coh_re_sm + 0.34 * coh_re_inst.min(coh_re_sm + 0.24);
            let coh_itd = (0.72 * coh_cplx + 0.28 * coh_inst_cplx.min(coh_cplx + 0.20))
                * smoothstep(0.22, 0.68, cos_aligned);
            let coh_eff = coh_stereo.max(coh_itd * itd_active);

            // 仅在 ITD 激活且高相干时施加酉旋转，普通立体声保持零相位旋转
            let align_w = itd_active * smoothstep(0.38, 0.74, coh_itd);
            let align_angle = theta_pred + phase_err.clamp(-0.55, 0.55) * align_w;
            let half_theta = 0.5 * align_angle * align_w;
            let (rot_s, rot_c) = half_theta.sin_cos();
            self.bin_rot_c[bin] = rot_c;
            self.bin_rot_s[bin] = rot_s;

            // L' = L * e^{-j*half_theta}, R' = R * e^{+j*half_theta}
            let lp = Complex32::new(l.re * rot_c + l.im * rot_s, l.im * rot_c - l.re * rot_s);
            let rp = Complex32::new(r.re * rot_c - r.im * rot_s, r.im * rot_c + r.re * rot_s);
            self.buf_l[bin] = lp;
            self.buf_r[bin] = rp;

            // 居中域内允许 ±20% 微声像人声投影，不碰大声像偏移的吉他/键盘伴奏
            let ml = (e_pl + EPS).sqrt();
            let mr = (e_pr + EPS).sqrt();
            let center_gate = self.bin_center_gate[bin];
            let pan_raw = (ml - mr) / (ml + mr + EPS);
            let pan_steered =
                pan_raw.clamp(-0.20, 0.20) * center_gate * smoothstep(0.56, 0.82, coh_eff);
            let w_l = 0.5 * (1.0 + pan_steered);
            let w_r = 0.5 * (1.0 - pan_steered);
            let norm_w = w_l * w_l + w_r * w_r + EPS;
            let proj_c = (lp * w_l + rp * w_r) / norm_w;
            let v_cand_l = proj_c * w_l;
            let v_cand_r = proj_c * w_r;
            self.bin_v_cand_l[bin] = v_cand_l;
            self.bin_v_cand_r[bin] = v_cand_r;
            self.bin_s_orth_l[bin] = lp - v_cand_l;
            self.bin_s_orth_r[bin] = rp - v_cand_r;

            let aligned_cross = cross_mag * (ipd - 2.0 * half_theta).cos();
            let e_pm = (0.25 * (e_total + 2.0 * aligned_cross)).max(0.0);
            let e_ps = (0.25 * (e_total - 2.0 * aligned_cross)).max(0.0);
            self.bin_e_pm[bin] = e_pm;
            self.bin_e_ps[bin] = e_ps;

            if e_total <= EPS && inst_total <= EPS {
                self.mask_raw[bin] = 0.0;
            } else {
                let mid_excess = (e_pm - 0.54 * e_ps).max(0.0) / (e_pm + EPS);
                let coh_gate = smoothstep(0.45, 0.78, coh_eff);
                let raw_spatial = (mid_excess * coh_gate * center_gate).clamp(0.0, 1.0);
                self.mask_raw[bin] = smoothstep(0.16, 0.55, raw_spatial) * self.band_weights[bin];
            }

            // 同步统计打击乐瞬态平坦度与频谱通量（保护居中军鼓、拍手）
            let inst_mid_mag = ((lp + rp) * 0.5).norm();
            if bin >= self.b_perc_lo && bin < self.b_perc_hi {
                perc_sum += inst_mid_mag;
                perc_log_sum += (inst_mid_mag + 1e-7).ln();
                perc_flux_sum += (inst_mid_mag - self.prev_mid_mag[bin]).max(0.0);
            }
            self.prev_mid_mag[bin] = inst_mid_mag;
        }

        // 第四遍：打击乐瞬态保护 + 纯音乐多音和弦保护（杜绝纯钢琴/弦乐/军鼓被误当人声消掉）
        let p_mean = perc_sum / perc_count + EPS;
        let flatness = (perc_log_sum / perc_count).exp() / p_mean;
        let flux = (perc_flux_sum / perc_count) / (p_mean + 1e-6);
        let is_perc = smoothstep(0.36, 0.58, flatness) * smoothstep(0.15, 0.40, flux);
        let perc_target = 1.0 - 0.90 * is_perc;
        let a_perc = if perc_target < self.perc_guard_smooth {
            0.75
        } else {
            0.20
        };
        self.perc_guard_smooth += (perc_target - self.perc_guard_smooth) * a_perc;

        let mut low_e = 0.0_f32;
        let mut low_max_sq = 0.0_f32;
        for bin in self.b_low_lo..self.b_low_hi {
            let p = self.bin_e_pm[bin];
            low_e += p;
            if p > low_max_sq {
                low_max_sq = p;
            }
        }
        let mut f23_e = 0.0_f32;
        for bin in self.b_f23_lo..self.b_f23_hi {
            f23_e += self.bin_e_pm[bin];
        }
        let f23_ratio = f23_e / (low_e + f23_e + EPS);

        let low_max = (low_max_sq + EPS).sqrt();
        let mut n_low_peaks = 0_u32;
        if low_max > 1e-4 && self.b_low_hi > self.b_low_lo + 2 {
            let peak_thresh_sq = (0.12 * low_max) * (0.12 * low_max);
            for bin in (self.b_low_lo + 1)..(self.b_low_hi - 1) {
                let c = self.bin_e_pm[bin];
                if c > peak_thresh_sq && c > self.bin_e_pm[bin - 1] && c > self.bin_e_pm[bin + 1] {
                    n_low_peaks += 1;
                }
            }
        }
        let poly_chord_score =
            smoothstep(3.5, 6.0, n_low_peaks as f32) * (1.0 - smoothstep(0.08, 0.28, f23_ratio));
        let inst_target = 1.0 - 0.96 * poly_chord_score;
        let a_inst = if inst_target < self.inst_guard_smooth {
            0.25
        } else {
            0.35
        };
        self.inst_guard_smooth += (inst_target - self.inst_guard_smooth) * a_inst;

        let frame_guard = self.perc_guard_smooth * self.inst_guard_smooth;
        if frame_guard < 0.999 {
            for m in self.mask_raw.iter_mut() {
                *m *= frame_guard;
            }
        }

        // 空间音频（Dolby Atmos JOC 或自动检测到双耳 ITD）自适应权重
        let spatial_now = if is_spatial { 1.0 } else { self.itd_conf };
        self.spatial_detect += (spatial_now - self.spatial_detect) * 0.14;
        let sp = self.spatial_detect;

        // 第五遍：频域 5 点平滑 + 时域平滑 + 混响尾音包络跟踪
        let rev_release = 0.08 - 0.05 * sp;
        for bin in 0..BINS {
            let b_m2 = self.mask_raw[bin.saturating_sub(2)];
            let b_m1 = self.mask_raw[bin.saturating_sub(1)];
            let b_0 = self.mask_raw[bin];
            let b_p1 = self.mask_raw[(bin + 1).min(BINS - 1)];
            let b_p2 = self.mask_raw[(bin + 2).min(BINS - 1)];
            let spectral =
                0.08 * b_m2 + 0.20 * b_m1 + 0.44 * b_0 + 0.20 * b_p1 + 0.08 * b_p2;

            let prev = self.mask_smoothed[bin];
            let alpha = if spectral > prev { 0.76 } else { 0.25 };
            let mask = prev + (spectral - prev) * alpha;
            self.mask_smoothed[bin] = mask;

            let prev_rev = self.reverb_env[bin];
            let rev_a = if mask > prev_rev { 0.65 } else { rev_release };
            self.reverb_env[bin] = prev_rev + (mask - prev_rev) * rev_a;

            let v_inst_e = self.bin_e_pm[bin] * mask;
            let prev_ve = self.vocal_energy_env[bin];
            let ve_a = if v_inst_e > prev_ve { 0.60 } else { 0.030 };
            self.vocal_energy_env[bin] = prev_ve + (v_inst_e - prev_ve) * ve_a;
        }

        // 第六遍：在相位对齐域构建对称人声支路（直达人声 + 空间/立体声混响尾音）
        let dom_lo = 0.54 - 0.34 * sp;
        let dom_hi = 0.80 - 0.32 * sp;
        let reverb_strength = 0.76 + 0.21 * sp;
        let tail_scale = 0.38 + 0.56 * sp;

        for bin in 0..BINS {
            let mask = self.mask_smoothed[bin];
            let rev_c = self.reverb_env[bin];
            let eff_rev_env = if sp > 0.05 {
                let rev_l = self.reverb_env[bin.saturating_sub(1)];
                let rev_r = self.reverb_env[(bin + 1).min(BINS - 1)];
                let dilated = rev_c.max(0.75 * rev_l.max(rev_r));
                rev_c + (dilated - rev_c) * sp
            } else {
                rev_c
            };

            let e_pl = self.smooth_pl[bin];
            let e_pr = self.smooth_pr[bin];
            let e_total = e_pl + e_pr;
            let e_pm = self.bin_e_pm[bin];
            let e_ps = self.bin_e_ps[bin];
            let ml = (e_pl + EPS).sqrt();
            let mr = (e_pr + EPS).sqrt();
            let balance = (1.0 - (ml - mr).abs() / (ml + mr + EPS)).clamp(0.0, 1.0);

            // 能量衰减匹配门：仅在尾音能量低于近期人声峰值时压制混响，保护同频强伴奏
            let tail_energy_match =
                smoothstep(1.45, 0.25, e_total / (self.vocal_energy_env[bin] + 1e-6));
            let tail_suppress =
                (eff_rev_env * tail_energy_match * tail_scale * self.band_weights[bin])
                    .clamp(0.0, 0.95);

            let eff_mid_mask = mask.max(tail_suppress);
            let mid_dom = (e_pm / (e_pm + e_ps + EPS)).clamp(0.0, 1.0);
            let direct_side_rem =
                reverb_strength * mask * smoothstep(dom_lo, dom_hi, mid_dom) * self.band_weights[bin];
            let tail_side_rem = tail_suppress * smoothstep(0.40, 0.75, balance);
            let side_remove = direct_side_rem.max(tail_side_rem).clamp(0.0, 0.96);

            let voc_lp = self.bin_v_cand_l[bin] * eff_mid_mask + self.bin_s_orth_l[bin] * side_remove;
            let voc_rp = self.bin_v_cand_r[bin] * eff_mid_mask + self.bin_s_orth_r[bin] * side_remove;

            let lp = self.buf_l[bin];
            let rp = self.buf_r[bin];
            let acc_lp = lp - voc_lp;
            let acc_rp = rp - voc_rp;
            self.bin_acc_mid[bin] = (acc_lp + acc_rp) * 0.5;
            self.bin_acc_side[bin] = (acc_lp - acc_rp) * 0.5;

            // 暂存对齐域人声支路于 buf_l / buf_r
            self.buf_l[bin] = voc_lp;
            self.buf_r[bin] = voc_rp;
        }

        // 第七遍：八度子带非反相稳态保护（Dolby Atmos 模式下自动收紧阈值，根治诡异空洞空间感）
        let coh_lo = 0.07 - 0.06 * sp;
        let coh_hi = 0.32 - 0.16 * sp;
        let ratio_limit = 0.82 - 0.44 * sp;
        let floor_g = 0.24 - 0.16 * sp;
        for (si, &(lo, hi)) in self.subband_bins.iter().enumerate() {
            let mut in_pm = 0.0_f32;
            let mut in_ps = 0.0_f32;
            let mut out_pm = 0.0_f32;
            let mut out_ps = 0.0_f32;
            for bin in lo..hi {
                in_pm += self.bin_e_pm[bin];
                in_ps += self.bin_e_ps[bin];
                out_pm += self.bin_acc_mid[bin].norm_sqr();
                out_ps += self.bin_acc_side[bin].norm_sqr();
            }
            let in_coh = (in_pm - in_ps) / (in_pm + in_ps + EPS);
            let removed_ratio = ((in_pm - out_pm) / (in_pm + EPS)).clamp(0.0, 1.0);
            let active_w =
                smoothstep(coh_lo, coh_hi, in_coh) * smoothstep(0.10, 0.32, removed_ratio);
            let mut target_g = 1.0_f32;
            if active_w > 0.0 && out_ps > out_pm * ratio_limit + EPS {
                let needed = ((out_pm * ratio_limit) / (out_ps + EPS))
                    .sqrt()
                    .max(floor_g);
                target_g = 1.0 - active_w * (1.0 - needed);
            }
            let prev_g = self.subband_side_gain[si];
            let a_sb = if target_g < prev_g { 0.45 } else { 0.10 };
            let next_g = prev_g + (target_g - prev_g) * a_sb;
            self.subband_side_gain[si] = next_g;
            if next_g < 0.999 {
                let extra_rem = 1.0 - next_g;
                for bin in lo..hi {
                    let delta_side = self.bin_acc_side[bin] * extra_rem;
                    self.buf_l[bin] += delta_side;
                    self.buf_r[bin] -= delta_side;
                }
            }
        }

        // 第八遍：将人声支路反旋回原始左右声道坐标系，并补全共轭对称半区
        for bin in 0..BINS {
            let voc_lp = self.buf_l[bin];
            let voc_rp = self.buf_r[bin];
            let rot_c = self.bin_rot_c[bin];
            let rot_s = self.bin_rot_s[bin];

            // V_L = voc_lp * e^{+j*half_theta}, V_R = voc_rp * e^{-j*half_theta}
            let v_l = Complex32::new(
                voc_lp.re * rot_c - voc_lp.im * rot_s,
                voc_lp.im * rot_c + voc_lp.re * rot_s,
            );
            let v_r = Complex32::new(
                voc_rp.re * rot_c + voc_rp.im * rot_s,
                voc_rp.im * rot_c - voc_rp.re * rot_s,
            );
            self.buf_l[bin] = v_l;
            self.buf_r[bin] = v_r;
            if bin > 0 && bin < FFT_SIZE / 2 {
                let mirror = FFT_SIZE - bin;
                self.buf_l[mirror] = v_l.conj();
                self.buf_r[mirror] = v_r.conj();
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
            self.overlap_voc_l[i] += self.buf_l[i].re * synth_w;
            self.overlap_voc_r[i] += self.buf_r[i].re * synth_w;
        }

        for i in 0..HOP_SIZE {
            self.out_voc_l.push_back(self.overlap_voc_l[i]);
            self.out_voc_r.push_back(self.overlap_voc_r[i]);
        }

        self.overlap_voc_l.copy_within(HOP_SIZE.., 0);
        self.overlap_voc_r.copy_within(HOP_SIZE.., 0);
        self.overlap_voc_l[DELAY_LEN..].fill(0.0);
        self.overlap_voc_r[DELAY_LEN..].fill(0.0);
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

    /// 处理一段解码后的 PCM 缓冲（标准立体声入口）
    /// @param samples - 待修改的交错音频采样切片
    pub fn process(&self, samples: &mut [f32]) {
        self.process_with_spatial(samples, false);
    }

    /// 处理一段解码后的 PCM 缓冲，并传入当前是否处于 Dolby Atmos JOC 空间双耳渲染
    /// @param samples - 待修改的交错音频采样切片
    /// @param is_spatial - 是否正在运行 Dolby Atmos JOC 渲染
    pub fn process_with_spatial(&self, samples: &mut [f32], is_spatial: bool) {
        if samples.is_empty() || self.channels == 0 {
            return;
        }
        let Some(ref mut separator) = *self.separator.lock() else {
            return;
        };
        let enabled = self.settings.is_active();
        let (vocal, accompaniment) = self.settings.gains();
        separator.process_with_options(
            samples,
            self.channels,
            enabled,
            vocal,
            accompaniment,
            is_spatial,
        );
    }
}

/// 计算人声核心频带权重（105Hz 以下底鼓/贝斯与 9.6kHz 以上空气感完整保留，190Hz-5.6kHz 覆盖男女主唱基频与共振峰）
fn compute_vocal_band_weight(freq: f32) -> f32 {
    if freq < 105.0 || freq > 9600.0 {
        0.0
    } else if freq < 190.0 {
        smoothstep(105.0, 190.0, freq)
    } else if freq <= 5600.0 {
        1.0
    } else {
        1.0 - smoothstep(5600.0, 9600.0, freq)
    }
}

/// Hermite 平滑插值曲线，消除硬阈值门控带来的听感毛刺
fn smoothstep(edge0: f32, edge1: f32, x: f32) -> f32 {
    let t = ((x - edge0) / (edge1 - edge0)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

/// 计算采样级指数平滑系数
fn smooth_coeff(sample_rate: u32, seconds: f32) -> f32 {
    let samples = (sample_rate as f32 * seconds).max(1.0);
    1.0 - (-1.0 / samples).exp()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rms(samples: &[f32]) -> f32 {
        let sum: f32 = samples.iter().map(|s| s * s).sum();
        (sum / samples.len().max(1) as f32).sqrt()
    }

    fn stereo_corr(samples: &[f32]) -> f32 {
        let (mut lr, mut l2, mut r2) = (0.0_f32, 0.0_f32, 0.0_f32);
        for pair in samples.chunks_exact(2) {
            lr += pair[0] * pair[1];
            l2 += pair[0] * pair[0];
            r2 += pair[1] * pair[1];
        }
        lr / ((l2 * r2).sqrt() + 1e-6)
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

        feed_stereo_chunks(&mut separator, &mut samples, 333, 0.99, 0.99);

        let skip = rate as usize / 2 * 2;
        let mut max_err = 0.0_f32;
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
        assert!(
            rms(tail) < 0.04,
            "expected center vocal suppressed <= 10%, rms={}",
            rms(tail)
        );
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
            let v_core = (TAU * 440.0 * t).sin() * 0.45 + (TAU * 1320.0 * t).sin() * 0.25;
            let v_reverb = (TAU * 440.0 * (t - 0.0002)).sin() * 0.04;
            let vl = v_core + v_reverb;
            let vr = v_core - v_reverb;
            vocal_only.push(vl);
            vocal_only.push(vr);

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
        assert!(
            level > 0.38,
            "bass + side accompaniment was attenuated: {level}"
        );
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
        assert!(
            rms(tail) < 0.05,
            "side signal leaked into vocal-only output: {}",
            rms(tail)
        );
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
        assert!(
            rms(tail) > 0.35,
            "center vocal attenuated too much: {}",
            rms(tail)
        );
    }

    #[test]
    fn high_mid_vocal_formant_is_deeply_suppressed_without_harshness() {
        let rate = 48_000;
        let mut separator = VocalSeparator::new(rate, 2);
        let frames = rate as usize * 2;
        let mut samples = Vec::with_capacity(frames * 2);
        for i in 0..frames {
            let t = i as f32 / rate as f32;
            let v =
                (TAU * 3200.0 * t).sin() * 0.5 + (TAU * 3200.0 * (t - 0.00015)).sin() * 0.05;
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
            let v = (TAU * 520.0 * t).sin() * 0.42 + (TAU * 1560.0 * t).sin() * 0.22;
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
            rms(&samples[frames..]) / rms(&vec![0.5_f32; 2])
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
            let v = (TAU * 1000.0 * t).sin() * 0.42 + (TAU * 2500.0 * t).sin() * 0.22;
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
            let v_dry = (TAU * 330.0 * t).sin() * 0.42 + (TAU * 1980.0 * t).sin() * 0.24;
            let v_rev = (TAU * 330.0 * t).cos() * 0.08 + (TAU * 1980.0 * t).cos() * 0.05;
            let vl = v_dry + v_rev;
            let vr = v_dry - v_rev;
            vocal_only.push(vl);
            vocal_only.push(vr);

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
        let bgm_preservation =
            rms(&acc_proc[tail_start..]) / rms(&acc_only[tail_start..]).max(1e-6);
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

        // 开启态拉回 1.0 仍保持管线活跃，避免滑块拉顶反复复位产生咔哒声
        settings.set(true, 1.0, 1.0);
        assert!(settings.is_active());
        assert_eq!(settings.gains(), (1.0, 1.0));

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
        let corr = stereo_corr(tail);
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
            let v_mid = (TAU * 680.0 * t).sin() * 0.44 + (TAU * 2040.0 * t).sin() * 0.24;
            let v_side =
                (TAU * 680.0 * t + 0.8).sin() * 0.14 + (TAU * 2040.0 * t + 0.9).sin() * 0.09;
            let bgm_mid = (TAU * 120.0 * t).sin() * 0.28 + (TAU * 920.0 * t).sin() * 0.12;
            let bgm_side = (TAU * 925.0 * t + 1.4).sin() * 0.08;
            samples.push(v_mid + v_side + bgm_mid + bgm_side);
            samples.push(v_mid - v_side + bgm_mid - bgm_side);
        }
        feed_stereo_chunks(&mut separator, &mut samples, 512, 0.0, 1.0);
        let corr = stereo_corr(&samples[frames..]);
        assert!(
            corr >= -0.15,
            "vocal suppression tipped output into hollow anti-phase stereo: corr={corr:.4}"
        );
    }

    #[test]
    fn dolby_atmos_binaural_vocal_suppresses_without_hollow_antiphase_ghost() {
        let rate = 48_000;
        let frames = rate as usize * 2;
        let itd = 0.00012_f32; // ~0.12ms HRTF ITD
        let voc_fn = |tau: f32| -> f32 {
            let vib = 0.008 * (TAU * 5.5 * tau).sin();
            let u = tau + vib;
            (TAU * 360.0 * u).sin() * 0.40
                + (TAU * 1080.0 * u).sin() * 0.28
                + (TAU * 2520.0 * u).sin() * 0.16
        };

        let mut voc_samples = Vec::with_capacity(frames * 2);
        let mut mix_samples = Vec::with_capacity(frames * 2);
        for i in 0..frames {
            let t = i as f32 / rate as f32;
            let vl = voc_fn(t);
            let vr = voc_fn((t - itd).max(0.0));
            let rev_l =
                0.10 * voc_fn((t - 0.019).max(0.0)) + 0.07 * voc_fn((t - 0.037).max(0.0));
            let rev_r =
                0.10 * voc_fn((t - 0.027).max(0.0)) - 0.07 * voc_fn((t - 0.043).max(0.0));
            let l = vl + rev_l;
            let r = vr + rev_r;
            voc_samples.push(l);
            voc_samples.push(r);

            let bass = (TAU * 90.0 * t).sin() * 0.25;
            let pad_l = (TAU * 600.0 * t).sin() * 0.14;
            let pad_r = (TAU * 604.0 * t + 0.5).sin() * 0.14;
            mix_samples.push(l + bass + pad_l);
            mix_samples.push(r + bass + pad_r);
        }

        let in_rms = rms(&voc_samples[frames..]);
        let mut sep_voc = VocalSeparator::new(rate, 2);
        for chunk in voc_samples.chunks_mut(512 * 2) {
            sep_voc.process_with_options(chunk, 2, true, 0.0, 1.0, true);
        }
        let residual = rms(&voc_samples[frames..]) / in_rms.max(1e-6);
        assert!(
            residual < 0.15,
            "Dolby Atmos ITD vocal + binaural reverb was not suppressed cleanly: residual={residual:.4}"
        );

        let mut sep_mix = VocalSeparator::new(rate, 2);
        for chunk in mix_samples.chunks_mut(512 * 2) {
            sep_mix.process_with_options(chunk, 2, true, 0.0, 1.0, true);
        }
        let corr = stereo_corr(&mix_samples[frames..]);
        assert!(
            corr >= 0.20,
            "Dolby Atmos mix left eerie anti-phase ghost: corr={corr:.4}"
        );
    }

    #[test]
    fn pure_instrumental_centered_piano_chords_are_preserved() {
        let rate = 48_000;
        let mut separator = VocalSeparator::new(rate, 2);
        let frames = rate as usize * 2;
        let mut samples = Vec::with_capacity(frames * 2);
        let notes = [196.0_f32, 261.63, 329.63, 392.0, 440.0, 523.25];
        for i in 0..frames {
            let t = i as f32 / rate as f32;
            let mut chord = 0.0_f32;
            for &f in &notes {
                chord += (TAU * f * t).sin() * 0.10 + (TAU * f * 2.0 * t).sin() * 0.03;
            }
            samples.push(chord);
            samples.push(chord);
        }
        let in_rms = rms(&samples[frames..]);
        feed_stereo_chunks(&mut separator, &mut samples, 512, 0.0, 1.0);
        let preservation = rms(&samples[frames..]) / in_rms.max(1e-6);
        assert!(
            preservation >= 0.85,
            "pure instrumental centered piano chords were over-attenuated: ratio={preservation:.4}"
        );
    }

    #[test]
    fn enabling_and_sweeping_vocal_gain_has_no_dropout_or_click() {
        let rate = 48_000;
        let mut separator = VocalSeparator::new(rate, 2);
        let frames = rate as usize * 2;
        let mut samples = Vec::with_capacity(frames * 2);
        for i in 0..frames {
            let t = i as f32 / rate as f32;
            let v = (TAU * 520.0 * t).sin() * 0.35;
            let bgm = (TAU * 95.0 * t).sin() * 0.35;
            samples.push(v + bgm);
            samples.push(v + bgm);
        }

        // 前 0.5s 旁路，随后开启并连续扫频拖动人声滑块 1.0 -> 0.0 -> 1.0
        for (idx, chunk) in samples.chunks_mut(256 * 2).enumerate() {
            let t_sec = (idx * 256) as f32 / rate as f32;
            if t_sec < 0.5 {
                separator.process_with_options(chunk, 2, false, 1.0, 1.0, false);
            } else {
                let sweep = (1.0 - ((t_sec - 0.5) * 1.3).min(1.0)).max(0.0);
                separator.process_with_options(chunk, 2, true, sweep, 1.0, false);
            }
        }

        // 检查开启瞬间前后无静音断层，且相邻样本无爆音跳变
        let edge_start = (rate as usize / 2 - 512) * 2;
        let edge_end = (rate as usize / 2 + 4096) * 2;
        let mut max_delta = 0.0_f32;
        for i in (edge_start + 2)..edge_end {
            let delta = (samples[i] - samples[i - 2]).abs();
            max_delta = max_delta.max(delta);
        }
        assert!(
            max_delta < 0.25,
            "enabling or sweeping vocal gain caused a click/jump: max_delta={max_delta:.4}"
        );
        // 确认开启后的 32ms 窗口内音频能量连续，没有 0 填充断层
        let post_enable_rms = rms(&samples[(rate as usize / 2 * 2)..(rate as usize / 2 + 1536) * 2]);
        assert!(
            post_enable_rms > 0.20,
            "enabling karaoke caused a silence dropout: rms={post_enable_rms:.4}"
        );
    }
}
