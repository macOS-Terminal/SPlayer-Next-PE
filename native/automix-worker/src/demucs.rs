use super::spectral::{Spectral, CELLS, SIZE};
use anyhow::{ensure, Result};
use ort::{session::Session, value::TensorRef};
use rustfft::num_complex::Complex;

pub const FRAMES: usize = 172032;

/// 沿用原精度模型与分段规则，复用预分配缓冲区零拷贝执行分段推理
/// @param session - 已校验的分离模型
/// @param interleaved - 四万四千一百赫兹双声道交错采样
/// @param throttle_cpu - CPU 推理时是否在分段间主动让出调度时间片
/// @returns 逐帧六通道声部与每百毫秒的人声电平
pub fn run(
    session: &mut Session,
    interleaved: &[f32],
    throttle_cpu: bool,
) -> Result<(Vec<f32>, Vec<f32>)> {
    ensure!(interleaved.len().is_multiple_of(2), "声部输入声道无效");
    let count = interleaved.len() / 2;
    ensure!((88_200..=1_058_444).contains(&count), "声部窗口长度无效");
    let mono_sum: f64 = interleaved
        .as_chunks::<2>()
        .0
        .iter()
        .map(|pair| f64::from(pair[0] + pair[1]) * 0.5)
        .sum();
    let mean = (mono_sum / count as f64) as f32;
    let var_sum: f64 = interleaved
        .as_chunks::<2>()
        .0
        .iter()
        .map(|pair| {
            let diff = f64::from((pair[0] + pair[1]) * 0.5 - mean);
            diff * diff
        })
        .sum();
    let std = (var_sum / (count - 1) as f64).sqrt().max(1e-8) as f32;
    let inv_std = 1.0 / std;
    let half_frames_inv = 1.0 / (FRAMES / 2) as f32;

    let mut result = vec![0.0_f32; count * 6];
    let mut sums = vec![0.0_f32; count];
    let spectral = Spectral::new();
    let mut fixed = vec![0.0_f32; FRAMES * 2];
    let mut spectrum = vec![0.0_f32; 4 * (SIZE / 2) * CELLS];
    let mut fft_buffer = vec![Complex::default(); SIZE];
    let mut fft_scratch = vec![Complex::default(); spectral.scratch_len()];
    let mut chunk_output = vec![0.0_f32; 6 * FRAMES];

    for offset in (0..count).step_by(FRAMES * 3 / 4) {
        let length = FRAMES.min(count - offset);
        let trim = (FRAMES - length) / 2;
        let start = offset as isize - trim as isize;
        let left = start.max(0) as usize;
        let right = (start + FRAMES as isize).min(count as isize) as usize;

        fixed.fill(0.0);
        for channel in 0..2 {
            let dst_base = channel * FRAMES;
            for frame in left..right {
                fixed[dst_base + (frame as isize - start) as usize] =
                    (interleaved[frame * 2 + channel] - mean) * inv_std;
            }
        }
        spectral.forward_into(&fixed, &mut spectrum, &mut fft_buffer, &mut fft_scratch);
        {
            let predictions = session.run(ort::inputs![
                "waveform" => TensorRef::from_array_view(([1, 2, FRAMES], &fixed[..]))?,
                "spectrum" => TensorRef::from_array_view(([1, 4, SIZE / 2, CELLS], &spectrum[..]))?,
            ])?;
            let (_, temporal) = predictions[0].try_extract_tensor::<f32>()?;
            let (_, frequency) = predictions[1].try_extract_tensor::<f32>()?;
            ensure!(
                temporal.len() == 8 * FRAMES && frequency.len() == 16 * (SIZE / 2) * CELLS,
                "声部预测尺寸无效"
            );
            spectral.reconstruct_into(
                frequency,
                temporal,
                &mut chunk_output,
                &mut fft_buffer,
                &mut fft_scratch,
            );
        }

        for frame in 0..length {
            let weight = ((frame + 1).min(FRAMES - frame)) as f32 * half_frames_inv;
            sums[offset + frame] += weight;
            let dst = (offset + frame) * 6;
            let src_frame = trim + frame;
            for lane in 0..6 {
                result[dst + lane] += chunk_output[lane * FRAMES + src_frame] * weight;
            }
        }
        if throttle_cpu && offset + FRAMES * 3 / 4 < count {
            // 进程已处于最低调度优先级，仅短暂让出时间片即可兼顾音频流畅与更快的预热速度
            std::thread::sleep(std::time::Duration::from_millis(4));
        }
    }
    for (frame, channels) in result.as_chunks_mut::<6>().0.iter_mut().enumerate() {
        let norm_scale = std / sums[frame];
        for value in channels {
            *value = *value * norm_scale + mean;
        }
    }
    ensure!(
        result.iter().all(|value| value.is_finite()),
        "声部包含无效采样"
    );
    let vocals = result
        .chunks(4410 * 6)
        .map(|chunk| {
            let energy = chunk
                .as_chunks::<6>()
                .0
                .iter()
                .map(|frame| f64::from(frame[4]).powi(2) + f64::from(frame[5]).powi(2))
                .sum::<f64>();
            (energy / (chunk.len() / 3) as f64).sqrt() as f32
        })
        .collect();
    Ok((result, vocals))
}
