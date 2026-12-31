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
  normalizeFragmentedMp4,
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

  it("规范化 Apple HLS fMP4：归零非零 tfdt、回写总时长、插入标准 sidx 索引并保持幂等", () => {
    const mkBox = (type: string, payload: Buffer): Buffer => {
      const header = Buffer.alloc(8);
      header.writeUInt32BE(8 + payload.length, 0);
      header.write(type, 4, "ascii");
      return Buffer.concat([header, payload]);
    };
    const mkFullBox = (type: string, version: number, flags: number, body: Buffer): Buffer => {
      const vf = Buffer.alloc(4);
      vf.writeUInt32BE(((version & 0xff) << 24) | (flags & 0xffffff), 0);
      return mkBox(type, Buffer.concat([vf, body]));
    };

    const timescale = 30000;
    const ftyp = mkBox("ftyp", Buffer.from("isom\0\0\0\x01isommp41", "ascii"));

    const mvhdBody = Buffer.alloc(96);
    mvhdBody.writeUInt32BE(timescale, 8);
    mvhdBody.writeUInt32BE(0, 12); // duration = 0
    const mvhd = mkFullBox("mvhd", 0, 0, mvhdBody);

    const tkhdBody = Buffer.alloc(80);
    tkhdBody.writeUInt32BE(1, 8); // track_id = 1
    tkhdBody.writeUInt32BE(0, 16); // duration = 0
    const tkhd = mkFullBox("tkhd", 0, 3, tkhdBody);

    const mdhdBody = Buffer.alloc(20);
    mdhdBody.writeUInt32BE(timescale, 8);
    mdhdBody.writeUInt32BE(0, 12); // duration = 0
    const mdhd = mkFullBox("mdhd", 0, 0, mdhdBody);
    const stco = mkFullBox("stco", 0, 0, Buffer.alloc(4)); // entry_count = 0
    const stbl = mkBox("stbl", stco);
    const minf = mkBox("minf", stbl);
    const mdia = mkBox("mdia", Buffer.concat([mdhd, minf]));
    const trak = mkBox("trak", Buffer.concat([tkhd, mdia]));

    const trexBody = Buffer.alloc(20);
    trexBody.writeUInt32BE(1, 0); // track_id = 1
    trexBody.writeUInt32BE(1000, 8); // default_sample_duration = 1000
    const trex = mkFullBox("trex", 0, 0, trexBody);
    const mvex = mkBox("mvex", trex);
    const moov = mkBox("moov", Buffer.concat([mvhd, trak, mvex]));

    const mkFrag = (baseDecodeTime: number, sampleCount: number): Buffer => {
      const tfhdBody = Buffer.alloc(4);
      tfhdBody.writeUInt32BE(1, 0); // track_id = 1 (无 base_data_offset)
      const tfhd = mkFullBox("tfhd", 0, 0, tfhdBody);

      const tfdtBody = Buffer.alloc(8);
      tfdtBody.writeBigUInt64BE(BigInt(baseDecodeTime), 0);
      const tfdt = mkFullBox("tfdt", 1, 0, tfdtBody);

      const trunBody = Buffer.alloc(4);
      trunBody.writeUInt32BE(sampleCount, 0);
      const trun = mkFullBox("trun", 0, 0, trunBody);

      const traf = mkBox("traf", Buffer.concat([tfhd, tfdt, trun]));
      const moof = mkBox("moof", traf);
      const mdat = mkBox("mdat", Buffer.alloc(32, 0xaa));
      return Buffer.concat([moof, mdat]);
    };

    const f1 = mkFrag(300000, 100);
    const f2 = mkFrag(400000, 100);
    const f3 = mkFrag(500000, 100);
    const raw = Buffer.concat([ftyp, moov, f1, f2, f3]);

    const normalized = normalizeFragmentedMp4(raw);
    expect(normalized).not.toBeNull();
    const out = normalized!;

    // 扫描顶层盒子，确认顺序为 ftyp -> moov -> sidx -> moof/mdat × 3
    const boxes: Array<{ type: string; offset: number; size: number }> = [];
    let cursor = 0;
    while (cursor + 8 <= out.length) {
      const size = out.readUInt32BE(cursor);
      const type = out.toString("ascii", cursor + 4, cursor + 8);
      boxes.push({ type, offset: cursor, size });
      cursor += size;
    }
    expect(boxes.map((b) => b.type)).toEqual([
      "ftyp",
      "moov",
      "sidx",
      "moof",
      "mdat",
      "moof",
      "mdat",
      "moof",
      "mdat",
    ]);

    // 校验 sidx 条目覆盖全部分片且 first_offset = 0、每片字节数与时长准确
    const sidxBox = boxes[2]!;
    expect(out.readUInt32BE(sidxBox.offset + 12)).toBe(1); // reference_ID
    expect(out.readUInt32BE(sidxBox.offset + 16)).toBe(timescale);
    expect(out.readUInt32BE(sidxBox.offset + 20)).toBe(0); // earliest_presentation_time
    expect(out.readUInt32BE(sidxBox.offset + 24)).toBe(0); // first_offset
    expect(out.readUInt16BE(sidxBox.offset + 30)).toBe(3); // reference_count
    expect(out.readUInt32BE(sidxBox.offset + 32) & 0x7fffffff).toBe(f1.length);
    expect(out.readUInt32BE(sidxBox.offset + 36)).toBe(100000);
    expect(out.readUInt32BE(sidxBox.offset + 40)).toBe(0x90000000);

    // 校验 mvhd duration 已更新为 300000（10s），且 tfdt 已归零为 0 / 100000 / 200000
    const moovBox = boxes[1]!;
    const mvhdDurOffset = moovBox.offset + 8 + 8 + 4 + 12;
    expect(out.readUInt32BE(mvhdDurOffset)).toBe(300000);
    const moofOffsets = boxes.filter((b) => b.type === "moof").map((b) => b.offset);
    const readTfdt = (moofOff: number): bigint => {
      const idx = out.indexOf(Buffer.from("tfdt", "ascii"), moofOff);
      return out.readBigUInt64BE(idx + 8);
    };
    expect(moofOffsets.map(readTfdt)).toEqual([0n, 100000n, 200000n]);

    // 再次规范化应幂等返回 null
    expect(normalizeFragmentedMp4(out)).toBeNull();
  });
});
