use crate::dsp::{equalizer::Equalizer, tempo::StretchProcessor};

/// 四路声部独立处理后重组，避免变速后的完整混音与人声相减留下相位残差
pub(super) struct StemProcessors {
    sample_rate: u32,
    channels: u16,
    equalizers: [Equalizer; 4],
    tempos: Option<[StretchProcessor; 4]>,
    scratch: [Vec<f32>; 4],
    pub mix: Vec<f32>,
    initialized: bool,
    rate: f32,
}

impl StemProcessors {
    /// 为有限窗口建立与原曲相同格式的处理器（变速实例按需惰性创建，无变速时零额外内存与 CPU 开销）
    /// @param sample_rate - 输出采样率
    /// @param channels - 输出声道数
    pub fn new(sample_rate: u32, channels: u16) -> Self {
        Self {
            sample_rate,
            channels,
            equalizers: std::array::from_fn(|_| Equalizer::new(sample_rate, channels)),
            tempos: None,
            scratch: std::array::from_fn(|_| Vec::new()),
            rate: 1.0,
            mix: Vec::new(),
            initialized: false,
        }
    }

    /// 在原曲同一组参数锁内处理声部，避免变速和均衡器更新导致错位
    /// @param stems - 鼓、贝斯和人声的当前块
    /// @param original - 同一块已做响度处理的完整混音
    /// @param equalizer - 原曲均衡器参数
    /// @param tempo - 原曲变速参数
    /// @returns 实际启用声部变速时消耗的源交错采样数，未变速时返回空
    pub fn process(
        &mut self,
        stems: &mut [Vec<f32>; 3],
        original: &[f32],
        equalizer: &Equalizer,
        tempo: &StretchProcessor,
    ) -> Option<u64> {
        let rate = tempo.automix_rate();
        let needs_stretch = self.tempos.is_some()
            || !tempo.is_bypass()
            || (rate - 1.0).abs() >= 1e-4;
        if needs_stretch && self.tempos.is_none() {
            let sr = self.sample_rate;
            let ch = self.channels;
            self.tempos = Some(std::array::from_fn(|_| StretchProcessor::new(ch, sr)));
        }
        if !self.initialized {
            self.equalizers[3] = equalizer.clone();
            self.initialized = true;
        }
        let mut all_bypass = !equalizer.enabled();
        for index in 0..4 {
            let eq = &mut self.equalizers[index];
            eq.set_enabled(equalizer.enabled());
            if eq.band_gains_db() != equalizer.band_gains_db() {
                eq.set_band_gains(&equalizer.band_gains_db());
            }
            if eq.preamp_db() != equalizer.preamp_db() {
                eq.set_preamp_db(equalizer.preamp_db());
            }
            if let Some(tempos) = &mut self.tempos {
                let processor = &mut tempos[index];
                if processor.speed() != tempo.speed() {
                    processor.set_speed(tempo.speed());
                }
                if processor.pitch() != tempo.pitch() {
                    processor.set_pitch(tempo.pitch());
                }
                if processor.pitch_sync() != tempo.pitch_sync() {
                    processor.set_pitch_sync(tempo.pitch_sync());
                }
                if rate != self.rate {
                    processor.set_automix_live_rate(rate);
                }
                if !processor.is_bypass() {
                    all_bypass = false;
                }
            }
        }
        self.rate = rate;
        if all_bypass {
            self.mix.clear();
            self.mix.extend_from_slice(original);
            return None;
        }
        self.mix.clear();
        self.mix.extend(
            original
                .iter()
                .enumerate()
                .map(|(index, sample)| sample - stems.iter().map(|stem| stem[index]).sum::<f32>()),
        );
        let mut stretch_consumed = None;
        for (index, samples) in stems
            .iter_mut()
            .chain(std::iter::once(&mut self.mix))
            .enumerate()
        {
            let eq = &mut self.equalizers[index];
            if eq.enabled() {
                eq.process_interleaved(samples);
            }
            if let Some(tempos) = &mut self.tempos {
                let processor = &mut tempos[index];
                if !processor.is_bypass() {
                    self.scratch[index].clear();
                    let consumed = processor.process(samples, &mut self.scratch[index]);
                    if index == 3 {
                        stretch_consumed = Some(consumed);
                    }
                    std::mem::swap(samples, &mut self.scratch[index]);
                }
            }
        }
        for (index, sample) in self.mix.iter_mut().enumerate() {
            *sample += stems.iter().map(|stem| stem[index]).sum::<f32>();
        }
        stretch_consumed
    }

    /// 是否已激活四路声部独立变速
    /// @returns 已启用声部变速时返回 true
    pub fn has_active_tempo(&self) -> bool {
        self.tempos.is_some()
    }

    /// 排空与主路同样的变速尾音，保持最后一块采样对齐
    /// @returns 三路剩余的有效音频及对应源交错采样数
    pub fn flush(&mut self) -> (Box<[Vec<f32>; 3]>, u64) {
        let Some(tempos) = &mut self.tempos else {
            self.mix.clear();
            return (Box::new([Vec::new(), Vec::new(), Vec::new()]), 0);
        };
        let mut consumed = 0_u64;
        let [drums, bass, vocals, mut other] = std::array::from_fn(|index| {
            let mut samples = Vec::new();
            let count = tempos[index].flush_automix(&mut samples);
            if index == 3 {
                consumed = count;
            }
            samples
        });
        for (index, sample) in other.iter_mut().enumerate() {
            *sample += drums[index] + bass[index] + vocals[index];
        }
        self.mix = other;
        (Box::new([drums, bass, vocals]), consumed)
    }
}
