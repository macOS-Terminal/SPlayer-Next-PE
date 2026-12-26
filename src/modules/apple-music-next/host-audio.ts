import { getFftFrame, getSpectrumPowerFrame } from "@/services/playback";
import type { AppleMusicNextAudioSource } from "./types";

/**
 * 创建宿主 Apple Music Next 音频源
 * 优先消费 Rust 原生 4096 点 FFT 输出的三频段占比与线性功率（与原生 vDSP 尺度一致）
 * 若宿主运行的原生库尚未包含新字段，则回退使用 128 段频谱按对数频段近似分带计算，仍按新帧去重且不伪造节拍
 * @returns 供 createAppleMusicNext 使用的 audioSource 拉取函数
 */
export const createHostAudioSource = (): AppleMusicNextAudioSource => {
  let fallbackSeq = 0;
  let lastLdataRef: number[] | null = null;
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

    const [ldata] = getFftFrame();
    if (!ldata || ldata.length === 0) return null;

    if (ldata !== lastLdataRef) {
      lastLdataRef = ldata;
      let low = 0;
      let mid = 0;
      let high = 0;
      let sqSum = 0;
      for (let i = 0; i < ldata.length; i++) {
        const v = ldata[i];
        const e = v * v;
        sqSum += e;
        if (i < 19) low += e;
        else if (i < 75) mid += e;
        else high += e;
      }
      const bandTotal = low + mid + high;
      if (bandTotal > 1e-9) {
        lastBands = [low / bandTotal, mid / bandTotal, high / bandTotal];
      } else {
        lastBands = [0, 0, 0];
      }
      // ldata 为 [0,1] 归一化幅度；原生 vDSP powerLevel 为未归一化 4096 点功率和，
      // 用 1e7 标定使 20*log10(powerLevel) 落在 95~125 dB，dB/120 与原生三频段尺度一致
      lastPower = (sqSum / ldata.length) * 10000000;
      fallbackSeq++;
    }

    return {
      bands: lastBands,
      powerLevel: lastPower,
      sequence: fallbackSeq,
    };
  };
};
