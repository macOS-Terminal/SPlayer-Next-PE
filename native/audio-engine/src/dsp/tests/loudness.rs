use super::*;

#[test]
fn drops_gain_before_loud_transient_clips() {
    let mut analyzer = LoudnessAnalyzer::new(48000, 2);

    let initial_quiet = vec![0.04; 4800 * 2];
    for _ in 0..3 {
        analyzer.process(&initial_quiet);
    }
    let normal_quiet = vec![0.04; 19200 * 2];
    analyzer.process(&normal_quiet);

    let loud = vec![0.8; 960 * 2];
    let gain = analyzer.process(&loud);

    assert!(gain * 0.8 <= 0.95);
}

#[test]
fn transient_spike_does_not_permanently_collapse_gain() {
    let mut analyzer = LoudnessAnalyzer::new(48000, 2);
    analyzer.set_atmos_mode(true);
    analyzer.set_initial_gain(2.2);

    let quiet = vec![0.04; 19200 * 2];
    for _ in 0..8 {
        analyzer.process(&quiet);
    }
    let before = analyzer.process(&quiet);
    assert!(before > 3.5, "expected converged gain > 3.5, got {before}");

    // 单块瞬态高电平应受峰值限制，但不应永久压垮后续低电平窗口增益
    let spike = vec![0.9; 480 * 2];
    let spike_gain = analyzer.process(&spike);
    assert!(spike_gain * 0.9 <= 0.95);

    let after = analyzer.process(&quiet);
    assert!(
        after > 3.0,
        "expected gain to stay high after transient spike, got {after}"
    );
}

#[test]
fn atmos_level_converges_near_target_rms_with_soft_limit() {
    let mut analyzer = LoudnessAnalyzer::new(48000, 2);
    analyzer.set_atmos_mode(true);
    analyzer.set_initial_gain(2.2);

    // 模拟低平均响度伴随少数瞬态峰值的 Dolby Atmos 音频块
    let mut chunk = vec![0.036_f32; 19200 * 2];
    for i in (0..chunk.len()).step_by(400) {
        chunk[i] = 0.45;
    }

    let mut gain = 1.0;
    let mut max_out = 0.0_f32;
    let mut last_out = Vec::new();
    for _ in 0..30 {
        last_out = chunk.clone();
        gain = analyzer.process_atmos_and_apply(&mut last_out);
        for &s in &last_out {
            max_out = max_out.max(s.abs());
        }
    }

    let sum_sq: f32 = last_out.iter().map(|s| s * s).sum();
    let out_rms = (sum_sq / last_out.len() as f32).sqrt();
    assert!(gain > 3.5, "expected Atmos RMS gain > 3.5, got {gain}");
    assert!(max_out <= 0.9601, "expected soft limit <= 0.96, got {max_out}");
    assert!(
        out_rms >= 0.16 && out_rms <= 0.25,
        "expected output RMS near 0.2, got {out_rms}"
    );
}

#[test]
fn stereo_process_caps_gain_at_three_and_avoids_clipping() {
    let mut analyzer = LoudnessAnalyzer::new(48000, 2);
    let quiet = vec![0.02; 19200 * 2];
    for _ in 0..30 {
        analyzer.process(&quiet);
    }
    let steady_gain = analyzer.process(&quiet);
    assert!(
        steady_gain <= 3.0 + f32::EPSILON,
        "expected normal stereo gain capped at 3.0, got {steady_gain}"
    );

    let peak_chunk = vec![0.6; 480 * 2];
    let safe_gain = analyzer.process(&peak_chunk);
    assert!(safe_gain * 0.6 <= 0.951);
}
