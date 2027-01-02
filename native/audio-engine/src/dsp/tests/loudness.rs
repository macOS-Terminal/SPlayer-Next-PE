use super::*;
use std::f32::consts::TAU;

/// 生成指定频率、幅值与时长的交错双声道正弦波测试信号
/// @param sample_rate - 采样率（Hz）
/// @param freq_hz - 频率（Hz）
/// @param amp - 峰值幅值
/// @param frames - 帧数
/// @param start_frame - 起始相位帧偏移
/// @returns 交错双声道样本
fn stereo_sine(
    sample_rate: u32,
    freq_hz: f32,
    amp: f32,
    frames: usize,
    start_frame: usize,
) -> Vec<f32> {
    let mut out = Vec::with_capacity(frames * 2);
    let sr = sample_rate as f32;
    for i in 0..frames {
        let phase = TAU * freq_hz * ((start_frame + i) as f32) / sr;
        let sample = amp * phase.sin();
        out.push(sample);
        out.push(sample);
    }
    out
}

/// 离线测量交错双声道样本的 ITU-R BS.1770-4 K 加权平均响度（LUFS）
/// @param sample_rate - 采样率（Hz）
/// @param samples - 交错双声道样本
/// @returns 感知响度（LUFS）
fn measure_k_weighted_lufs(sample_rate: u32, samples: &[f32]) -> f64 {
    let mut filter = KWeightFilter::new(sample_rate, 2);
    let mut energy = 0.0_f64;
    let mut frames = 0_usize;
    for frame in samples.as_chunks::<2>().0 {
        energy += filter.process_frame_power(frame);
        frames += 1;
    }
    power_to_lufs(energy / frames.max(1) as f64)
}

#[test]
fn k_weighting_calibrates_1khz_and_penalizes_bright_over_sub_bass() {
    let sr = 48_000;
    // 满幅 1kHz 立体声正弦波按 ITU-R BS.1770 约等于 0.0 LUFS
    let full_1k = stereo_sine(sr, 1000.0, 1.0, sr as usize, 0);
    let lufs_1k = measure_k_weighted_lufs(sr, &full_1k);
    assert!(
        lufs_1k.abs() < 0.25,
        "expected full-scale 1kHz stereo sine near 0 LUFS, got {lufs_1k:.2}"
    );

    // 相同原始 RMS 的 3.5kHz 明亮人声频段应比 60Hz 次低频测量出显著更高的感知响度，从而获得更低增益
    let mut bright_analyzer = LoudnessAnalyzer::new(sr, 2);
    let mut bass_analyzer = LoudnessAnalyzer::new(sr, 2);
    let mut bright_gain = 1.0;
    let mut bass_gain = 1.0;
    let chunk_frames = 4_800;
    for idx in 0..40 {
        let mut bright = stereo_sine(sr, 3500.0, 0.35, chunk_frames, idx * chunk_frames);
        let mut bass = stereo_sine(sr, 60.0, 0.35, chunk_frames, idx * chunk_frames);
        bright_gain = bright_analyzer.process_and_apply(&mut bright);
        bass_gain = bass_analyzer.process_and_apply(&mut bass);
    }

    assert!(
        bright_gain < bass_gain * 0.7,
        "expected bright 3.5kHz track to be attenuated significantly more than 60Hz bass of equal RMS: bright={bright_gain:.3}, bass={bass_gain:.3}"
    );
}

#[test]
fn loud_bright_track_and_dynamic_quiet_track_converge_to_matching_lufs() {
    let sr = 44_100;
    let chunk_frames = 4_410;

    // 模拟高响度明亮编曲（约 -8.5 LUFS）
    let mut loud_analyzer = LoudnessAnalyzer::new(sr, 2);
    let mut loud_tail = Vec::new();
    for idx in 0..50 {
        let mut chunk = stereo_sine(sr, 2800.0, 0.36, chunk_frames, idx * chunk_frames);
        loud_analyzer.process_and_apply(&mut chunk);
        if idx >= 30 {
            loud_tail.extend_from_slice(&chunk);
        }
    }

    // 模拟高动态偏弱曲目（约 -20 LUFS 主体 + 每 50ms 接近满幅的鼓点瞬态）
    let mut quiet_analyzer = LoudnessAnalyzer::new(sr, 2);
    let mut quiet_tail = Vec::new();
    let mut max_quiet_out = 0.0_f32;
    for idx in 0..80 {
        let mut chunk = stereo_sine(sr, 1000.0, 0.10, chunk_frames, idx * chunk_frames);
        for frame in (0..chunk_frames).step_by(2205) {
            chunk[frame * 2] = 0.94;
            chunk[frame * 2 + 1] = 0.94;
        }
        quiet_analyzer.process_and_apply(&mut chunk);
        for &s in &chunk {
            max_quiet_out = max_quiet_out.max(s.abs());
        }
        if idx >= 60 {
            quiet_tail.extend_from_slice(&chunk);
        }
    }

    let loud_out_lufs = measure_k_weighted_lufs(sr, &loud_tail);
    let quiet_out_lufs = measure_k_weighted_lufs(sr, &quiet_tail);

    assert!(
        max_quiet_out <= 0.9601,
        "expected soft limiter to keep boosted peaks <= 0.96, got {max_quiet_out:.4}"
    );
    assert!(
        (loud_out_lufs - TARGET_LUFS).abs() <= 1.2,
        "expected loud bright track near -14 LUFS, got {loud_out_lufs:.2}"
    );
    assert!(
        (quiet_out_lufs - TARGET_LUFS).abs() <= 1.5,
        "expected dynamic quiet track near -14 LUFS, got {quiet_out_lufs:.2}"
    );
    assert!(
        (loud_out_lufs - quiet_out_lufs).abs() <= 1.5,
        "expected normalized tracks to match closely: loud={loud_out_lufs:.2}, quiet={quiet_out_lufs:.2}"
    );
}

#[test]
fn silence_and_quiet_intro_do_not_blast_loud_chorus() {
    let sr = 48_000;
    let chunk_frames = 4_800;
    let mut analyzer = LoudnessAnalyzer::new(sr, 2);

    // 开头 1 秒极弱静音底噪（约 -65 LUFS）不应抬高增益
    for idx in 0..10 {
        let mut silence = stereo_sine(sr, 1000.0, 0.0005, chunk_frames, idx * chunk_frames);
        let gain = analyzer.process_and_apply(&mut silence);
        assert!(
            (gain - 1.0).abs() < 0.05,
            "expected silence below absolute gate to keep gain ~1.0, got {gain:.3}"
        );
    }

    // 随后 3 秒柔和前奏（约 -22 LUFS）
    for idx in 10..40 {
        let mut intro = stereo_sine(sr, 1000.0, 0.08, chunk_frames, idx * chunk_frames);
        analyzer.process_and_apply(&mut intro);
    }

    // 副歌突然切入高响度（约 -8 LUFS），1 秒内应快速衰减且不削波
    let mut max_chorus_out = 0.0_f32;
    let mut chorus_gain = 1.0;
    for idx in 40..52 {
        let mut chorus = stereo_sine(sr, 1000.0, 0.40, chunk_frames, idx * chunk_frames);
        chorus_gain = analyzer.process_and_apply(&mut chorus);
        for &s in &chorus {
            max_chorus_out = max_chorus_out.max(s.abs());
        }
    }

    assert!(
        max_chorus_out <= 0.9601,
        "expected chorus transition protected <= 0.96, got {max_chorus_out:.4}"
    );
    assert!(
        chorus_gain < 0.85,
        "expected fast downward attack on loud chorus, got gain={chorus_gain:.3}"
    );
}

#[test]
fn quiet_bridge_after_loud_chorus_does_not_pump_up() {
    let sr = 48_000;
    let chunk_frames = 4_800;
    let mut analyzer = LoudnessAnalyzer::new(sr, 2);

    // 先播放 5 秒高响度副歌（约 -8.5 LUFS）
    let mut chorus_gain = 1.0;
    for idx in 0..50 {
        let mut chorus = stereo_sine(sr, 1000.0, 0.38, chunk_frames, idx * chunk_frames);
        chorus_gain = analyzer.process_and_apply(&mut chorus);
    }

    // 再进入 3 秒偏轻桥段（比副歌低 12 dB，低于 -10 LU 相对门限），不应被抽吸拉高
    let mut bridge_gain = chorus_gain;
    for idx in 50..80 {
        let mut bridge = stereo_sine(sr, 1000.0, 0.095, chunk_frames, idx * chunk_frames);
        bridge_gain = analyzer.process_and_apply(&mut bridge);
    }

    assert!(
        bridge_gain <= chorus_gain * 1.15,
        "expected EBU R128 relative gate to prevent pumping on quiet bridge: chorus={chorus_gain:.3}, bridge={bridge_gain:.3}"
    );
}

#[test]
fn drops_gain_before_loud_transient_clips() {
    let sr = 48_000;
    let mut analyzer = LoudnessAnalyzer::new(sr, 2);

    for idx in 0..20 {
        let quiet = stereo_sine(sr, 1000.0, 0.06, 4_800, idx * 4_800);
        analyzer.process(&quiet);
    }

    let loud = stereo_sine(sr, 1000.0, 0.8, 960, 0);
    let gain = analyzer.process(&loud);

    assert!(gain * 0.8 <= 0.951);
}

#[test]
fn transient_spike_does_not_permanently_collapse_gain() {
    let sr = 48_000;
    let mut analyzer = LoudnessAnalyzer::new(sr, 2);
    analyzer.set_atmos_mode(true);
    analyzer.set_initial_gain(2.2);

    let chunk_frames = 4_800;
    for idx in 0..50 {
        let quiet = stereo_sine(sr, 1000.0, 0.045, chunk_frames, idx * chunk_frames);
        analyzer.process(&quiet);
    }
    let before = analyzer.process(&stereo_sine(sr, 1000.0, 0.045, chunk_frames, 50 * chunk_frames));
    assert!(before > 3.5, "expected converged gain > 3.5, got {before}");

    // 10ms 瞬态高电平应受峰值限制，但不应永久压垮后续稳态增益
    let spike = stereo_sine(sr, 1000.0, 0.9, 480, 0);
    let spike_gain = analyzer.process(&spike);
    assert!(spike_gain * 0.9 <= 0.951);

    let after = analyzer.process(&stereo_sine(sr, 1000.0, 0.045, chunk_frames, 51 * chunk_frames));
    assert!(
        after > 3.0,
        "expected gain to stay high after transient spike, got {after}"
    );
}

#[test]
fn atmos_level_converges_near_target_lufs_with_soft_limit() {
    let sr = 48_000;
    let mut analyzer = LoudnessAnalyzer::new(sr, 2);
    analyzer.set_atmos_mode(true);
    analyzer.set_initial_gain(2.2);

    let chunk_frames = 4_800;
    let mut gain = 1.0;
    let mut max_out = 0.0_f32;
    let mut tail = Vec::new();
    for idx in 0..80 {
        // 模拟约 -27 LUFS 的高动态 Dolby Atmos 音轨，验证增益可突破普通立体声 3.0 上限
        let mut chunk = stereo_sine(sr, 1000.0, 0.032, chunk_frames, idx * chunk_frames);
        for frame in (0..chunk_frames).step_by(800) {
            chunk[frame * 2] = 0.35;
            chunk[frame * 2 + 1] = 0.35;
        }
        gain = analyzer.process_atmos_and_apply(&mut chunk);
        for &s in &chunk {
            max_out = max_out.max(s.abs());
        }
        if idx >= 60 {
            tail.extend_from_slice(&chunk);
        }
    }

    let out_lufs = measure_k_weighted_lufs(sr, &tail);
    assert!(gain > 3.5, "expected Atmos gain > 3.5, got {gain:.3}");
    assert!(max_out <= 0.9601, "expected soft limit <= 0.96, got {max_out:.4}");
    assert!(
        (out_lufs - TARGET_LUFS).abs() <= 1.5,
        "expected Atmos output near -14 LUFS, got {out_lufs:.2}"
    );
}

#[test]
fn stereo_process_caps_gain_at_three_and_avoids_clipping() {
    let sr = 48_000;
    let mut analyzer = LoudnessAnalyzer::new(sr, 2);
    let chunk_frames = 4_800;
    for idx in 0..60 {
        let quiet = stereo_sine(sr, 1000.0, 0.025, chunk_frames, idx * chunk_frames);
        analyzer.process(&quiet);
    }
    let steady_gain = analyzer.process(&stereo_sine(sr, 1000.0, 0.025, chunk_frames, 60 * chunk_frames));
    assert!(
        steady_gain <= MAX_GAIN + f32::EPSILON,
        "expected normal stereo gain capped at 3.0, got {steady_gain}"
    );

    let peak_chunk = stereo_sine(sr, 1000.0, 0.6, 480, 0);
    let safe_gain = analyzer.process(&peak_chunk);
    assert!(safe_gain * 0.6 <= 0.951);
}
