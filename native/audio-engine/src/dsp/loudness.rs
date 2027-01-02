//! 实时响度分析器，基于 ITU-R BS.1770-4 K 加权响度（LUFS）动态计算归一化增益
//!
//! 用于没有 ReplayGain / R128 标签的音频（如在线歌曲），在解码过程中实时测量人耳感知响度，
//! 结合双门限积分响度与短时响度保护，将不同动态和频响倾向的曲目统一对齐到 -14 LUFS

use std::f64::consts::PI;

/// 统一目标感知响度（LUFS），对齐主流流媒体响度标准
pub const TARGET_LUFS: f64 = -14.0;

/// 绝对门限（LUFS）：忽略静音、底噪与极弱淡入段，避免开头静音把增益拉爆
const ABSOLUTE_GATE_LUFS: f64 = -55.0;

/// 相对门限偏移（LU）：参照 EBU R128，在未门限均值下方 10 LU 以下的极弱乐段不拉低整曲积分响度
const RELATIVE_GATE_OFFSET_LU: f64 = 10.0;

/// 初始无积分记录阶段的有效门限（LUFS），防止极弱前奏噪声引发大幅增益抬升
const STARTUP_GATE_LUFS: f64 = -48.0;

/// 积分响度直方图下界（LUFS）
const HIST_MIN_LUFS: f64 = -70.0;

/// 积分响度直方图上界（LUFS）
const HIST_MAX_LUFS: f64 = 5.0;

/// 积分响度直方图桶数（0.5 LU 分辨率，固定有界内存）
const HIST_BINS: usize = 150;

/// 步进窗口时长（秒）：标准 EBU R128 100ms 步进
const HOP_DURATION_SECS: f64 = 0.1;

/// 瞬时窗口步数：4 × 100ms = 400ms
const MOMENTARY_HOPS: usize = 4;

/// 短时窗口步数：30 × 100ms = 3.0s
const SHORT_TERM_HOPS: usize = 30;

/// 启动快速收敛阶段的有效步数（约 0.5 秒有声信号）
const STARTUP_HOPS: u32 = 5;

/// 启动期向下衰减平滑系数（每 100ms，快速压住高响度曲目开头）
const STARTUP_ATTACK_ALPHA: f32 = 0.55;

/// 启动期向上抬升平滑系数（每 100ms，柔和抬升低响度曲目）
const STARTUP_RELEASE_ALPHA: f32 = 0.30;

/// 稳态向下衰减平滑系数（每 100ms，副歌突入时迅速平顺回落）
const STEADY_ATTACK_ALPHA: f32 = 0.22;

/// 稳态向上抬升平滑系数（每 100ms，极轻柔恢复，杜绝呼吸抽吸感）
const STEADY_RELEASE_ALPHA: f32 = 0.06;

/// 短时响度相对积分响度的安全裕量（LU），既保留副歌自然张力又防止前奏转副歌过响
const SHORT_TERM_GUARD_MARGIN_LU: f64 = 1.5;

/// 瞬时响度相对积分响度的突发保护裕量（LU）
const MOMENTARY_GUARD_MARGIN_LU: f64 = 4.0;

/// 块级突发保护阈值（超出目标响度的 LU），避免高增益下突然进入高响度段落产生爆音
const CHUNK_GUARD_HEADROOM_LU: f64 = 4.0;

/// 普通立体声最大增益上限（约 +9.5 dB），保留动态余量并避免放大底噪
pub const MAX_GAIN: f32 = 3.0;

/// Dolby Atmos (E-AC-3 JOC) 最大增益上限（支持高动态全景声追踪 -14 LUFS 目标响度）
const ATMOS_MAX_GAIN: f32 = 6.0;

/// 最小增益下限（-20 dB）
pub const MIN_GAIN: f32 = 0.1;

/// 只读 `process` 接口使用的峰值保护余量
#[cfg(test)]
const PEAK_HEADROOM: f32 = 0.95;

/// 软限幅拐点阈值（以下严格线性保持透明动态）
const SOFT_LIMIT_KNEE: f32 = 0.85;

/// 软限幅最大安全上限
const SOFT_LIMIT_CEILING: f32 = 0.96;

/// 二阶 IIR 滤波器系数（归一化 `a0 = 1`）
#[derive(Clone, Copy)]
struct BiquadCoeffs {
    b0: f64,
    b1: f64,
    b2: f64,
    a1: f64,
    a2: f64,
}

/// 二阶 IIR 转置直接 II 型状态（f64 保证高采样率低频截止的数值稳定性）
#[derive(Clone, Copy, Default)]
struct BiquadState {
    z1: f64,
    z2: f64,
}

impl BiquadState {
    /// 处理单个样本并更新内部延迟状态
    /// @param x - 输入样本
    /// @param c - 滤波器系数
    /// @returns 滤波后输出样本
    #[inline]
    fn process(&mut self, x: f64, c: &BiquadCoeffs) -> f64 {
        let y = c.b0 * x + self.z1;
        self.z1 = c.b1 * x - c.a1 * y + self.z2;
        self.z2 = c.b2 * x - c.a2 * y;
        y
    }
}

/// ITU-R BS.1770-4 两级 K 加权滤波器组（高频架式预加重 + RLB 低频滚降）
struct KWeightFilter {
    stage1: BiquadCoeffs,
    stage2: BiquadCoeffs,
    states1: Vec<BiquadState>,
    states2: Vec<BiquadState>,
    channel_weights: Vec<f64>,
}

impl KWeightFilter {
    /// 按指定采样率与声道数构造双线性变换 K 加权滤波器
    /// @param sample_rate - 音频采样率（Hz）
    /// @param channels - 交错声道数
    /// @returns 初始化完成的 K 加权滤波器组
    fn new(sample_rate: u32, channels: usize) -> Self {
        let fs = sample_rate.max(8_000) as f64;
        let stage1 = design_pre_filter(fs);
        let stage2 = design_rlb_filter(fs);
        let channel_weights = bs1770_channel_weights(channels);
        Self {
            stage1,
            stage2,
            states1: vec![BiquadState::default(); channels],
            states2: vec![BiquadState::default(); channels],
            channel_weights,
        }
    }

    /// 计算单帧多声道样本的 K 加权瞬时功率之和
    /// @param frame - 单帧交错样本切片
    /// @returns 按 BS.1770 声道权重加权后的能量平方和
    #[inline]
    fn process_frame_power(&mut self, frame: &[f32]) -> f64 {
        let mut power = 0.0;
        for (ch, &sample) in frame.iter().enumerate() {
            let weight = self.channel_weights[ch];
            if weight <= 0.0 {
                continue;
            }
            let x = sample as f64;
            let mid = self.states1[ch].process(x, &self.stage1);
            let y = self.states2[ch].process(mid, &self.stage2);
            power += weight * y * y;
        }
        power
    }
}

/// 生成 ITU-R BS.1770-4 第一级高频架式滤波器系数（约 1682 Hz 起 +4 dB）
/// @param fs - 采样率（Hz）
/// @returns 归一化二阶滤波器系数
fn design_pre_filter(fs: f64) -> BiquadCoeffs {
    const F0: f64 = 1681.974450955533;
    const GAIN_DB: f64 = 3.999843853973347;
    const Q: f64 = 0.7071752369554196;

    let k = (PI * F0 / fs).tan();
    let vh = 10.0_f64.powf(GAIN_DB / 20.0);
    let vb = vh.powf(0.4996667741545416);
    let a0 = 1.0 + k / Q + k * k;
    BiquadCoeffs {
        b0: (vh + vb * k / Q + k * k) / a0,
        b1: 2.0 * (k * k - vh) / a0,
        b2: (vh - vb * k / Q + k * k) / a0,
        a1: 2.0 * (k * k - 1.0) / a0,
        a2: (1.0 - k / Q + k * k) / a0,
    }
}

/// 生成 ITU-R BS.1770-4 第二级 RLB 高通滤波器系数（约 38.1 Hz 滚降次低频与直流）
/// @param fs - 采样率（Hz）
/// @returns 归一化二阶滤波器系数
fn design_rlb_filter(fs: f64) -> BiquadCoeffs {
    const F0: f64 = 38.13547087602444;
    const Q: f64 = 0.5003270373238773;

    let k = (PI * F0 / fs).tan();
    let a0 = 1.0 + k / Q + k * k;
    BiquadCoeffs {
        b0: 1.0 / a0,
        b1: -2.0 / a0,
        b2: 1.0 / a0,
        a1: 2.0 * (k * k - 1.0) / a0,
        a2: (1.0 - k / Q + k * k) / a0,
    }
}

/// 按 ITU-R BS.1770-4 返回各声道响度权重（LFE 为 0，环绕声道为 1.41）
/// @param channels - 输出声道数
/// @returns 各声道功率权重向量
fn bs1770_channel_weights(channels: usize) -> Vec<f64> {
    match channels {
        1 => vec![1.0],
        2 => vec![1.0, 1.0],
        3 => vec![1.0, 1.0, 1.0],
        4 => vec![1.0, 1.0, 1.41, 1.41],
        5 => vec![1.0, 1.0, 1.0, 1.41, 1.41],
        6 => vec![1.0, 1.0, 1.0, 0.0, 1.41, 1.41],
        8 => vec![1.0, 1.0, 1.0, 0.0, 1.41, 1.41, 1.41, 1.41],
        n => vec![1.0; n],
    }
}

/// 将 K 加权声道功率和转换为 LUFS
/// @param power - 加权均方功率和
/// @returns 感知响度（LUFS）
#[inline]
fn power_to_lufs(power: f64) -> f64 {
    if power <= 1e-12 {
        -120.0
    } else {
        -0.691 + 10.0 * power.log10()
    }
}

/// 将 LUFS 值映射到直方图桶索引
/// @param lufs - 感知响度（LUFS）
/// @returns 裁剪到 `[0, HIST_BINS - 1]` 的桶索引
#[inline]
fn lufs_to_bin(lufs: f64) -> usize {
    let clamped = lufs.clamp(HIST_MIN_LUFS, HIST_MAX_LUFS - 1e-6);
    let ratio = (clamped - HIST_MIN_LUFS) / (HIST_MAX_LUFS - HIST_MIN_LUFS);
    ((ratio * HIST_BINS as f64) as usize).min(HIST_BINS - 1)
}

/// 返回直方图桶对应的中心 LUFS 值
/// @param bin - 桶索引
/// @returns 桶中心响度（LUFS）
#[inline]
fn bin_center_lufs(bin: usize) -> f64 {
    let width = (HIST_MAX_LUFS - HIST_MIN_LUFS) / HIST_BINS as f64;
    HIST_MIN_LUFS + (bin as f64 + 0.5) * width
}

/// 实时响度分析器（ITU-R BS.1770-4 K 加权 + EBU R128 双门限积分与短时响度保护）
pub struct LoudnessAnalyzer {
    /// 交错声道数
    channels: usize,
    /// 每个 100ms 步进窗口的帧数
    hop_frames: usize,
    /// K 加权滤波器组
    k_weight: KWeightFilter,
    /// 当前 100ms 步进窗口的加权能量累加器
    hop_energy_sum: f64,
    /// 当前 100ms 步进窗口已累加帧数
    hop_frame_count: usize,
    /// 最近 3 秒（30 × 100ms）步进均方功率环形缓冲
    hop_ring: [f64; SHORT_TERM_HOPS],
    /// 环形缓冲写入指针
    hop_ring_pos: usize,
    /// 环形缓冲已填充步数
    hop_ring_len: usize,
    /// EBU R128 积分响度直方图各桶计数
    hist_counts: [u32; HIST_BINS],
    /// EBU R128 积分响度直方图各桶功率累加
    hist_power_sums: [f64; HIST_BINS],
    /// 超过绝对门限的总块数
    hist_total_count: u64,
    /// 超过绝对门限的总功率和
    hist_total_power: f64,
    /// 已完成的有效有声步进计数
    valid_hops: u32,
    /// 平滑后的当前目标增益
    current_gain: f32,
    /// 上一块结尾实际施加的增益，用于块内帧级线性插值消除接缝咔嗒声
    applied_gain: f32,
    /// 是否已处理过至少一块输出样本
    has_applied_chunk: bool,
    /// 是否有 ReplayGain / 固定归一化增益（有则跳过实时分析）
    has_replay_gain: bool,
    /// 是否为 Dolby Atmos (E-AC-3 JOC) 音轨
    atmos_mode: bool,
}

impl LoudnessAnalyzer {
    /// 按目标采样率与声道数初始化 K 加权响度分析器
    /// @param sample_rate - 播放输出采样率（Hz）
    /// @param channels - 播放输出声道数
    /// @returns 响度分析器实例
    pub fn new(sample_rate: u32, channels: u16) -> Self {
        let channels = usize::from(channels).max(1);
        let hop_frames = ((sample_rate.max(8_000) as f64) * HOP_DURATION_SECS)
            .round()
            .max(1.0) as usize;
        Self {
            channels,
            hop_frames,
            k_weight: KWeightFilter::new(sample_rate, channels),
            hop_energy_sum: 0.0,
            hop_frame_count: 0,
            hop_ring: [0.0; SHORT_TERM_HOPS],
            hop_ring_pos: 0,
            hop_ring_len: 0,
            hist_counts: [0; HIST_BINS],
            hist_power_sums: [0.0; HIST_BINS],
            hist_total_count: 0,
            hist_total_power: 0.0,
            valid_hops: 0,
            current_gain: 1.0,
            applied_gain: 1.0,
            has_applied_chunk: false,
            has_replay_gain: false,
            atmos_mode: false,
        }
    }

    /// 获取当前模式允许的最大增益
    /// @returns 最大线性增益倍数
    fn max_gain(&self) -> f32 {
        if self.atmos_mode {
            ATMOS_MAX_GAIN
        } else {
            MAX_GAIN
        }
    }

    /// 标记当前是否为 Dolby Atmos (E-AC-3 JOC) 音轨
    /// @param atmos - 是否启用全景声高动态增益范围
    pub fn set_atmos_mode(&mut self, atmos: bool) {
        self.atmos_mode = atmos;
    }

    /// 设置初始归一化增益（如 E-AC-3 JOC 预设 2.2，加快冷启动收敛）
    /// @param gain - 初始线性增益
    pub fn set_initial_gain(&mut self, gain: f32) {
        if gain.is_finite() {
            let clamped = gain.clamp(MIN_GAIN, self.max_gain());
            self.current_gain = clamped;
            self.applied_gain = clamped;
        }
    }

    /// 标记该曲目已有 ReplayGain 标签或固定增益，跳过实时分析
    /// @param has - 是否跳过实时响度分析
    pub fn set_has_replay_gain(&mut self, has: bool) {
        self.has_replay_gain = has;
    }

    /// 计算最近 `count` 个步进窗口的平均 K 加权功率
    /// @param count - 要平均的最近步数
    /// @returns 平均加权功率
    fn recent_mean_power(&self, count: usize) -> f64 {
        let n = count.min(self.hop_ring_len);
        if n == 0 {
            return 0.0;
        }
        let mut sum = 0.0;
        for offset in 1..=n {
            let idx = (self.hop_ring_pos + SHORT_TERM_HOPS - offset) % SHORT_TERM_HOPS;
            sum += self.hop_ring[idx];
        }
        sum / n as f64
    }

    /// 计算 EBU R128 双门限积分响度（绝对门限 + -10 LU 相对门限）
    /// @returns 当前曲目门限积分响度（LUFS），尚无有效块时返回 None
    fn integrated_lufs(&self) -> Option<f64> {
        if self.hist_total_count == 0 {
            return None;
        }
        let ungated_mean = self.hist_total_power / self.hist_total_count as f64;
        let relative_gate = power_to_lufs(ungated_mean) - RELATIVE_GATE_OFFSET_LU;

        let mut gated_power = 0.0;
        let mut gated_count = 0_u64;
        for bin in 0..HIST_BINS {
            let count = self.hist_counts[bin];
            if count > 0 && bin_center_lufs(bin) >= relative_gate {
                gated_power += self.hist_power_sums[bin];
                gated_count += u64::from(count);
            }
        }
        if gated_count > 0 {
            Some(power_to_lufs(gated_power / gated_count as f64))
        } else {
            Some(power_to_lufs(ungated_mean))
        }
    }

    /// 按对数（dB）域以非对称攻放系数平滑更新当前增益
    /// @param target_gain - 目标线性增益
    /// @param alpha - 本次平滑步进系数（0..1）
    fn smooth_gain_toward(&mut self, target_gain: f32, alpha: f32) {
        let clamped_target = target_gain.clamp(MIN_GAIN, self.max_gain());
        let cur_db = 20.0 * self.current_gain.max(MIN_GAIN).log10();
        let tgt_db = 20.0 * clamped_target.max(MIN_GAIN).log10();
        let next_db = cur_db + alpha * (tgt_db - cur_db);
        self.current_gain = 10.0_f32
            .powf(next_db / 20.0)
            .clamp(MIN_GAIN, self.max_gain());
    }

    /// 写入一个已完成的 100ms 步进功率并更新双门限积分响度与平滑增益
    /// @param hop_power - 当前 100ms 步进窗口的 K 加权均方功率
    fn push_hop(&mut self, hop_power: f64) {
        self.hop_ring[self.hop_ring_pos] = hop_power;
        self.hop_ring_pos = (self.hop_ring_pos + 1) % SHORT_TERM_HOPS;
        if self.hop_ring_len < SHORT_TERM_HOPS {
            self.hop_ring_len += 1;
        }

        let momentary_power = self.recent_mean_power(MOMENTARY_HOPS);
        let momentary_lufs = power_to_lufs(momentary_power);
        if momentary_lufs < ABSOLUTE_GATE_LUFS {
            return;
        }

        if self.hop_ring_len >= MOMENTARY_HOPS {
            let bin = lufs_to_bin(momentary_lufs);
            self.hist_counts[bin] = self.hist_counts[bin].saturating_add(1);
            self.hist_power_sums[bin] += momentary_power;
            self.hist_total_count = self.hist_total_count.saturating_add(1);
            self.hist_total_power += momentary_power;
        }

        let effective_lufs = if let Some(integrated) = self.integrated_lufs() {
            let short_term_lufs = power_to_lufs(self.recent_mean_power(SHORT_TERM_HOPS));
            integrated
                .max(short_term_lufs - SHORT_TERM_GUARD_MARGIN_LU)
                .max(momentary_lufs - MOMENTARY_GUARD_MARGIN_LU)
        } else if momentary_lufs >= STARTUP_GATE_LUFS {
            momentary_lufs
        } else {
            return;
        };

        let target_gain = 10.0_f64.powf((TARGET_LUFS - effective_lufs) / 20.0) as f32;
        let is_startup = self.valid_hops < STARTUP_HOPS;
        let is_attack = target_gain < self.current_gain;
        let alpha = match (is_startup, is_attack) {
            (true, true) => STARTUP_ATTACK_ALPHA,
            (true, false) => STARTUP_RELEASE_ALPHA,
            (false, true) => STEADY_ATTACK_ALPHA,
            (false, false) => STEADY_RELEASE_ALPHA,
        };
        self.smooth_gain_toward(target_gain, alpha);
        self.valid_hops = self.valid_hops.saturating_add(1);
    }

    /// 扫描当前解码块更新 K 加权响度状态，并对冷启动高响度或长块突入高潮提供即时防爆保护
    /// @param samples - 当前解码块交错样本
    /// @returns `(当前平滑增益, 当前块绝对峰值)`
    fn analyze_chunk(&mut self, samples: &[f32]) -> (f32, f32) {
        if self.has_replay_gain {
            return (1.0, 0.0);
        }

        let mut peak = 0.0_f32;
        let mut chunk_energy = 0.0_f64;
        let mut chunk_frames = 0_usize;

        for frame in samples.chunks_exact(self.channels) {
            for &sample in frame {
                peak = peak.max(sample.abs());
            }
            let frame_power = self.k_weight.process_frame_power(frame);
            chunk_energy += frame_power;
            chunk_frames += 1;
            self.hop_energy_sum += frame_power;
            self.hop_frame_count += 1;

            if self.hop_frame_count >= self.hop_frames {
                let hop_power = self.hop_energy_sum / self.hop_frame_count as f64;
                self.hop_energy_sum = 0.0;
                self.hop_frame_count = 0;
                self.push_hop(hop_power);
            }
        }

        // 首块高响度或持续 >=50ms 的突发高潮立即平滑压低，避免开头或前奏转副歌首帧过响；
        // 短于 50ms 的孤立鼓点瞬态由软限幅透明吸收，不拉垮稳态增益
        if chunk_frames > 0 {
            let chunk_power = chunk_energy / chunk_frames as f64;
            let chunk_lufs = power_to_lufs(chunk_power);
            if chunk_lufs >= STARTUP_GATE_LUFS {
                let projected_lufs = chunk_lufs + 20.0 * f64::from(self.current_gain).log10();
                if self.valid_hops == 0 && projected_lufs > TARGET_LUFS + 1.5 {
                    let initial_target = 10.0_f64.powf((TARGET_LUFS - chunk_lufs) / 20.0) as f32;
                    self.smooth_gain_toward(initial_target, 0.85);
                } else if chunk_frames >= self.hop_frames / 2
                    && projected_lufs > TARGET_LUFS + CHUNK_GUARD_HEADROOM_LU
                {
                    let guard_target =
                        10.0_f64.powf((TARGET_LUFS + 2.0 - chunk_lufs) / 20.0) as f32;
                    if guard_target < self.current_gain {
                        self.smooth_gain_toward(guard_target, 0.35);
                    }
                }
            }
        }

        (self.current_gain, peak)
    }

    /// 输入一批采样（交错格式），更新响度测量并返回受本块峰值约束的安全增益
    /// @param samples - 当前块交错样本（只读）
    /// @returns 峰值安全线性增益
    #[cfg(test)]
    pub fn process(&mut self, samples: &[f32]) -> f32 {
        if self.has_replay_gain {
            return 1.0;
        }
        let (gain, peak) = self.analyze_chunk(samples);
        if peak > 1e-6 {
            gain.min(PEAK_HEADROOM / peak)
        } else {
            gain
        }
    }

    /// 更新 K 加权响度增益，以帧级平滑插值缩放并施加透明软限幅，避免高动态曲目被瞬态峰值锁死响度
    /// @param samples - 原地缩放的交错样本切片
    /// @returns 本块结尾生效的线性归一化增益
    pub fn process_and_apply(&mut self, samples: &mut [f32]) -> f32 {
        if self.has_replay_gain || samples.is_empty() {
            return 1.0;
        }
        let (end_gain, _peak) = self.analyze_chunk(samples);
        let start_gain = if self.has_applied_chunk {
            self.applied_gain
        } else {
            self.has_applied_chunk = true;
            end_gain
        };
        let frames = samples.len() / self.channels;
        if frames == 0 {
            return end_gain;
        }
        let step = if frames > 1 {
            (end_gain - start_gain) / (frames - 1) as f32
        } else {
            0.0
        };
        for (frame_idx, frame) in samples.chunks_exact_mut(self.channels).enumerate() {
            let gain = start_gain + step * frame_idx as f32;
            for sample in frame {
                *sample = soft_limit(*sample * gain);
            }
        }
        self.applied_gain = end_gain;
        end_gain
    }

    /// 专用于 Dolby Atmos 音轨：复用统一的 K 加权响度与平滑软限幅处理
    /// @param samples - 原地缩放的交错样本切片
    /// @returns 本块结尾生效的线性归一化增益
    #[cfg(test)]
    pub fn process_atmos_and_apply(&mut self, samples: &mut [f32]) -> f32 {
        self.process_and_apply(samples)
    }
}

/// 分段平滑软限幅器：`<= 0.85` 严格线性，上方通过双曲正切柔和压缩至 `0.96`
/// @param sample - 增益放大后的单声道样本值
/// @returns 防削波处理后的样本值
pub fn soft_limit(sample: f32) -> f32 {
    let abs = sample.abs();
    if abs <= SOFT_LIMIT_KNEE {
        return sample;
    }
    let headroom = SOFT_LIMIT_CEILING - SOFT_LIMIT_KNEE;
    let compressed = SOFT_LIMIT_KNEE + headroom * ((abs - SOFT_LIMIT_KNEE) / headroom).tanh();
    compressed.copysign(sample)
}

#[cfg(test)]
#[path = "tests/loudness.rs"]
mod tests;
