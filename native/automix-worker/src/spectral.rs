use rustfft::{num_complex::Complex, Fft, FftPlanner};
use std::sync::Arc;

pub const SIZE: usize = 4096;
pub const HOP: usize = 1024;
pub const CELLS: usize = super::demucs::FRAMES / HOP;
const BEGIN: usize = SIZE / 2 + HOP / 2 * 3;

pub struct Spectral {
    forward: Arc<dyn Fft<f32>>,
    inverse: Arc<dyn Fft<f32>>,
    window: Vec<f32>,
    synth_window: Vec<f32>,
    inv_normalizer: Vec<f32>,
    scratch_len: usize,
}

impl Spectral {
    /// 复用有限频谱窗口和官方重叠归一化倒数系数
    /// @returns 可重复使用的正逆变换计划
    pub fn new() -> Self {
        let mut planner = FftPlanner::new();
        let forward = planner.plan_fft_forward(SIZE);
        let inverse = planner.plan_fft_inverse(SIZE);
        let scratch_len = forward
            .get_inplace_scratch_len()
            .max(inverse.get_inplace_scratch_len());
        let window: Vec<f32> = (0..SIZE)
            .map(|index| {
                (0.5 - 0.5 * (std::f64::consts::TAU * index as f64 / SIZE as f64).cos()) as f32
            })
            .collect();
        let synth_window: Vec<f32> = window.iter().map(|&v| v * (1.0 / 64.0)).collect();
        let mut normalizer = vec![0.0_f32; super::demucs::FRAMES];
        for cell in 0..CELLS + 4 {
            for (index, value) in window.iter().enumerate() {
                let at = cell * HOP + index;
                if at >= BEGIN && at < BEGIN + normalizer.len() {
                    normalizer[at - BEGIN] += value * value;
                }
            }
        }
        let inv_normalizer = normalizer.into_iter().map(|v| 1.0 / v).collect();
        Self {
            forward,
            inverse,
            window,
            synth_window,
            inv_normalizer,
            scratch_len,
        }
    }

    /// 返回单次 STFT/ISTFT 复用所需的复数临时缓冲长度
    /// @returns scratch 切片最小长度
    pub fn scratch_len(&self) -> usize {
        self.scratch_len
    }

    /// 按官方布局与反射边界生成四通道实数频谱（复用调用方缓冲区）
    /// @param waveform - 两路连续排列的固定长度波形
    /// @param spectrum - 预分配的输出频谱切片
    /// @param buffer - 长度为 SIZE 的复数工作缓冲
    /// @param scratch - 长度为 scratch_len() 的 FFT 临时工作区
    pub fn forward_into(
        &self,
        waveform: &[f32],
        spectrum: &mut [f32],
        buffer: &mut [Complex<f32>],
        scratch: &mut [Complex<f32>],
    ) {
        let frames = super::demucs::FRAMES;
        let half = SIZE / 2;
        let inv_64 = 1.0 / 64.0;
        let pad = (HOP / 2 * 3) as isize;
        let reflect_base = frames as isize * 2 - 2;
        for channel in 0..2 {
            let chan_wave = &waveform[channel * frames..(channel + 1) * frames];
            let re_base = (channel * 2) * half * CELLS;
            let im_base = (channel * 2 + 1) * half * CELLS;
            let (before_im, from_im) = spectrum.split_at_mut(im_base);
            let re_slice = &mut before_im[re_base..re_base + half * CELLS];
            let im_slice = &mut from_im[..half * CELLS];
            for cell in 0..CELLS {
                let cell_start = (cell * HOP) as isize - pad;
                if cell_start >= 0 && (cell_start as usize + SIZE) <= frames {
                    // 内部帧零分支直接切片加窗，便于 LLVM 自动 SIMD 向量化
                    let start = cell_start as usize;
                    let wave_seg = &chan_wave[start..start + SIZE];
                    for ((dst, &sample), &win) in buffer
                        .iter_mut()
                        .zip(wave_seg.iter())
                        .zip(self.window.iter())
                    {
                        *dst = Complex::new(sample * win, 0.0);
                    }
                } else {
                    for (index, (dst, &win)) in
                        buffer.iter_mut().zip(self.window.iter()).enumerate()
                    {
                        let at = cell_start + index as isize;
                        let at = if at < 0 {
                            -at
                        } else if at >= frames as isize {
                            reflect_base - at
                        } else {
                            at
                        } as usize;
                        *dst = Complex::new(chan_wave[at] * win, 0.0);
                    }
                }
                self.forward.process_with_scratch(buffer, scratch);
                for (bin, value) in buffer.iter().take(half).enumerate() {
                    let pos = bin * CELLS + cell;
                    re_slice[pos] = value.re * inv_64;
                    im_slice[pos] = value.im * inv_64;
                }
            }
        }
    }

    /// 按官方布局与反射边界生成四通道实数频谱
    /// @param waveform - 两路连续排列的固定长度波形
    /// @returns 通道、频率、时间顺序的频谱
    pub fn forward(&self, waveform: &[f32]) -> Vec<f32> {
        let mut spectrum = vec![0.0; 4 * (SIZE / 2) * CELLS];
        let mut buffer = vec![Complex::default(); SIZE];
        let mut scratch = vec![Complex::default(); self.scratch_len];
        self.forward_into(waveform, &mut spectrum, &mut buffer, &mut scratch);
        spectrum
    }

    /// 逐帧逆变换并直接叠加到调用方复用缓冲中
    /// @param frequency - 模型预测的四声部频谱
    /// @param temporal - 模型预测的四声部波形
    /// @param result - 长度 6 * FRAMES 的输出缓冲
    /// @param buffer - 长度为 SIZE 的复数工作缓冲
    /// @param scratch - 长度为 scratch_len() 的 FFT 临时工作区
    pub fn reconstruct_into(
        &self,
        frequency: &[f32],
        temporal: &[f32],
        result: &mut [f32],
        buffer: &mut [Complex<f32>],
        scratch: &mut [Complex<f32>],
    ) {
        let frames = super::demucs::FRAMES;
        let half = SIZE / 2;
        result.fill(0.0);
        for (lane, source) in [0, 1, 3].into_iter().enumerate() {
            for channel in 0..2 {
                let output =
                    &mut result[(lane * 2 + channel) * frames..(lane * 2 + channel + 1) * frames];
                let temp_slice = &temporal[(source * 2 + channel) * frames..(source * 2 + channel + 1) * frames];
                let freq_re_base = (source * 4 + channel * 2) * half * CELLS;
                let freq_im_base = (source * 4 + channel * 2 + 1) * half * CELLS;
                let freq_re = &frequency[freq_re_base..freq_re_base + half * CELLS];
                let freq_im = &frequency[freq_im_base..freq_im_base + half * CELLS];
                for cell in 0..CELLS {
                    buffer[0] = Complex::new(freq_re[cell], freq_im[cell]);
                    buffer[half] = Complex::default();
                    for bin in 1..half {
                        let pos = bin * CELLS + cell;
                        let c = Complex::new(freq_re[pos], freq_im[pos]);
                        buffer[bin] = c;
                        buffer[SIZE - bin] = c.conj();
                    }
                    self.inverse.process_with_scratch(buffer, scratch);
                    let cell_pos = (cell + 2) * HOP;
                    let valid_start = BEGIN.saturating_sub(cell_pos);
                    let valid_end = (BEGIN + frames).saturating_sub(cell_pos).min(SIZE);
                    if valid_start < valid_end {
                        let out_start = cell_pos + valid_start - BEGIN;
                        let len = valid_end - valid_start;
                        let out_seg = &mut output[out_start..out_start + len];
                        let buf_seg = &buffer[valid_start..valid_end];
                        let win_seg = &self.synth_window[valid_start..valid_end];
                        for ((dst, src), &win) in
                            out_seg.iter_mut().zip(buf_seg.iter()).zip(win_seg.iter())
                        {
                            *dst += src.re * win;
                        }
                    }
                }
                for ((dst, &inv_norm), &temp) in output
                    .iter_mut()
                    .zip(self.inv_normalizer.iter())
                    .zip(temp_slice.iter())
                {
                    *dst = *dst * inv_norm + temp;
                }
            }
        }
    }

    /// 逐帧逆变换并直接叠加，避免持有整批复数窗口
    /// @param frequency - 模型预测的四声部频谱
    /// @param temporal - 模型预测的四声部波形
    /// @returns 鼓、贝斯、人声各自双声道的连续波形
    #[cfg(test)]
    pub fn reconstruct(&self, frequency: &[f32], temporal: &[f32]) -> Vec<f32> {
        let frames = super::demucs::FRAMES;
        let mut result = vec![0.0; 6 * frames];
        let mut buffer = vec![Complex::default(); SIZE];
        let mut scratch = vec![Complex::default(); self.scratch_len];
        self.reconstruct_into(frequency, temporal, &mut result, &mut buffer, &mut scratch);
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::demucs::FRAMES;

    #[test]
    /// 校验频谱通道顺序、正交缩放和内部帧的相位
    fn stereo_tone_has_expected_spectrum() {
        let waveform: Vec<f32> = (0..2 * FRAMES)
            .map(|index| {
                let frame = (index % FRAMES) as f64;
                if index < FRAMES {
                    (std::f64::consts::TAU * 32.0 * frame / SIZE as f64).sin() as f32
                } else {
                    0.25
                }
            })
            .collect();
        let spectrum = Spectral::new().forward(&waveform);
        for cell in [4, 60, CELLS - 4] {
            assert!(spectrum[32 * CELLS + cell].abs() < 1e-5);
            assert!((spectrum[(SIZE / 2 + 32) * CELLS + cell] + 16.0).abs() < 1e-5);
            assert!((spectrum[SIZE * CELLS + cell] - 8.0).abs() < 1e-5);
        }
    }

    #[test]
    /// 校验首尾反射、重叠归一化和三个目标声部的映射
    fn reconstructed_stems_preserve_interior_waveform() {
        let spectral = Spectral::new();
        let waveform: Vec<f32> = (0..2 * FRAMES)
            .map(|index| (index as f32 * 0.031).sin() * 0.2)
            .collect();
        let input = spectral.forward(&waveform);
        let mut frequency = vec![0.0; input.len() * 4];
        for source in [0, 1, 3] {
            frequency[source * input.len()..(source + 1) * input.len()].copy_from_slice(&input);
        }
        let output = spectral.reconstruct(&frequency, &vec![0.0; 8 * FRAMES]);
        for lane in 0..6 {
            for frame in (SIZE..FRAMES - SIZE).step_by(131) {
                assert!(
                    (output[lane * FRAMES + frame] - waveform[(lane % 2) * FRAMES + frame]).abs()
                        < 1e-6
                );
            }
        }
        assert!(output.iter().all(|value| value.is_finite()));
    }

    #[test]
    /// 频率分支为零时保留目标波形分支，不引入未使用的伴奏声部
    fn temporal_sources_are_selected_without_crossing_channels() {
        let temporal: Vec<f32> = (0..8 * FRAMES)
            .map(|index| (index / FRAMES) as f32)
            .collect();
        let output = Spectral::new().reconstruct(&vec![0.0; 16 * (SIZE / 2) * CELLS], &temporal);
        for (lane, expected) in [0.0, 1.0, 2.0, 3.0, 6.0, 7.0].into_iter().enumerate() {
            assert!(output[lane * FRAMES..(lane + 1) * FRAMES]
                .iter()
                .all(|value| *value == expected));
        }
    }
}
