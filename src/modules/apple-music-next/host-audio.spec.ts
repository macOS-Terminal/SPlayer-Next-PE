import { beforeEach, describe, expect, it } from "vitest";
import { getSpectrumPowerFrame, setFftFrame } from "@/services/playback";
import { createHostAudioSource } from "./host-audio";
import { DEFAULT_PARAMS } from "./config";
import { BackdropStateModel } from "./transition";

const makeLdata = (bass: number, mid: number, high: number): number[] => {
  const arr = new Array<number>(128).fill(0.02);
  for (let i = 0; i < 128; i++) {
    const f = 80 * Math.pow(2000 / 80, i / 128);
    arr[i] = f < 180 ? bass : f < 700 ? mid : high;
  }
  return arr;
};

describe("宿主节拍链路（128 段 FFT → 原生 SpectrumAnalysis）", () => {
  beforeEach(() => {
    setFftFrame([], []);
  });

  it("音频源按真实频段映射输出三通道与原生尺度 powerLevel，同引用去重、静音清零", () => {
    const source = createHostAudioSource();
    const onL = makeLdata(0.65, 0.4, 0.35);
    const onR = makeLdata(0.6, 0.38, 0.32);
    setFftFrame(onL, onR);
    const f1 = source();
    expect(f1).not.toBeNull();
    expect(f1!.sequence).toBeGreaterThan(0);
    expect(f1!.bands[0]).toBeGreaterThan(0.5);
    expect(f1!.bands[1]).toBeGreaterThan(0.1);
    expect(f1!.bands[2]).toBeGreaterThan(0.05);
    const dB120 = (20 * Math.log10(f1!.powerLevel)) / 120;
    expect(dB120).toBeGreaterThan(0.85);
    expect(dB120).toBeLessThan(1);

    // 相同数组引用重复读取：sequence 不增长
    expect(source()!.sequence).toBe(f1!.sequence);

    // 低频节拍消失后 bands[0] 明显回落
    setFftFrame(makeLdata(0.1, 0.35, 0.3), makeLdata(0.1, 0.35, 0.3));
    const f2 = source();
    expect(f2!.sequence).toBe(f1!.sequence + 1);
    expect(f2!.bands[0]).toBeLessThan(f1!.bands[0] * 0.2);

    // 全零频谱触发静音报告
    setFftFrame(new Array(128).fill(0), new Array(128).fill(0));
    const f3 = source();
    expect(f3!.powerLevel).toBe(0);
    expect(f3!.bands).toEqual([0, 0, 0]);
    expect(getSpectrumPowerFrame().sequence).toBe(0);
  });

  it("封面沉浸 intensity=0.2 下频谱包络不被压死，且环境 intensity 仍保持 0.2", () => {
    const s = new BackdropStateModel(0.2);
    expect(s.spectrum.intensity).toBe(0.2);
    for (let f = 0; f < 90; f++) {
      const kick = f % 15 < 4 ? 0.9 : 0.12;
      if (f % 3 === 0) s.spectrum.pushBandReport([kick, 0.3, 0.25], 5e5, 1);
      s.advance(1 / 60, true, 1320, 2868, makeParams({ beatIntensity: 1 }));
    }
    const last = s.spectrum.getSpectrumPower();
    expect(last[0]).toBeGreaterThan(0.2);
    expect(s.spectrum.intensity).toBe(0.2);
  });

  it("背景模型输出为原生 spectrumPower × beatIntensity，无 post-smootherstep 截顶补偿", () => {
    const makeModel = () => {
      const s = new BackdropStateModel(1);
      s.spectrum.intensity = 1;
      return s;
    };
    const m1 = makeModel();
    const m2 = makeModel();
    for (let i = 0; i < 20; i++) {
      m1.spectrum.pushBandReport([0.85, 0.3, 0.2], 5e5, 1);
      m2.spectrum.pushBandReport([0.85, 0.3, 0.2], 5e5, 1);
    }
    const u1 = m1.advance(1 / 60, true, 1320, 2868, {
      ...DEFAULT_PARAMS,
      beatIntensity: 1,
      beatEnabled: true,
    });
    const u2 = m2.advance(1 / 60, true, 1320, 2868, {
      ...DEFAULT_PARAMS,
      beatIntensity: 1.5,
      beatEnabled: true,
    });
    const off = m2.advance(1 / 60, true, 1320, 2868, {
      ...DEFAULT_PARAMS,
      beatEnabled: false,
    });
    expect(u1.spectrumPower[0]).toBeGreaterThan(0.05);
    expect(u2.spectrumPower[0]).toBeCloseTo(u1.spectrumPower[0] * 1.5, 5);
    expect(off.spectrumPower).toEqual([0, 0, 0, 0]);
  });
});

const makeParams = (patch: Partial<typeof DEFAULT_PARAMS> = {}) => ({
  ...DEFAULT_PARAMS,
  ...patch,
});
