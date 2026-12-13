use std::f32::consts::{FRAC_1_SQRT_2, FRAC_PI_2, TAU};

use crate::decoder::transition_source::MixEnvelope;

/// S 型平滑步进曲线，两端斜率为零且严格保持 0 / 0.5 / 1 不动点，消除声部边界突变
#[inline]
fn smooth_step(x: f32) -> f32 {
    x * x * (3.0 - 2.0 * x)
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
            // 下一曲的鼓按平方曲线叠入，交换前保持低电平，避免两套鼓同时突出
            0 => (cos_out, sin_in.powi(2)),
            _ => (cos_out, sin_in),
        };
        let norm = outgoing.hypot(incoming).max(1.0);
        gains[0][index] = (outgoing / norm).clamp(0.0, 1.0);
        gains[1][index] = (incoming / norm).clamp(0.0, 1.0);
    }
    // 下一曲的底鼓与当前曲的鼓在同一重拍换手，之前只有踩镲等高频提前叠入，避免两套底鼓并存
    gains[0][4] = gains[0][0];
    gains[1][4] = (smooth_step(envelopes[0].phase(progress)) * FRAC_PI_2)
        .sin()
        .clamp(0.0, 1.0);
    gains
}

/// 轻量化双二阶分频滤波器（~170Hz），用于在无分轨或普通交叉过渡下实现清晰低频切换，零堆内存分配
pub(crate) struct BandCrossover {
    coefficients: [f32; 5],
    history: Vec<[f32; 4]>,
}

impl BandCrossover {
    /// 在控制线程按输出采样率与声道数预分配低高频分裂状态
    /// @param sample_rate - 输出采样率
    /// @param channels - 输出声道数
    pub(crate) fn new(sample_rate: u32, channels: usize) -> Self {
        let sr = sample_rate.max(1000) as f32;
        let omega = TAU * 170.0_f32.min(sr * 0.25) / sr;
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
        let omega = TAU * 150.0 / sample_rate as f32;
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
            history: vec![[0.0; 4]; channels],
        }
    }

    /// 取出鼓轨 150 Hz 以下的底鼓部分，与剩余高频相加仍是原信号
    /// @param sample - 鼓轨采样
    /// @param channel - 声道
    /// @returns 低频部分
    pub(crate) fn low(&mut self, sample: f32, channel: usize) -> f32 {
        let [b0, b1, b2, a1, a2] = self.coefficients;
        let [x1, x2, y1, y2] = self.history[channel];
        let high = b0 * sample + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
        self.history[channel] = [sample, x1, high, y1];
        sample - high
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
}
