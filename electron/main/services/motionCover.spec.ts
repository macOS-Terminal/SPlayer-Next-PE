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
  extractGridDominantRgbsFromBitmap,
  isCompilationAlbumName,
  isScheme2CoverColorMatch,
  matchVideoUrl,
  MAX_FALLBACK_COVER_DELTA_E,
  rgbToLab,
} from "./motionCover";
import { isRelatedAlbum, selectMotionCoverVideo } from "./motionCoverUtils";
import { getDeveloperToken } from "./motionCoverToken";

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

  it("方案 2 4x4 网格空间构图与亮度 NCC 签名严格拦截整体均值相近或相似暗调但构图不同的误匹配封面，并过滤精选集与短专辑名误匹配", () => {
    // 构造 16x16：图 A 上半红下绿，图 B 上半绿下红（全局平均相近但空间构图反转）
    const makeHalf = (topRgb: [number, number, number], botRgb: [number, number, number]) => {
      const buf = new Uint8Array(16 * 16 * 4);
      for (let y = 0; y < 16; y++) {
        const [r, g, b] = y < 8 ? topRgb : botRgb;
        for (let x = 0; x < 16; x++) {
          const i = (y * 16 + x) * 4;
          buf[i] = b;
          buf[i + 1] = g;
          buf[i + 2] = r;
          buf[i + 3] = 255;
        }
      }
      return buf;
    };
    // 构造暗调但左上明亮块 vs 右下明亮块的不同单曲封面（模拟 STAY 等暗色封面误匹配场景）
    const makeDarkCorner = (hotLeftTop: boolean) => {
      const buf = new Uint8Array(16 * 16 * 4);
      for (let y = 0; y < 16; y++) {
        for (let x = 0; x < 16; x++) {
          const isHot = hotLeftTop ? x < 6 && y < 6 : x >= 10 && y >= 10;
          const [r, g, b] = isHot ? [145, 70, 65] : [26, 22, 24];
          const i = (y * 16 + x) * 4;
          buf[i] = b;
          buf[i + 1] = g;
          buf[i + 2] = r;
          buf[i + 3] = 255;
        }
      }
      return buf;
    };

    const bufA = makeHalf([210, 40, 40], [40, 190, 60]);
    const bufB = makeHalf([40, 190, 60], [210, 40, 40]);
    const gA = extractDominantRgbFromBitmap(bufA)!;
    const gB = extractDominantRgbFromBitmap(bufB)!;
    const gridA = extractGridDominantRgbsFromBitmap(bufA, 16)!;
    const gridB = extractGridDominantRgbsFromBitmap(bufB, 16)!;

    expect(colorDeltaE(gA, gB)).toBeLessThanOrEqual(MAX_FALLBACK_COVER_DELTA_E);
    expect(isScheme2CoverColorMatch({ global: gA, grid: gridA }, { global: gB, grid: gridB })).toBe(
      false,
    );
    expect(isScheme2CoverColorMatch({ global: gA, grid: gridA }, { global: gA, grid: gridA })).toBe(
      true,
    );

    const darkLt = makeDarkCorner(true);
    const darkRb = makeDarkCorner(false);
    expect(
      isScheme2CoverColorMatch(
        {
          global: extractDominantRgbFromBitmap(darkLt)!,
          grid: extractGridDominantRgbsFromBitmap(darkLt, 16)!,
        },
        {
          global: extractDominantRgbFromBitmap(darkRb)!,
          grid: extractGridDominantRgbsFromBitmap(darkRb, 16)!,
        },
      ),
    ).toBe(false);

    expect(isRelatedAlbum("Fearless", "Fearless (Taylor's Version)")).toBe(true);
    expect(isRelatedAlbum("STAY", "STAY - Single")).toBe(true);
    expect(isRelatedAlbum("STAY", "Stay With Me")).toBe(false);
    expect(isRelatedAlbum("STAY", "F*CK LOVE 3+: OVER YOU")).toBe(false);

    expect(isCompilationAlbumName("Greatest Hits", "Original Studio Album")).toBe(true);
    expect(isCompilationAlbumName("周杰伦个人精选合集", "叶惠美")).toBe(true);
    expect(isCompilationAlbumName("Greatest Hits", "Artist Greatest Hits")).toBe(false);
  });

  it("原版专辑无动态封面时顺延匹配同一歌手的重制版（如 Fearless -> Taylor's Version），并过滤合辑", async () => {
    vi.mocked(getDeveloperToken).mockResolvedValue("dev-token");
    const fetchMock = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes("itunes.apple.com/search")) {
        return new Response(
          JSON.stringify({
            results: [
              {
                trackName: "Love Story",
                artistName: "Taylor Swift",
                collectionName: "Fearless",
                trackTimeMillis: 235000,
                collectionId: 1001,
              },
              {
                trackName: "Love Story (Taylor's Version)",
                artistName: "Taylor Swift",
                collectionName: "Fearless (Taylor's Version)",
                trackTimeMillis: 235766,
                collectionId: 1002,
              },
              {
                trackName: "Love Story",
                artistName: "Taylor Swift",
                collectionName: "Best of Country Hits",
                trackTimeMillis: 235000,
                collectionId: 1003,
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/albums/1001?")) {
        return new Response(JSON.stringify({ data: [{ attributes: {} }] }), { status: 200 });
      }
      if (url.includes("/albums/1002?")) {
        return new Response(
          JSON.stringify({
            data: [
              {
                attributes: {
                  editorialVideo: {
                    motionDetailSquare: { video: "https://cdn/fearless-tv.m3u8" },
                  },
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ data: [{ attributes: {} }] }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const res = await matchVideoUrl(
        {
          id: "ls-1",
          source: "netease",
          title: "Love Story",
          album: { name: "Fearless" },
          artists: [{ name: "Taylor Swift" }],
          duration: 235000,
        },
        "square",
        new AbortController().signal,
      );
      expect(res).toEqual({ url: "https://cdn/fearless-tv.m3u8", variant: "square" });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
