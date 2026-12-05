import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: { getPath: () => "/tmp", setPath: vi.fn() },
  nativeImage: { createFromBuffer: vi.fn() },
}));
vi.mock("@main/utils/paths", () => ({ defaultCacheDir: "/tmp" }));
vi.mock("@main/utils/config", () => ({ getMotionCoverCacheDir: () => "/tmp" }));
vi.mock("@main/utils/logger", () => ({
  motionCoverLog: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
}));
vi.mock("@main/store", () => ({ store: { get: vi.fn(), set: vi.fn() } }));
vi.mock("@main/database/motionCoverCache", () => ({
  getMotionCoverRecord: vi.fn(),
  setMotionCoverRecord: vi.fn(),
}));
vi.mock("@main/database/lyricMatchCache", () => ({ buildFingerprint: vi.fn(() => "fp") }));
vi.mock("@main/services/opencc", () => ({ convertTexts: (arr: string[]) => arr }));
vi.mock("./motionCoverToken", () => ({
  getDeveloperToken: vi.fn(),
  invalidateDeveloperToken: vi.fn(),
}));
vi.mock("@main/apis/netease", () => ({ callNetease: vi.fn(), getNeteaseCookies: vi.fn() }));
vi.mock("@main/apis/qqmusic/modules/dynamic_cover", () => ({
  fetchQmAlbumDynamicCover: vi.fn(),
  fetchQmMotionCoverMp4Url: vi.fn(),
  searchQmAlbumMidCandidates: vi.fn(),
}));

import {
  colorDeltaE,
  extractDominantRgbFromBitmap,
  MAX_FALLBACK_COVER_DELTA_E,
  rgbToLab,
} from "./motionCover";
import { selectMotionCoverVideo } from "./motionCoverUtils";

describe("motionCover 方案 2 封面主色比对", () => {
  it("从 BGRA 位图提取饱和度加权主色（抑制灰色边框影响）", () => {
    // 2 个纯灰像素 (200,200,200) + 2 个暖橙红像素 (R=240,G=100,B=40)
    const bgra = new Uint8Array([
      200, 200, 200, 255, 200, 200, 200, 255, 40, 100, 240, 255, 40, 100, 240, 255,
    ]);
    const rgb = extractDominantRgbFromBitmap(bgra);
    expect(rgb).not.toBeNull();
    // 红色分量应明显偏向橙红而非被灰色拖平
    expect(rgb![0]).toBeGreaterThan(220);
    expect(rgb![2]).toBeLessThan(95);
  });

  it("纯透明缓冲区返回 null", () => {
    const empty = new Uint8Array([0, 0, 0, 0, 255, 255, 255, 0]);
    expect(extractDominantRgbFromBitmap(empty)).toBeNull();
  });

  it("相近色调 ΔE 低于阈值，冷暖对比强烈封面 ΔE 超出阈值", () => {
    const warmAmber: [number, number, number] = [210, 150, 75];
    const warmGold: [number, number, number] = [195, 138, 68];
    const vividBlue: [number, number, number] = [32, 105, 230];

    expect(rgbToLab(warmAmber)[0]).toBeGreaterThan(50);
    expect(colorDeltaE(warmAmber, warmGold)).toBeLessThan(MAX_FALLBACK_COVER_DELTA_E);
    expect(colorDeltaE(warmAmber, vividBlue)).toBeGreaterThan(MAX_FALLBACK_COVER_DELTA_E);
  });

  it("横屏方形与竖屏高画幅在缺失首选变体时支持双向兜底", () => {
    const tallOnly = { dictionary: { motionDetailTall: { video: "https://cdn/tall.m3u8" } } };
    const squareOnly = { dictionary: { motionDetailSquare: { video: "https://cdn/sq.m3u8" } } };

    expect(selectMotionCoverVideo(tallOnly, "square")).toEqual({
      url: "https://cdn/tall.m3u8",
      variant: "tall",
    });
    expect(selectMotionCoverVideo(squareOnly, "tall")).toEqual({
      url: "https://cdn/sq.m3u8",
      variant: "square",
    });
  });
});
