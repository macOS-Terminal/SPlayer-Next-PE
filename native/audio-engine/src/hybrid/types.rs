//! Core data types shared by analyzer, planner, clock and renderer.
//!
//! JSON field names mirror the Python implementation so feature payloads and
//! reports are interchangeable between both engines.

#[derive(Clone, Debug, PartialEq)]
pub struct AudioFormat {
    pub sample_rate: u32,
    pub channels: u16,
    pub bit_depth: u16,
    pub is_float: bool,
}

impl AudioFormat {
    pub fn new(sample_rate: u32, channels: u16, bit_depth: u16, is_float: bool) -> Self {
        Self { sample_rate, channels, bit_depth, is_float }
    }
}

pub const TRANSITION_KINDS: [&str; 6] = [
    "none", "silence_trim", "crossfade", "beat_blend", "loop_bridge", "reverb_tail",
];

#[derive(Clone, Debug, Default)]
pub struct TransitionPlan {
    pub kind: String,
    pub cue_out: f64,
    pub cue_in: f64,
    pub overlap: f64,
    pub stretch_out: f64,
    pub stretch_in: f64,
    pub bass_swap_center: f64,
    pub fx_loop: bool,
    pub fx_reverb: f64,
    pub fx_delay: f64,
    pub vocal_safe: bool,
    pub score: f64,
    pub reason: String,
    pub degraded: bool,
    pub replan_latency_ms: f64,
    pub meta: serde_json::Value,
}

impl TransitionPlan {
    pub fn base(kind: &str) -> Self {
        Self {
            kind: kind.to_string(),
            cue_out: 0.0,
            cue_in: 0.0,
            overlap: 0.0,
            stretch_out: 1.0,
            stretch_in: 1.0,
            bass_swap_center: 0.5,
            fx_loop: false,
            fx_reverb: 0.0,
            fx_delay: 0.0,
            vocal_safe: true,
            score: 0.0,
            reason: String::new(),
            degraded: false,
            replan_latency_ms: 0.0,
            meta: serde_json::Value::Null,
        }
    }
}

#[derive(Clone, Debug)]
pub struct TrackFeatures {
    pub track_id: String,
    pub duration: f64,
    pub audio_format: AudioFormat,
    pub bpm: f64,
    pub bpm_confidence: f64,
    pub beat_phase: f64,
    pub downbeat_phase: f64,
    pub beats_per_bar: u32,
    pub camelot: String,
    pub lufs_integrated: f64,
    pub true_peak_dbtp: f64,
    pub energy_curve: Vec<f64>,
    pub vocal_segments: Vec<[f64; 2]>,
    pub vocal_ratio: f64,
    pub silence_trim: [f64; 2],
    pub cue_candidates: Vec<f64>,
    pub genre: String,
    pub is_album_continuous: bool,
    pub beat_positions: Vec<f64>,
}

impl TrackFeatures {
    pub fn beat_period(&self) -> f64 {
        60.0 / self.bpm.max(1e-6)
    }

    pub fn bar_period(&self) -> f64 {
        self.beat_period() * self.beats_per_bar as f64
    }

    pub fn vocal_ratio_in(&self, t0: f64, t1: f64) -> f64 {
        if t1 <= t0 {
            return 0.0;
        }
        let mut covered = 0.0;
        for seg in &self.vocal_segments {
            covered += (seg[1].min(t1) - seg[0].max(t0)).max(0.0);
        }
        (covered / (t1 - t0)).min(1.0)
    }
}

#[derive(Clone, Debug)]
pub struct LoudnessResult {
    pub integrated_lufs: f64,
    pub true_peak_dbtp: f64,
    pub short_term_max_lufs: f64,
}

#[derive(Clone, Debug)]
pub struct ClockDecision {
    pub bus_rate: u32,
    pub rate_a: u32,
    pub rate_b: u32,
    pub resample_a: bool,
    pub resample_b: bool,
    pub bit_perfect: bool,
    pub family: String,
    pub fade_ms: f64,
    pub internal_format: String,
    pub reason: String,
}

#[derive(Clone, Debug)]
pub struct RenderReport {
    pub kind: String,
    pub bus_rate: u32,
    pub bit_perfect: bool,
    pub resample_a: bool,
    pub resample_b: bool,
    pub gain_a_db: f64,
    pub gain_b_db: f64,
    pub overlap_seconds: f64,
    pub peak_dbtp_before: f64,
    pub peak_dbtp_after: f64,
    pub lufs_overlap: f64,
    pub samples: usize,
    pub click_metric_db: f64,
    pub source_rates: String,
}

#[derive(Clone, Debug)]
pub struct TempoResult {
    pub bpm: f64,
    pub confidence: f64,
    pub beat_phase: f64,
    pub downbeat_phase: f64,
    pub beat_positions: Vec<f64>,
}
