//! 实时响度分析器，基于 RMS 动态计算归一化增益。
//!
//! 用于没有 ReplayGain 标签的音频（如在线歌曲），在解码过程中实时测量响度，
//! 自动将音量归一化到目标响度水平。

/// 目标 RMS 响度（线性值），约 -14 dBFS
const TARGET_RMS: f32 = 0.2;

/// 正常 RMS 窗口时长（秒）
const WINDOW_DURATION_SECS: f32 = 0.4;

/// 初始快速收敛窗口时长（秒），让开头快速获得增益
const INITIAL_WINDOW_DURATION_SECS: f32 = 0.1;

/// 初始快速收敛的增益平滑因子
const INITIAL_SMOOTHING: f32 = 0.4;

/// 正常增益平滑因子
const NORMAL_SMOOTHING: f32 = 0.08;

/// 普通立体声最大增益上限，保持原有听感与动态余量
const MAX_GAIN: f32 = 3.0;

/// Dolby Atmos (E-AC-3 JOC) 最大增益上限（支持高动态全景声追踪 -14 dBFS 目标响度）
const ATMOS_MAX_GAIN: f32 = 6.0;

/// 最小增益下限
const MIN_GAIN: f32 = 0.1;

/// 峰值保护余量，给后续 EQ 和设备转换留一点空间
const PEAK_HEADROOM: f32 = 0.95;

/// 软限幅拐点阈值（以下全线性保持透明动态）
const SOFT_LIMIT_KNEE: f32 = 0.85;

/// 软限幅最大安全上限
const SOFT_LIMIT_CEILING: f32 = 0.96;

/// 初始快速收敛阶段的窗口数
const INITIAL_WINDOWS: u32 = 3;

/// 实时响度分析器
pub struct LoudnessAnalyzer {
    /// 正常窗口的交错样本数
    window_size: usize,
    /// 初始窗口的交错样本数
    initial_window_size: usize,
    /// 平方和累加器
    sum_squares: f64,
    /// 当前窗口内的采样数
    sample_count: usize,
    /// 平滑后的当前增益
    current_gain: f32,
    /// 是否有 ReplayGain 标签（有则跳过实时分析）
    has_replay_gain: bool,
    /// 是否为 Dolby Atmos (E-AC-3 JOC) 音轨
    atmos_mode: bool,
    /// 已完成的窗口计数（用于区分初始收敛和稳态）
    windows_completed: u32,
}

impl LoudnessAnalyzer {
    /// 按目标采样率/声道数推算窗口尺寸
    pub fn new(sample_rate: u32, channels: u16) -> Self {
        let samples_per_sec = sample_rate as f32 * channels as f32;
        Self {
            window_size: (samples_per_sec * WINDOW_DURATION_SECS) as usize,
            initial_window_size: (samples_per_sec * INITIAL_WINDOW_DURATION_SECS) as usize,
            sum_squares: 0.0,
            sample_count: 0,
            current_gain: 1.0,
            has_replay_gain: false,
            atmos_mode: false,
            windows_completed: 0,
        }
    }

    /// 获取当前模式允许的最大增益
    fn max_gain(&self) -> f32 {
        if self.atmos_mode {
            ATMOS_MAX_GAIN
        } else {
            MAX_GAIN
        }
    }

    /// 标记当前是否为 Dolby Atmos (E-AC-3 JOC) 音轨
    pub fn set_atmos_mode(&mut self, atmos: bool) {
        self.atmos_mode = atmos;
    }

    /// 设置初始归一化增益（如 E-AC-3 JOC 预设 2.2，加快冷启动收敛）
    pub fn set_initial_gain(&mut self, gain: f32) {
        if gain.is_finite() {
            self.current_gain = gain.clamp(MIN_GAIN, self.max_gain());
        }
    }

    /// 标记该曲目已有 ReplayGain 标签，跳过实时分析
    pub fn set_has_replay_gain(&mut self, has: bool) {
        self.has_replay_gain = has;
    }

    /// 累积窗口平方和并按 RMS 平滑更新内部增益，避免瞬态峰值永久压低稳态增益
    fn update_rms_gain(&mut self, samples: &[f32]) -> (f32, f32) {
        if self.has_replay_gain {
            return (1.0, 0.0);
        }

        let mut peak = 0.0_f32;
        for &sample in samples {
            peak = peak.max(sample.abs());
            self.sum_squares += (sample as f64) * (sample as f64);
            self.sample_count += 1;
        }

        // 初始阶段用更小的窗口快速收敛
        let is_initial = self.windows_completed < INITIAL_WINDOWS;
        let window = if is_initial {
            self.initial_window_size
        } else {
            self.window_size
        };
        let smoothing = if is_initial {
            INITIAL_SMOOTHING
        } else {
            NORMAL_SMOOTHING
        };

        if self.sample_count >= window {
            let rms = (self.sum_squares / self.sample_count as f64).sqrt() as f32;

            if rms > 1e-6 {
                let target_gain = (TARGET_RMS / rms).clamp(MIN_GAIN, self.max_gain());
                self.current_gain += smoothing * (target_gain - self.current_gain);
            }

            self.sum_squares = 0.0;
            self.sample_count = 0;
            self.windows_completed = self.windows_completed.saturating_add(1);
        }

        (self.current_gain, peak)
    }

    /// 输入一批采样（交错格式），更新响度测量并返回受本块峰值约束的安全增益
    pub fn process(&mut self, samples: &[f32]) -> f32 {
        if self.has_replay_gain {
            return 1.0;
        }
        let (gain, peak) = self.update_rms_gain(samples);
        if peak > 1e-6 {
            gain.min(PEAK_HEADROOM / peak)
        } else {
            gain
        }
    }

    /// 专用于 Dolby Atmos 音轨：更新响度增益并施加平滑软限幅以对齐普通曲目响度
    pub fn process_atmos_and_apply(&mut self, samples: &mut [f32]) -> f32 {
        if self.has_replay_gain {
            return 1.0;
        }
        let (gain, _peak) = self.update_rms_gain(samples);
        for sample in samples.iter_mut() {
            *sample = soft_limit(*sample * gain);
        }
        gain
    }
}

/// 分段平滑软限幅器：`<= 0.85` 严格线性，上方通过双曲正切压缩至 `0.96`
fn soft_limit(sample: f32) -> f32 {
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
