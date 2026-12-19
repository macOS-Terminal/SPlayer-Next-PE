//! DSP building blocks: resampling, loudness, true-peak limiting, WSOLA time
//! stretch, bass-swap crossover, loop ratchet, reverb/delay, downmix.
//!
//! All algorithms mirror the Python reference implementation so both engines
//! converge on the same objective metrics (BPM/loudness/peak/THD+N/beat lag).
use super::signal::Signal;
use super::types::{LoudnessResult, TrackFeatures, TransitionPlan};
use rustfft::{num_complex::Complex64, FftPlanner};
use std::f64::consts::PI;

pub fn round_even(x: f64) -> f64 {
    x.round_ties_even()
}

// ---------------------------------------------------------------------------
// Window / filter design helpers
// ---------------------------------------------------------------------------

pub fn sinc(x: f64) -> f64 {
    if x.abs() < 1e-12 {
        1.0
    } else {
        let p = PI * x;
        p.sin() / p
    }
}

pub fn bessel_i0(x: f64) -> f64 {
    let mut sum = 1.0f64;
    let mut term = 1.0f64;
    let y = x * x / 4.0;
    for k in 1..80 {
        term *= y / (k as f64 * k as f64);
        sum += term;
        if term < sum * 1e-17 {
            break;
        }
    }
    sum
}

pub fn kaiser_at(r: f64, beta: f64) -> f64 {
    let rr = r.clamp(-1.0, 1.0);
    let inside = (1.0 - rr * rr).max(0.0);
    bessel_i0(beta * inside.sqrt()) / bessel_i0(beta)
}

/// Periodic Kaiser window of length `n` (matches `numpy.kaiser`).
pub fn kaiser_window(n: usize, beta: f64) -> Vec<f64> {
    if n == 1 {
        return vec![1.0];
    }
    (0..n)
        .map(|i| {
            let r = (2.0 * i as f64 / (n as f64 - 1.0)) - 1.0;
            kaiser_at(r, beta)
        })
        .collect()
}

/// Periodic Hann window (matches `scipy.signal.windows.hann(n, sym=False)`).
pub fn hann_periodic(n: usize) -> Vec<f64> {
    (0..n)
        .map(|i| 0.5 - 0.5 * (2.0 * PI * i as f64 / n as f64).cos())
        .collect()
}

/// Low-pass FIR via windowed sinc, DC-normalised (matches `scipy.signal.firwin`).
pub fn firwin_lowpass(numtaps: usize, cutoff: f64, beta: f64) -> Vec<f64> {
    let mid = (numtaps as f64 - 1.0) / 2.0;
    let mut h = vec![0.0; numtaps];
    for (i, v) in h.iter_mut().enumerate() {
        let m = i as f64 - mid;
        let r = if mid > 0.0 { m / mid } else { 0.0 };
        *v = cutoff * sinc(cutoff * m) * kaiser_at(r, beta);
    }
    let s: f64 = h.iter().sum();
    if s.abs() > 1e-30 {
        for v in h.iter_mut() {
            *v /= s;
        }
    }
    h
}

fn gcd(mut a: usize, mut b: usize) -> usize {
    while b != 0 {
        let t = a % b;
        a = b;
        b = t;
    }
    a
}

fn ceil_div(a: isize, b: isize) -> isize {
    -((-a).div_euclid(b))
}

// ---------------------------------------------------------------------------
// Polyphase resampling (identical output to scipy.signal.resample_poly)
// ---------------------------------------------------------------------------

pub fn resample_poly_1d(x: &[f64], up: usize, down: usize, beta: f64) -> Vec<f64> {
    if up == down || x.is_empty() {
        return x.to_vec();
    }
    let g = gcd(up, down);
    let (up, down) = (up / g, down / g);
    let max_rate = up.max(down);
    let half = 10 * max_rate;
    let n_taps = 2 * half + 1;
    let mut h = firwin_lowpass(n_taps, 1.0 / max_rate as f64, beta);
    let upf = up as f64;
    for v in h.iter_mut() {
        *v *= upf;
    }
    let n_out = (x.len() * up + down - 1) / down;
    let c = half as isize;
    let up_i = up as isize;
    let down_i = down as isize;
    let xlen = x.len() as isize;
    let calc = |m: usize| -> f64 {
        let center = (m as isize) * down_i;
        let j0 = ceil_div(center - c, up_i);
        let j1 = (center + c).div_euclid(up_i);
        let lo = j0.max(0);
        let hi = j1.min(xlen - 1);
        if lo > hi {
            return 0.0;
        }
        let mut s = 0.0f64;
        let mut j = lo;
        while j <= hi {
            let idx = center - j * up_i + c;
            s += h[idx as usize] * x[j as usize];
            j += 1;
        }
        s
    };
    if n_out >= 4096 {
        (0..n_out).into_iter().map(calc).collect()
    } else {
        (0..n_out).map(calc).collect()
    }
}

/// `resample_fast`: polyphase FIR (Kaiser beta=14) signal conversion.
pub fn resample_signal(sig: &Signal, sr_out: u32, beta: f64) -> Signal {
    if sr_out == sig.sr || sig.is_empty() {
        return sig.clone();
    }
    let g = gcd(sig.sr as usize, sr_out as usize);
    let up = sr_out as usize / g;
    let down = sig.sr as usize / g;
    let ch: Vec<Vec<f64>> = sig
        .ch
        .iter()
        .map(|c| resample_poly_1d(c, up, down, beta))
        .collect();
    Signal { sr: sr_out, ch }
}

/// `resample_hifi`: explicit windowed-sinc with continuous fractional phase.
///
/// Rational sample rates repeat their fractional phase with period `sr_out/g`
/// (e.g. 147 phases for 44.1 kHz -> 48 kHz).  We precompute the exact analytic
/// kernel for every phase once and then run a dense dot product, which is
/// numerically identical to evaluating `sinc * kaiser` per tap but 50-100x
/// faster.  Absurd ratios with > 2048 phases fall back to the direct loop.
pub fn resample_hifi_1d(x: &[f64], sr_in: u32, sr_out: u32, half: usize, beta: f64) -> Vec<f64> {
    if sr_in == sr_out || x.is_empty() {
        return x.to_vec();
    }
    let ratio = sr_out as f64 / sr_in as f64;
    let n_out = round_even(x.len() as f64 * ratio) as usize;
    let xlen = x.len() as isize;
    let h = half as isize;
    let ks: Vec<isize> = (-h + 1..=h).collect();
    let g = gcd(sr_in as usize, sr_out as usize);
    let up = sr_out as usize / g;
    let down = sr_in as usize / g;
    if up > 2048 {
        let calc = |m: usize| -> f64 {
            let pos = m as f64 / ratio;
            let i0 = pos.floor() as isize;
            let frac = pos - i0 as f64;
            let mut s = 0.0f64;
            for &k in &ks {
                let d = frac - k as f64;
                if d.abs() > half as f64 {
                    continue;
                }
                let idx = i0 + k;
                if idx >= 0 && idx < xlen {
                    s += x[idx as usize] * sinc(d) * kaiser_at(d / half as f64, beta);
                }
            }
            s
        };
        return if n_out >= 8192 {
            (0..n_out).into_iter().map(calc).collect()
        } else {
            (0..n_out).map(calc).collect()
        };
    }
    // Precompute phase kernels: table[p * taps + ti] = h(p/up - k_ti).
    let taps = ks.len();
    let mut table = vec![0.0f64; up * taps];
    for p in 0..up {
        let frac = p as f64 / up as f64;
        let row = &mut table[p * taps..(p + 1) * taps];
        for (ti, &k) in ks.iter().enumerate() {
            let d = frac - k as f64;
            if d.abs() <= half as f64 {
                row[ti] = sinc(d) * kaiser_at(d / half as f64, beta);
            }
        }
    }
    let up64 = up as u64;
    let down64 = down as u64;
    let calc = |m: usize| -> f64 {
        let t = (m as u64) * down64;
        let i0 = (t / up64) as isize;
        let p = (t % up64) as usize;
        let kern = &table[p * taps..(p + 1) * taps];
        // Add taps in the same order as the direct loop so results are bit-identical.
        let lo = (-h + 1).max(-i0);
        let hi = (xlen - 1 - i0).min(h);
        let mut s = 0.0f64;
        let mut k = lo;
        while k <= hi {
            let ti = (k + h - 1) as usize;
            s += x[(i0 + k) as usize] * kern[ti];
            k += 1;
        }
        s
    };
    if n_out >= 8192 {
        (0..n_out).into_iter().map(calc).collect()
    } else {
        (0..n_out).map(calc).collect()
    }
}

pub fn resample_hifi_signal(sig: &Signal, sr_out: u32) -> Signal {
    if sr_out == sig.sr || sig.is_empty() {
        return sig.clone();
    }
    let ch: Vec<Vec<f64>> = sig
        .ch
        .iter()
        .map(|c| resample_hifi_1d(c, sig.sr, sr_out, 128, 12.0))
        .collect();
    Signal { sr: sr_out, ch }
}

// ---------------------------------------------------------------------------
// THD+N measurement (least-squares notch at `freq`)
// ---------------------------------------------------------------------------

fn solve3(a: [[f64; 3]; 3], b: [f64; 3]) -> [f64; 3] {
    let mut m = [[0.0f64; 4]; 3];
    for i in 0..3 {
        for j in 0..3 {
            m[i][j] = a[i][j];
        }
        m[i][3] = b[i];
    }
    for col in 0..3 {
        let mut piv = col;
        for r in col + 1..3 {
            if m[r][col].abs() > m[piv][col].abs() {
                piv = r;
            }
        }
        m.swap(col, piv);
        let d = m[col][col];
        if d.abs() < 1e-30 {
            continue;
        }
        for j in col..4 {
            m[col][j] /= d;
        }
        for r in 0..3 {
            if r != col {
                let f = m[r][col];
                for j in col..4 {
                    m[r][j] -= f * m[col][j];
                }
            }
        }
    }
    [m[0][3], m[1][3], m[2][3]]
}

pub fn measure_thdn_db(x: &[f64], sr: u32, freq: f64, trim: f64) -> f64 {
    let n = x.len();
    let mut ss = 0.0f64;
    let mut sc = 0.0f64;
    let mut cc = 0.0f64;
    let mut sy = 0.0f64;
    let mut cy = 0.0f64;
    let mut s1 = 0.0f64;
    let mut c1 = 0.0f64;
    let mut y1 = 0.0f64;
    for i in 0..n {
        let t = i as f64 / sr as f64;
        let w = 2.0 * PI * freq * t;
        let sv = w.sin();
        let cv = w.cos();
        let y = x[i];
        ss += sv * sv;
        sc += sv * cv;
        cc += cv * cv;
        sy += sv * y;
        cy += cv * y;
        s1 += sv;
        c1 += cv;
        y1 += y;
    }
    let nf = n as f64;
    let a = [[ss, sc, s1], [sc, cc, c1], [s1, c1, nf]];
    let b = [sy, cy, y1];
    let coef = solve3(a, b);
    let k = (trim * sr as f64) as usize;
    let trim_edges = n > 2 * k + 16;
    let (start, end) = if trim_edges { (k, n - k) } else { (0, n) };
    let mut res_energy = 0.0f64;
    let mut sig_energy = 0.0f64;
    let mut count = 0.0f64;
    for i in start..end {
        let t = i as f64 / sr as f64;
        let w = 2.0 * PI * freq * t;
        let fit = coef[0] * w.sin() + coef[1] * w.cos() + coef[2];
        let r = x[i] - fit;
        res_energy += r * r;
        sig_energy += x[i] * x[i];
        count += 1.0;
    }
    let res_mean = res_energy / count.max(1.0);
    let sig_mean = sig_energy / count.max(1.0);
    10.0 * (res_mean.max(1e-30) / sig_mean.max(1e-30)).log10()
}

// ---------------------------------------------------------------------------
// ITU-R BS.1770-4 loudness
// ---------------------------------------------------------------------------

/// Two K-weighting biquads (high-shelf 1.68 kHz +4 dB, HP 38.135 Hz) in
/// transposed direct-form II coefficients: [b0,b1,b2,a1,a2].
pub fn k_weight_coeffs(sr: u32) -> [[f64; 5]; 2] {
    let fs = sr as f64;
    // Stage 1: high-shelf
    let f0 = 1681.974450955533;
    let gdb = 3.999843853973347;
    let q = 0.7071752369554196;
    let big_a = 10.0f64.powf(gdb / 40.0);
    let w0 = 2.0 * PI * f0 / fs;
    let alpha = w0.sin() / (2.0 * q);
    let b0 = big_a * ((big_a + 1.0) + (big_a - 1.0) * w0.cos() + 2.0 * big_a.sqrt() * alpha);
    let b1 = -2.0 * big_a * ((big_a - 1.0) + (big_a + 1.0) * w0.cos());
    let b2 = big_a * ((big_a + 1.0) + (big_a - 1.0) * w0.cos() - 2.0 * big_a.sqrt() * alpha);
    let a0 = (big_a + 1.0) - (big_a - 1.0) * w0.cos() + 2.0 * big_a.sqrt() * alpha;
    let a1 = 2.0 * ((big_a - 1.0) - (big_a + 1.0) * w0.cos());
    let a2 = (big_a + 1.0) - (big_a - 1.0) * w0.cos() - 2.0 * big_a.sqrt() * alpha;
    let shelf = [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
    // Stage 2: high-pass
    let f0 = 38.13547087602444;
    let q = 0.5003270373238773;
    let w0 = 2.0 * PI * f0 / fs;
    let alpha = w0.sin() / (2.0 * q);
    let cw = w0.cos();
    let b0 = (1.0 + cw) / 2.0;
    let b1 = -(1.0 + cw);
    let b2 = (1.0 + cw) / 2.0;
    let a0 = 1.0 + alpha;
    let a1 = -2.0 * cw;
    let a2 = 1.0 - alpha;
    let hp = [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
    [shelf, hp]
}

fn biquad_apply(x: &[f64], c: &[f64; 5]) -> Vec<f64> {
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

pub fn k_weight(x: &[f64], sr: u32) -> Vec<f64> {
    let coeffs = k_weight_coeffs(sr);
    let y = biquad_apply(x, &coeffs[0]);
    biquad_apply(&y, &coeffs[1])
}

pub fn prefix_sq(y: &[f64]) -> Vec<f64> {
    let mut p = vec![0.0f64; y.len() + 1];
    let mut s = 0.0f64;
    for (i, v) in y.iter().enumerate() {
        s += v * v;
        p[i + 1] = s;
    }
    p
}

pub fn integrated_loudness_channels(ch: &[Vec<f64>], sr: u32) -> f64 {
    if ch.is_empty() || ch[0].is_empty() {
        return -120.0;
    }
    let block = (0.4 * sr as f64) as usize;
    let step = (0.1 * sr as f64) as usize;
    let max_len = ch.iter().map(|c| c.len()).max().unwrap_or(0);
    let n = max_len.max(block);
    let n_blocks = 1 + (n - block) / step.max(1);
    let mut power = vec![0.0f64; n_blocks];
    for c in ch {
        let y = k_weight(c, sr);
        let mut pre = prefix_sq(&y);
        // zero-pad short signals to one block (matching the Python reference)
        if y.len() < block {
            let pad = vec![0.0; block - y.len()];
            let mut full = y.clone();
            full.extend_from_slice(&pad);
            pre = prefix_sq(&full);
        }
        let ylen = pre.len() - 1;
        for b in 0..n_blocks {
            let s = b * step;
            let e = (s + block).min(ylen);
            if s >= ylen {
                break;
            }
            let energy = pre[e] - pre[s];
            power[b] += energy / block as f64;
        }
    }
    let lufs: Vec<f64> = power
        .iter()
        .map(|&p| -0.691 + 10.0 * p.max(1e-20).log10())
        .collect();
    let keep: Vec<usize> = (0..power.len()).filter(|&i| lufs[i] > -70.0).collect();
    if keep.is_empty() {
        return -120.0;
    }
    let mean_keep: f64 = keep.iter().map(|&i| power[i]).sum::<f64>() / keep.len() as f64;
    let rel = (-0.691 + 10.0 * mean_keep.max(1e-20).log10()) - 10.0;
    let keep2: Vec<usize> = keep.iter().copied().filter(|&i| lufs[i] > rel).collect();
    let idx: &Vec<usize> = if keep2.is_empty() { &keep } else { &keep2 };
    let mean2: f64 = idx.iter().map(|&i| power[i]).sum::<f64>() / idx.len() as f64;
    -0.691 + 10.0 * mean2.max(1e-20).log10()
}

pub fn integrated_loudness(sig: &Signal) -> f64 {
    integrated_loudness_channels(&sig.ch, sig.sr)
}

pub fn short_term_max(sig: &Signal) -> f64 {
    if sig.is_empty() {
        return -120.0;
    }
    let sr = sig.sr;
    let block = (3.0 * sr as f64) as usize;
    let step = (0.5 * sr as f64) as usize;
    if sig.frames() < block {
        return integrated_loudness(sig);
    }
    let mut power = vec![0.0f64; 1 + (sig.frames() - block) / step];
    for c in &sig.ch {
        let y = k_weight(c, sr);
        let pre = prefix_sq(&y);
        for (b, p) in power.iter_mut().enumerate() {
            let s = b * step;
            *p += (pre[s + block] - pre[s]) / block as f64;
        }
    }
    power
        .iter()
        .map(|&p| -0.691 + 10.0 * p.max(1e-20).log10())
        .fold(f64::NEG_INFINITY, f64::max)
}

/// True peak (4x oversampled, Kaiser beta=12) in dBTP.
pub fn true_peak_dbtp(sig: &Signal) -> f64 {
    if sig.is_empty() {
        return -240.0;
    }
    let mut peak = 0.0f64;
    for c in &sig.ch {
        let up = resample_poly_1d(c, 4, 1, 12.0);
        for v in up {
            let a = v.abs();
            if a > peak {
                peak = a;
            }
        }
    }
    20.0 * peak.max(1e-12).log10()
}

pub fn loudness_measure(sig: &Signal) -> LoudnessResult {
    LoudnessResult {
        integrated_lufs: integrated_loudness(sig),
        true_peak_dbtp: true_peak_dbtp(sig),
        short_term_max_lufs: short_term_max(sig),
    }
}

// ---------------------------------------------------------------------------
// True-peak look-ahead limiter (4x oversampled control grid)
// ---------------------------------------------------------------------------

fn limiter_inner(sig: &Signal, ceiling_dbtp: f64, lookahead_ms: f64, release_ms: f64, margin_db: f64) -> Signal {
    let sr = sig.sr;
    let os_sr = sr as f64 * 4.0;
    let ceiling = 10.0f64.powf((ceiling_dbtp - margin_db) / 20.0);
    // 4x oversampled copy
    let up: Vec<Vec<f64>> = sig
        .ch
        .iter()
        .map(|c| resample_poly_1d(c, 4, 1, 12.0))
        .collect();
    let n_up = up[0].len();
    let mut peak = vec![0.0f64; n_up];
    for c in &up {
        for (i, v) in c.iter().enumerate() {
            let a = v.abs();
            if a > peak[i] {
                peak[i] = a;
            }
        }
    }
    let need: Vec<f64> = peak
        .iter()
        .map(|&p| (ceiling / p.max(1e-12)).min(1.0))
        .collect();
    if need.iter().cloned().fold(1.0f64, f64::min) >= 1.0 {
        return sig.clone(); // bit-exact passthrough
    }
    let la = ((lookahead_ms * 1e-3 * os_sr) as usize).max(1);
    // forward-looking minimum over [i, i+la-1], clamped at the end
    let mut g = vec![1.0f64; n_up];
    {
        // monotonic deque for O(n) sliding-window minimum
        let mut dq: std::collections::VecDeque<usize> = std::collections::VecDeque::new();
        for i in 0..n_up {
            while let Some(&b) = dq.back() {
                if need[b] >= need[i] {
                    dq.pop_back();
                } else {
                    break;
                }
            }
            dq.push_back(i);
            while let Some(&f) = dq.front() {
                if f + la <= i {
                    dq.pop_front();
                } else {
                    break;
                }
            }
            // output at index i-la+1 becomes known
            if i + 1 >= la {
                let out_idx = i + 1 - la;
                g[out_idx] = need[*dq.front().unwrap()];
            }
        }
        let last = *dq.front().unwrap_or(&(n_up - 1));
        let _ = last;
        for i in (n_up.saturating_sub(la - 1))..n_up {
            // remaining tail: min over available forward window (clamped)
            let end = (i + la).min(n_up);
            let mut m = 1.0f64;
            for v in &need[i..end] {
                if *v < m {
                    m = *v;
                }
            }
            g[i] = m;
        }
    }
    let rel = (-1.0 / (release_ms * 1e-3 * os_sr)).exp();
    let ctrl = 32usize;
    let n = g.len();
    let nb = (n + ctrl - 1) / ctrl;
    let mut blocks = vec![1.0f64; nb];
    for b in 0..nb {
        let s = b * ctrl;
        let e = (s + ctrl).min(n);
        let mut m = 1.0f64;
        for v in &g[s..e] {
            if *v < m {
                m = *v;
            }
        }
        blocks[b] = m;
    }
    let mut release_blocks = vec![1.0f64; nb];
    let mut prev = 1.0f64;
    let rel_b = rel.powi(ctrl as i32);
    for i in 0..nb {
        let t = blocks[i];
        if t < prev {
            prev = t;
        } else {
            prev = 1.0 - (1.0 - prev) * rel_b;
            if prev > t {
                prev = t;
            }
        }
        release_blocks[i] = prev;
    }
    // linear interpolation from block centers (matching np.interp)
    let centers: Vec<f64> = (0..nb).map(|i| (i as f64 + 0.5) * ctrl as f64).collect();
    let mut g_s = vec![1.0f64; n];
    for i in 0..n {
        let x = i as f64;
        if x <= centers[0] {
            g_s[i] = release_blocks[0];
        } else if x >= centers[nb - 1] {
            g_s[i] = release_blocks[nb - 1];
        } else {
            // binary search for segment
            let mut lo = 0usize;
            let mut hi = nb - 1;
            while hi - lo > 1 {
                let mid = (lo + hi) / 2;
                if centers[mid] <= x {
                    lo = mid;
                } else {
                    hi = mid;
                }
            }
            let frac = (x - centers[lo]) / (centers[hi] - centers[lo]);
            g_s[i] = release_blocks[lo] + frac * (release_blocks[hi] - release_blocks[lo]);
        }
    }
    let g_final: Vec<f64> = (0..n).map(|i| g_s[i].min(need[i])).collect();
    let mut y_up = vec![vec![0.0f64; n_up]; sig.nch()];
    for (c, src) in up.iter().enumerate() {
        let dst = &mut y_up[c];
        for i in 0..n_up {
            dst[i] = src[i] * g_final[i];
        }
    }
    let out_ch: Vec<Vec<f64>> = y_up
        .iter()
        .map(|c| {
            let d = resample_poly_1d(c, 1, 4, 12.0);
            d[..sig.frames().min(d.len())].to_vec()
        })
        .collect();
    let y = Signal { sr, ch: out_ch };
    let tp = true_peak_dbtp(&y);
    if tp > ceiling_dbtp && margin_db < 1.0 {
        return limiter_inner(sig, ceiling_dbtp, lookahead_ms, release_ms,
                             margin_db + (tp - ceiling_dbtp) + 0.05);
    }
    y
}

pub fn true_peak_limiter(sig: &Signal, ceiling_dbtp: f64) -> Signal {
    limiter_inner(sig, ceiling_dbtp, 5.0, 80.0, 0.0)
}

pub fn loudness_gain_db(feat: &TrackFeatures, target_lufs: f64) -> f64 {
    (target_lufs - feat.lufs_integrated).clamp(-12.0, 12.0)
}

// ---------------------------------------------------------------------------
// Crossover + bass swap
// ---------------------------------------------------------------------------

fn butter_lp_q(sr: u32, fc: f64, q: f64) -> [f64; 5] {
    let k = (PI * fc / sr as f64).tan();
    let norm = 1.0 / (1.0 + k / q + k * k);
    let b0 = k * k * norm;
    [b0, 2.0 * b0, b0, 2.0 * (k * k - 1.0) * norm, (1.0 - k / q + k * k) * norm]
}

fn butter_hp_q(sr: u32, fc: f64, q: f64) -> [f64; 5] {
    let k = (PI * fc / sr as f64).tan();
    let norm = 1.0 / (1.0 + k / q + k * k);
    [norm, -2.0 * norm, norm, 2.0 * (k * k - 1.0) * norm, (1.0 - k / q + k * k) * norm]
}

pub fn crossover_1d(x: &[f64], sr: u32, fc: f64) -> (Vec<f64>, Vec<f64>) {
    // 4th-order Butterworth low-pass as two biquads (Q1, Q2), complementary high
    let s1 = butter_lp_q(sr, fc, 0.541196100146197);
    let s2 = butter_lp_q(sr, fc, 1.3065629648763766);
    let y1 = biquad_apply(x, &s1);
    let low = biquad_apply(&y1, &s2);
    let high: Vec<f64> = x.iter().zip(low.iter()).map(|(a, b)| a - b).collect();
    (low, high)
}

pub fn crossover_sig(sig: &Signal, fc: f64) -> (Signal, Signal) {
    let mut lows = Vec::with_capacity(sig.nch());
    let mut highs = Vec::with_capacity(sig.nch());
    for c in &sig.ch {
        let (l, h) = crossover_1d(c, sig.sr, fc);
        lows.push(l);
        highs.push(h);
    }
    (Signal { sr: sig.sr, ch: lows }, Signal { sr: sig.sr, ch: highs })
}

pub fn bass_swap_curves(
    n: usize,
    swap_center: f64,
    swap_width: f64,
) -> (Vec<f64>, Vec<f64>, Vec<f64>, Vec<f64>) {
    let m = n.max(2);
    let lo0 = swap_center - swap_width / 2.0;
    let lo1 = swap_center + swap_width / 2.0;
    let denom = (lo1 - lo0).max(1e-9);
    let mut ga_lo = Vec::with_capacity(n);
    let mut gb_lo = Vec::with_capacity(n);
    let mut ga_hi = Vec::with_capacity(n);
    let mut gb_hi = Vec::with_capacity(n);
    for i in 0..n {
        let t = if n <= 1 { 0.0 } else { i as f64 / (m as f64 - 1.0) };
        let theta = t * PI / 2.0;
        ga_hi.push(theta.cos());
        gb_hi.push(theta.sin());
        let u = ((t - lo0) / denom).clamp(0.0, 1.0);
        let phi = u * PI / 2.0;
        ga_lo.push(phi.cos());
        gb_lo.push(phi.sin());
    }
    (ga_lo, gb_lo, ga_hi, gb_hi)
}

pub fn blend_overlap(a: &Signal, b: &Signal, plan: &TransitionPlan, fc: f64) -> Signal {
    let n = a.frames().min(b.frames());
    let (ga_lo, gb_lo, ga_hi, gb_hi) = bass_swap_curves(n, plan.bass_swap_center, 0.18);
    let a = a.slice(0, n);
    let b = b.slice(0, n);
    let (a_low, a_high) = crossover_sig(&a, fc);
    let (b_low, b_high) = crossover_sig(&b, fc);
    let mut ch = Vec::with_capacity(a.nch().max(b.nch()));
    for c in 0..a.nch() {
        let mut out = vec![0.0; n];
        for i in 0..n {
            out[i] = a_low.ch[c][i] * ga_lo[i]
                + b_low.ch[c][i] * gb_lo[i]
                + a_high.ch[c][i] * ga_hi[i]
                + b_high.ch[c][i] * gb_hi[i];
        }
        ch.push(out);
    }
    Signal { sr: a.sr, ch }
}

// ---------------------------------------------------------------------------
// WSOLA time stretch (centre-aligned, transient-locked, 24 kHz NCC search)
// ---------------------------------------------------------------------------

fn local_rms(x: &[f64], start: usize, len: usize) -> f64 {
    let s = start.min(x.len());
    let e = (s + len).min(x.len());
    if e <= s {
        return 1e-10;
    }
    let mut acc = 0.0f64;
    for v in &x[s..e] {
        acc += v * v;
    }
    ((acc / (e - s) as f64) + 1e-20).sqrt()
}

pub fn detect_transients(sig: &Signal, frame: usize, hop: usize, rise_db: f64) -> Vec<bool> {
    let mono = sig.mono();
    let n = if mono.len() <= frame { 1 } else { (mono.len() - frame) / hop + 1 };
    let mut db = vec![0.0f64; n];
    for i in 0..n {
        let e = local_rms(&mono, i * hop, frame);
        db[i] = 20.0 * e.max(1e-9).log10();
    }
    let lookback = (((0.03 * sig.sr as f64) / hop as f64) as usize).max(1);
    let mut rise = vec![false; n];
    for i in lookback..n {
        let mut prev = f64::INFINITY;
        for v in &db[i - lookback..i] {
            if *v < prev {
                prev = *v;
            }
        }
        if db[i] - prev > rise_db && db[i] > -50.0 {
            rise[i] = true;
        }
    }
    rise
}

pub fn wsola_stretch(
    sig: &Signal,
    stretch: f64,
    frame: usize,
    hop: usize,
    search_ms: f64,
    transient_preserve: bool,
) -> Signal {
    if (stretch - 1.0).abs() < 1e-6 {
        return sig.clone();
    }
    let sr = sig.sr;
    let ch_n = sig.nch();
    let n_in = sig.frames();
    let mono = sig.mono();
    let pad = frame / 2;
    let n_out = round_even(n_in as f64 / stretch) as usize;
    let total = n_out + frame + 2 * pad;
    let mut out = vec![vec![0.0f64; total]; ch_n];
    let mut norm = vec![0.0f64; total];
    let win = hann_periodic(frame);
    let search = ((search_ms * 1e-3 * sr as f64) as usize).max(1);
    let dec = (sr as usize / 24000).max(1);
    let mono_d: Vec<f64> = mono.iter().step_by(dec).copied().collect();
    let hop_d = (hop / dec).max(1);
    let search_d = (search / dec).max(1);
    let trans = if transient_preserve { detect_transients(sig, 512, 256, 6.0) } else { Vec::new() };
    let trans_hop = 256usize;
    let n_frames = n_out / hop + 2;
    let mut prev_center: usize = 0;
    // prefix sums for fast candidate mean/variance in the decimated domain
    let nd = mono_d.len();
    let mut pre = vec![0.0f64; nd + 1];
    let mut pre2 = vec![0.0f64; nd + 1];
    for i in 0..nd {
        pre[i + 1] = pre[i] + mono_d[i];
        pre2[i + 1] = pre2[i] + mono_d[i] * mono_d[i];
    }

    for m in 0..n_frames {
        let centre_out = m * hop;
        let target = round_even(m as f64 * hop as f64 * stretch) as isize;
        if target < 0 || target as usize >= n_in {
            break;
        }
        let target = target as usize;
        let best: usize = if m == 0 {
            target
        } else if !trans.is_empty() && trans[(target / trans_hop).min(trans.len() - 1)] {
            target
        } else {
            let nat_start = prev_center + hop;
            let nat_d = nat_start / dec;
            let ok = nat_d + hop_d <= mono_d.len();
            if !ok || local_rms(&mono_d, nat_d, hop_d) < 1e-4 {
                target
            } else {
                // build centred natural continuation segment
                let nat_slice = &mono_d[nat_d..nat_d + hop_d];
                let nat_mean: f64 = nat_slice.iter().sum::<f64>() / hop_d as f64;
                let mut nat_c = vec![0.0f64; hop_d];
                let mut nat_norm2 = 0.0f64;
                for j in 0..hop_d {
                    let v = nat_slice[j] - nat_mean;
                    nat_c[j] = v;
                    nat_norm2 += v * v;
                }
                let nat_norm = nat_norm2.sqrt() + 1e-9;
                let t_d = (target / dec) as isize;
                let lo = 0isize.max(t_d - search_d as isize);
                let hi = (nd as isize - hop_d as isize).max(0).min(t_d + search_d as isize);
                if lo > hi {
                    target
                } else {
                    let cands: Vec<isize> = (lo..=hi).collect();
                    let eval = |c: isize| -> f64 {
                        let ci = c as usize;
                        let sum = pre[ci + hop_d] - pre[ci];
                        let sumsq = pre2[ci + hop_d] - pre2[ci];
                        let mean = sum / hop_d as f64;
                        let denom = (sumsq - hop_d as f64 * mean * mean).max(0.0).sqrt() * nat_norm + 1e-9;
                        let mut dot = 0.0f64;
                        let slice = &mono_d[ci..ci + hop_d];
                        for j in 0..hop_d {
                            dot += (slice[j] - mean) * nat_c[j];
                        }
                        dot / denom - 0.02 * ((c - t_d).abs() as f64) / (search_d.max(1) as f64)
                    };
                    let scores: Vec<f64> = if cands.len() >= 256 {
                        cands.iter().map(|&c| eval(c)).collect()
                    } else {
                        cands.iter().map(|&c| eval(c)).collect()
                    };
                    let mut best_idx = 0usize;
                    let mut best_val = f64::NEG_INFINITY;
                    for (i, &v) in scores.iter().enumerate() {
                        if v > best_val {
                            best_val = v;
                            best_idx = i;
                        }
                    }
                    (cands[best_idx] * dec as isize).max(0) as usize
                }
            }
        };
        let best = best.min(n_in.saturating_sub(1));
        let a0 = best as isize - pad as isize;
        let o0 = centre_out;
        let src0 = a0.max(0) as usize;
        let src1 = (a0 + frame as isize).min(n_in as isize).max(0) as usize;
        if o0 + frame > out[0].len() {
            let extra = o0 + frame - out[0].len();
            for c in out.iter_mut() {
                c.extend(std::iter::repeat(0.0).take(extra));
            }
            norm.extend(std::iter::repeat(0.0).take(extra));
        }
        let _ = src0;
        let _ = src1;
        for p in 0..frame {
            let src = a0 + p as isize;
            if src < 0 || src >= n_in as isize {
                continue;
            }
            let w = win[p];
            let si = src as usize;
            for ch in 0..ch_n {
                out[ch][o0 + p] += sig.ch[ch][si] * w;
            }
            norm[o0 + p] += w;
        }
        prev_center = best;
    }
    // normalise and trim
    let out_len = norm.len().min(out[0].len());
    let mut res_ch = vec![vec![0.0f64; n_out]; ch_n];
    for c in 0..ch_n {
        for i in 0..n_out {
            let idx = pad + i;
            if idx < out_len {
                let nv = norm[idx].max(1e-6);
                res_ch[c][i] = out[c][idx] / nv;
            }
        }
    }
    Signal { sr, ch: res_ch }
}

// ---------------------------------------------------------------------------
// Loop ratchet, reverb, delay, downmix
// ---------------------------------------------------------------------------

pub fn loop_ratchet(loop_seg: &Signal, beat_samples: usize, divisions: &[f64], xfade_ms: f64) -> Signal {
    let sr = loop_seg.sr;
    let ch_n = loop_seg.nch();
    let xf = (((xfade_ms * 1e-3) * sr as f64) as usize).max(1);
    let mut pieces: Vec<Signal> = Vec::new();
    for &div in divisions {
        let take = ((beat_samples as f64 * div) as usize).max(1);
        let mut seg = loop_seg.slice(0, take.min(loop_seg.frames()));
        let n = seg.frames();
        let fade_len = if n >= xf {
            xf.min(n)
        } else {
            n.min(xf).max(1)
        };
        let fade: Vec<f64> = if n >= xf {
            let whole = hann_periodic(xf * 2);
            whole[..xf].to_vec()
        } else {
            let m = fade_len.max(1);
            (0..m).map(|i| if m <= 1 { 0.0 } else { i as f64 / (m as f64 - 1.0) }).collect()
        };
        let fl = fade.len();
        for c in 0..ch_n {
            for j in 0..fl.min(n) {
                seg.ch[c][j] *= fade[j];
            }
            for j in 0..fl.min(n) {
                if n >= j {
                    seg.ch[c][n - fl + j] *= fade[fl - 1 - j];
                }
            }
        }
        pieces.push(seg);
    }
    let refs: Vec<&Signal> = pieces.iter().collect();
    let mut ch = vec![Vec::new(); ch_n];
    for p in refs {
        for c in 0..ch_n {
            ch[c].extend_from_slice(&p.ch[c]);
        }
    }
    Signal { sr, ch }
}

pub fn fft_convolve(a: &[f64], b: &[f64]) -> Vec<f64> {
    if a.is_empty() || b.is_empty() {
        return vec![];
    }
    let n = a.len() + b.len() - 1;
    let size = n.next_power_of_two();
    let mut fa: Vec<Complex64> = vec![Complex64::new(0.0, 0.0); size];
    let mut fb: Vec<Complex64> = vec![Complex64::new(0.0, 0.0); size];
    for (i, &v) in a.iter().enumerate() {
        fa[i].re = v;
    }
    for (i, &v) in b.iter().enumerate() {
        fb[i].re = v;
    }
    let mut planner = FftPlanner::<f64>::new();
    let fwd = planner.plan_fft_forward(size);
    let inv = planner.plan_fft_inverse(size);
    fwd.process(&mut fa);
    fwd.process(&mut fb);
    for i in 0..size {
        fa[i] *= fb[i];
    }
    inv.process(&mut fa);
    let scale = 1.0 / size as f64;
    (0..n).map(|i| fa[i].re * scale).collect()
}

struct Rng {
    state: u64,
}

impl Rng {
    fn new(seed: u64) -> Self {
        Self { state: seed.wrapping_add(0x9E3779B97F4A7C15) }
    }
    fn next_u64(&mut self) -> u64 {
        let mut z = self.state;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58476D1CE4E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D049BB133111EB);
        self.state = z;
        z ^ (z >> 31)
    }
    fn next_f64(&mut self) -> f64 {
        (self.next_u64() >> 11) as f64 / (1u64 << 53) as f64
    }
    fn next_normal(&mut self) -> f64 {
        let u1 = self.next_f64().max(1e-12);
        let u2 = self.next_f64();
        (-2.0 * u1.ln()).sqrt() * (2.0 * PI * u2).cos()
    }
}

pub fn reverb_ir(sr: u32, decay_s: f64, predelay_ms: f64, seed: u64, channels: usize) -> Vec<Vec<f64>> {
    let n = (decay_s * sr as f64) as usize;
    let mut rng = Rng::new(seed);
    let mut ir = vec![vec![0.0f64; n]; channels];
    for i in 0..n {
        let t = i as f64 / sr as f64;
        let env = (-6.9 * t / decay_s).exp();
        for c in 0..channels {
            ir[c][i] = rng.next_normal() * env;
        }
    }
    // approximate scipy butter(2, [250, 6500], 'band') with HP+LP biquad cascade
    let hp = butter_hp_q(sr, 250.0, 0.7071067811865476);
    let lp = butter_lp_q(sr, 6500.0f64.min(0.45 * sr as f64 / 2.0), 0.7071067811865476);
    for c in 0..channels {
        let y = biquad_apply(&ir[c], &hp);
        ir[c] = biquad_apply(&y, &lp);
    }
    let pre = ((predelay_ms * 1e-3) * sr as f64) as usize;
    for c in 0..channels {
        let mut v = vec![0.0; pre];
        v.extend_from_slice(&ir[c]);
        let rms: f64 = v.iter().map(|x| x * x).sum::<f64>().sqrt() + 1e-9;
        for x in v.iter_mut() {
            *x /= rms;
        }
        ir[c] = v;
    }
    ir
}

pub fn apply_reverb(sig: &Signal, wet: f64, decay_s: f64) -> Signal {
    if wet <= 1e-6 {
        return sig.clone();
    }
    let ir = reverb_ir(sig.sr, decay_s, 18.0, 7, sig.nch());
    let n = sig.frames();
    let mut out_ch = Vec::with_capacity(sig.nch());
    for c in 0..sig.nch() {
        let conv = fft_convolve(&sig.ch[c], &ir[c]);
        let mut v = vec![0.0; n];
        for i in 0..n {
            let w = if i < conv.len() { conv[i] } else { 0.0 };
            v[i] = sig.ch[c][i] * (1.0 - 0.25 * wet) + w * wet;
        }
        out_ch.push(v);
    }
    Signal { sr: sig.sr, ch: out_ch }
}

pub fn apply_delay(sig: &Signal, wet: f64, delay_s: f64, feedback: f64, taps: usize) -> Signal {
    if wet <= 1e-6 {
        return sig.clone();
    }
    let n = sig.frames();
    let ch_n = sig.nch();
    let d = ((delay_s * sig.sr as f64) as usize).max(1);
    let mut out = sig.ch.clone();
    for k in 1..=taps {
        let g = wet * feedback.powi((k - 1) as i32);
        if k * d >= n {
            break;
        }
        if ch_n == 2 {
            let src = if k % 2 == 1 { 1usize } else { 0usize };
            for i in k * d..n {
                out[0][i] += g * sig.ch[src][i - k * d];
                out[1][i] += g * sig.ch[1 - src][i - k * d];
            }
        } else {
            for c in 0..ch_n {
                for i in k * d..n {
                    out[c][i] += g * sig.ch[c][i - k * d];
                }
            }
        }
    }
    Signal { sr: sig.sr, ch: out }
}

pub fn channel_layout(channels: usize) -> String {
    match channels {
        1 => "mono".to_string(),
        2 => "stereo".to_string(),
        6 => "5.1".to_string(),
        8 => "7.1".to_string(),
        other => format!("{other}.0"),
    }
}

pub fn downmix_to_stereo(sig: &Signal) -> Signal {
    let n = sig.frames();
    let ch = sig.nch();
    if ch == 2 {
        return sig.clone();
    }
    if ch == 1 {
        return Signal { sr: sig.sr, ch: vec![sig.ch[0].clone(), sig.ch[0].clone()] };
    }
    let k = 0.7071067811865476;
    let mut l = vec![0.0; n];
    let mut r = vec![0.0; n];
    for i in 0..n {
        l[i] = sig.ch[0][i];
        r[i] = sig.ch[1][i];
    }
    if ch == 6 {
        for i in 0..n {
            l[i] += k * sig.ch[2][i] + k * sig.ch[4][i];
            r[i] += k * sig.ch[2][i] + k * sig.ch[5][i];
        }
    } else if ch == 8 {
        for i in 0..n {
            l[i] += k * sig.ch[2][i] + k * sig.ch[4][i] + k * sig.ch[6][i];
            r[i] += k * sig.ch[2][i] + k * sig.ch[5][i] + k * sig.ch[7][i];
        }
    } else {
        for i in 0..n {
            for c in 2..ch {
                if c % 2 == 0 {
                    l[i] += k * sig.ch[c][i];
                } else {
                    r[i] += k * sig.ch[c][i];
                }
            }
        }
    }
    Signal { sr: sig.sr, ch: vec![l, r] }
}

/// Linear-interpolation percentile (matches `numpy.percentile(..., method="linear")`).
pub fn percentile(mut data: Vec<f64>, p: f64) -> f64 {
    if data.is_empty() {
        return 0.0;
    }
    data.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let n = data.len();
    let k = (p / 100.0) * (n as f64 - 1.0);
    let i = k.floor().max(0.0) as usize;
    let frac = k - i as f64;
    if i + 1 >= n {
        data[n - 1]
    } else {
        data[i] + frac * (data[i + 1] - data[i])
    }
}
