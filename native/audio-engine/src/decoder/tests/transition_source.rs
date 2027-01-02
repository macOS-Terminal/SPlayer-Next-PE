use super::*;
use crate::decoder::buffer::AudioChunk;

/// 常数素材下相关度估计是瞬时的：c = 2ab/(a²+b²)，曲线按 0.9c 在等功率与线性之间插值
/// @param a - 当前曲恒定幅度
/// @param b - 下一曲恒定幅度
/// @param progress - 交接进度 0..1
/// @returns 当前曲与下一曲的增益
fn blended_gains(a: f32, b: f32, progress: f32) -> (f32, f32) {
    let c = 2.0 * a * b / (a * a + b * b);
    let weight = 0.9 * c;
    let (sin, cos) = (progress * FRAC_PI_2).sin_cos();
    (
        cos * (1.0 - weight) + (1.0 - progress) * weight,
        sin * (1.0 - weight) + progress * weight,
    )
}

/// 构造统一测试时间轴，人声在中点交接，其余声部沿完整窗口变化
fn mix_envelopes() -> [MixEnvelope; 8] {
    let mut spans = [MixEnvelope {
        start: 0.0,
        end: 1.0,
    }; 8];
    spans[2] = MixEnvelope {
        start: 0.45,
        end: 0.55,
    };
    spans[6] = spans[2];
    spans
}

/// 构造只有人声的已处理音源，用于检验交接互斥和取消恢复
/// @param level - 固定人声幅度
/// @returns 同时包含主路和对齐声部的有限缓冲
fn voice_buffered(level: f32) -> Arc<Shared> {
    let shared = Shared::new(1000, 1);
    shared.push_output(AudioChunk {
        normalization_gain: 1.0,
        player_samples: vec![level; 2000],
        fft_samples: Vec::new(),
        source_sample_count: 2000,
        stem_samples: Some(Box::new([
            vec![0.0; 2000],
            vec![0.0; 2000],
            vec![level; 2000],
        ])),
    });
    shared.mark_output_eof();
    shared
}

#[test]
fn stem_handoff_does_not_mix_two_singers_throughout_the_instrumental_blend() {
    let mut source = TransitionSource::new(voice_buffered(0.3), Arc::new(FftAnalyzer::new()));
    source
        .control()
        .queue(
            voice_buffered(0.6),
            TransitionPlan {
                auto_start_sample: Some(0),
                fade_samples: 1000,
                envelopes: Some(mix_envelopes()),
                ..Default::default()
            },
        )
        .unwrap();
    source.begin_callback();
    let samples: Vec<f32> = (0..1100).map(|_| source.next().unwrap()).collect();
    assert!((samples[300] - 0.3).abs() < 1e-5);
    assert!((samples[700] - 0.6).abs() < 1e-5);
    assert!(samples[450..550].iter().all(|sample| *sample > 0.29));
    assert!((samples[1001] - 0.6).abs() < 1e-5);
}

/// 人声提前进入时伴奏仍沿原电平曲线变化
#[test]
fn vocal_entry_preserves_the_selected_backing_level_curve() {
    let mut source = TransitionSource::new(buffered(vec![0.4; 2000]), Arc::new(FftAnalyzer::new()));
    let control = source.control();
    let mut spans = [MixEnvelope {
        start: 0.8,
        end: 1.0,
    }; 8];
    spans[2] = MixEnvelope {
        start: 0.0,
        end: 0.1,
    };
    spans[6] = MixEnvelope {
        start: 0.1,
        end: 0.2,
    };
    control
        .queue(
            voice_buffered(0.2),
            TransitionPlan {
                auto_start_sample: Some(0),
                fade_samples: 1000,
                envelopes: Some(spans),
                level_ratio: Some(0.5),
                ..Default::default()
            },
        )
        .unwrap();
    source.begin_callback();
    let samples: Vec<f32> = (0..500).map(|_| source.next().unwrap()).collect();
    assert!((samples[0] - 0.4).abs() < 1e-5);
    assert!((samples[300] - 0.54).abs() < 1e-5);
    assert!((samples[450] - 0.51).abs() < 1e-5);
}

#[test]
/// 分轨交接取消后恢复当前曲原声，不切换曲目
fn cancelling_stem_mix_restores_the_original_voice_without_changing_tracks() {
    let mut source = TransitionSource::new(voice_buffered(0.3), Arc::new(FftAnalyzer::new()));
    let control = source.control();
    let signals = control
        .queue(
            voice_buffered(0.6),
            TransitionPlan {
                auto_start_sample: Some(0),
                fade_samples: 1000,
                envelopes: Some(mix_envelopes()),
                ..Default::default()
            },
        )
        .unwrap();
    source.begin_callback();
    for _ in 0..700 {
        source.next();
    }
    control.cancel();
    for _ in 0..60 {
        source.next();
    }
    assert!(signals.cancelled.load(Ordering::Acquire));
    assert!(!signals.completed.load(Ordering::Acquire));
    assert!((source.next().unwrap() - 0.3).abs() < 1e-5);
}

fn buffered(samples: Vec<f32>) -> Arc<Shared> {
    let shared = Shared::new(1_000, 1);
    let count = samples.len() as u64;
    shared.push_output(AudioChunk {
        normalization_gain: 1.0,
        stem_samples: None,
        player_samples: samples,
        fft_samples: Vec::new(),
        source_sample_count: count,
    });
    shared.mark_output_eof();
    shared
}

#[test]
fn completed_handoff_releases_retired_pcm_and_active_slot_on_drop() {
    let first = buffered(vec![0.5; 100]);
    let second = buffered(vec![0.4; 100]);
    let first_weak = Arc::downgrade(&first);
    let second_weak = Arc::downgrade(&second);
    let mut source = TransitionSource::new(first, Arc::new(FftAnalyzer::new()));
    let control = source.control();
    let signals = control.queue(second, plan(0, 10, 0.04, 4)).unwrap();
    source.begin_callback();
    for _ in 0..20 {
        source.next();
    }
    assert!(signals.completed.load(Ordering::Acquire));
    assert!(first_weak.upgrade().is_some());
    control.drain_retired();
    assert!(first_weak.upgrade().is_none());
    assert!(second_weak.upgrade().is_some());
    drop(source);
    drop(control);
    assert!(second_weak.upgrade().is_none());
}

#[test]
fn cancelling_queued_or_active_handoff_releases_both_slots() {
    for start in [false, true] {
        let first = buffered(vec![0.5; 100]);
        let second = buffered(vec![0.4; 100]);
        let first_weak = Arc::downgrade(&first);
        let second_weak = Arc::downgrade(&second);
        let mut source = TransitionSource::new(first, Arc::new(FftAnalyzer::new()));
        let control = source.control();
        control.queue(second, plan(0, 50, 0.04, 4)).unwrap();
        if start {
            source.begin_callback();
            source.next();
        }
        drop(source);
        drop(control);
        assert!(first_weak.upgrade().is_none());
        assert!(second_weak.upgrade().is_none());
    }
}

fn stereo_buffered(samples: Vec<f32>) -> Arc<Shared> {
    let shared = Shared::new(1_000, 2);
    let count = samples.len() as u64;
    shared.push_output(AudioChunk {
        normalization_gain: 1.0,
        stem_samples: None,
        player_samples: samples,
        fft_samples: Vec::new(),
        source_sample_count: count,
    });
    shared.mark_output_eof();
    shared
}

fn plan(
    latest_sample: u64,
    fade_samples: u64,
    quiet_threshold: f32,
    windows: u8,
) -> TransitionPlan {
    TransitionPlan {
        earliest_sample: 0,
        latest_sample,
        fade_samples,
        quiet_threshold,
        quiet_windows_required: windows,
        ..Default::default()
    }
}

#[test]
fn crossfade_keeps_one_output_source_and_skips_quiet_intro() {
    let first = buffered(vec![0.6; 500]);
    let mut second_samples = vec![0.0; 40];
    second_samples.extend(vec![0.5; 500]);
    let second = buffered(second_samples);
    let fft = Arc::new(FftAnalyzer::new());
    let mut source = TransitionSource::new(first, Arc::clone(&fft));
    let control = source.control();
    let signals = control
        .queue(second, plan(100, 100, 0.025, 3))
        .expect("应接受备用槽位");
    source.begin_callback();

    let mut output: Vec<f32> = (0..90).map(|_| source.next().unwrap()).collect();
    assert!(!signals.started.load(Ordering::Acquire));
    output.extend((90..240).map(|_| source.next().unwrap()));
    assert!(output[..90]
        .iter()
        .all(|sample| (*sample - 0.6).abs() < 0.001));
    assert!(output[145] > 0.5 && output[145] < 0.8);
    assert!(output[220..]
        .iter()
        .all(|sample| (*sample - 0.5).abs() < 0.001));
    assert!(signals.started.load(Ordering::Acquire));
    assert!(signals.completed.load(Ordering::Acquire));
    control.drain_retired();
}

#[test]
fn automix_uses_source_position_and_never_skips_the_planned_intro() {
    let first = buffered(vec![0.5; 1000]);
    let mut incoming = vec![0.0; 20];
    incoming.extend(vec![0.4; 1000]);
    let second = buffered(incoming);
    let mut source = TransitionSource::new(first, Arc::new(FftAnalyzer::new()));
    let control = source.control();
    let signals = control
        .queue(
            Arc::clone(&second),
            TransitionPlan {
                auto_start_sample: Some(100),
                fade_samples: 100,
                ..Default::default()
            },
        )
        .unwrap();
    source.begin_callback();
    for _ in 0..100 {
        source.next();
    }
    assert!(!signals.started.load(Ordering::Acquire));
    source.next();
    assert!(signals.started.load(Ordering::Acquire));
    assert_eq!(second.samples_consumed_count(), 0);
    for _ in 0..99 {
        source.next();
    }
    assert!(signals.completed.load(Ordering::Acquire));
    assert_eq!(second.samples_consumed_count(), 100);
}

#[test]
fn automix_attenuates_the_louder_side_without_amplifying_quiet_audio() {
    for (a, b) in [(0.4, 0.0), (0.0, 0.1)] {
        let mut source =
            TransitionSource::new(buffered(vec![a; 1000]), Arc::new(FftAnalyzer::new()));
        source
            .control()
            .queue(
                buffered(vec![b; 1000]),
                TransitionPlan {
                    auto_start_sample: Some(100),
                    fade_samples: 400,
                    level_ratio: Some(0.5),
                    envelopes: Some(mix_envelopes()),
                    ..Default::default()
                },
            )
            .unwrap();
        source.begin_callback();
        let output: Vec<f32> = (0..600).map(|_| source.next().unwrap()).collect();
        assert!((output[100] - a).abs() < 0.0001);
        assert!(output.iter().all(|sample| *sample <= a.max(b) + 0.0001));
        let expected = if a > 0.0 { a * 0.75 } else { b } / 2.0_f32.sqrt();
        assert!((output[300] - expected).abs() < 0.0001);
        assert!((output[500] - b).abs() < 0.0001);
    }
}

#[test]
fn quiet_outro_starts_before_forced_boundary() {
    let mut first_samples = vec![0.6; 30];
    first_samples.extend(vec![0.0; 500]);
    let first = buffered(first_samples);
    let second = buffered(vec![0.5; 500]);
    let fft = Arc::new(FftAnalyzer::new());
    let mut source = TransitionSource::new(first, Arc::clone(&fft));
    let signals = source
        .control()
        .queue(second, plan(400, 100, 0.025, 3))
        .expect("应接受备用槽位");
    source.begin_callback();

    let output: Vec<f32> = (0..350).map(|_| source.next().unwrap()).collect();
    assert!(output[230] > 0.0);
    assert!(output[330] > 0.49);
    assert!(signals.started.load(Ordering::Acquire));
    assert!(signals.completed.load(Ordering::Acquire));
}

#[test]
fn quiet_preference_changes_handoff_before_forced_boundary() {
    let mut first_samples = vec![0.6; 30];
    first_samples.extend(vec![0.04; 500]);
    for (threshold, windows, expected_started) in
        [(0.012, 4, false), (0.025, 3, false), (0.06, 2, true)]
    {
        let first = buffered(first_samples.clone());
        let second = buffered(vec![0.5; 500]);
        let fft = Arc::new(FftAnalyzer::new());
        let mut source = TransitionSource::new(first, Arc::clone(&fft));
        let signals = source
            .control()
            .queue(second, plan(400, 100, threshold, windows))
            .expect("应接受备用槽位");
        source.begin_callback();
        for _ in 0..300 {
            source.next();
        }
        assert_eq!(signals.started.load(Ordering::Acquire), expected_started);
        if expected_started {
            assert_eq!(signals.decision.load(Ordering::Acquire), 1);
        }
    }
}

#[test]
fn standard_fades_before_digital_silence() {
    let mut first_samples = vec![0.6; 30];
    first_samples.extend(vec![0.02; 500]);
    for index in (80..530).step_by(50) {
        first_samples[index] = 0.1;
    }
    let first = buffered(first_samples);
    let second = buffered(vec![0.5; 500]);
    let fft = Arc::new(FftAnalyzer::new());
    let mut source = TransitionSource::new(first, Arc::clone(&fft));
    let signals = source
        .control()
        .queue(second, plan(400, 100, 0.025, 3))
        .expect("应接受备用槽位");
    source.begin_callback();
    for _ in 0..250 {
        source.next();
    }
    assert!(signals.started.load(Ordering::Acquire));
    assert_eq!(signals.decision.load(Ordering::Acquire), 1);
}

#[test]
fn long_intro_silence_is_skipped_before_the_deadline() {
    let first = buffered(vec![0.6; 2_000]);
    let mut second_samples = vec![0.0; 3_000];
    second_samples.extend(vec![0.5; 1_000]);
    let second = buffered(second_samples);
    let fft = Arc::new(FftAnalyzer::new());
    let mut source = TransitionSource::new(first, Arc::clone(&fft));
    let signals = source
        .control()
        .queue(second, plan(500, 100, 0.025, 3))
        .expect("应接受备用槽位");
    source.begin_callback();

    let output: Vec<f32> = (0..700).map(|_| source.next().unwrap()).collect();
    assert!(output[550] > 0.5 && output[550] < 0.8);
    assert!(output[650..]
        .iter()
        .all(|sample| (*sample - 0.5).abs() < 0.001));
    assert!(signals.completed.load(Ordering::Acquire));
}

#[test]
fn skipped_stereo_intro_preserves_channel_order() {
    let first = stereo_buffered(vec![0.6; 1_000]);
    let mut next_samples = vec![0.0; 80];
    for _ in 0..500 {
        next_samples.extend([0.2, 0.8]);
    }
    let second = stereo_buffered(next_samples);
    let fft = Arc::new(FftAnalyzer::new());
    let mut source = TransitionSource::new(first, Arc::clone(&fft));
    source
        .control()
        .queue(second, plan(100, 200, 0.025, 3))
        .expect("应接受双声道备用槽位");
    source.begin_callback();
    let output: Vec<f32> = (0..400).map(|_| source.next().unwrap()).collect();
    for index in (320..output.len()).step_by(2) {
        assert!((output[index] - 0.2).abs() < 0.001);
        assert!((output[index + 1] - 0.8).abs() < 0.001);
    }
}

#[test]
fn mixed_peak_has_a_smooth_ceiling() {
    assert_eq!(soft_clip(0.8), 0.8);
    assert!(soft_clip(1.3) < 1.0);
    assert!(soft_clip(1.3) > soft_clip(1.0));
    assert_eq!(soft_clip(-1.3), -soft_clip(1.3));
    // 拐点处值与一阶导都连续：0.9 上下不得出现折角，否则密集高频会听出毛刺
    let knee = 0.9_f32;
    assert!((soft_clip(knee) - knee).abs() < 1e-6);
    let below = (soft_clip(knee) - soft_clip(knee - 1e-4)) / 1e-4;
    let above = (soft_clip(knee + 1e-4) - soft_clip(knee)) / 1e-4;
    assert!(
        (below - above).abs() < 0.01,
        "slope jumps at knee: {below} vs {above}"
    );
}

#[test]
fn handoff_position_includes_only_skipped_intro_and_played_audio() {
    let first = buffered(vec![0.6; 1000]);
    let mut samples = vec![0.0; 40];
    samples.extend(vec![0.5; 1000]);
    let second = buffered(samples);
    let fft = Arc::new(FftAnalyzer::new());
    let mut source = TransitionSource::new(first, Arc::clone(&fft));
    let signals = source
        .control()
        .queue(Arc::clone(&second), plan(100, 100, 0.025, 3))
        .unwrap();
    source.begin_callback();
    for _ in 0..500 {
        source.next();
        if signals.completed.load(Ordering::Acquire) {
            break;
        }
    }
    assert!(signals.completed.load(Ordering::Acquire));
    assert!((second.consumed_position() - 0.140).abs() < 0.001);
}

#[test]
fn underrun_keeps_outgoing_gain_and_resumes_the_envelope() {
    let first = buffered(vec![0.6; 1000]);
    let second = Shared::new(1000, 1);
    second.push_output(AudioChunk {
        normalization_gain: 1.0,
        stem_samples: None,
        player_samples: vec![0.4; 60],
        fft_samples: vec![],
        source_sample_count: 60,
    });
    let fft = Arc::new(FftAnalyzer::new());
    let mut source = TransitionSource::new(first, Arc::clone(&fft));
    let signals = source
        .control()
        .queue(Arc::clone(&second), plan(0, 100, 0.025, 3))
        .unwrap();
    source.begin_callback();
    for _ in 0..60 {
        source.next();
    }
    let (outgoing, _) = blended_gains(0.6, 0.4, 0.59);
    let expected = 0.6 * outgoing;
    for _ in 0..20 {
        assert!((source.next().unwrap() - expected).abs() < 0.0001);
    }
    assert!(!signals.completed.load(Ordering::Acquire));
    second.push_output(AudioChunk {
        normalization_gain: 1.0,
        stem_samples: None,
        player_samples: vec![0.4; 200],
        fft_samples: vec![],
        source_sample_count: 200,
    });
    second.mark_output_eof();
    source.begin_callback();
    for _ in 0..40 {
        source.next();
    }
    assert!(signals.completed.load(Ordering::Acquire));
}

#[test]
fn outgoing_eof_does_not_jump_incoming_gain_to_full_volume() {
    let first = buffered(vec![0.6; 50]);
    let second = buffered(vec![0.4; 500]);
    let fft = Arc::new(FftAnalyzer::new());
    let mut source = TransitionSource::new(first, Arc::clone(&fft));
    let signals = source
        .control()
        .queue(second, plan(0, 100, 0.025, 3))
        .unwrap();
    source.begin_callback();
    for _ in 0..50 {
        source.next();
    }
    let (_, incoming) = blended_gains(0.6, 0.4, 0.5);
    assert!((source.next().unwrap() - 0.4 * incoming).abs() < 0.0001);
    assert!(!signals.completed.load(Ordering::Acquire));
}

#[test]
fn fft_observes_the_mixed_output_instead_of_each_deck() {
    let first = stereo_buffered(vec![0.5; 5000]);
    let second = stereo_buffered(vec![-0.5; 5000]);
    let fft = Arc::new(FftAnalyzer::new());
    fft.set_enabled(true);
    let reference = FftAnalyzer::new();
    reference.set_enabled(true);
    reference.set_sample_rate(1000);
    let mut source = TransitionSource::new(first, Arc::clone(&fft));
    source
        .control()
        .queue(second, plan(0, 4000, 0.025, 3))
        .unwrap();
    source.begin_callback();
    let output: Vec<_> = (0..4096).map(|_| source.next().unwrap()).collect();
    source.begin_callback();
    reference.push_interleaved_samples(&output);
    assert_eq!(fft.analyze(), reference.analyze());
}

#[test]
fn changing_speed_preserves_gain_and_scales_remaining_fade() {
    let fft = Arc::new(FftAnalyzer::new());
    let mut source = TransitionSource::new(buffered(vec![0.6; 1000]), fft);
    let control = source.control();
    let signals = control
        .queue(buffered(vec![0.4; 1000]), plan(0, 100, 0.025, 3))
        .unwrap();
    source.begin_callback();
    for _ in 0..50 {
        source.next();
    }
    control.set_speed_ratio(2.0);
    source.begin_callback();
    let (outgoing, incoming) = blended_gains(0.6, 0.4, 0.5);
    let expected = 0.6 * outgoing + 0.4 * incoming;
    assert!((source.next().unwrap() - expected).abs() < 0.0001);
    for _ in 0..24 {
        source.next();
    }
    assert!(signals.completed.load(Ordering::Acquire));
}

/// 接续保持样本增益与前导静音
#[test]
fn gapless_concatenates_at_source_end_without_gain_change() {
    let first = buffered(vec![0.6; 500]);
    let mut next_samples = vec![0.0; 40];
    next_samples.extend(vec![0.5; 500]);
    let second = buffered(next_samples);
    let mut source = TransitionSource::new(first, Arc::new(FftAnalyzer::new()));
    let signals = source
        .control()
        .queue(
            second,
            TransitionPlan {
                gapless: true,
                ..Default::default()
            },
        )
        .unwrap();
    source.begin_callback();
    let output: Vec<f32> = (0..560).map(|_| source.next().unwrap()).collect();
    assert!(output[..500]
        .iter()
        .all(|sample| (*sample - 0.6).abs() < 1e-5));
    assert!(output[500..540].iter().all(|sample| sample.abs() < 1e-5));
    assert!((output[540] - 0.5).abs() < 1e-5);
    assert!(signals.completed.load(Ordering::Acquire));
    assert_eq!(signals.decision.load(Ordering::Acquire), 3);
}

/// 元数据高估剩余时间时，接续仍以实际 PCM 终点为准
#[test]
fn gapless_handoff_precedes_an_overestimated_start() {
    let first = buffered(vec![0.6; 400]);
    let second = buffered(vec![0.5; 400]);
    let mut source = TransitionSource::new(first, Arc::new(FftAnalyzer::new()));
    let signals = source
        .control()
        .queue(
            second,
            TransitionPlan {
                earliest_sample: 800,
                latest_sample: 800,
                gapless: true,
                ..Default::default()
            },
        )
        .unwrap();
    source.begin_callback();
    for _ in 0..400 {
        assert_eq!(source.next(), Some(0.6));
    }
    assert_eq!(source.next(), Some(0.5));
    assert!(signals.completed.load(Ordering::Acquire));
}

/// 曲尾静音属于源音频的有效样本
#[test]
fn gapless_waits_for_source_end_through_digital_silence() {
    let mut first_samples = vec![0.6; 30];
    first_samples.extend(vec![0.0; 470]);
    let first = buffered(first_samples);
    let second = buffered(vec![0.5; 500]);
    let mut source = TransitionSource::new(first, Arc::new(FftAnalyzer::new()));
    let signals = source
        .control()
        .queue(
            second,
            TransitionPlan {
                gapless: true,
                ..Default::default()
            },
        )
        .unwrap();
    source.begin_callback();
    let output: Vec<f32> = (0..200).map(|_| source.next().unwrap()).collect();
    assert!(output[..30]
        .iter()
        .all(|sample| (*sample - 0.6).abs() < 1e-5));
    assert!(output[30..].iter().all(|sample| sample.abs() < 1e-5));
    assert!(!signals.completed.load(Ordering::Acquire));
    for _ in 0..310 {
        source.next();
    }
    assert!(signals.completed.load(Ordering::Acquire));
    assert!((source.next().unwrap() - 0.5).abs() < 1e-5);
}

/// 直接接续以源音频终点为准
#[test]
fn gapless_ignores_the_planned_deadline() {
    let first = buffered(vec![0.6; 400]);
    let second = buffered(vec![0.5; 400]);
    let mut source = TransitionSource::new(first, Arc::new(FftAnalyzer::new()));
    let signals = source
        .control()
        .queue(
            second,
            TransitionPlan {
                latest_sample: 100,
                fade_samples: 100,
                quiet_threshold: 0.06,
                quiet_windows_required: 1,
                gapless: true,
                ..Default::default()
            },
        )
        .unwrap();
    source.begin_callback();
    let output: Vec<f32> = (0..350).map(|_| source.next().unwrap()).collect();
    assert!(output.iter().all(|sample| (*sample - 0.6).abs() < 1e-5));
    assert!(!signals.completed.load(Ordering::Acquire));
    for _ in 0..60 {
        source.next();
    }
    assert!(signals.completed.load(Ordering::Acquire));
    assert!((source.next().unwrap() - 0.5).abs() < 1e-5);
}

/// 尚未到源音频终点时取消接续，当前曲继续播放且下一曲不进入输出
#[test]
fn cancelling_queued_gapless_preserves_the_current_track() {
    let first = buffered(vec![0.6; 500]);
    let second = buffered(vec![0.5; 500]);
    let mut source = TransitionSource::new(first, Arc::new(FftAnalyzer::new()));
    let control = source.control();
    let signals = control
        .queue(
            second,
            TransitionPlan {
                gapless: true,
                ..Default::default()
            },
        )
        .unwrap();
    control.cancel();
    source.begin_callback();
    for _ in 0..500 {
        assert_eq!(source.next(), Some(0.6));
    }
    assert_eq!(source.next(), None);
    assert!(signals.cancelled.load(Ordering::Acquire));
    assert!(!signals.completed.load(Ordering::Acquire));
}

/// 命令可在帧内入队，接续须保持声道顺序
#[test]
fn gapless_queued_midframe_preserves_stereo_sample_continuity() {
    let first = stereo_buffered(vec![0.1, 0.2, 0.3, 0.4]);
    let second = stereo_buffered(vec![0.5, 0.6, 0.7, 0.8]);
    let mut source = TransitionSource::new(first, Arc::new(FftAnalyzer::new()));
    source.begin_callback();
    assert_eq!(source.next(), Some(0.1));
    let signals = source
        .control()
        .queue(
            second,
            TransitionPlan {
                gapless: true,
                ..Default::default()
            },
        )
        .unwrap();
    for expected in [0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8] {
        assert_eq!(source.next(), Some(expected));
    }
    assert!(signals.completed.load(Ordering::Acquire));
    assert_eq!(source.next(), None);
}

/// 构造指定采样率的已处理单声道音源
fn buffered_at(sample_rate: u32, samples: Vec<f32>) -> Arc<Shared> {
    let shared = Shared::new(sample_rate, 1);
    let count = samples.len() as u64;
    shared.push_output(AudioChunk {
        normalization_gain: 1.0,
        stem_samples: None,
        player_samples: samples,
        fft_samples: Vec::new(),
        source_sample_count: count,
    });
    shared.mark_output_eof();
    shared
}

/// 构造仅启用 outgoing 释放尾段的 Pro 计划
fn pro_tail_plan(fade_samples: u64, tail_ratio: f32) -> TransitionPlan {
    TransitionPlan {
        auto_start_sample: Some(0),
        fade_samples,
        pro_dsp: Some(AutoMixProDspConfig {
            sub_bass_swap: false,
            sub_bass_crossover_hz: 150.0,
            sub_bass_depth: 0.0,
            filter_sweep: false,
            sweep_start_hz: 20_000.0,
            sweep_end_hz: 12_000.0,
            sweep_q: 0.707,
            loop_enabled: false,
            loop_beat_ms: 500.0,
            loop_repetitions: 0,
            reverb_wet: 0.2,
            delay_wet: 0.1,
            delay_ms: 250.0,
            effect_lead_ratio: 0.0,
            outgoing_tail_ratio: tail_ratio,
            pre_roll_handoff_ratio: 0.0,
            outgoing_delay_feedback: 0.32,
            outgoing_delay_wet: 0.12,
            outgoing_delay_ms: 250.0,
            enhanced: false,
            incoming_entry_gain: 1.0,
        }),
        ..Default::default()
    }
}

/// 固件 `transitionPlaybackEndState`：切歌在 outgoing 干声归零的 endTime 提交，
/// 不能等整段 tail 播完才切换播放状态。
#[test]
fn pro_tail_commits_track_switch_at_end_time_instead_of_tail_end() {
    let sr = 48_000u32;
    let fade = u64::from(sr) * 4;
    let switch_at = fade * 3 / 4;
    let mut source = TransitionSource::new(
        buffered_at(sr, vec![0.5; sr as usize * 6]),
        Arc::new(FftAnalyzer::new()),
    );
    let control = source.control();
    let signals = control
        .queue(buffered_at(sr, vec![0.35; sr as usize * 6]), pro_tail_plan(fade, 0.25))
        .unwrap();
    source.begin_callback();
    let mut committed_at = None;
    let mut count = 0u64;
    while count < fade + 8 {
        let _ = source.next();
        count += 1;
        let done = signals.completed.load(Ordering::Acquire);
        if done && committed_at.is_none() {
            committed_at = Some(count);
        }
        if count + 4 < switch_at {
            assert!(
                !done,
                "track switched too early at sample {} (endTime {})",
                count, switch_at
            );
        }
    }
    let at = committed_at.expect("transition never committed");
    let delta = at as i64 - switch_at as i64;
    assert!(
        delta.abs() <= 4,
        "commit at {} expected endTime {} (tail ends at {})",
        at,
        switch_at,
        fade
    );
}

/// iOS 27 Pro：切歌提交不得晚于 outgoing 声部包络归零的时刻，
/// 避免上一首干声已经听不见却仍在等待 overlap/tail 结束才切歌
#[test]
fn enhanced_handover_commits_no_later_than_outgoing_envelope_end() {
    let sr = 48_000u32;
    let fade = u64::from(sr) * 4;
    let a_end = 0.6_f32;
    let switch_at = (fade as f64 * f64::from(a_end)) as u64;
    let spans = [MixEnvelope {
        start: 0.0,
        end: a_end,
    }; 8];
    let mut plan = pro_tail_plan(fade, 0.25);
    if let Some(pro) = plan.pro_dsp.as_mut() {
        pro.enhanced = true;
    }
    plan.envelopes = Some(spans);
    plan.level_ratio = Some(1.0);
    let mut source = TransitionSource::new(
        buffered_at(sr, vec![0.5; sr as usize * 6]),
        Arc::new(FftAnalyzer::new()),
    );
    let control = source.control();
    let signals = control
        .queue(buffered_at(sr, vec![0.35; sr as usize * 6]), plan)
        .unwrap();
    source.begin_callback();
    let mut committed_at = None;
    for count in 1..=fade + 8 {
        let _ = source.next();
        if signals.completed.load(Ordering::Acquire) && committed_at.is_none() {
            committed_at = Some(count);
        }
    }
    let at = committed_at.expect("transition never committed");
    let delta = at as i64 - switch_at as i64;
    assert!(
        delta.abs() <= 4,
        "commit at {} expected outgoing envelope end {} (tail ends at {})",
        at,
        switch_at,
        fade
    );
}

/// 切歌之后 outgoing 余韵仍继续衰减，并且不会把正常播放的下一曲截断
#[test]
fn pro_tail_keeps_decaying_wash_after_switch() {
    let sr = 48_000u32;
    let fade = u64::from(sr) * 4;
    let switch_at = fade * 3 / 4;
    let tone: Vec<f32> = (0..sr as usize * 6)
        .map(|i| (i as f32 / sr as f32 * 440.0 * std::f32::consts::TAU).sin() * 0.3)
        .collect();
    let mut source = TransitionSource::new(
        buffered_at(sr, tone),
        Arc::new(FftAnalyzer::new()),
    );
    let control = source.control();
    let signals = control
        .queue(buffered_at(sr, vec![0.0; sr as usize * 6]), pro_tail_plan(fade, 0.25))
        .unwrap();
    source.begin_callback();
    let mut after_switch = Vec::new();
    for index in 0..fade {
        let sample = source.next().unwrap_or(0.0);
        if index >= switch_at {
            after_switch.push(sample);
        }
    }
    assert!(signals.completed.load(Ordering::Acquire));
    let rms = |lo: usize, hi: usize| -> f32 {
        let seg = &after_switch[lo..hi.min(after_switch.len())];
        (seg.iter().map(|v| v * v).sum::<f32>() / seg.len().max(1) as f32).sqrt()
    };
    // B 为静音，切歌后能听到的全部是 A 的尾韵，且逐步衰减
    let early = rms(0, 4_800);
    let late = rms(after_switch.len().saturating_sub(4_800), after_switch.len());
    assert!(early > 1e-4, "wash missing after switch: {}", early);
    assert!(late < early * 0.35, "wash does not decay: early={} late={}", early, late);
}

/// 构造 Pro 包络交接计划（关闭所有湿声效果，仅保留 8 包络 + 外部模型声部）
fn pro_model_stems_plan(fade_samples: u64) -> TransitionPlan {
    let mut plan = pro_tail_plan(fade_samples, 0.0);
    if let Some(pro) = plan.pro_dsp.as_mut() {
        pro.reverb_wet = 0.0;
        pro.delay_wet = 0.0;
        pro.outgoing_delay_wet = 0.0;
    }
    plan.envelopes = Some(mix_envelopes());
    plan
}

/// 构造带模型声部的已处理音源：主路为 150Hz 低频正弦，模型声部全部标为人声
/// （鼓/贝斯为 0）。这样「使用模型声部」与「零模型频段分频」的结果可区分。
fn model_vocal_buffered(sample_rate: u32, frames: usize, amplitude: f32) -> Arc<Shared> {
    let samples: Vec<f32> = (0..frames)
        .map(|i| {
            (i as f32 / sample_rate as f32 * 150.0 * std::f32::consts::TAU).sin() * amplitude
        })
        .collect();
    let shared = Shared::new(sample_rate, 1);
    shared.push_output(AudioChunk {
        normalization_gain: 1.0,
        player_samples: samples.clone(),
        fft_samples: Vec::new(),
        source_sample_count: frames as u64,
        stem_samples: Some(Box::new([
            vec![0.0; frames],
            vec![0.0; frames],
            samples,
        ])),
    });
    shared.mark_output_eof();
    shared
}

/// iOS 27.3 `MPCVocalAttenuationModel`：外部模型声部存在时 Pro 交接必须使用
/// 模型的人声/鼓/贝斯三路，而不是零模型 180Hz/3kHz 分频器。
#[test]
fn pro_handover_prefers_model_stems_over_band_splitter() {
    let sr = 48_000u32;
    let fade = 4800u64;
    let frames = 9600usize;
    let amplitude = 0.4f32;

    let render = |with_model: bool| -> Vec<f32> {
        // 两个分支使用相同的 150Hz 主路素材，区别只在是否附带模型声部
        let (a, b) = if with_model {
            (
                model_vocal_buffered(sr, frames, amplitude),
                model_vocal_buffered(sr, frames, amplitude),
            )
        } else {
            (
                linear_buffered(sr, frames, amplitude),
                linear_buffered(sr, frames, amplitude),
            )
        };
        let mut source = TransitionSource::new(a, Arc::new(FftAnalyzer::new()));
        let control = source.control();
        control.queue(b, pro_model_stems_plan(fade)).unwrap();
        source.begin_callback();
        (0..fade).map(|_| source.next().unwrap_or(0.0)).collect()
    };

    let model = render(true);
    let band = render(false);
    // p ∈ [0.2, 0.44]：人声包络尚未换手（0.45 才开始），A 模型人声仍满电平。
    let peak = |samples: &[f32]| -> f32 {
        samples[960..2112].iter().fold(0.0f32, |m, x| m.max(x.abs()))
    };
    let model_peak = peak(&model);
    let band_peak = peak(&band);
    assert!(
        model_peak > 0.34 && model_peak < 0.46,
        "model vocal must dominate the window (peak {model_peak})"
    );
    assert!(
        band_peak > model_peak * 1.15,
        "band splitter path must differ (model {model_peak}, band {band_peak})"
    );
}

/// 150Hz 主路正弦、无模型声部（零模型频段分频路径）
fn linear_buffered(sample_rate: u32, frames: usize, amplitude: f32) -> Arc<Shared> {
    let samples: Vec<f32> = (0..frames)
        .map(|i| {
            (i as f32 / sample_rate as f32 * 150.0 * std::f32::consts::TAU).sin() * amplitude
        })
        .collect();
    buffered_at(sample_rate, samples)
}


/// 回归：iOS 27 / 27 Pro 模型三路模式下，前导窗后 B 鼓立刻可闻地平滑叠入（不再前十几秒为 0），
/// 且换手过程中 B 鼓幅度无中途跌零，到 endTime（overlap 结束）前 B 已满电平、A 鼓已归零。
#[test]
fn pro_model_handover_blends_b_early_and_monotonically() {
    use std::f32::consts::TAU;
    let sr = 48_000usize;
    let ch = 2usize;
    let fa = [60.0f32, 150.0, 1200.0, 4500.0];
    let fb = [80.0f32, 210.0, 800.0, 6500.0];
    let amp = [0.22f32, 0.16, 0.16, 0.12];
    let total_ms = 13_920.0_f64;
    let lead_ms = 2_240.0_f64;
    let handover_ms = 10_000.0_f64;
    let tail_ms = 1_680.0_f64;
    let overlap_end_ms = lead_ms + handover_ms;
    let total_frames = (total_ms / 1000.0 * sr as f64) as usize + sr * 3;

    let make_shared = |freqs: [f32; 4]| -> Arc<Shared> {
        let mut dry = Vec::with_capacity(total_frames * ch);
        let mut stems = [
            Vec::with_capacity(total_frames * ch),
            Vec::with_capacity(total_frames * ch),
            Vec::with_capacity(total_frames * ch),
        ];
        for i in 0..total_frames {
            let t = i as f32 / sr as f32;
            let c = [
                (freqs[0] * TAU * t).sin() * amp[0],
                (freqs[1] * TAU * t).sin() * amp[1],
                (freqs[2] * TAU * t).sin() * amp[2],
                (freqs[3] * TAU * t).sin() * amp[3],
            ];
            for _ in 0..ch {
                dry.push(c[0] + c[1] + c[2] + c[3]);
            }
            for s in 0..3 {
                for _ in 0..ch {
                    stems[s].push(c[s]);
                }
            }
        }
        let shared = Shared::new(sr as u32, ch as u16);
        let step = sr * ch / 10;
        shared.push_output(AudioChunk {
            normalization_gain: 1.0,
            player_samples: dry[..step].to_vec(),
            fft_samples: Vec::new(),
            source_sample_count: step as u64,
            stem_samples: Some(Box::new([
                stems[0][..step].to_vec(),
                stems[1][..step].to_vec(),
                stems[2][..step].to_vec(),
            ])),
        });
        let producer_shared = Arc::clone(&shared);
        std::thread::spawn(move || {
            let mut off = step;
            while off < dry.len() {
                let end = (off + step).min(dry.len());
                producer_shared.push_output(AudioChunk {
                    normalization_gain: 1.0,
                    player_samples: dry[off..end].to_vec(),
                    fft_samples: Vec::new(),
                    source_sample_count: (end - off) as u64,
                    stem_samples: Some(Box::new([
                        stems[0][off..end].to_vec(),
                        stems[1][off..end].to_vec(),
                        stems[2][off..end].to_vec(),
                    ])),
                });
                off = end;
            }
            producer_shared.mark_output_eof();
        });
        shared
    };

    // 与 buildProEnvelopes("phrase", 10000, 560, ..., enhanced=true) 一致的成对等功率包络：
    // 鼓/贝斯/伴奏从 overlap 起点到 endTime 全程换手，人声错开但同样到 endTime 才归零
    let beat_ms = 560.0;
    let bar = beat_ms * 4.0;
    let drum_at = 4000.0_f64;
    let vocal_at = (drum_at + bar * 0.95).min(handover_ms * 0.62);
    let vocal_out = (vocal_at - bar * 0.5).max(0.0);
    let vocal_in = (handover_ms - bar * 0.35)
        .max(0.0)
        .min((vocal_out + bar * 0.15).max(vocal_at - bar * 0.2));
    let raw_spans = [
        (0.0, handover_ms),
        (0.0, handover_ms),
        (vocal_out, handover_ms),
        (0.0, handover_ms),
        (0.0, handover_ms),
        (0.0, handover_ms),
        (vocal_in, handover_ms),
        (0.0, handover_ms),
    ];
    let mut envs = [MixEnvelope { start: 0.0, end: 1.0 }; 8];
    for (i, (s, e)) in raw_spans.iter().enumerate() {
        envs[i] = MixEnvelope {
            start: ((s + lead_ms) / total_ms) as f32,
            end: ((e + lead_ms) / total_ms) as f32,
        };
    }
    let lead_ratio = (lead_ms / total_ms) as f32;
    let tail_ratio = (tail_ms / total_ms) as f32;
    let plan = TransitionPlan {
        auto_start_sample: Some(0),
        fade_samples: ((total_ms / 1000.0) * sr as f64) as u64 * ch as u64,
        envelopes: Some(envs),
        level_ratio: Some(1.0),
        pro_dsp: Some(AutoMixProDspConfig {
            sub_bass_swap: false,
            sub_bass_crossover_hz: 150.0,
            sub_bass_depth: 0.0,
            filter_sweep: false,
            sweep_start_hz: 20_000.0,
            sweep_end_hz: 12_000.0,
            sweep_q: 0.707,
            loop_enabled: false,
            loop_beat_ms: 500.0,
            loop_repetitions: 0,
            reverb_wet: 0.0,
            delay_wet: 0.0,
            delay_ms: 250.0,
            effect_lead_ratio: lead_ratio,
            outgoing_tail_ratio: tail_ratio,
            pre_roll_handoff_ratio: (300.0 / total_ms) as f32,
            outgoing_delay_feedback: 0.32,
            outgoing_delay_wet: 0.0,
            outgoing_delay_ms: 250.0,
            enhanced: true,
            incoming_entry_gain: 1.0,
        }),
        ..Default::default()
    };
    let mut source = TransitionSource::new(
        make_shared(fa),
        Arc::new(FftAnalyzer::new()),
    );
    source.control().queue(make_shared(fb), plan).unwrap();
    let mut out = Vec::with_capacity((total_frames + sr) * ch);
    while out.len() < total_frames * ch {
        source.begin_callback();
        let block = 960usize.min(total_frames * ch - out.len());
        for _ in 0..block {
            out.push(source.next().unwrap_or(0.0));
        }
    }

    // 0.5 秒窗内 60Hz / 80Hz 均为整数周期，矩形窗 DFT 即精确幅度（相对输入振幅归一化）
    let amp_at = |start_frame: usize, freq: f32| -> f32 {
        let n_len = sr / 2;
        let mut re = 0.0f64;
        let mut im = 0.0f64;
        for n in 0..n_len {
            let x = out[(start_frame + n) * ch] as f64;
            let ph = -f64::from(TAU) * f64::from(freq) * n as f64 / sr as f64;
            re += x * ph.cos();
            im += x * ph.sin();
        }
        (2.0 * (re * re + im * im).sqrt() / n_len as f64 / 0.22) as f32
    };
    let window_sec = 0.5;
    let windows_count = ((overlap_end_ms / 1000.0) / window_sec).ceil() as usize;
    let mut b_drums = Vec::with_capacity(windows_count);
    let mut a_drums = Vec::with_capacity(windows_count);
    for w in 0..windows_count {
        let start_frame = (w as f64 * window_sec * sr as f64) as usize;
        b_drums.push(amp_at(start_frame, 80.0));
        a_drums.push(amp_at(start_frame, 60.0));
    }
    // 前导窗结束前 B 鼓不应提前出现
    let pre_idx = ((lead_ms - 600.0) / 1000.0 / window_sec).floor() as usize;
    assert!(b_drums[pre_idx] < 0.06, "前导窗内 B 鼓过早出现: {}", b_drums[pre_idx]);
    // 重叠前 25% 处 B 鼓已从极低电平渗入（不是中途突然冒出来）
    let early_idx = ((lead_ms + handover_ms * 0.25) / 1000.0 / window_sec).floor() as usize;
    assert!(
        b_drums[early_idx] > 0.08,
        "重叠前 25% B 鼓融合度过低: {}",
        b_drums[early_idx]
    );
    assert!(
        a_drums[early_idx] > 0.85,
        "重叠前 25% A 鼓过早衰减: {}",
        a_drums[early_idx]
    );
    // 重叠中点：A/B 两路都清晰可闻，能量互补（不再出现 B 已满、A 仍满的驼峰）
    let mid_idx = ((lead_ms + handover_ms * 0.5) / 1000.0 / window_sec).floor() as usize;
    assert!(
        (a_drums[mid_idx] - 0.7).abs() < 0.12 && (b_drums[mid_idx] - 0.6).abs() < 0.16,
        "重叠中点两路失衡: A={} B={}",
        a_drums[mid_idx],
        b_drums[mid_idx]
    );
    // 重叠 75% 处 A 鼓仍可闻：上一首干声贯穿整个 overlap，不会提前听不见
    let late_idx = ((lead_ms + handover_ms * 0.75) / 1000.0 / window_sec).floor() as usize;
    assert!(
        a_drums[late_idx] > 0.15,
        "A 鼓在切歌前提前消失: {}",
        a_drums[late_idx]
    );
    // 从重叠开始到 overlap_end 前 1.5s，B 鼓不允许出现明显中途跌落
    let end_check_idx = ((overlap_end_ms - 1500.0) / 1000.0 / window_sec).floor() as usize;
    let mut peak = 0.0_f32;
    for w in ((lead_ms / 1000.0 / window_sec).ceil() as usize)..=end_check_idx {
        assert!(
            b_drums[w] >= peak - 0.05,
            "B 鼓在窗口 {w} 出现中途凹陷: {} < peak {peak} ({b_drums:?})",
            b_drums[w]
        );
        peak = peak.max(b_drums[w]);
    }
    // overlap 结束前 0.5s 窗：B 鼓已接近满电平、A 鼓已衰减到接近零（提交切歌零跳变）
    let last_overlap_idx = ((overlap_end_ms - 600.0) / 1000.0 / window_sec).floor() as usize;
    assert!(b_drums[last_overlap_idx] > 0.95, "B 鼓未在 endTime 前拉满: {}", b_drums[last_overlap_idx]);
    assert!(a_drums[last_overlap_idx] < 0.18, "A 鼓未在 endTime 前衰减: {}", a_drums[last_overlap_idx]);
}
