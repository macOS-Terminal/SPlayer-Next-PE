//! Hi-Res clock negotiation, sample-rate conversion entry points and
//! zero-click clock switching.
use super::dsp::{percentile, resample_hifi_signal, resample_signal, round_even};
use super::signal::Signal;
use super::types::ClockDecision;
use std::f64::consts::PI;

pub const SUPPORTED_RATES: [u32; 6] = [44100, 48000, 88200, 96000, 176400, 192000];
pub const SWITCH_FADE_MS: f64 = 5.0;
pub const MAX_BUS_RATE: u32 = 192000;

pub fn is_supported_rate(r: u32) -> bool {
    SUPPORTED_RATES.contains(&r)
}

#[derive(Clone, Debug)]
pub struct ClockManager {
    pub device_rate: u32,
    pub max_bus_rate: u32,
    pub supported: Vec<u32>,
}

impl ClockManager {
    pub fn new(device_rate: u32, max_bus_rate: u32) -> Self {
        let device_rate = if is_supported_rate(device_rate) {
            device_rate
        } else {
            *SUPPORTED_RATES
                .iter()
                .min_by(|a, b| {
                    ((**a as i64 - device_rate as i64).abs())
                        .cmp(&(**b as i64 - device_rate as i64).abs())
                })
                .unwrap_or(&48000)
        };
        let max_bus_rate = max_bus_rate.min(MAX_BUS_RATE);
        let supported: Vec<u32> = SUPPORTED_RATES.iter().copied().filter(|&r| r <= max_bus_rate).collect();
        Self { device_rate, max_bus_rate, supported }
    }

    pub fn negotiate(&self, rate_a: u32, rate_b: u32) -> Result<ClockDecision, String> {
        self.negotiate_opts(rate_a, rate_b, true, true)
    }

    pub fn negotiate_opts(
        &self,
        rate_a: u32,
        rate_b: u32,
        transitioning: bool,
        force_bit_perfect: bool,
    ) -> Result<ClockDecision, String> {
        for r in [rate_a, rate_b] {
            if !is_supported_rate(r) {
                return Err(format!("unsupported sample rate {r}"));
            }
        }
        if rate_a == rate_b {
            let reason = if transitioning && force_bit_perfect {
                "same_rate_native_bus"
            } else {
                "bit_perfect_passthrough"
            };
            return Ok(ClockDecision {
                bus_rate: rate_a,
                rate_a,
                rate_b,
                resample_a: false,
                resample_b: false,
                bit_perfect: true,
                family: "native_same".to_string(),
                fade_ms: SWITCH_FADE_MS,
                internal_format: "float64".to_string(),
                reason: reason.to_string(),
            });
        }
        let high = rate_a.max(rate_b);
        let bus = high.max(self.device_rate);
        let bus = self
            .supported
            .iter()
            .copied()
            .find(|&r| r >= bus)
            .unwrap_or_else(|| *self.supported.last().unwrap_or(&MAX_BUS_RATE));
        Ok(ClockDecision {
            bus_rate: bus,
            rate_a,
            rate_b,
            resample_a: rate_a != bus,
            resample_b: rate_b != bus,
            bit_perfect: false,
            family: "float_bus".to_string(),
            fade_ms: SWITCH_FADE_MS,
            internal_format: "float64".to_string(),
            reason: format!("mixed_rate_bus_{bus} (a={rate_a}, b={rate_b})"),
        })
    }

    pub fn family(&self, rate: u32) -> &'static str {
        if rate % 44100 == 0 {
            "44.1k"
        } else {
            "48k"
        }
    }
}

/// `resample_fast`: polyphase FIR (Kaiser beta=14).
pub fn resample_fast(sig: &Signal, sr_out: u32) -> Signal {
    resample_signal(sig, sr_out, 14.0)
}

/// `resample_hifi`: windowed sinc (half=128, beta=12), used as precision reference.
pub fn resample_hifi(sig: &Signal, sr_out: u32) -> Signal {
    resample_hifi_signal(sig, sr_out)
}

pub fn raised_cosine_fade(n: usize) -> Vec<f64> {
    if n <= 1 {
        return vec![1.0; n.max(1)];
    }
    (0..n)
        .map(|i| {
            let t = i as f64 / (n as f64 - 1.0);
            0.5 - 0.5 * (PI * t).cos()
        })
        .collect()
}

/// Butt-join two same-rate signals with a 5 ms raised-cosine fade.
pub fn crossfade_clock_switch(old: &Signal, new: &Signal, sr: u32, fade_ms: f64) -> Signal {
    let n = round_even(fade_ms * 1e-3 * sr as f64) as usize;
    let n = n.min(old.frames()).min(new.frames());
    if n == 0 {
        return Signal::concat(&[old.clone(), new.clone()], sr, old.nch().max(new.nch()));
    }
    let g = raised_cosine_fade(n);
    let ch_n = old.nch().max(new.nch());
    let mut ch = Vec::with_capacity(ch_n);
    for c in 0..ch_n {
        let o = if c < old.nch() { &old.ch[c] } else { &vec![0.0; old.frames()] };
        let nw = if c < new.nch() { &new.ch[c] } else { &vec![0.0; new.frames()] };
        let mut v = Vec::with_capacity(old.frames() + new.frames() - n);
        v.extend_from_slice(&o[..old.frames() - n]);
        for i in 0..n {
            v.push(o[old.frames() - n + i] * (1.0 - g[i]) + nw[i] * g[i]);
        }
        v.extend_from_slice(&nw[n..]);
        ch.push(v);
    }
    Signal { sr, ch }
}

/// Ratio (dB) of high-frequency energy at the switch vs. steady state.
pub fn switch_click_metric(sig: &Signal, sr: u32, center: usize, _window_ms: f64) -> f64 {
    let w = (0.02 * sr as f64) as usize;
    let start = center.saturating_sub(w);
    let end = (center + w).min(sig.frames());
    if end <= start + 1 {
        return 0.0;
    }
    let mono = sig.mono();
    let seg = &mono[start..end];
    let d: Vec<f64> = seg.windows(2).map(|p| (p[1] - p[0]).abs()).collect();
    if d.is_empty() {
        return 0.0;
    }
    let edge = (0.005 * sr as f64) as usize;
    let half = d.len() / 2;
    let e0 = half.saturating_sub(edge);
    let e1 = (half + edge).min(d.len());
    let peak_edge = d[e0..e1].iter().cloned().fold(0.0f64, f64::max);
    let steady = percentile(d.clone(), 99.0);
    20.0 * peak_edge.max(1e-12).log10() - 20.0 * steady.max(1e-12).log10()
}

/// TPDF-dithered quantisation to 16/24-bit integer grid (float64 in/out).
pub fn quantize(x: &[f64], bit_depth: u32, dither: bool, seed: u64) -> Vec<f64> {
    if bit_depth == 32 {
        return x.iter().map(|&v| (v as f32) as f64).collect();
    }
    let q = 2.0f64.powi(bit_depth as i32 - 1);
    let mut state = seed.wrapping_add(0x9E3779B97F4A7C15);
    let mut next = || -> f64 {
        state ^= state >> 12;
        state ^= state << 25;
        state ^= state >> 27;
        let v = state.wrapping_mul(0x2545F4914F6CDD1D);
        (v >> 11) as f64 / (1u64 << 53) as f64
    };
    x.iter()
        .map(|&v| {
            let mut y = v * q;
            if dither {
                y += next() - next();
            }
            y = y.round().clamp(-q, q - 1.0);
            y / q
        })
        .collect()
}
