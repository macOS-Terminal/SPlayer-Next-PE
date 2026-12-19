//! Planar audio buffer and WAV I/O (PCM 16/24/32-bit and IEEE float32).

/// Planar float64 signal: one `Vec<f64>` per channel, all equal length.
#[derive(Clone, Debug, Default)]
pub struct Signal {
    pub sr: u32,
    pub ch: Vec<Vec<f64>>,
}

impl Signal {
    pub fn new(sr: u32, channels: usize, frames: usize) -> Self {
        Self { sr, ch: vec![vec![0.0; frames]; channels] }
    }

    pub fn from_channels(sr: u32, ch: Vec<Vec<f64>>) -> Self {
        Self { sr, ch }
    }

    pub fn from_mono(sr: u32, data: Vec<f64>) -> Self {
        Self { sr, ch: vec![data] }
    }

    pub fn from_interleaved(sr: u32, channels: usize, data: &[f64]) -> Self {
        let frames = if channels == 0 { 0 } else { data.len() / channels };
        let mut ch = vec![vec![0.0; frames]; channels];
        for i in 0..frames {
            for c in 0..channels {
                ch[c][i] = data[i * channels + c];
            }
        }
        Self { sr, ch }
    }

    pub fn frames(&self) -> usize {
        self.ch.first().map(|v| v.len()).unwrap_or(0)
    }

    pub fn nch(&self) -> usize {
        self.ch.len()
    }

    pub fn is_empty(&self) -> bool {
        self.frames() == 0
    }

    pub fn to_interleaved(&self) -> Vec<f64> {
        let n = self.frames();
        let nc = self.nch();
        let mut out = vec![0.0; n * nc];
        for i in 0..n {
            for c in 0..nc {
                out[i * nc + c] = self.ch[c][i];
            }
        }
        out
    }

    pub fn mono(&self) -> Vec<f64> {
        let n = self.frames();
        if self.nch() == 0 {
            return vec![];
        }
        if self.nch() == 1 {
            return self.ch[0].clone();
        }
        let inv = 1.0 / self.nch() as f64;
        let mut m = vec![0.0; n];
        for c in &self.ch {
            for (i, v) in c.iter().enumerate() {
                m[i] += v * inv;
            }
        }
        m
    }

    pub fn slice(&self, start: usize, end: usize) -> Self {
        let n = self.frames();
        let s = start.min(n);
        let e = end.clamp(s, n);
        Self { sr: self.sr, ch: self.ch.iter().map(|c| c[s..e].to_vec()).collect() }
    }

    pub fn slice_sec(&self, t0: f64, t1: f64) -> Self {
        let n = self.frames();
        let s = ((t0 * self.sr as f64).round() as isize).clamp(0, n as isize) as usize;
        let e = ((t1 * self.sr as f64).round() as isize).clamp(0, n as isize) as usize;
        self.slice(s, e.max(s))
    }

    pub fn scale(&self, gain: f64) -> Self {
        Self {
            sr: self.sr,
            ch: self.ch.iter().map(|c| c.iter().map(|v| v * gain).collect()).collect(),
        }
    }

    pub fn concat(parts: &[Signal], sr: u32, channels: usize) -> Self {
        let mut ch = vec![Vec::new(); channels];
        for p in parts {
            for c in 0..channels {
                if c < p.nch() {
                    ch[c].extend_from_slice(&p.ch[c]);
                } else {
                    ch[c].extend(std::iter::repeat(0.0).take(p.frames()));
                }
            }
        }
        Self { sr, ch }
    }

    /// Extend (or truncate) to `n` frames with zeros.
    pub fn fit(&self, n: usize) -> Self {
        let f = self.frames();
        let mut out = Self::new(self.sr, self.nch(), n);
        let m = f.min(n);
        for (c, dst) in out.ch.iter_mut().enumerate() {
            dst[..m].copy_from_slice(&self.ch[c][..m]);
        }
        out
    }

    /// 从交错排列的 f32 PCM 构建多声道浮点信号
    pub fn from_interleaved_f32(sr: u32, channels: usize, data: &[f32]) -> Self {
        let frames = if channels == 0 { 0 } else { data.len() / channels };
        let mut ch = vec![vec![0.0_f64; frames]; channels];
        for i in 0..frames {
            for c in 0..channels {
                ch[c][i] = f64::from(data[i * channels + c]);
            }
        }
        Self { sr, ch }
    }

    /// 导出为交错排列的 f32 PCM 供实时音频输出回调零分配读取
    pub fn to_interleaved_f32(&self) -> Vec<f32> {
        let n = self.frames();
        let nc = self.nch();
        let mut out = vec![0.0_f32; n * nc];
        for i in 0..n {
            for c in 0..nc {
                let v = self.ch[c][i];
                out[i * nc + c] = if v.is_finite() { v as f32 } else { 0.0 };
            }
        }
        out
    }
}
