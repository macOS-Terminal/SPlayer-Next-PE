#![allow(
    clippy::all,
    clippy::redundant_clone,
    clippy::needless_collect,
    dead_code,
    unused_imports,
    unused_variables
)]

//! Hybrid AutoMix Pro 纯 Rust 智能混音引擎集成模块
//! 在后台线程分析相邻两曲首尾窗口并预渲染无缝过渡桥段 PCM，实时音频回调零分配读取

pub mod analyzer;
pub mod clock;
pub mod dsp;
pub mod planner;
pub mod renderer;
pub mod signal;
pub mod types;

use std::fs::File;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use anyhow::{ensure, Result};
use ffmpeg_audio::{sys::AVERROR_INVALIDDATA, AudioError, AudioReader, ResampleOptions, SeekMode};

use self::analyzer::analyze_audio;
use self::planner::make_planner;
use self::renderer::DspRenderer;
use self::signal::Signal;
use self::types::AudioFormat;

/// 首尾分析窗口上限（秒），足以覆盖 8–16s 对拍重叠、节拍网格与尾音静音裁剪
const HYBRID_WINDOW_SECONDS: f64 = 42.0;
/// 响度基准（LUFS）
const TARGET_LUFS: f64 = -16.0;
/// 真峰值限幅上限（dBTP）
const LIMITER_CEILING_DBTP: f64 = -1.0;

/// 后台预渲染完成的 Hybrid 过渡桥段与绝对源时间锚点
pub struct HybridBridge {
    pub id: String,
    pub source: String,
    pub sample_rate: u32,
    pub channels: u16,
    pub out_start: f64,
    pub in_start: f64,
    pub duration: f64,
    pub kind: String,
    pub score: f64,
    pub reason: String,
    pub pcm: Vec<f32>,
}

struct DecodedWindow {
    start: f64,
    signal: Signal,
}

/// 按目标输出采样率与声道数解码曲目首部或尾部的有限窗口
fn decode_hybrid_window(
    source: &str,
    start: f64,
    end: Option<f64>,
    tail: bool,
    sample_rate: u32,
    channels: u16,
    cancelled: &AtomicBool,
) -> Result<DecodedWindow> {
    ensure!(
        !source.contains("://"),
        "Hybrid 混音分析需要本地或已完成缓存的音源"
    );
    ensure!(start.is_finite() && start >= 0.0, "无效的 Hybrid 分析起点");
    let ch = usize::from(channels.max(1));
    let sr = sample_rate.max(8_000);

    let mut reader =
        AudioReader::new(crate::decoder::input::AudioInput::new(File::open(source)?)?)?;
    let duration = reader
        .duration()
        .map(|value| value.as_secs_f64())
        .unwrap_or(0.0);
    let effective_end = end.unwrap_or(duration).min(duration);
    ensure!(
        effective_end.is_finite() && effective_end - start >= 3.0,
        "音源有效时长不足，跳过 Hybrid 混音"
    );

    let scan_start = if tail {
        start.max(effective_end - HYBRID_WINDOW_SECONDS)
    } else {
        start
    };
    let scan_end = effective_end.min(scan_start + HYBRID_WINDOW_SECONDS);

    if scan_start > 0.0
        && reader
            .seek(Duration::from_secs_f64(scan_start), SeekMode::Accurate)
            .is_err()
    {
        reader = AudioReader::new(crate::decoder::input::AudioInput::new(File::open(source)?)?)?;
    }

    let mut converter = reader.build_resampler(
        ResampleOptions::new()
            .sample_rate(sr as i32)
            .channels(ch as i32)
            .format::<f32>(),
    )?;

    let estimated = ((scan_end - scan_start).max(1.0) * f64::from(sr)) as usize * ch;
    let mut pcm = Vec::with_capacity(estimated.min(sr as usize * ch * 45));
    let mut decoded_until = 0.0;
    let mut frame_count: usize = 0;

    loop {
        if cancelled.load(Ordering::Acquire) {
            anyhow::bail!("[Cancelled] Hybrid 预渲染已取消");
        }
        let frame = match reader.receive_frame() {
            Ok(Some(frame)) => frame,
            Ok(None) | Err(AudioError::Eof) => break,
            Err(AudioError::FFmpeg(AVERROR_INVALIDDATA, _)) if decoded_until >= scan_end - 0.1 => {
                break;
            }
            Err(error) => return Err(error.into()),
        };
        let position = frame
            .pts()
            .map(|time| time.as_secs_f64())
            .unwrap_or(decoded_until);
        decoded_until = position + frame.duration().as_secs_f64();
        converter.process::<f32>(Some(&frame))?;

        let out_slice = converter.output_as::<f32>();
        let frames_in_chunk = out_slice.len() / ch;
        for f_idx in 0..frames_in_chunk {
            let time = position + f_idx as f64 / f64::from(sr);
            if time < scan_start || time >= scan_end {
                continue;
            }
            let base = f_idx * ch;
            let frame_slice = &out_slice[base..base + ch];
            if frame_slice.iter().all(|s| s.is_finite()) {
                pcm.extend_from_slice(frame_slice);
            } else {
                pcm.extend(std::iter::repeat(0.0_f32).take(ch));
            }
        }
        if decoded_until >= scan_end {
            break;
        }
        frame_count += 1;
        if (frame_count & 31) == 0 {
            std::thread::yield_now();
        }
    }

    ensure!(
        pcm.len() >= sr as usize * ch * 2,
        "Hybrid 可分析的音频样本不足"
    );
    Ok(DecodedWindow {
        start: scan_start,
        signal: Signal::from_interleaved_f32(sr, ch, &pcm),
    })
}

/// 在后台线程分析当前曲尾与下一曲首部，并预渲染无缝 Hybrid 过渡桥段
#[allow(clippy::too_many_arguments)]
pub fn prepare_hybrid_bridge(
    id: &str,
    current_source: &str,
    current_start: f64,
    current_end: Option<f64>,
    next_source: &str,
    next_start: f64,
    next_end: Option<f64>,
    sample_rate: u32,
    channels: u16,
    album_continuous: bool,
    match_loudness: bool,
    cancelled: &AtomicBool,
) -> Result<Option<HybridBridge>> {
    if album_continuous || cancelled.load(Ordering::Acquire) {
        return Ok(None);
    }

    let win_a = decode_hybrid_window(
        current_source,
        current_start,
        current_end,
        true,
        sample_rate,
        channels,
        cancelled,
    )?;
    if cancelled.load(Ordering::Acquire) {
        return Ok(None);
    }
    let win_b = decode_hybrid_window(
        next_source,
        next_start,
        next_end,
        false,
        sample_rate,
        channels,
        cancelled,
    )?;
    if cancelled.load(Ordering::Acquire) {
        return Ok(None);
    }

    let fmt = AudioFormat::new(sample_rate, channels, 32, true);
    let feat_a = analyze_audio(&win_a.signal, &fmt, "current", None);
    if cancelled.load(Ordering::Acquire) {
        return Ok(None);
    }
    let feat_b = analyze_audio(&win_b.signal, &fmt, "next", None);
    if cancelled.load(Ordering::Acquire) {
        return Ok(None);
    }

    let planner = make_planner("hybrid");
    let plan = planner.plan(&feat_a, &feat_b, album_continuous);
    if plan.kind == "none" || cancelled.load(Ordering::Acquire) {
        return Ok(None);
    }

    let renderer = DspRenderer::new(
        sample_rate,
        TARGET_LUFS,
        LIMITER_CEILING_DBTP,
        false,
        sample_rate.max(192_000),
    );
    let rendered = renderer
        .render_bridge(&win_a.signal, &feat_a, &win_b.signal, &feat_b, &plan, match_loudness)
        .map_err(|err| anyhow::anyhow!("Hybrid 桥段渲染失败: {err}"))?;
    let Some(bridge) = rendered else {
        return Ok(None);
    };
    if cancelled.load(Ordering::Acquire) {
        return Ok(None);
    }

    Ok(Some(HybridBridge {
        id: id.to_owned(),
        source: next_source.to_owned(),
        sample_rate,
        channels,
        out_start: win_a.start + bridge.cue_out_offset,
        in_start: win_b.start + bridge.next_resume_offset,
        duration: bridge.overlap_seconds,
        kind: plan.kind,
        score: plan.score,
        reason: plan.reason,
        pcm: bridge.pcm,
    }))
}
