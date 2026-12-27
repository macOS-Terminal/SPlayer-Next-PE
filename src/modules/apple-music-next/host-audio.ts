import { getBassPulse } from "@/services/audioFeatures";
import { getFftFrame, getSpectrumPowerFrame } from "@/services/playback";
import type { AppleMusicNextAudioSource } from "./types";

/** 宿主 Rust FFT 固定 128 个对数频段，覆盖 80–2000 Hz（见 native/audio-engine/src/dsp/fft.rs） */
const FFT_MIN_FREQ = 80;
const FFT_MAX_FREQ = 2000;
const FFT_BINS = 128;

/**
 * 标定后的原生 vDSP 线性功率尺度：
 * 20*log10(5e5)/120 ≈ 0.951（dB≈114），处于原生 SpectrumAnalysis 的 dB/120 工作区间且不截顶；
 * 节拍动态由三频段包络携带，不随录音整体音量差异而衰减归零
 */
const CALIBRATED_POWER_LEVEL = 5e5;

interface BandSpec {
  minHz: number;
  maxHz: number;
  threshold: number;
  gain: number;
  scale: number;
}

/** 低频直接采用与经典/AMLL 背景一致的 getBassPulse；中高频取各自频段的立体声包络 */
const MID_BAND: BandSpec = { minHz: 180, maxHz: 700, threshold: 0.14, gain: 1.7, scale: 0.85 };
const HIGH_BAND: BandSpec = { minHz: 700, maxHz: 2000, threshold: 0.1, gain: 2.4, scale: 0.8 };

/** 按与 audioFeatures 相同的对数边界求频段索引区间 [start, end) */
const findBandRange = (minHz: number, maxHz: number): [number, number] => {
  const logMin = Math.log(FFT_MIN_FREQ);
  const logMax = Math.log(FFT_MAX_FREQ);
  let start = FFT_BINS;
  let end = 0;
  for (let i = 0; i < FFT_BINS; i++) {
    const lo = Math.exp(logMin + ((logMax - logMin) * i) / FFT_BINS);
    const hi = Math.exp(logMin + ((logMax - logMin) * (i + 1)) / FFT_BINS);
    if (hi <= minHz || lo >= maxHz) continue;
    if (i < start) start = i;
    if (i + 1 > end) end = i + 1;
  }
  return start < end ? [start, end] : [0, 0];
};

const MID_RANGE = findBandRange(MID_BAND.minHz, MID_BAND.maxHz);
const HIGH_RANGE = findBandRange(HIGH_BAND.minHz, HIGH_BAND.maxHz);

/**
 * 从 80–2000 Hz 的 dB 归一化频谱（0..1）提取指定中/高频段包络：
 * 0.6*RMS + 0.4*峰值，阈值去底噪后乘增益，与 audioFeatures.getBassPulse 同一量纲思路
 */
const computeBandEnvelope = (
  ldata: readonly number[],
  rdata: readonly number[],
  range: [number, number],
  spec: BandSpec,
): number => {
  const [start, end] = range;
  if (start >= end) return 0;
  let sum = 0;
  let peak = 0;
  for (let i = start; i < end; i++) {
    const l = ldata[i] ?? 0;
    const r = rdata[i] ?? l;
    const v = (l + r) * 0.5;
    sum += v * v;
    if (v > peak) peak = v;
  }
  const count = end - start;
  const rms = Math.sqrt(sum / count);
  const energy = rms * 0.6 + peak * 0.4;
  const normalized = Math.max(0, (energy - spec.threshold) / (1 - spec.threshold));
  return Math.min(1, normalized * spec.gain);
};

/**
 * 创建宿主 Apple Music Next 音频源
 * - 若宿主原生库直接上报三频段快照则优先消费；
 * - 否则消费宿主 Rust FFT 每 50ms 推送的 128 段频谱（80–2000 Hz、归一化 dB）：
 *   低频用与经典/AMLL 背景一致的 getBassPulse（保证同一首歌鼓点响应一致明显），
 *   中高频分别取 180–700 / 700–2000 Hz 包络，避免旧实现把 130–493 Hz 误作中频导致中频长期顶在 0.74、
 *   高频通道死在 0.06，以及把归一化 dB 当线性幅度平方乘 1e7 造成 powerLevel 恒饱和。
 */
export const createHostAudioSource = (): AppleMusicNextAudioSource => {
  let fallbackSeq = 0;
  let lastLdataRef: readonly number[] | null = null;
  let lastRdataRef: readonly number[] | null = null;
  let lastBands: [number, number, number] = [0, 0, 0];
  let lastPower = 0;

  return () => {
    const nativeFrame = getSpectrumPowerFrame();
    if (nativeFrame.sequence > 0) {
      return {
        bands: nativeFrame.bands,
        powerLevel: nativeFrame.powerLevel,
        sequence: nativeFrame.sequence,
      };
    }

    const [ldata, rdata] = getFftFrame();
    if (!ldata || ldata.length === 0) return null;

    if (ldata !== lastLdataRef || rdata !== lastRdataRef) {
      lastLdataRef = ldata;
      lastRdataRef = rdata;
      const right = rdata && rdata.length > 0 ? rdata : ldata;

      const bass = getBassPulse([ldata, right]);
      const mid = computeBandEnvelope(ldata, right, MID_RANGE, MID_BAND);
      const high = computeBandEnvelope(ldata, right, HIGH_RANGE, HIGH_BAND);

      if (bass + mid + high < 1e-4) {
        lastBands = [0, 0, 0];
        lastPower = 0;
      } else {
        lastBands = [
          Math.min(1, bass * 1.1),
          Math.min(1, mid * MID_BAND.scale),
          Math.min(1, high * HIGH_BAND.scale),
        ];
        lastPower = CALIBRATED_POWER_LEVEL;
      }
      fallbackSeq++;
    }

    return {
      bands: lastBands,
      powerLevel: lastPower,
      sequence: fallbackSeq,
    };
  };
};
