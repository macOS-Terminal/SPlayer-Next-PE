use anyhow::{ensure, Result};
use std::fs;
use std::sync::Arc;

/// 声部分离模型固定输出 44.1kHz，与播放输出采样率无关
const STEM_RATE: f64 = 44_100.0;

/// 窗口两端各 100ms 的余弦淡入淡出，避免分离窗口边缘被硬切
const EDGE_FRAMES: f64 = STEM_RATE * 0.1;

/// 当前或下一曲的有限分离窗口，三路双声道按帧排列
pub struct StemWindow {
    samples: Vec<f32>,
    start: f64,
    frames: usize,
}

impl StemWindow {
    /// 返回 AutoMix 人声未受边缘淡化影响的有效区，供立体声交接复用
    /// @returns 相对本次解码起点的 44100 Hz 帧范围
    pub fn vocal_range(&self) -> std::ops::Range<f64> {
        let start = self.start * 44_100.0;
        start + 4410.0..start + self.frames as f64 - 1.0 - 4410.0
    }

    /// 在控制线程核验并载入分离结果，不在音频回调访问磁盘
    /// @param path - 44100 Hz 六通道浮点窗口
    /// @param start - 相对本次解码起点的秒数
    /// @param frames - 有效双声道帧数
    /// @returns 当前窗口的共享只读数据
    pub fn load(path: &str, start: f64, frames: u32) -> Result<Arc<Self>> {
        // 窗口长度按秒校验，24 秒整的窗口在 44100 帧下不会被边界值误判
        ensure!(
            start.is_finite()
                && frames as f64 >= STEM_RATE * 2.0
                && frames as f64 <= STEM_RATE * 30.0,
            "无效的声部窗口"
        );
        ensure!(
            fs::metadata(path)?.len() == u64::from(frames) * 24,
            "声部文件长度不匹配"
        );
        let raw = fs::read(path)?;
        let samples: Vec<f32> = raw
            .as_chunks::<4>()
            .0
            .iter()
            .map(|bytes| f32::from_le_bytes(*bytes))
            .collect();
        ensure!(
            samples.iter().all(|sample| sample.is_finite()),
            "声部文件含无效采样"
        );
        Ok(Arc::new(Self {
            samples,
            start,
            frames: frames as usize,
        }))
    }

    /// 取指定帧、声部与声道的采样，越界时钳到窗口边缘
    /// @param row - 44.1kHz 时间轴上的帧号
    /// @param stem - 声部索引
    /// @param lane - 声道索引
    /// @returns 该帧的采样
    #[inline]
    fn sample_at(&self, row: usize, stem: usize, lane: usize) -> f32 {
        let row = row.min(self.frames - 1);
        let base = row * 6 + stem * 2;
        if self.samples.len() <= base + 1 {
            return 0.0;
        }
        if lane == 1 {
            self.samples[base + 1]
        } else {
            self.samples[base]
        }
    }

    /// 重采样到当前输出格式，窗口外补零并交给相同的后续 DSP 链路
    ///
    /// 分离率与设备采样率通常不同（96kHz 高解析度场景差 2.18 倍），线性插值会在
    /// 高频产生明显镜像，听感是"发沙"。这里改用 Catmull-Rom 三次插值，止带更干净，
    /// 代价是每样本多两次读取。
    /// @param offset - 从本次解码起点累计的交错样本数
    /// @param count - 当前块的交错样本数
    /// @param sample_rate - 输出采样率
    /// @param channels - 输出声道数
    /// @returns 鼓、贝斯和人声的交错样本
    pub fn read(
        &self,
        offset: u64,
        count: usize,
        sample_rate: u32,
        channels: u16,
    ) -> Option<Box<[Vec<f32>; 3]>> {
        let channels = usize::from(channels);
        let rate = f64::from(sample_rate.max(1));
        let time = offset as f64 / channels as f64 / rate;
        let span = count as f64 / channels as f64 / rate;
        if time + span < self.start - 10.0
            || time > self.start + self.frames as f64 / STEM_RATE + 0.1
        {
            return None;
        }
        let mut result = Box::new(std::array::from_fn(|_| vec![0.0; count]));
        let frame_count = count / channels;
        if frame_count == 0 {
            return Some(result);
        }
        let base_time = offset / channels as u64;
        for frame in 0..frame_count {
            let position = ((base_time + frame as u64) as f64 / rate - self.start) * STEM_RATE;
            if position < 0.0 || position >= (self.frames - 1) as f64 {
                continue;
            }
            let index = position.floor() as usize;
            let t = (position - index as f64) as f32;
            // Catmull-Rom 的四个抽头，边界帧钳到窗口内
            let p0 = index.saturating_sub(1);
            let p1 = index;
            let p2 = (index + 1).min(self.frames - 1);
            let p3 = (index + 2).min(self.frames - 1);
            let edge = (position / EDGE_FRAMES)
                .min((self.frames as f64 - 1.0 - position) / EDGE_FRAMES)
                .clamp(0.0, 1.0) as f32;
            // Catmull-Rom 权重，t=0 时只保留 p1，t=1 时只保留 p2
            let t2 = t * t;
            let t3 = t2 * t;
            let w0 = -0.5 * t3 + t2 - 0.5 * t;
            let w1 = 1.5 * t3 - 2.5 * t2 + 1.0;
            let w2 = -1.5 * t3 + 2.0 * t2 + 0.5 * t;
            let w3 = 0.5 * t3 - 0.5 * t2;
            for stem in 0..3 {
                // 单声道输出时先合并左右抽头，避免在每个声道内重复求和
                let mono = |row: usize| {
                    (self.sample_at(row, stem, 0) + self.sample_at(row, stem, 1)) * 0.5
                };
                let mono_taps = if channels == 1 {
                    Some((mono(p0), mono(p1), mono(p2), mono(p3)))
                } else {
                    None
                };
                for channel in 0..channels {
                    let lane = channel.min(1);
                    let (v0, v1, v2, v3) = match mono_taps {
                        Some(taps) => taps,
                        None => (
                            self.sample_at(p0, stem, lane),
                            self.sample_at(p1, stem, lane),
                            self.sample_at(p2, stem, lane),
                            self.sample_at(p3, stem, lane),
                        ),
                    };
                    result[stem][frame * channels + channel] =
                        (v0 * w0 + v1 * w1 + v2 * w2 + v3 * w3) * edge;
                }
            }
        }
        Some(result)
    }

    /// 检查处理位置是否已越过有限窗口，以便及时释放 PCM
    /// @param offset - 本次解码累计的交错样本数
    /// @param sample_rate - 输出采样率
    /// @param channels - 输出声道数
    /// @returns 窗口已结束时为 true
    pub fn finished(&self, offset: u64, sample_rate: u32, channels: u16) -> bool {
        offset as f64 / f64::from(channels.max(1)) / f64::from(sample_rate.max(1))
            > self.start + self.frames as f64 / STEM_RATE + 0.1
    }
}
