import { describe, expect, it, vi, afterEach } from "vitest";
import { createCubicBezier, solvePinchMix, solveTextureTransitionMix } from "./bezier";
import {
  DEFAULT_PARAMS,
  DEVICE_PROFILE_IDS,
  DEVICE_PROFILES,
  computeNativeEnv,
  getDefaultPresetIndices,
  getSceneIntensity,
  resolveAppleMusicNextScene,
} from "./config";
import { SpectrumAnalysisState } from "./audio";
import { BackdropStateModel } from "./transition";
import { buildPinchMesh, getCachedPinchMesh } from "./mesh";
import { decodeBackdropLut, BACKDROP_LUT_BYTES_LENGTH } from "./lut-data";
import { createAppleMusicNext } from "./index";
import type { AppleMusicNextParams } from "./types";

const makeParams = (patch: Partial<AppleMusicNextParams> = {}): AppleMusicNextParams => ({
  ...DEFAULT_PARAMS,
  ...patch,
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("bezier 原生曲线", () => {
  it("在端点精确收敛 0 和 1 且单调递增", () => {
    for (const fn of [
      solvePinchMix,
      solveTextureTransitionMix,
      createCubicBezier(0.3, 0, 0.7, 1),
    ]) {
      expect(fn(0)).toBeCloseTo(0, 6);
      expect(fn(1)).toBeCloseTo(1, 6);
      let prev = -1;
      for (let i = 0; i <= 100; i++) {
        const v = fn(i / 100);
        expect(v).toBeGreaterThanOrEqual(prev);
        expect(Number.isFinite(v)).toBe(true);
        prev = v;
      }
    }
  });
});

describe("SpectrumAnalysisState 三频段音频响应", () => {
  it("对低、中、高频输入分别在对应通道占优", () => {
    const cases: Array<{ bands: [number, number, number]; idx: number }> = [
      { bands: [0.98, 0.01, 0.01], idx: 0 },
      { bands: [0.01, 0.98, 0.01], idx: 1 },
      { bands: [0.01, 0.01, 0.98], idx: 2 },
    ];
    for (const c of cases) {
      const s = new SpectrumAnalysisState();
      s.intensity = 1;
      for (let i = 0; i < 6; i++) s.pushBandReport(c.bands, 100000, 1);
      for (let i = 0; i < 60; i++) s.stepFrame();
      const p = s.getSpectrumPower();
      expect(p[c.idx]).toBeGreaterThan(0.5);
      expect(p[c.idx]).toBeGreaterThan(Math.max(...p.slice(0, 3).filter((_, j) => j !== c.idx)));
    }
  });

  it("powerLevel 为 0 或静音报告时输出平滑归零，不产生伪节拍", () => {
    const s = new SpectrumAnalysisState();
    s.intensity = 1;
    s.pushBandReport([0.5, 0.3, 0.2], 0, 1);
    for (let i = 0; i < 20; i++) s.stepFrame();
    expect(s.getSpectrumPower().every((v) => v === 0)).toBe(true);

    s.pushBandReport([0.5, 0.3, 0.2], 500000, 1);
    for (let i = 0; i < 30; i++) s.stepFrame();
    expect(Math.max(...s.getSpectrumPower())).toBeGreaterThan(0.05);
    for (let i = 0; i < 200; i++) s.pushSilenceReport();
    for (let i = 0; i < 600; i++) s.stepFrame();
    expect(Math.max(...s.getSpectrumPower())).toBeLessThan(1e-3);
    s.reset();
    expect(s.getSpectrumPower()).toEqual([0, 0, 0, 0]);
  });
});

describe("BackdropStateModel 原生时序与 2.5=原速 标定", () => {
  it("flowSpeed=2.5 对应 1× 流速，且只缩放 time 不改变过渡与模糊步进", () => {
    const a = new BackdropStateModel(1);
    const b = new BackdropStateModel(1);
    a.beginImageTransition(true);
    b.beginImageTransition(true);
    a.advance(1 / 60, true, 1320, 2868, makeParams({ flowSpeed: 2.5 }));
    b.advance(1 / 60, true, 1320, 2868, makeParams({ flowSpeed: 5 }));
    expect(b.time).toBeCloseTo(a.time * 2, 6);
    expect(b.rawTexMix).toBe(a.rawTexMix);
    expect(b.fieldAc).toBe(a.fieldAc);
    expect(b.blurRadius).toBe(a.blurRadius);

    const c = new BackdropStateModel(1);
    const d = new BackdropStateModel(1);
    for (let i = 0; i < 60; i++) {
      c.advance(1 / 60, true, 1320, 2868, makeParams({ flowSpeed: 2.5 }));
      d.advance(1 / 60, true, 1320, 2868, makeParams({ flowSpeed: 2.5 }));
    }
    expect(c.time).toBeCloseTo(1, 5);
    expect(d.time).toBeCloseTo(c.time, 6);
  });

  it("intensity=1 时 pinchMix 趋向 1，intensity=0.2 时趋向 0，blurRadius 按 ±1 步进", () => {
    const s = new BackdropStateModel(0.2);
    expect(s.fieldAc).toBe(0);
    s.setIntensity(1);
    for (let i = 0; i < 30; i++) s.advance(1 / 60, true, 1320, 2868, makeParams());
    expect(s.fieldAc).toBeCloseTo(1, 4);
    const lyric = s.advance(1 / 60, true, 1320, 2868, makeParams());
    expect(lyric.pinchMix).toBeGreaterThan(0.99);
    expect(lyric.blurRadiusCurrent).toBe(85);

    s.setIntensity(0.2);
    const startBlur = s.blurRadius;
    s.advance(1 / 60, true, 1320, 2868, makeParams());
    expect(s.blurRadius).toBe(startBlur + 1);
    for (let i = 0; i < 120; i++) s.advance(1 / 60, true, 1320, 2868, makeParams());
    expect(s.fieldAc).toBe(0);
    expect(s.blurRadius).toBe(160);
  });

  it("beatEnabled=false 时 spectrumPower 恒为 0，scrim 深浅色数值正确", () => {
    const s = new BackdropStateModel(1);
    s.spectrum.intensity = 1;
    for (let i = 0; i < 10; i++) s.spectrum.pushBandReport([1, 0, 0], 1e6, 1);
    const off = s.advance(1 / 60, true, 1320, 2868, makeParams({ beatEnabled: false }));
    expect(off.spectrumPower).toEqual([0, 0, 0, 0]);
    const dark = s.advance(1 / 60, true, 1320, 2868, makeParams({ scrimStrength: 1 }));
    const light = s.advance(1 / 60, false, 1320, 2868, makeParams({ scrimStrength: 1 }));
    expect(dark.whiteScrimAlpha).toBeCloseTo(0.1, 6);
    expect(dark.blackScrimAlpha).toBeCloseTo(0.5, 6);
    expect(light.blackScrimAlpha).toBeCloseTo(0.35, 6);
  });

  it("频谱跳动严格使用原生 spectrumPower × beatIntensity 与默认 1.0/0.5 参数", () => {
    expect(DEFAULT_PARAMS.beatSensitivity).toBe(1);
    expect(DEFAULT_PARAMS.beatIntensity).toBe(1);
    expect(DEFAULT_PARAMS.beatSmoothing).toBe(0.5);
    expect(DEFAULT_PARAMS.flowSpeed).toBe(2.5);
    const s = new BackdropStateModel(1);
    s.spectrum.intensity = 1;
    for (let i = 0; i < 20; i++) s.spectrum.pushBandReport([0.45, 0.35, 0.2], 1e5, 1);
    const on = s.advance(1 / 60, true, 1320, 2868, makeParams({ beatIntensity: 1 }));
    const off = s.advance(1 / 60, true, 1320, 2868, makeParams({ beatEnabled: false }));
    expect(off.spectrumPower).toEqual([0, 0, 0, 0]);
    expect(on.spectrumPower[0]).toBeGreaterThan(0);
  });
});

describe("四状态 × 三机型配置表与 env_select 原生常量", () => {
  it("三台参考机型 SHA256、板型与四状态配置完整", () => {
    expect(DEVICE_PROFILE_IDS).toEqual(["iPhone19,7", "iPad17,3", "iPhone19,4"]);
    const boards = { "iPhone19,7": "v64sap", "iPad17,3": "j820ap", "iPhone19,4": "v68ap" };
    for (const id of DEVICE_PROFILE_IDS) {
      const p = DEVICE_PROFILES[id];
      expect(p.boardConfig).toBe(boards[id]);
      expect(p.ipswSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(p.mediaCoreUISha256).toMatch(/^[0-9a-f]{64}$/);
      expect(Object.keys(p.scenes)).toHaveLength(4);
      expect(getSceneIntensity("portraitLyrics")).toBe(1);
      expect(getSceneIntensity("landscapeLyrics")).toBe(1);
      expect(getSceneIntensity("portraitArtwork")).toBe(0.2);
      expect(getSceneIntensity("landscapeArtwork")).toBe(0.2);
    }
  });

  it("computeNativeEnv 与原生 env_select 常量完全一致", () => {
    const pl = computeNativeEnv("standard", 1, 1320, 2868);
    expect(pl).toMatchObject({
      isWide: false,
      saturation: 2.0,
      blurRadius: 85,
      motionSpeed: 1.0,
      secondaryLayerScale: 0.7,
    });
    const ll = computeNativeEnv("standard", 1, 2868, 1320);
    expect(ll).toMatchObject({ isWide: true, saturation: 2.4, blurRadius: 120 });
    const pa = computeNativeEnv("standard", 0.2, 1320, 2868);
    expect(pa).toMatchObject({ saturation: 2.4, blurRadius: 160 });
    const la = computeNativeEnv("standard", 0.2, 2034, 1398);
    expect(la).toMatchObject({ isWide: true, saturation: 2.9, blurRadius: 200 });
    // 灵动风格已移除，仅保留与原生一致的 standard 单一预设
    expect(getDefaultPresetIndices("iPhone19,7", 2703)).toEqual({ compact: 1, wide: 1 });
    expect(getDefaultPresetIndices("iPad17,3", 9999)).toEqual({ compact: 1, wide: 1 });
  });
});

describe("Pinch 网格与 32³ 原生 LUT", () => {
  it("细分邻接边去重，cg 基准网格无任何三角形翻转（消除边缘撕裂）", () => {
    for (const kind of ["compact", "wide"] as const) {
      const m = buildPinchMesh(1, kind);
      const stride = 16;
      for (let k = 0; k < m.indices.length; k += 3) {
        const a = m.indices[k] * stride;
        const b = m.indices[k + 1] * stride;
        const c = m.indices[k + 2] * stride;
        const j =
          (m.vertices[b] - m.vertices[a]) * (m.vertices[c + 1] - m.vertices[a + 1]) -
          (m.vertices[b + 1] - m.vertices[a + 1]) * (m.vertices[c] - m.vertices[a]);
        expect(j).toBeGreaterThan(0);
      }
    }
  });

  it("compact 与 wide 网格拓扑尺寸和原生一致，缓存命中复用引用", () => {
    const c = buildPinchMesh(0, "compact");
    expect(c.N).toBe(5);
    expect(c.vertexCount).toBe(21 * 21);
    expect(c.indexCount).toBe(20 * 20 * 6);
    const w = buildPinchMesh(0, "wide");
    expect(w.N).toBe(8);
    expect(w.vertexCount).toBe(33 * 33);
    expect(w.indexCount).toBe(32 * 32 * 6);
    for (const v of [c, w]) {
      for (let i = 0; i < v.indices.length; i++) {
        expect(v.indices[i]).toBeLessThan(v.vertexCount);
      }
    }
    expect(getCachedPinchMesh(0, "compact")).toBe(getCachedPinchMesh(0, "compact"));
  });

  it("解码 32³ LUT 长度精确为 131072 字节", () => {
    const lut = decodeBackdropLut();
    expect(lut.length).toBe(BACKDROP_LUT_BYTES_LENGTH);
  });
});

describe("模块生命周期与静态回退", () => {
  it("无 WebGL2 环境下优雅回退，不启动重复 RAF，dispose 清理全部 DOM", () => {
    let rafCalls = 0;
    const scheduled = new Map<number, FrameRequestCallback>();
    vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
      const id = ++rafCalls + 100;
      scheduled.set(id, cb);
      return id;
    });
    vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation((id) => {
      scheduled.delete(id);
    });

    const container = document.createElement("div");
    Object.defineProperty(container, "clientWidth", { value: 390, configurable: true });
    Object.defineProperty(container, "clientHeight", { value: 844, configurable: true });
    document.body.appendChild(container);

    const amn = createAppleMusicNext(container, {
      params: { scene: "portraitLyrics", visible: true },
    });
    expect(amn.getStats().fallback).toBe(true);
    amn.init();
    amn.setScene("landscapeLyrics");
    amn.setScene("landscapeArtwork");
    amn.setCover("https://example.com/cover.jpg", false);
    amn.updateParams({ flowSpeed: 2.5, beatEnabled: false });
    amn.setPlaying(false, false);
    amn.renderNow();

    expect(scheduled.size).toBeLessThanOrEqual(1);
    amn.dispose();
    expect(scheduled.size).toBe(0);
    expect(container.children.length).toBe(0);
    amn.dispose();
    container.remove();
  });
});

describe("宿主四状态场景判定", () => {
  it("竖屏沉浸封面与无歌词态进入 portraitArtwork", () => {
    expect(resolveAppleMusicNextScene(true, false, false)).toBe("portraitLyrics");
    expect(resolveAppleMusicNextScene(true, true, false)).toBe("portraitArtwork");
    expect(resolveAppleMusicNextScene(false, false, false)).toBe("portraitArtwork");
    expect(resolveAppleMusicNextScene(false, true, false)).toBe("portraitArtwork");
  });

  it("横屏沉浸封面进入 landscapeArtwork，非沉浸有词进入 landscapeLyrics", () => {
    expect(resolveAppleMusicNextScene(true, false, true)).toBe("landscapeLyrics");
    expect(resolveAppleMusicNextScene(true, true, true)).toBe("landscapeArtwork");
    expect(resolveAppleMusicNextScene(false, false, true)).toBe("landscapeArtwork");
  });
});
