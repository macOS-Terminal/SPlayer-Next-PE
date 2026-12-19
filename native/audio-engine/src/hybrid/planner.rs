//! Transition planner (Rust port of planner.py).
use super::types::{TrackFeatures, TransitionPlan};
use std::time::Instant;

pub const LOOKAHEAD_S: f64 = 30.0;
pub const TARGET_OVERLAP_POP: f64 = 12.0;
pub const TARGET_OVERLAP_ELECTRONIC: f64 = 16.0;
pub const MIN_OVERLAP: f64 = 8.0;
pub const MAX_OVERLAP: f64 = 16.0;
pub const MAX_STRETCH: f64 = 0.08;
pub const MAX_INTRO_SKIP_BARS: i32 = 2;
pub const BEATS_PER_BAR: f64 = 4.0;
pub const LOOP_WEIGHT: f64 = 0.90;
pub const CROSSFADE_FALLBACK: f64 =3.0;

pub fn camelot_distance(a: &str, b: &str) -> i32 {
    if a.len() < 2 || b.len() < 2 {
        return 4;
    }
    let (na, la) = (a[..a.len() - 1].parse::<i32>(), a.as_bytes()[a.len() - 1].to_ascii_uppercase());
    let (nb, lb) = (b[..b.len() - 1].parse::<i32>(), b.as_bytes()[b.len() - 1].to_ascii_uppercase());
    let (na, nb) = match (na, nb) {
        (Ok(x), Ok(y)) => (x, y),
        _ => return 4,
    };
    let dn = ((na - nb).rem_euclid(12)).min((nb - na).rem_euclid(12));
    if la == lb {
        return dn;
    }
    if dn == 0 {
        return 0;
    }
    dn + 1
}

fn harmonic_score(a: &TrackFeatures, b: &TrackFeatures) -> f64 {
    match camelot_distance(&a.camelot, &b.camelot) {
        0 => 1.0,
        1 => 0.82,
        2 => 0.55,
        3 => 0.30,
        _ => 0.10,
    }
}

fn energy_at(feat: &TrackFeatures, t0: f64, t1: f64) -> f64 {
    if feat.energy_curve.is_empty() {
        return 0.5;
    }
    let res = 0.5;
    let i0 = ((t0 / res) as isize).max(0) as usize;
    let i1 = feat.energy_curve.len().min((t1 / res) as isize as usize).max(i0 + 1);
    if i0 >= feat.energy_curve.len() || i1 <= i0 {
        return 0.5;
    }
    let vals = &feat.energy_curve[i0..i1];
    vals.iter().sum::<f64>() / vals.len().max(1) as f64
}

fn is_electronic(feat: &TrackFeatures) -> bool {
    if ["electronic", "house", "techno", "dnb", "trance"].contains(&feat.genre.as_str()) {
        return true;
    }
    feat.bpm >= 118.0 && feat.bpm <= 185.0 && feat.vocal_ratio < 0.15 && feat.bpm_confidence > 0.7
}

fn suppressed(feat: &TrackFeatures) -> bool {
    ["classical", "spoken"].contains(&feat.genre.as_str())
}

pub fn transition_allowed(a: &TrackFeatures, b: &TrackFeatures, album_continuous: bool) -> (bool, &'static str) {
    if suppressed(a) || suppressed(b) {
        return (false, "genre_suppressed");
    }
    if album_continuous || (a.is_album_continuous && b.is_album_continuous) {
        return (false, "album_continuous");
    }
    (true, "ok")
}

fn tempo_fit(a: &TrackFeatures, b: &TrackFeatures, max_stretch: f64) -> (Option<f64>, f64, f64) {
    let ratio = b.bpm / a.bpm.max(1e-6);
    if !(1.0 - max_stretch..=1.0 + max_stretch).contains(&ratio) {
        return (None, 0.0, ratio);
    }
    let mut target = (a.bpm * b.bpm).sqrt();
    let r_a = target / a.bpm;
    let r_b = target / b.bpm;
    if (r_a - 1.0).abs() > max_stretch || (r_b - 1.0).abs() > max_stretch {
        target = (a.bpm * (1.0 + max_stretch)).min(b.bpm * (1.0 + max_stretch));
    }
    (Some(target), 0.0, ratio)
}

fn overlap_bars(target_bpm: f64, want_s: f64) -> i32 {
    let bar_s = BEATS_PER_BAR * 60.0 / target_bpm;
    let bars = super::dsp::round_even(want_s / bar_s) as i32;
    bars.clamp(2, 32)
}

#[derive(Clone, Debug)]
pub struct TransitionPlanner {
    pub mode: String,
    pub max_stretch: f64,
    pub overlap_scale: f64,
    pub fx_sensitivity: f64,
    pub min_score: f64,
}

impl TransitionPlanner {
    pub fn new(mode: &str, max_stretch: f64, overlap_scale: f64, fx_sensitivity: f64) -> Self {
        Self {
            mode: mode.to_string(),
            max_stretch,
            overlap_scale,
            fx_sensitivity,
            min_score: 0.0,
        }
    }

    pub fn plan(&self, a: &TrackFeatures, b: &TrackFeatures, album_continuous: bool) -> TransitionPlan {
        let t_start = Instant::now();
        let (ok, why) = transition_allowed(a, b, album_continuous);
        if !ok {
            let mut p = TransitionPlan::base("none");
            p.reason = why.to_string();
            p.replan_latency_ms = t_start.elapsed().as_secs_f64() * 1e3;
            return p;
        }
        let mut best: Option<TransitionPlan> = None;

        // 1. Beat-matched blend
        let (target_opt, _, _ratio) = tempo_fit(a, b, self.max_stretch);
        if let Some(target) = target_opt {
            let mut want = if is_electronic(a) && is_electronic(b) {
                TARGET_OVERLAP_ELECTRONIC
            } else {
                TARGET_OVERLAP_POP
            };
            want *= self.overlap_scale;
            let bars = overlap_bars(target, want);
            let mut overlap = bars as f64 * BEATS_PER_BAR * 60.0 / target;
            overlap = overlap.clamp(MIN_OVERLAP, MAX_OVERLAP);
            let cues_out: Vec<f64> = if !a.cue_candidates.is_empty() {
                a.cue_candidates.clone()
            } else {
                self.fallback_cues(a)
            };
            let cues_in = self.cue_ins(b);
            for co0 in cues_out {
                for (ci, skip_bars) in &cues_in {
                    let mut co = co0;
                    let end_a = a.duration - a.silence_trim[1].max(0.0);
                    if co + overlap > end_a + 0.25 {
                        let excess = co + overlap - end_a;
                        let nbars = (excess / a.bar_period().max(1e-6)).ceil();
                        co = (co - nbars * a.bar_period()).max(0.0);
                    }
                    let (sc, parts) = self.score(a, b, co, *ci, overlap, target, *skip_bars);
                    if best.as_ref().map(|p| sc > p.score).unwrap_or(true) {
                        let mut p = TransitionPlan::base("beat_blend");
                        p.cue_out = co;
                        p.cue_in = *ci;
                        p.overlap = overlap;
                        p.stretch_out = target / a.bpm;
                        p.stretch_in = target / b.bpm;
                        p.bass_swap_center = 0.55;
                        p.score = sc;
                        p.reason = format!("beat_blend bars={bars} target_bpm={target:.2} score={sc:.3}");
                        p.meta = serde_json::json!({
                            "parts": parts,
                            "bars": bars,
                            "target_bpm": target,
                        });
                        best = Some(p);
                    }
                }
            }
        }

        // 2. Loop bridge
        if let Some(loop_plan) = self.maybe_loop_bridge(a, b) {
            if best.as_ref().map(|p| loop_plan.score > p.score + 0.02).unwrap_or(true) {
                best = Some(loop_plan);
            }
        }

        // 3. Reverb/delay bridge
        if best.as_ref().map(|p| p.score < 0.35).unwrap_or(true) {
            let bridge = self.reverb_bridge(a, b);
            if best.as_ref().map(|p| bridge.score > p.score).unwrap_or(true) {
                best = Some(bridge);
            }
        }

        // 4. Emergency crossfade
        let mut best = match best {
            Some(p) => p,
            None => self.crossfade_plan(a, b, CROSSFADE_FALLBACK),
        };

        best.vocal_safe = self.vocal_safe(&best, a, b);
        if !best.vocal_safe && (best.fx_loop || best.fx_reverb > 0.0) {
            best.fx_loop = false;
            best.fx_reverb = 0.0;
            best.fx_delay = 0.0;
            best.reason.push_str("|fx_stripped_vocal");
        }
        best.replan_latency_ms = t_start.elapsed().as_secs_f64() * 1e3;
        best
    }

    pub fn replan(
        &self,
        a: &TrackFeatures,
        b: &TrackFeatures,
        position: f64,
        album_continuous: bool,
    ) -> TransitionPlan {
        let t0 = Instant::now();
        let remaining = ((a.duration - a.silence_trim[1]) - position).max(0.0);
        let (ok, why) = transition_allowed(a, b, album_continuous);
        if !ok {
            let mut p = TransitionPlan::base("none");
            p.reason = why.to_string();
            p.replan_latency_ms = t0.elapsed().as_secs_f64() * 1e3;
            return p;
        }
        if remaining <= 0.05 {
            let mut p = TransitionPlan::base("crossfade");
            p.cue_out = position;
            p.overlap = 0.05;
            p.score = 0.1;
            p.reason = "immediate_cut".to_string();
            p.degraded = true;
            p.replan_latency_ms = t0.elapsed().as_secs_f64() * 1e3;
            return p;
        }
        let late = position > 0.5 * a.duration || remaining < 60.0;
        let (target_opt, _, _) = tempo_fit(a, b, self.max_stretch);
        let beat_a = a.beat_period();
        let k = ((position - a.downbeat_phase) / beat_a - 1e-9).ceil();
        let mut cue = a.downbeat_phase + k * beat_a;
        while cue > position + 2.5 * beat_a {
            cue -= beat_a;
        }
        cue = cue.clamp(0.0, (a.duration - 0.05).max(0.0));
        if let Some(target) = target_opt {
            if remaining >= 1.5 {
                let want = (remaining * 0.6).max(2.0).min(if late { 8.0 } else { 12.0 });
                let bars = overlap_bars(target, want);
                let mut overlap = (bars as f64 * BEATS_PER_BAR * 60.0 / target).min(remaining - 0.05);
                let beats = ((overlap * target / 60.0) as i32).max(1);
                overlap = beats as f64 * 60.0 / target;
                overlap = overlap.min(remaining - 0.05);
                if cue + overlap > a.duration - a.silence_trim[1].max(0.0) {
                    cue = position.max(a.duration - a.silence_trim[1] - overlap);
                }
                overlap = overlap.clamp(0.3, (a.duration - cue).max(0.3));
                let cues_b = self.cue_ins(b);
                let cue_in = cues_b.first().map(|x| x.0).unwrap_or(0.0);
                let mut p = TransitionPlan::base(if overlap >= 2.5 { "beat_blend" } else { "crossfade" });
                p.cue_out = cue;
                p.cue_in = cue_in;
                p.overlap = overlap;
                p.stretch_out = target / a.bpm;
                p.stretch_in = target / b.bpm;
                p.score = 0.6;
                p.degraded = true;
                p.reason = format!("replan late={late} remaining={remaining:.2}");
                p.meta = serde_json::json!({"position": position, "budget_ms": 50.0});
                p.replan_latency_ms = t0.elapsed().as_secs_f64() * 1e3;
                return p;
            }
        }
        let overlap = (remaining - 0.02).min(CROSSFADE_FALLBACK).max(0.08);
        let mut p = TransitionPlan::base("crossfade");
        p.cue_out = position;
        p.cue_in = 0.0;
        p.overlap = overlap;
        p.score = 0.2;
        p.degraded = true;
        p.reason = format!("emergency_crossfade remaining={remaining:.2}");
        p.replan_latency_ms = t0.elapsed().as_secs_f64() * 1e3;
        p
    }

    fn fallback_cues(&self, a: &TrackFeatures) -> Vec<f64> {
        let bar = a.bar_period();
        let end = a.duration - a.silence_trim[1].max(0.1);
        let mut out = Vec::new();
        for k in 0..6 {
            let t = end - 0.5 - k as f64 * bar;
            if t > (end - LOOKAHEAD_S).max(0.0) {
                out.push(t);
            }
        }
        out
    }

    /// Candidate cue-in points: (time, skipped_bars).
    pub fn cue_ins(&self, b: &TrackFeatures) -> Vec<(f64, i32)> {
        let bar = b.bar_period();
        let mut first = b.downbeat_phase;
        if first > b.silence_trim[0] + 0.1 {
            first = 0.0;
        }
        let mut out = vec![(if first <= 0.25 { first } else { 0.0 }, 0)];
        for k in 1..=MAX_INTRO_SKIP_BARS {
            let t = b.downbeat_phase + k as f64 * bar;
            if t >= b.duration * 0.2 {
                break;
            }
            let e = energy_at(b, (t - bar).max(0.0), t);
            if e < 0.35 {
                out.push((t, k));
            }
        }
        out
    }

    fn score(
        &self,
        a: &TrackFeatures,
        b: &TrackFeatures,
        co: f64,
        ci: f64,
        overlap: f64,
        target: f64,
        skip_bars: i32,
    ) -> (f64, serde_json::Value) {
        let h = harmonic_score(a, b);
        let e_out = energy_at(a, co, a.duration.min(co + overlap));
        let e_in = energy_at(b, ci, b.duration.min(ci + overlap));
        let e = 1.0 - ((e_out - e_in).abs() * 1.5).min(1.0);
        let beat = a.bpm_confidence.min(b.bpm_confidence);
        let lookahead_ok = if (a.duration - co) <= LOOKAHEAD_S + 0.5 {
            1.0
        } else {
            (1.0 - (a.duration - co - LOOKAHEAD_S) / 10.0).max(0.0)
        };
        let skip_pen = 0.06 * skip_bars as f64;
        let stretch_pen = ((target / a.bpm).ln().abs() + (target / b.bpm).ln().abs()) * 0.8;
        let sc = 0.34 * h + 0.24 * e + 0.22 * beat + 0.20 * lookahead_ok - skip_pen - stretch_pen;
        let parts = serde_json::json!({
            "harmonic": h, "energy": e, "beat_conf": beat, "lookahead": lookahead_ok,
            "skip_pen": skip_pen, "stretch_pen": stretch_pen,
        });
        (sc, parts)
    }

    pub fn maybe_loop_bridge(&self, a: &TrackFeatures, b: &TrackFeatures) -> Option<TransitionPlan> {
        if self.fx_sensitivity <= 0.0 {
            return None;
        }
        if !(is_electronic(a) && is_electronic(b)) {
            return None;
        }
        if a.bpm_confidence < 0.8 || b.bpm_confidence < 0.8 {
            return None;
        }
        let (target_opt, _, _) = tempo_fit(a, b, self.max_stretch);
        let target = target_opt?;
        let bar = a.bar_period();
        let loop_start = a.duration - a.silence_trim[1] - bar;
        if loop_start < 0.6 * a.duration {
            return None;
        }
        if a.vocal_ratio_in(loop_start, loop_start + bar) > 0.08 || a.vocal_ratio > 0.1 {
            return None;
        }
        if a.vocal_ratio_in(0.0, b.duration.min(4.0 * bar)) > 0.15 {
            return None;
        }
        let overlap = bar * 2.0;
        let base = self.score(a, b, loop_start, 0.0, overlap, target, 0).0;
        let sc = base * LOOP_WEIGHT * (0.6 + 0.4 * self.fx_sensitivity);
        let mut p = TransitionPlan::base("loop_bridge");
        p.cue_out = loop_start;
        p.cue_in = 0.0;
        p.overlap = overlap;
        p.stretch_out = 1.0;
        p.stretch_in = 1.0;
        p.fx_loop = true;
        p.bass_swap_center = 0.5;
        p.score = sc;
        p.reason = format!("loop_bridge bars=1 ratchet=1,1/2,1/4 vocal_free score={sc:.3}");
        p.meta = serde_json::json!({"loop_bar": bar, "divisions": [1.0, 0.5, 0.25, 0.25]});
        Some(p)
    }

    pub fn reverb_bridge(&self, a: &TrackFeatures, b: &TrackFeatures) -> TransitionPlan {
        let d = camelot_distance(&a.camelot, &b.camelot);
        let overlap = 3.0 + self.fx_sensitivity;
        let shift = 0.15 + 0.05 * (d as f64 / 6.0);
        let wet = (0.25 + 0.05 * self.fx_sensitivity).min(0.45);
        let mut p = TransitionPlan::base("reverb_tail");
        p.cue_out = (a.duration - a.silence_trim[1] - overlap).max(0.0);
        p.cue_in = 0.0;
        p.overlap = overlap;
        p.fx_reverb = wet;
        p.fx_delay = shift;
        p.score = 0.30 + 0.02 * (6 - d) as f64;
        p.reason = format!("reverb_bridge camelot_d={d} wet={wet:.2}");
        p
    }

    fn crossfade_plan(&self, a: &TrackFeatures, b: &TrackFeatures, length: f64) -> TransitionPlan {
        let co = (a.duration - a.silence_trim[1] - length).max(0.0);
        let _ = b;
        let mut p = TransitionPlan::base("crossfade");
        p.cue_out = co;
        p.cue_in = 0.0;
        p.overlap = length.min(a.duration - co);
        p.score = 0.2;
        p.reason = "fallback_equal_power_crossfade".to_string();
        p
    }

    pub fn vocal_safe(&self, plan: &TransitionPlan, a: &TrackFeatures, b: &TrackFeatures) -> bool {
        if plan.kind == "loop_bridge" {
            if a.vocal_ratio_in(plan.cue_out, plan.cue_out + plan.overlap) > 0.08 {
                return false;
            }
            if b.vocal_ratio_in(plan.cue_in, plan.cue_in + plan.overlap) > 0.15 {
                return false;
            }
        }
        if plan.fx_reverb > 0.0 || plan.fx_delay > 0.0 {
            if a.vocal_ratio_in(plan.cue_out, plan.cue_out + plan.overlap) > 0.5 {
                return false;
            }
        }
        true
    }
}

pub fn make_planner(mode: &str) -> TransitionPlanner {
    match mode {
        "classic26" => TransitionPlanner::new("classic26", 0.08, 1.0, 0.0),
        "club27" => TransitionPlanner::new("club27", 0.06, 1.0, 1.0),
        "hires_light" => TransitionPlanner::new("hires_light", 0.04, 0.5, 0.0),
        _ => TransitionPlanner::new("hybrid", 0.08, 1.0, 0.5),
    }
}

pub const MODE_PRESETS: [&str; 4] = ["hybrid", "classic26", "club27", "hires_light"];
