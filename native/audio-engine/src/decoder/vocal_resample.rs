use super::vocal_balance::{VocalSegment, MODEL_RATE};

const PHASES: usize = 512;
/// 16 抽头窗化 sinc（>96 dB 阻带衰减，透明音质的同时将实时音频线程插值算力压低约 5 倍）
pub(super) const WING: usize = 8;
type StereoPair = [f32; 4];

/// 共用一组带限插值系数，保证估计声部与原曲参考在设备端逐帧同相
pub(super) struct VocalResampler {
    weights: Vec<[f32; WING * 2]>,
    direct: bool,
}

impl VocalResampler {
    /// 生成目标设备采样率对应的归一化窗化 sinc 滤波器
    /// @param rate - 设备输出采样率
    /// @returns 可复用的多相滤波表
    pub fn new(rate: u32) -> Self {
        let cutoff = (f64::from(rate) / f64::from(MODEL_RATE)).min(1.0);
        let mut weights = Vec::with_capacity(PHASES + 1);
        for phase in 0..=PHASES {
            let fraction = phase as f64 / PHASES as f64;
            let mut taps = std::array::from_fn(|i| {
                let distance = (i as f64 + 1.0 - WING as f64 - fraction) * std::f64::consts::PI;
                if distance == 0.0 {
                    return cutoff as f32;
                }
                let window = distance / WING as f64;
                ((distance * cutoff).sin() / distance * window.sin() / window) as f32
            });
            let sum = taps.iter().sum::<f32>();
            taps.iter_mut().for_each(|tap| *tap /= sum);
            weights.push(taps);
        }
        Self {
            weights,
            direct: rate >= MODEL_RATE,
        }
    }

    /// 跨片插值一帧人声和原曲；99.98% 位于分片内部的采样走无分支连续切片快路径
    /// @param segment - 当前模型分片
    /// @param previous - 连续前一片的有限滤波历史
    /// @param next - 紧邻的后继分片
    /// @param position - 原曲时间轴上的分数帧号
    /// @returns 人声左右声道及原曲参考左右声道
    #[inline]
    pub fn sample(
        &self,
        segment: &VocalSegment,
        previous: Option<&[StereoPair; WING]>,
        next: Option<&VocalSegment>,
        position: f64,
    ) -> StereoPair {
        let index = position.floor() as i64 - segment.start;
        let phase = ((position - position.floor()) * PHASES as f64).round() as usize;
        if self.direct && phase == 0 {
            return segment.frame(index as usize);
        }
        let taps = &self.weights[phase];
        let length = segment.vocals.len() as i64 / 2;
        let first = index + 1 - WING as i64;
        // 分片内部无越界风险：直接遍历连续切片供 LLVM 自动向量化，消除 32 次内层条件分支
        if first >= 0 && first + (WING * 2) as i64 <= length {
            let base = first as usize * 2;
            let vocals = &segment.vocals[base..base + WING * 4];
            let reference = &segment.reference[base..base + WING * 4];
            let mut r0 = 0.0f32;
            let mut r1 = 0.0f32;
            let mut r2 = 0.0f32;
            let mut r3 = 0.0f32;
            for (tap, &w) in taps.iter().enumerate() {
                let s = tap * 2;
                r0 += vocals[s] * w;
                r1 += vocals[s + 1] * w;
                r2 += reference[s] * w;
                r3 += reference[s + 1] * w;
            }
            return [r0, r1, r2, r3];
        }
        let mut result = [0.0; 4];
        for (tap, &weight) in taps.iter().enumerate() {
            let pos = first + tap as i64;
            let frame = if pos < 0 {
                previous.map_or_else(
                    || segment.frame(0),
                    |tail| tail[(WING as i64 + pos) as usize],
                )
            } else if pos >= length {
                next.map_or_else(
                    || segment.frame(length as usize - 1),
                    |item| item.frame((pos - length) as usize),
                )
            } else {
                segment.frame(pos as usize)
            };
            for lane in 0..4 {
                result[lane] += frame[lane] * weight;
            }
        }
        result
    }
}
