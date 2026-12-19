//! Local, fully offline feature analyzer (Rust port of analyzer.py).
//!
//! Produces TrackFeatures: BPM + beat/downbeat grid, Camelot key, BS.1770-4
//! loudness, energy envelope, vocal-activity segments, silence trims and cue
//! candidates with an optional JSON feature cache.
use super::dsp::{loudness_measure, percentile, round_even};
use super::signal::Signal;
use super::types::{AudioFormat, TempoResult, TrackFeatures};
use rustfft::{num_complex::Complex64, FftPlanner};
use std::f64::consts::PI;

// ---------------------------------------------------------------------------
// STFT
// ---------------------------------------------------------------------------

pub struct StftMag {
    pub data: Vec<f64>,
    pub frames: usize,
    pub bins: usize,
}

impl StftMag {
    pub fn row(&self, i: usize) -> &[f64] {
        &self.data[i * self.bins..(i + 1) * self.bins]
    }
}

/// Magnitude STFT matching `scipy.signal.stft(x, window="hann",
/// nperseg=n_fft, noverlap=n_fft-hop, boundary="zeros", padded=True)` with
/// default `scaling="spectrum"`.
pub fn stft_mag(x: &[f64], n_fft: usize, hop: usize) -> StftMag {
    let bins = n_fft / 2 + 1;
    if x.is_empty() {
        return StftMag { data: vec![], frames: 0, bins };
    }
    // zero-pad very short inputs to one frame (scipy clamps nperseg instead;
    // only reachable for < 1024-sample clips)
    let mut owned: Vec<f64> = Vec::new();
    let xs: &[f64] = if x.len() < n_fft {
        owned.extend_from_slice(x);
        owned.resize(n_fft, 0.0);
        &owned
    } else {
        x
    };
    let n = xs.len();
    let nadd = ((-(n as isize - n_fft as isize)).rem_euclid(hop as isize) as usize) % n_fft;
    let frames = 1 + (n + nadd) / hop;
    let win = super::dsp::hann_periodic(n_fft);
    let wsum: f64 = win.iter().sum();
    let mut out = vec![0.0f64; frames * bins];
    let mut planner = FftPlanner::<f64>::new();
    let fft = planner.plan_fft_forward(n_fft);
    let scratch_len = fft.get_inplace_scratch_len();
    let half = (n_fft / 2) as isize;
    out.par_chunks_mut(bins).enumerate().for_each_init(
        || (vec![Complex64::new(0.0, 0.0); n_fft], vec![Complex64::new(0.0, 0.0); scratch_len]),
        |(buf, scratch), (fi, row)| {
            let base = fi as isize * hop as isize - half;
            for j in 0..n_fft {
                let idx = base + j as isize;
                let v = if idx >= 0 && (idx as usize) < n { xs[idx as usize] } else { 0.0 };
                buf[j] = Complex64::new(v * win[j], 0.0);
            }
            fft.process_with_scratch(buf, scratch);
            for b in 0..bins {
                row[b] = buf[b].norm() / wsum;
            }
        },
    );
    StftMag { data: out, frames, bins }
}

// ---------------------------------------------------------------------------
// Small numeric helpers
// ---------------------------------------------------------------------------

fn reflect_idx(i: isize, n: usize) -> usize {
    if n <= 1 {
        return 0;
    }
    let mut x = i;
    let ni = n as isize;
    for _ in 0..64 {
        if x < 0 {
            x = -x - 1;
        } else if x >= ni {
            x = 2 * ni - 1 - x;
        } else {
            return x as usize;
        }
    }
    0
}

/// Centered moving average with reflect boundary (matches `scipy.ndimage.uniform_filter1d`).
pub fn uniform_filter_reflect(x: &[f64], size: usize) -> Vec<f64> {
    let n = x.len();
    if n == 0 {
        return vec![];
    }
    let s = size.max(1);
    let off = (s / 2) as isize;
    let inv = 1.0 / s as f64;
    let mut y = vec![0.0f64; n];
    for i in 0..n {
        let mut acc = 0.0f64;
        for j in 0..s {
            let idx = reflect_idx(i as isize - off + j as isize, n);
            acc += x[idx];
        }
        y[i] = acc * inv;
    }
    y
}

fn smooth3_same(x: &[f64]) -> Vec<f64> {
    let n = x.len();
    let mut y = vec![0.0f64; n];
    for i in 0..n {
        let a = if i >= 1 { x[i - 1] } else { 0.0 };
        let b = x[i];
        let c = if i + 1 < n { x[i + 1] } else { 0.0 };
        y[i] = 0.25 * a + 0.5 * b + 0.25 * c;
    }
    y
}

fn median(v: &mut Vec<f64>) -> f64 {
    if v.is_empty() {
        return 0.0;
    }
    v.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let n = v.len();
    if n % 2 == 1 {
        v[n / 2]
    } else {
        0.5 * (v[n / 2 - 1] + v[n / 2])
    }
}

// ---------------------------------------------------------------------------
// Onset envelope, tempo, beat grid
// ---------------------------------------------------------------------------

pub fn onset_envelope(x: &[f64], sr: u32, n_fft: usize, hop: usize) -> (Vec<f64>, f64) {
    let mag = stft_mag(x, n_fft, hop);
    let fps = sr as f64 / hop as f64;
    if mag.frames == 0 {
        return (vec![], fps);
    }
    let frames = mag.frames;
    let bins = mag.bins;
    let logmag: Vec<f64> = mag.data.iter().map(|&m| (10.0 * m).ln_1p()).collect();
    let mut flux = vec![0.0f64; frames];
    for i in 1..frames {
        let mut s = 0.0f64;
        let prev = &logmag[(i - 1) * bins..i * bins];
        let cur = &logmag[i * bins..(i + 1) * bins];
        for b in 0..bins {
            let d = cur[b] - prev[b];
            if d > 0.0 {
                s += d;
            }
        }
        flux[i] = s;
    }
    let size = ((0.5 * sr as f64 / hop as f64) as usize).max(3);
    let smooth = uniform_filter_reflect(&flux, size);
    for i in 0..frames {
        flux[i] = (flux[i] - smooth[i]).max(0.0);
    }
    let p99 = percentile(flux.clone(), 99.0);
    if p99 > 0.0 {
        for v in flux.iter_mut() {
            *v /= p99;
        }
    }
    (flux, fps)
}

/// Least-squares refinement of (bpm, beat_phase) from actual attack times.
pub fn refine_beat_grid(mono: &[f64], sr: u32, bpm: f64, beat_phase: f64) -> (f64, f64) {
    let period = 60.0 / bpm;
    let absx: Vec<f64> = mono.iter().map(|v| v.abs()).collect();
    let env = uniform_filter_reflect(&absx, ((0.002 * sr as f64) as usize).max(1));
    let dur = mono.len() as f64 / sr as f64;
    let mut ks: Vec<f64> = Vec::new();
    let mut ts: Vec<f64> = Vec::new();
    let mut k = 1i64;
    while k < 2_000_000 {
        let t = beat_phase + k as f64 * period;
        if t >= dur - 0.05 {
            break;
        }
        let i = (t * sr as f64) as isize;
        let lo = (i - (0.035 * sr as f64) as isize).max(0) as usize;
        let hi = ((i + (0.035 * sr as f64) as isize) as usize).min(mono.len());
        if hi > lo && hi - lo > 16 {
            let seg = &env[lo..hi];
            let mut mn = f64::INFINITY;
            let mut mx = f64::NEG_INFINITY;
            for &v in seg {
                if v < mn {
                    mn = v;
                }
                if v > mx {
                    mx = v;
                }
            }
            let th = mn + 0.2 * (mx - mn);
            let mut j = None;
            for (off, &v) in seg.iter().enumerate() {
                if v > th {
                    j = Some(lo + off);
                    break;
                }
            }
            if let Some(jj) = j {
                if (jj as f64 / sr as f64 - t).abs() < 0.03 {
                    ks.push(k as f64);
                    ts.push(jj as f64 / sr as f64);
                }
            }
        }
        k += 1;
    }
    if ks.len() < 6 {
        return (bpm, beat_phase);
    }
    let mut coef = [0.0f64, period];
    for _ in 0..3 {
        let n = ks.len() as f64;
        let sk: f64 = ks.iter().sum();
        let st: f64 = ts.iter().sum();
        let skk: f64 = ks.iter().map(|v| v * v).sum();
        let skt: f64 = ks.iter().zip(ts.iter()).map(|(a, b)| a * b).sum();
        let denom = n * skk - sk * sk;
        if denom.abs() < 1e-18 {
            break;
        }
        let slope = (n * skt - sk * st) / denom;
        let intercept = (st - slope * sk) / n;
        coef = [intercept, slope];
        let mut res: Vec<f64> = Vec::with_capacity(ks.len());
        let mut res_abs: Vec<f64> = Vec::with_capacity(ks.len());
        for i in 0..ks.len() {
            let r = ts[i] - (intercept + slope * ks[i]);
            res.push(r);
            res_abs.push(r.abs());
        }
        let med = median(&mut res_abs);
        let thr = (2.5 * med).max(0.0015);
        let keep_all = res.iter().all(|r| r.abs() <= thr);
        let keep: Vec<usize> = (0..res.len()).filter(|&i| res[i].abs() <= thr).collect();
        if keep_all || keep.len() < 6 {
            break;
        }
        let new_ks: Vec<f64> = keep.iter().map(|&i| ks[i]).collect();
        let new_ts: Vec<f64> = keep.iter().map(|&i| ts[i]).collect();
        ks = new_ks;
        ts = new_ts;
    }
    let (a, b) = (coef[0], coef[1]);
    if b <= 0.0 || !(0.5 * period < b && b < 1.5 * period) {
        return (bpm, beat_phase);
    }
    (60.0 / b, a.rem_euclid(b))
}

pub fn estimate_tempo(sig: &Signal) -> TempoResult {
    let sr = sig.sr;
    let mono = sig.mono();
    let (env, fps) = onset_envelope(&mono, sr, 1024, 512);
    if env.len() < 8 {
        return TempoResult {
            bpm: 120.0,
            confidence: 0.0,
            beat_phase: 0.0,
            downbeat_phase: 0.0,
            beat_positions: vec![],
        };
    }
    let env_s = smooth3_same(&env);
    let n = env_s.len();
    // autocorrelation via zero-padded FFT
    let size = (2 * n - 1).next_power_of_two();
    let mut buf = vec![Complex64::new(0.0, 0.0); size];
    for i in 0..n {
        buf[i].re = env_s[i];
    }
    let mut planner = FftPlanner::<f64>::new();
    let fwd = planner.plan_fft_forward(size);
    let inv = planner.plan_fft_inverse(size);
    fwd.process(&mut buf);
    for v in buf.iter_mut() {
        *v = Complex64::new(v.norm_sqr(), 0.0);
    }
    inv.process(&mut buf);
    let scale = 1.0 / size as f64;
    let mut ac: Vec<f64> = (0..n).map(|i| buf[i].re * scale).collect();
    let ac0 = ac[0].max(1e-12);
    for v in ac.iter_mut() {
        *v /= ac0;
    }
    let lag_min = (fps * 60.0 / 200.0) as usize;
    let lag_max = (n - 2).min((fps * 60.0 / 55.0) as usize);
    if lag_max <= lag_min + 1 {
        return TempoResult {
            bpm: 120.0,
            confidence: 0.0,
            beat_phase: 0.0,
            downbeat_phase: 0.0,
            beat_positions: vec![],
        };
    }
    let lags: Vec<usize> = (lag_min..lag_max).collect();
    let mut best_i = 0usize;
    let mut best_score = f64::NEG_INFINITY;
    for (i, &l) in lags.iter().enumerate() {
        let mut s = ac[l];
        for (k, w) in [(2usize, 0.55f64), (3, 0.30), (4, 0.15)] {
            if k * l < n {
                s += w * ac[k * l];
            }
        }
        let half = round_even(l as f64 / 2.0) as usize;
        if half >= 1 {
            s -= 0.18 * ac[half];
        }
        let bpm_est = 60.0 * fps / l as f64;
        let prior = (-0.5 * ((bpm_est / 120.0).log2() / 0.9).powi(2)).exp();
        s *= prior;
        if s > best_score {
            best_score = s;
            best_i = i;
        }
    }
    let mut best_lag = lags[best_i] as f64;
    if lags[best_i] >= 1 && lags[best_i] < n - 1 {
        let l = lags[best_i];
        let (y0, y1, y2) = (ac[l - 1], ac[l], ac[l + 1]);
        let denom = y0 - 2.0 * y1 + y2;
        if denom.abs() > 1e-12 {
            best_lag += 0.5 * (y0 - y2) / denom;
        }
    }
    let bpm = 60.0 * fps / best_lag;
    let peak_idx = round_even(best_lag) as usize;
    let peak = if peak_idx < n { ac[peak_idx] } else { 0.0 };
    let mut ac_seg = ac[lag_min..lag_max].to_vec();
    let med = median(&mut ac_seg);
    let confidence = ((peak - med) / peak.max(1e-9)).clamp(0.0, 1.0);
    // beat phase comb over onset envelope
    let period_f = fps * 60.0 / bpm;
    let n_ph = (period_f * 8.0).max(16.0) as usize;
    let mut best_phase = 0.0f64;
    let mut best_val = -1.0f64;
    for j in 0..n_ph {
        let ph = period_f * j as f64 / n_ph as f64;
        let kmax = (((n as f64 - 1.0 - ph) / period_f).floor()) as i64;
        if kmax < 0 {
            continue;
        }
        let mut val = 0.0f64;
        for k in 0..=kmax {
            let idx = round_even(ph + k as f64 * period_f) as isize;
            if idx >= 0 && (idx as usize) < n {
                val += env_s[idx as usize];
            }
        }
        if val > best_val {
            best_val = val;
            best_phase = ph;
        }
    }
    let beat_phase0 = best_phase / fps;
    let (bpm, beat_phase) = refine_beat_grid(&mono, sr, bpm, beat_phase0);

    // downbeat: choose beat phase whose instants carry most low-band energy
    let low = lowpass150_zero_phase(&mono, sr);
    let (low_env, fps_low) = onset_envelope(&low, sr, 2048, 512);
    let beat_period = 60.0 / bpm;
    let bar_period = beat_period * 4.0;
    let mut best_db = beat_phase;
    let mut best_db_val = -1.0f64;
    for k in 0..4 {
        let ph = (beat_phase + k as f64 * beat_period) % bar_period;
        let mut t = ph;
        let mut acc = 0.0f64;
        let mut cnt = 0usize;
        let horizon = low_env.len() as f64 / fps_low;
        while t < horizon {
            let i = round_even(t * fps_low) as isize;
            if i >= 0 && (i as usize) < low_env.len() {
                acc += low_env[i as usize];
                cnt += 1;
            }
            t += bar_period;
        }
        let avg = acc / (cnt.max(1) as f64);
        if avg > best_db_val {
            best_db_val = avg;
            best_db = ph;
        }
    }
    let downbeat_phase = best_db;
    let mut beats: Vec<f64> = Vec::new();
    let mut t = beat_phase;
    let dur = mono.len() as f64 / sr as f64;
    while t < dur && beats.len() < 64 {
        beats.push(t);
        t += beat_period;
    }
    TempoResult { bpm, confidence, beat_phase, downbeat_phase, beat_positions: beats }
}

/// 4th-order Butterworth low-pass @150 Hz, forward-backward (zero phase).
fn lowpass150_zero_phase(x: &[f64], sr: u32) -> Vec<f64> {
    let s1 = butter_lp_q_pub(sr, 150.0, 0.541196100146197);
    let s2 = butter_lp_q_pub(sr, 150.0, 1.3065629648763766);
    let apply = |v: &[f64]| -> Vec<f64> {
        let y = biquad_pub(v, &s1);
        biquad_pub(&y, &s2)
    };
    let n = x.len();
    let pad = 24usize.min(n.saturating_sub(1));
    if n <= 2 {
        return x.to_vec();
    }
    let mut buf = vec![0.0f64; n + 2 * pad];
    for i in 0..n + 2 * pad {
        let src = reflect_idx(i as isize - pad as isize, n);
        buf[i] = x[src];
    }
    let fwd = apply(&buf);
    let mut rev: Vec<f64> = fwd.into_iter().rev().collect();
    let bwd = apply(&rev);
    rev = bwd.into_iter().rev().collect();
    rev[pad..pad + n].to_vec()
}

fn butter_lp_q_pub(sr: u32, fc: f64, q: f64) -> [f64; 5] {
    let k = (PI * fc / sr as f64).tan();
    let norm = 1.0 / (1.0 + k / q + k * k);
    let b0 = k * k * norm;
    [b0, 2.0 * b0, b0, 2.0 * (k * k - 1.0) * norm, (1.0 - k / q + k * k) * norm]
}

fn biquad_pub(x: &[f64], c: &[f64; 5]) -> Vec<f64> {
    let (b0, b1, b2, a1, a2) = (c[0], c[1], c[2], c[3], c[4]);
    let mut y = vec![0.0; x.len()];
    let mut z1 = 0.0f64;
    let mut z2 = 0.0f64;
    for i in 0..x.len() {
        let v = x[i];
        let o = b0 * v + z1;
        z1 = b1 * v - a1 * o + z2;
        z2 = b2 * v - a2 * o;
        y[i] = o;
    }
    y
}

// ---------------------------------------------------------------------------
// Key (Camelot)
// ---------------------------------------------------------------------------

const MAJOR_PROFILE: [f64; 12] = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR_PROFILE: [f64; 12] = [6.33, 7.86, 3.50, 5.38, 2.55, 3.07, 4.38, 2.15, 3.29, 4.16, 3.39, 3.64];
const NOTE_NAMES: [&str; 12] = ["C", "Db", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"];

fn chroma(mono: &[f64], sr: u32) -> [f64; 12] {
    let mag = stft_mag(mono, 4096, 2048);
    let mut chroma = [0.0f64; 12];
    if mag.frames == 0 {
        return [1.0 / 12.0; 12];
    }
    let nb = mag.bins;
    let mut spec = vec![0.0f64; nb];
    for i in 0..mag.frames {
        let row = mag.row(i);
        for b in 0..nb {
            spec[b] += row[b] * row[b];
        }
    }
    for b in 0..nb {
        spec[b] /= mag.frames as f64;
    }
    for b in 0..nb {
        let f = b as f64 * (sr as f64 / 2.0) / (nb - 1) as f64;
        if f < 65.0 || f > 2000.0 {
            continue;
        }
        let pc = (round_even(12.0 * (f / 440.0).log2() + 9.0) as i64).rem_euclid(12) as usize;
        chroma[pc] += spec[b];
    }
    let sum: f64 = chroma.iter().sum();
    let s = sum.max(1e-12);
    for v in chroma.iter_mut() {
        *v /= s;
    }
    chroma
}

pub fn key_to_camelot(pc: usize, minor: bool) -> String {
    if minor {
        let rel_major = (pc + 3) % 12;
        let num = ((7 * rel_major + 7) % 12) + 1;
        format!("{num}A")
    } else {
        let num = ((7 * pc + 7) % 12) + 1;
        format!("{num}B")
    }
}

fn pearson(a: &[f64; 12], b: &[f64; 12]) -> f64 {
    let ma: f64 = a.iter().sum::<f64>() / 12.0;
    let mb: f64 = b.iter().sum::<f64>() / 12.0;
    let mut num = 0.0;
    let mut da = 0.0;
    let mut db = 0.0;
    for i in 0..12 {
        let x = a[i] - ma;
        let y = b[i] - mb;
        num += x * y;
        da += x * x;
        db += y * y;
    }
    if da <= 1e-18 || db <= 1e-18 {
        return 0.0;
    }
    num / (da.sqrt() * db.sqrt())
}

pub fn estimate_key(mono: &[f64], sr: u32) -> (String, String) {
    let ch = chroma(mono, sr);
    let mean: f64 = ch.iter().sum::<f64>() / 12.0;
    let stdv = (ch.iter().map(|v| (v - mean).powi(2)).sum::<f64>() / 12.0).sqrt();
    let mut best = (f64::NEG_INFINITY, 0usize, false);
    for (minor, profile) in [(false, &MAJOR_PROFILE), (true, &MINOR_PROFILE)] {
        for pc in 0..12 {
            let mut rolled = [0.0f64; 12];
            for i in 0..12 {
                rolled[i] = profile[(i + 12 - pc) % 12];
            }
            let r = if stdv > 1e-9 { pearson(&rolled, &ch) } else { 0.0 };
            if r > best.0 {
                best = (r, pc, minor);
            }
        }
    }
    let (_, pc, minor) = best;
    (key_to_camelot(pc, minor), format!("{}{}", NOTE_NAMES[pc], if minor { "m" } else { "" }))
}

// ---------------------------------------------------------------------------
// Vocal activity (VAD), energy envelope, silence trim, cues
// ---------------------------------------------------------------------------

/// Return (per-frame score at fps, list of [start, end] seconds).
pub fn vocal_activity(sig: &Signal, threshold: f64) -> (Vec<f64>, Vec<[f64; 2]>) {
    let sr = sig.sr;
    let mono = sig.mono();
    let n_fft = 1024usize;
    let hop = 256usize;
    let mag = stft_mag(&mono, n_fft, hop);
    if mag.frames == 0 || mag.bins == 0 {
        return (vec![], vec![]);
    }
    let frames = mag.frames;
    let bins = mag.bins;
    let freqs: Vec<f64> = (0..bins).map(|b| b as f64 * (sr as f64 / 2.0) / (bins - 1) as f64).collect();
    let f_k = ((150.0 / (sr as f64 / 2.0) * bins as f64) as usize | 1).max(3);
    let band: Vec<usize> = (0..bins).filter(|&b| freqs[b] >= 200.0 && freqs[b] <= 4000.0).collect();
    // P = median filter along frequency (kernel f_k) and harmonics = max(mag - P, 0)
    let off = (f_k / 2) as isize;
    let nb = band.len();
    let mut harm = vec![0.0f64; frames * bins];
    let mut sub = vec![0.0f64; frames * nb];
    harm.par_chunks_mut(bins).enumerate().for_each_init(
        || vec![0.0f64; f_k],
        |tmp, (i, hrow)| {
            let row = mag.row(i);
            for b in 0..bins {
                for (j, t) in tmp.iter_mut().enumerate() {
                    let idx = reflect_idx(b as isize - off + j as isize, bins);
                    *t = row[idx];
                }
                tmp.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
                let p = tmp[f_k / 2];
                hrow[b] = (row[b] - p).max(0.0);
            }
        },
    );
    // per-frame energies/ratios from harmonic magnitudes
    let mut band_h = vec![0.0f64; frames];
    let mut total_h = vec![0.0f64; frames];
    let mut flat = vec![0.0f64; frames];
    let mut mag_pow = vec![0.0f64; frames];
    for i in 0..frames {
        let row = mag.row(i);
        let hrow = &harm[i * bins..(i + 1) * bins];
        let mut bh = 0.0;
        let mut th = 0.0;
        for b in 0..bins {
            th += hrow[b] * hrow[b];
        }
        let mut sum_log = 0.0;
        let mut sum_bh = 0.0;
        let nb = band.len();
        for (jj, &b) in band.iter().enumerate() {
            let e = hrow[b] * hrow[b] + 1e-12;
            bh += hrow[b] * hrow[b];
            sum_log += e.ln();
            sum_bh += e;
            let _ = jj;
        }
        band_h[i] = bh;
        total_h[i] = th + 1e-12;
        let geo = (sum_log / nb.max(1) as f64).exp();
        let am = sum_bh / nb.max(1) as f64;
        flat[i] = geo / am.max(1e-30);
        let mut mp = 0.0;
        for b in 0..bins {
            mp += row[b] * row[b];
        }
        mag_pow[i] = mp;
        // fill sub row (band magnitudes of this frame)
        for (jj, &b) in band.iter().enumerate() {
            sub[i * nb + jj] = row[b];
        }
    }
    let level: Vec<f64> = band_h.iter().map(|v| v.sqrt()).collect();
    let prog = percentile(mag_pow.iter().map(|v| v.sqrt()).collect(), 90.0);
    let mut score = vec![0.0f64; frames];
    for i in 0..frames {
        let ratio = band_h[i] / total_h[i];
        let tonal = (1.0 - flat[i] * 6.0).clamp(0.0, 1.0);
        let level_n = (level[i] / prog.max(1e-9)).clamp(0.0, 1.0);
        // spectral-peak polyphony gate in the vocal band
        let row = &sub[i * nb..(i + 1) * nb];
        let fmax = row.iter().cloned().fold(0.0f64, f64::max) + 1e-12;
        let mut peak_count = 0usize;
        if nb >= 3 {
            for j in 1..nb - 1 {
                let c = row[j];
                if c > row[j - 1] && c >= row[j + 1] && c > 0.08 * fmax {
                    peak_count += 1;
                }
            }
        }
        let poly = ((peak_count as f64 - 2.0) / 3.0).clamp(0.0, 1.0);
        score[i] = (ratio / 0.45).clamp(0.0, 1.0)
            * (level_n / 0.06).clamp(0.0, 1.0)
            * (tonal / 0.35).clamp(0.0, 1.0)
            * poly;
    }
    let fps = sr as f64 / hop as f64;
    let sm_size = ((0.15 * fps) as usize).max(3);
    score = uniform_filter_reflect(&score, sm_size);
    // segments
    let active: Vec<bool> = score.iter().map(|&v| v > threshold).collect();
    let min_len = (0.35 * fps) as usize;
    let mut segs: Vec<[f64; 2]> = Vec::new();
    let dur = mono.len() as f64 / sr as f64;
    let mut i = 0usize;
    let n = active.len();
    while i < n {
        if !active[i] {
            i += 1;
            continue;
        }
        let mut j = i;
        while j < n && active[j] {
            j += 1;
        }
        if j - i >= min_len {
            let a = (i as f64 / fps - 0.05).max(0.0);
            let b = (j as f64 / fps + 0.05).min(dur);
            if let Some(last) = segs.last_mut() {
                if a <= last[1] + 0.15 {
                    last[1] = b;
                } else {
                    segs.push([a, b]);
                }
            } else {
                segs.push([a, b]);
            }
        }
        i = j;
    }
    (score, segs)
}

pub fn energy_curve(mono: &[f64], sr: u32) -> Vec<f64> {
    let win = (0.5 * sr as f64) as usize;
    let win = win.max(1);
    let n = (mono.len() / win).max(1);
    let mut db = vec![0.0f64; n];
    for i in 0..n {
        let s = i * win;
        let e = (s + win).min(mono.len());
        let mut acc = 0.0;
        for v in &mono[s..e] {
            acc += v * v;
        }
        let rms = (acc / (e - s).max(1) as f64 + 1e-20).sqrt();
        db[i] = 20.0 * rms.max(1e-9).log10();
    }
    let refv = db.iter().cloned().fold(f64::NEG_INFINITY, f64::max);
    db.iter().map(|&v| ((v - (refv - 40.0)) / 40.0).clamp(0.0, 1.0)).collect()
}

pub fn silence_trim(mono: &[f64], sr: u32) -> (f64, f64) {
    let hop = (0.02 * sr as f64) as usize;
    let frame = (0.05 * sr as f64) as usize;
    let n = mono.len();
    if n < frame * 2 || hop == 0 {
        return (0.0, 0.0);
    }
    let mut rms = Vec::with_capacity(n / hop + 1);
    let off = (frame / 2) as isize;
    let inv = 1.0 / frame as f64;
    let mut idx = 0usize;
    while idx < n {
        let mut acc = 0.0f64;
        for j in 0..frame as isize {
            let p = idx as isize - off + j;
            if p >= 0 && (p as usize) < n {
                let v = mono[p as usize];
                acc += v * v;
            }
        }
        let r = (acc * inv + 1e-20).sqrt();
        rms.push(20.0 * r.max(1e-9).log10());
        idx += hop;
    }
    let loud: Vec<usize> = rms.iter().enumerate().filter(|(_, &db)| db > -50.0).map(|(i, _)| i).collect();
    if loud.is_empty() {
        return (0.0, 0.0);
    }
    let mut head = (loud[0] as f64 * hop as f64 / sr as f64 - 0.05).max(0.0);
    let mut tail = (n as f64 / sr as f64 - *loud.last().unwrap() as f64 * hop as f64 / sr as f64 - 0.05).max(0.0);
    if head < 0.2 {
        head = 0.0;
    }
    if tail < 0.2 {
        tail = 0.0;
    }
    (head, tail)
}

pub fn cue_candidates(feat: &TrackFeatures) -> Vec<f64> {
    let bar = feat.bar_period();
    let end = feat.duration - feat.silence_trim[1].max(0.05);
    let start = (end - 30.0).max(0.0);
    let k0 = ((start - feat.downbeat_phase) / bar).ceil() as i64;
    let k1 = ((end - 0.35 - feat.downbeat_phase) / bar).floor() as i64;
    let mut out = Vec::new();
    let lo = k0.max(0);
    if k1 >= lo {
        for k in lo..=k1 {
            let t = feat.downbeat_phase + k as f64 * bar;
            if t >= end - 30.0 && t <= end - 0.35 {
                out.push(t);
            }
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Full analysis + cache
// ---------------------------------------------------------------------------

pub fn analyze_audio(sig: &Signal, fmt: &AudioFormat, track_id: &str, genre: Option<&str>) -> TrackFeatures {
    let mono = sig.mono();
    let duration = mono.len() as f64 / sig.sr as f64;
    let tempo = estimate_tempo(sig);
    let (camelot, _key) = estimate_key(&mono, sig.sr);
    let loud = loudness_measure(sig);
    let (_score, segs) = vocal_activity(sig, 0.42);
    let curve = energy_curve(&mono, sig.sr);
    let (head, tail) = silence_trim(&mono, sig.sr);
    let vocal_time: f64 = segs.iter().map(|s| s[1] - s[0]).sum();
    let mut feat = TrackFeatures {
        track_id: track_id.to_string(),
        duration,
        audio_format: fmt.clone(),
        bpm: tempo.bpm,
        bpm_confidence: tempo.confidence,
        beat_phase: tempo.beat_phase,
        downbeat_phase: tempo.downbeat_phase,
        beats_per_bar: 4,
        camelot,
        lufs_integrated: loud.integrated_lufs,
        true_peak_dbtp: loud.true_peak_dbtp,
        energy_curve: curve,
        vocal_segments: segs,
        vocal_ratio: vocal_time / duration.max(1e-9),
        silence_trim: [head, tail],
        cue_candidates: vec![],
        genre: genre.unwrap_or("other").to_string(),
        is_album_continuous: false,
        beat_positions: tempo.beat_positions,
    };
    feat.cue_candidates = cue_candidates(&feat);
    feat
}

