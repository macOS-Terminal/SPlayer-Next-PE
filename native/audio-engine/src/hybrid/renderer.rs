//! High-level transition renderer (Rust port of renderer.py).
use super::clock::{resample_fast, switch_click_metric, ClockManager};
use super::dsp::{
    apply_delay, apply_reverb, blend_overlap, integrated_loudness, loudness_gain_db, loop_ratchet,
    true_peak_dbtp, true_peak_limiter, wsola_stretch,
};
use super::signal::Signal;
use super::types::{RenderReport, TrackFeatures, TransitionPlan};
use std::f64::consts::PI;

#[derive(Clone, Debug)]
pub struct DspRenderer {
    pub device_rate: u32,
    pub target_lufs: f64,
    pub limiter_ceiling_dbtp: f64,
    pub bit_perfect_passthrough: bool,
    pub max_bus_rate: u32,
    pub blend_headroom_db: f64,
    pub clock: ClockManager,
}

impl DspRenderer {
    pub fn new(
        device_rate: u32,
        target_lufs: f64,
        limiter_ceiling_dbtp: f64,
        bit_perfect_passthrough: bool,
        max_bus_rate: u32,
    ) -> Self {
        Self {
            device_rate,
            target_lufs,
            limiter_ceiling_dbtp,
            bit_perfect_passthrough,
            max_bus_rate,
            blend_headroom_db: 0.0,
            clock: ClockManager::new(device_rate, max_bus_rate),
        }
    }

    fn equal_power(&self, a: &Signal, b: &Signal) -> Signal {
        let n = a.frames().min(b.frames());
        let m = n.max(2);
        let ch_n = a.nch();
        let mut ch = Vec::with_capacity(ch_n);
        for c in 0..ch_n {
            let mut out = vec![0.0; n];
            for i in 0..n {
                let t = if n <= 1 { 0.0 } else { i as f64 / (m as f64 - 1.0) };
                let ga = (t * PI / 2.0).cos();
                let gb = (t * PI / 2.0).sin();
                out[i] = a.ch[c][i] * ga + b.ch[c][i] * gb;
            }
            ch.push(out);
        }
        Signal { sr: a.sr, ch }
    }

    fn trim_to_target(&self, seg: &Signal, bus: u32, target_lufs: f64, max_db: f64, edge_ms: f64) -> Signal {
        if seg.frames() < (0.4 * bus as f64) as usize {
            return seg.clone();
        }
        let l = integrated_loudness(seg);
        if !l.is_finite() || l < -70.0 {
            return seg.clone();
        }
        let trim = (target_lufs - l).clamp(-max_db, max_db);
        if trim.abs() < 0.05 {
            return seg.clone();
        }
        let n = seg.frames();
        let k = (n / 4).min((edge_ms * 1e-3 * bus as f64) as usize);
        let mut g = vec![trim; n];
        if k > 1 {
            let mut r = vec![0.0; k];
            for (i, v) in r.iter_mut().enumerate() {
                let t = i as f64 / (k as f64 - 1.0);
                *v = 0.5 - 0.5 * (PI * t).cos();
            }
            for i in 0..k {
                g[i] = trim * r[i];
            }
            for i in 0..k {
                g[n - k + i] = trim * r[k - 1 - i];
            }
        }
        let mut ch = Vec::with_capacity(seg.nch());
        for c in 0..seg.nch() {
            let mut out = vec![0.0; n];
            for i in 0..n {
                out[i] = seg.ch[c][i] * 10.0f64.powf(g[i] / 20.0);
            }
            ch.push(out);
        }
        Signal { sr: seg.sr, ch }
    }

    fn stretch_seg(&self, seg: &Signal, sr: u32, factor: f64, n_target: usize) -> Signal {
        if (factor - 1.0).abs() < 1e-4 {
            return seg.fit(n_target);
        }
        let out = wsola_stretch(seg, factor, 2048, 512, 12.0, true);
        let _ = sr;
        out.fit(n_target)
    }

    fn slice_sec(&self, x: &Signal, co_s: usize, take: usize) -> Signal {
        x.slice(co_s, co_s + take)
    }

    pub fn render_pair(
        &self,
        a: &Signal,
        fa: &TrackFeatures,
        b: &Signal,
        fb: &TrackFeatures,
        plan: &TransitionPlan,
    ) -> Result<(Signal, RenderReport), String> {
        let sr_a = a.sr;
        let sr_b = b.sr;
        let dec = self.clock.negotiate(sr_a, sr_b)?;
        let bus = dec.bus_rate;
        let a_bus = if sr_a != bus { resample_fast(a, bus) } else { a.clone() };
        let b_bus = if sr_b != bus { resample_fast(b, bus) } else { b.clone() };

        let ga_db = loudness_gain_db(fa, self.target_lufs);
        let gb_db = loudness_gain_db(fb, self.target_lufs);
        let ga = 10.0f64.powf(ga_db / 20.0);
        let gb = 10.0f64.powf(gb_db / 20.0);

        let kind = plan.kind.as_str();
        let co_s = (plan.cue_out.max(0.0) * bus as f64).round_ties_even() as usize;
        let ci_s = (plan.cue_in.max(0.0) * bus as f64).round_ties_even() as usize;
        let mut n_ov = (plan.overlap * bus as f64).round_ties_even() as usize;
        let _ = gb;
        let _ = b_bus;

        let (pre, ov, post): (Signal, Signal, Signal) = if kind == "loop_bridge" {
            let bar_s = (fa.bar_period() * bus as f64).round_ties_even() as usize;
            let loop_seg = a_bus.slice(co_s, co_s + bar_s).fit(bar_s);
            let divisions: Vec<f64> = plan
                .meta
                .get("divisions")
                .and_then(|v| v.as_array().map(|arr| arr.iter().filter_map(|x| x.as_f64()).collect::<Vec<f64>>()))
                .unwrap_or_else(|| vec![1.0, 0.5, 0.25, 0.25]);
            let ratchet = loop_ratchet(&loop_seg.scale(ga), bar_s, &divisions, 5.0);
            n_ov = ratchet.frames();
            let seg_b = b_bus.slice(ci_s, ci_s + n_ov).scale(gb).fit(n_ov);
            let ov = blend_overlap(&ratchet, &seg_b, plan, 120.0);
            let pre = a_bus.slice(0, co_s);
            let post = b_bus.slice(ci_s + n_ov, b_bus.frames());
            (pre, ov, post)
        } else if kind == "reverb_tail" {
            let take_a = (n_ov as f64 * plan.stretch_out).round_ties_even() as usize;
            let take_b = (n_ov as f64 * plan.stretch_in).round_ties_even() as usize;
            let mut sa = self.slice_sec(&a_bus, co_s, take_a).scale(ga).fit(n_ov);
            let sb = self.slice_sec(&b_bus, ci_s, take_b).scale(gb).fit(n_ov);
            if plan.fx_reverb > 0.0 {
                let decay = plan.overlap.clamp(1.0, 2.2);
                sa = apply_reverb(&sa, plan.fx_reverb, decay);
            }
            if plan.fx_delay > 0.0 {
                let delay_s = 60.0 / fa.bpm.max(60.0) * 0.75;
                sa = apply_delay(&sa, plan.fx_delay, delay_s, 0.35, 4);
            }
            let ov = blend_overlap(&sa, &sb, plan, 120.0);
            let pre = a_bus.slice(0, co_s);
            let post = b_bus.slice(ci_s + take_b, b_bus.frames());
            (pre, ov, post)
        } else if kind == "beat_blend" || kind == "crossfade" {
            let take_a = (n_ov as f64 * plan.stretch_out).round_ties_even() as usize;
            let take_b = (n_ov as f64 * plan.stretch_in).round_ties_even() as usize;
            let sa = self.slice_sec(&a_bus, co_s, take_a).fit(take_a).scale(ga);
            let sb = self.slice_sec(&b_bus, ci_s, take_b).fit(take_b).scale(gb);
            let side_target = self.target_lufs - self.blend_headroom_db;
            let sa_s = self.trim_to_target(
                &self.stretch_seg(&sa, bus, plan.stretch_out, n_ov),
                bus,
                side_target,
                9.0,
                250.0,
            );
            let sb_s = self.trim_to_target(
                &self.stretch_seg(&sb, bus, plan.stretch_in, n_ov),
                bus,
                side_target,
                9.0,
                250.0,
            );
            let ov = if kind == "beat_blend" {
                let o = blend_overlap(&sa_s, &sb_s, plan, 120.0);
                self.trim_to_target(&o, bus, self.target_lufs, 3.0, 250.0)
            } else {
                self.equal_power(&sa_s, &sb_s)
            };
            let pre = a_bus.slice(0, co_s);
            let post = b_bus.slice(ci_s + take_b, b_bus.frames());
            (pre, ov, post)
        } else if kind == "none" {
            let audio = Signal::concat(&[a_bus.clone(), b_bus.clone()], bus, a_bus.nch());
            let peak = true_peak_dbtp(&audio);
            let rep = RenderReport {
                kind: kind.to_string(),
                bus_rate: bus,
                bit_perfect: dec.bit_perfect,
                resample_a: dec.resample_a,
                resample_b: dec.resample_b,
                gain_a_db: 0.0,
                gain_b_db: 0.0,
                overlap_seconds: 0.0,
                peak_dbtp_before: peak,
                peak_dbtp_after: peak,
                lufs_overlap: -120.0,
                samples: audio.frames(),
                click_metric_db: -120.0,
                source_rates: format!("{sr_a}->{sr_b} bus={bus}"),
            };
            return Ok((audio, rep));
        } else {
            return Err(format!("unknown transition kind {kind}"));
        };

        let mut audio = Signal::concat(&[pre, ov, post], bus, a_bus.nch());
        let pad = (0.1 * bus as f64) as usize;
        let l0 = co_s.saturating_sub(pad);
        let l1 = (co_s + n_ov + pad).min(audio.frames());
        let before = true_peak_dbtp(&audio);
        if !(dec.bit_perfect && self.bit_perfect_passthrough) {
            if l1 > l0 {
                let seg = audio.slice(l0, l1);
                let lim = true_peak_limiter(&seg, self.limiter_ceiling_dbtp);
                for c in 0..audio.nch() {
                    audio.ch[c][l0..l1].copy_from_slice(&lim.ch[c][..l1 - l0]);
                }
            }
        } else {
            let o0 = co_s;
            let o1 = (co_s + n_ov).min(audio.frames());
            let s0 = o0.saturating_sub(16);
            let s1 = (o1 + 16).min(audio.frames());
            if s1 > s0 {
                let seg = audio.slice(s0, s1);
                let lim = true_peak_limiter(&seg, self.limiter_ceiling_dbtp);
                for c in 0..audio.nch() {
                    audio.ch[c][s0..s1].copy_from_slice(&lim.ch[c][..s1 - s0]);
                }
            }
        }
        let after = true_peak_dbtp(&audio);
        let ov_region = audio.slice(co_s, (co_s + n_ov).min(audio.frames()));
        let lufs = if ov_region.frames() > (0.4 * bus as f64) as usize {
            integrated_loudness(&ov_region)
        } else {
            -120.0
        };
        let click = if n_ov > 16 && co_s > 0 {
            switch_click_metric(&audio, bus, co_s + n_ov / 2, 5.0)
        } else {
            0.0
        };
        let report = RenderReport {
            kind: kind.to_string(),
            bus_rate: bus,
            bit_perfect: dec.bit_perfect,
            resample_a: dec.resample_a,
            resample_b: dec.resample_b,
            gain_a_db: ga_db,
            gain_b_db: gb_db,
            overlap_seconds: n_ov as f64 / bus as f64,
            peak_dbtp_before: before,
            peak_dbtp_after: after,
            lufs_overlap: lufs,
            samples: audio.frames(),
            click_metric_db: click,
            source_rates: format!("{sr_a}->{sr_b} bus={bus}"),
        };
        Ok((audio, report))
    }

    /// 入场端平滑增益过渡：从实时流的 1.0 增益平滑过渡到目标响度增益，消除接缝电平跳变
    fn ramp_entry_gain(seg: &Signal, target_gain: f64, edge_frames: usize) -> Signal {
        let n = seg.frames();
        let edge = edge_frames.min(n);
        let mut ch = Vec::with_capacity(seg.nch());
        for c in 0..seg.nch() {
            let mut out = vec![0.0_f64; n];
            for i in 0..n {
                let g = if edge > 1 && i < edge {
                    let t = i as f64 / (edge as f64 - 1.0);
                    let w = 0.5 - 0.5 * (PI * t).cos();
                    1.0 + (target_gain - 1.0) * w
                } else {
                    target_gain
                };
                out[i] = seg.ch[c][i] * g;
            }
            ch.push(out);
        }
        Signal { sr: seg.sr, ch }
    }

    /// 退场端平滑增益过渡：从目标响度增益平滑回归到实时流的 1.0 增益，保证交还下一曲时无电平突跳
    fn ramp_exit_gain(seg: &Signal, start_gain: f64, edge_frames: usize) -> Signal {
        let n = seg.frames();
        let edge = edge_frames.min(n);
        let ramp_start = n.saturating_sub(edge);
        let mut ch = Vec::with_capacity(seg.nch());
        for c in 0..seg.nch() {
            let mut out = vec![0.0_f64; n];
            for i in 0..n {
                let g = if edge > 1 && i >= ramp_start {
                    let t = (i - ramp_start) as f64 / (edge as f64 - 1.0);
                    let w = 0.5 - 0.5 * (PI * t).cos();
                    start_gain + (1.0 - start_gain) * w
                } else {
                    start_gain
                };
                out[i] = seg.ch[c][i] * g;
            }
            ch.push(out);
        }
        Signal { sr: seg.sr, ch }
    }

    /// 仅预渲染相邻两曲的 Hybrid 过渡桥段 PCM，供实时音频回调零分配播放并无缝交还下一曲
    pub fn render_bridge(
        &self,
        a: &Signal,
        fa: &TrackFeatures,
        b: &Signal,
        fb: &TrackFeatures,
        plan: &TransitionPlan,
        match_loudness: bool,
    ) -> Result<Option<RenderedBridge>, String> {
        let kind = plan.kind.as_str();
        if kind == "none" {
            return Ok(None);
        }
        if a.nch() == 0 || b.nch() == 0 || a.frames() == 0 || b.frames() == 0 {
            return Ok(None);
        }
        let bus = a.sr.max(8_000);
        let b_bus = if b.sr != bus { resample_fast(b, bus) } else { b.clone() };
        let (ga, gb) = if match_loudness {
            let ga_db = loudness_gain_db(fa, self.target_lufs).clamp(-9.0, 6.0);
            let gb_db = loudness_gain_db(fb, self.target_lufs).clamp(-9.0, 6.0);
            (10.0_f64.powf(ga_db / 20.0), 10.0_f64.powf(gb_db / 20.0))
        } else {
            (1.0, 1.0)
        };

        let co_s = ((plan.cue_out.max(0.0) * bus as f64).round_ties_even() as usize)
            .min(a.frames().saturating_sub(1));
        let ci_s = ((plan.cue_in.max(0.0) * bus as f64).round_ties_even() as usize)
            .min(b_bus.frames().saturating_sub(1));
        let min_ov = ((0.3 * bus as f64).round() as usize).max(64);
        let max_ov = ((18.0 * bus as f64).round() as usize).max(min_ov);
        let mut n_ov =
            ((plan.overlap.max(0.3) * bus as f64).round_ties_even() as usize).clamp(min_ov, max_ov);
        let edge_n = ((0.25 * bus as f64).round() as usize).min(n_ov / 4);

        let (ov, take_b): (Signal, usize) = match kind {
            "loop_bridge" => {
                let avail_a = a.frames().saturating_sub(co_s);
                if avail_a < min_ov {
                    return Ok(None);
                }
                let bar_s = ((fa.bar_period() * bus as f64).round_ties_even() as usize)
                    .max(64)
                    .min(avail_a);
                let loop_seg = a.slice(co_s, co_s + bar_s).fit(bar_s);
                let divisions: Vec<f64> = plan
                    .meta
                    .get("divisions")
                    .and_then(|v| {
                        v.as_array()
                            .map(|arr| arr.iter().filter_map(|x| x.as_f64()).collect::<Vec<f64>>())
                    })
                    .filter(|v| !v.is_empty())
                    .unwrap_or_else(|| vec![1.0, 0.5, 0.25, 0.25]);
                let ramped_a = Self::ramp_entry_gain(&loop_seg, ga, edge_n.min(bar_s / 2));
                let ratchet = loop_ratchet(&ramped_a, bar_s, &divisions, 5.0);
                n_ov = ratchet.frames().clamp(min_ov, max_ov);
                let avail_b = b_bus.frames().saturating_sub(ci_s);
                let take_b = n_ov.min(avail_b);
                if take_b < min_ov {
                    return Ok(None);
                }
                let seg_b = Self::ramp_exit_gain(
                    &b_bus.slice(ci_s, ci_s + take_b).fit(n_ov),
                    gb,
                    edge_n.min(n_ov / 4),
                );
                let mixed = blend_overlap(&ratchet.fit(n_ov), &seg_b, plan, 120.0);
                (mixed, take_b)
            }
            "reverb_tail" => {
                let stretch_out = plan.stretch_out.clamp(0.92, 1.08);
                let stretch_in = plan.stretch_in.clamp(0.92, 1.08);
                let take_a = ((n_ov as f64 * stretch_out).round_ties_even() as usize).max(1);
                let avail_b = b_bus.frames().saturating_sub(ci_s);
                let take_b = ((n_ov as f64 * stretch_in).round_ties_even() as usize).min(avail_b);
                if take_b < min_ov {
                    return Ok(None);
                }
                let mut sa = Self::ramp_entry_gain(
                    &self.slice_sec(a, co_s, take_a).fit(n_ov),
                    ga,
                    edge_n,
                );
                let sb = Self::ramp_exit_gain(
                    &self.slice_sec(&b_bus, ci_s, take_b).fit(n_ov),
                    gb,
                    edge_n,
                );
                if plan.fx_reverb > 0.0 {
                    let decay = plan.overlap.clamp(1.0, 2.2);
                    sa = apply_reverb(&sa, plan.fx_reverb, decay);
                }
                if plan.fx_delay > 0.0 {
                    let delay_s = 60.0 / fa.bpm.max(60.0) * 0.75;
                    sa = apply_delay(&sa, plan.fx_delay, delay_s, 0.35, 4);
                }
                let mixed = blend_overlap(&sa, &sb, plan, 120.0);
                (mixed, take_b)
            }
            "beat_blend" | "crossfade" | "silence_trim" => {
                let stretch_out = plan.stretch_out.clamp(0.92, 1.08);
                let stretch_in = plan.stretch_in.clamp(0.92, 1.08);
                let take_a = ((n_ov as f64 * stretch_out).round_ties_even() as usize).max(1);
                let avail_b = b_bus.frames().saturating_sub(ci_s);
                let take_b = ((n_ov as f64 * stretch_in).round_ties_even() as usize).min(avail_b);
                if take_b < min_ov {
                    return Ok(None);
                }
                let sa = Self::ramp_entry_gain(
                    &self.slice_sec(a, co_s, take_a).fit(take_a),
                    ga,
                    edge_n.min(take_a / 4),
                );
                let sb = Self::ramp_exit_gain(
                    &self.slice_sec(&b_bus, ci_s, take_b).fit(take_b),
                    gb,
                    edge_n.min(take_b / 4),
                );
                let sa_s = self.stretch_seg(&sa, bus, stretch_out, n_ov);
                let sb_s = self.stretch_seg(&sb, bus, stretch_in, n_ov);
                let mixed = if kind == "beat_blend" {
                    blend_overlap(&sa_s, &sb_s, plan, 120.0)
                } else {
                    self.equal_power(&sa_s, &sb_s)
                };
                (mixed, take_b)
            }
            _ => return Ok(None),
        };

        let frames = ov.frames();
        if frames < min_ov {
            return Ok(None);
        }
        let limited = true_peak_limiter(&ov, self.limiter_ceiling_dbtp);
        let splice_frames = ((bus as usize) / 125).clamp(16, (frames / 4).max(16));
        let next_resume_frames = (ci_s + take_b).saturating_sub(splice_frames);
        Ok(Some(RenderedBridge {
            pcm: limited.to_interleaved_f32(),
            frames,
            cue_out_offset: co_s as f64 / bus as f64,
            next_resume_offset: next_resume_frames as f64 / bus as f64,
            overlap_seconds: frames as f64 / bus as f64,
        }))
    }
}

/// 实时播放使用的 Hybrid 预渲染过渡桥段
#[derive(Clone, Debug)]
pub struct RenderedBridge {
    pub pcm: Vec<f32>,
    pub frames: usize,
    pub cue_out_offset: f64,
    pub next_resume_offset: f64,
    pub overlap_seconds: f64,
}
