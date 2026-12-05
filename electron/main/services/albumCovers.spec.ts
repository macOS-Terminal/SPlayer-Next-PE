import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "@shared/types/player";

const mockQmRequest = vi.fn();
const mockNeteaseCreateRequest = vi.fn();

vi.mock("@main/apis/qqmusic/core/request", () => ({
  qmRequest: (...args: unknown[]) => mockQmRequest(...args),
}));

vi.mock("@main/apis/netease/core/request", () => ({
  createRequest: (...args: unknown[]) => mockNeteaseCreateRequest(...args),
}));

const makeTrack = (overrides: Partial<Track>): Track => ({
  id: "1",
  title: "Test Track",
  artists: [{ id: "10", name: "Artist" }],
  album: { id: "9001", name: "Digital Album" },
  duration: 210000,
  cover: "https://p2.music.126.net/abc123/main_cover.jpg",
  source: "netease",
  ...overrides,
});

describe("albumCovers resolveAlbumCovers", () => {
  beforeEach(async () => {
    mockQmRequest.mockReset();
    mockNeteaseCreateRequest.mockReset();
    vi.restoreAllMocks();
    const { clearAlbumCoverCacheForTests } = await import("./albumCovers");
    clearAlbumCoverCacheForTests();
  });

  it("非数字专辑或单封面对照同一图不同 CDN 前缀时返回空数组", async () => {
    mockNeteaseCreateRequest.mockResolvedValue({
      status: 200,
      body: {
        code: 200,
        product: {
          id: "998877",
          albumId: "9001",
          albumCovers: ["http://p4.music.126.net/abc123/main_cover.jpg?param=300y300"],
        },
      },
    });

    const { resolveAlbumCovers } = await import("./albumCovers");
    const result = await resolveAlbumCovers(makeTrack({}));
    expect(result).toEqual([]);
    expect(mockQmRequest).not.toHaveBeenCalled();
  });

  it("网易云数字专辑走内部加密请求并在 product.id !== albumId 时正确提取主/A/B", async () => {
    mockNeteaseCreateRequest.mockImplementation((uri: string) => {
      if (uri.includes("albumproduct/detail")) {
        return Promise.resolve({
          status: 200,
          body: {
            code: 200,
            product: {
              id: "77665544",
              albumId: "9001",
              albumCovers: [
                "https://p1.music.126.net/abc123/main_cover.jpg",
                "https://p2.music.126.net/def456/cover_a.jpg",
              ],
              skuList: [{ coverUrl: "https://p3.music.126.net/ghi789/cover_b.jpg" }],
              artist: { picUrl: "https://p1.music.126.net/zzz/artist_avatar.jpg" },
              recommendAlbums: [{ picUrl: "https://p1.music.126.net/other/other_album.jpg" }],
            },
          },
        });
      }
      return Promise.resolve({ status: 200, body: { code: 200, album: {} } });
    });

    const { resolveAlbumCovers } = await import("./albumCovers");
    const result = await resolveAlbumCovers(makeTrack({}));
    expect(result.map((o) => o.id)).toEqual(["main", "alt-a", "alt-b"]);
    expect(result.map((o) => o.url)).toEqual([
      "https://p2.music.126.net/abc123/main_cover.jpg",
      "https://p2.music.126.net/def456/cover_a.jpg",
      "https://p3.music.126.net/ghi789/cover_b.jpg",
    ]);
  });

  it("QQ 音乐使用扁平 productItems 与顶层 skuList 识别太阳之子等数字专辑并过滤 VIP 捆绑", async () => {
    const qmTrack = makeTrack({
      source: "qqmusic",
      album: { id: "0041WVfh2vtlJE", name: "太阳之子" },
      cover: "https://y.gtimg.cn/music/photo_new/T002R300x300M0000041WVfh2vtlJE.jpg",
    });
    mockQmRequest.mockImplementation((_mod: string, method: string) => {
      if (method === "GetAlbumBaseSaleInfo") {
        return Promise.resolve({
          code: 0,
          album_id: "87495226",
          album_mid: "0041WVfh2vtlJE",
          headpiclist: [
            { picurl: "https://y.gtimg.cn/music/photo_new/T002R800x800M0000041WVfh2vtlJE.jpg" },
          ],
          productItems: [
            { productCategory: 1, name: "A封面", cover: "" },
            {
              productCategory: 1,
              name: "B封面",
              cover:
                "https://y.qq.com/music/photo_new/T011R800x800M00000262Y4Z0LRXB1.jpg?max_age=2592000",
            },
            {
              productCategory: 4,
              name: "超级会员联合包",
              cover: "https://y.qq.com/music/photo_new/T011R800x800M000VIP_PROMO.jpg",
            },
          ],
          skuList: [
            { name: "A封面", cover: "" },
            {
              name: "B封面",
              cover: "https://y.qq.com/music/photo_new/T011R800x800M00000262Y4Z0LRXB1.jpg",
            },
          ],
        });
      }
      return Promise.resolve({ basicInfo: { albumMid: "0041WVfh2vtlJE" } });
    });

    const { resolveAlbumCovers } = await import("./albumCovers");
    const result = await resolveAlbumCovers(qmTrack);
    expect(result.map((o) => o.id)).toEqual(["main", "alt-a"]);
    expect(result[1].url).toBe(
      "https://y.qq.com/music/photo_new/T011R800x800M00000262Y4Z0LRXB1.jpg",
    );
  });

  it("QQ 音乐以纯数字 albumId 查询时兼容 album_id / album_mid 双标识匹配", async () => {
    const qmNumericTrack = makeTrack({
      source: "qqmusic",
      album: { id: "87495226", name: "太阳之子" },
      cover: "https://y.gtimg.cn/music/photo_new/T002R300x300M0000041WVfh2vtlJE.jpg",
    });
    mockQmRequest.mockImplementation((_mod: string, method: string) => {
      if (method === "GetAlbumBaseSaleInfo") {
        return Promise.resolve({
          code: 0,
          album_id: "87495226",
          album_mid: "0041WVfh2vtlJE",
          productItems: [
            {
              productCategory: 1,
              name: "B封面",
              cover: "https://y.qq.com/music/photo_new/T011R800x800M00000262Y4Z0LRXB1.jpg",
            },
          ],
        });
      }
      return Promise.resolve({ basicInfo: { albumID: 87495226, albumMid: "0041WVfh2vtlJE" } });
    });

    const { resolveAlbumCovers } = await import("./albumCovers");
    const result = await resolveAlbumCovers(qmNumericTrack);
    expect(result.map((o) => o.id)).toEqual(["main", "alt-a"]);
  });

  it("网易云数字专辑兼容 data 包裹结构", async () => {
    mockNeteaseCreateRequest.mockImplementation((uri: string) => {
      if (uri.includes("albumproduct/detail")) {
        return Promise.resolve({
          status: 200,
          body: {
            code: 200,
            data: {
              product: {
                id: "554433",
                albumId: "9001",
                skus: [{ coverUrl: "https://p3.music.126.net/nested999/alt_cover.jpg" }],
              },
            },
          },
        });
      }
      return Promise.resolve({ status: 200, body: { code: 200, album: {} } });
    });

    const { resolveAlbumCovers } = await import("./albumCovers");
    const result = await resolveAlbumCovers(makeTrack({}));
    expect(result.map((o) => o.id)).toEqual(["main", "alt-a"]);
  });

  it("网易云 detail/v2 多封面接口返回 multipleType=1 与 multipleVersionInfos 时正确提取主/A/B", async () => {
    mockNeteaseCreateRequest.mockImplementation((uri: string) => {
      if (uri.includes("albumproduct/detail/v2")) {
        return Promise.resolve({
          status: 200,
          body: {
            code: 200,
            data: {
              multipleType: 1,
              albumSimpleData: {
                albumId: 402984846,
                coverUrl: "http://p2.music.126.net/main27/109951174189830273.jpg",
              },
              multipleVersionInfos: [
                {
                  albumVersionId: "default",
                  coverUrl: "http://p2.music.126.net/main27/109951174189830273.jpg",
                  coverTitle: "主封面",
                },
                {
                  albumVersionId: "album_ver_402984846_1",
                  coverUrl: "http://p2.music.126.net/covera/109951174236633038.jpg",
                  coverTitle: "封面A",
                },
                {
                  albumVersionId: "album_ver_402984846_2",
                  coverUrl: "http://p2.music.126.net/coverb/109951174236635028.jpg",
                  coverTitle: "封面B",
                },
              ],
            },
          },
        });
      }
      return Promise.resolve({ status: 200, body: { code: 200 } });
    });

    const { resolveAlbumCovers } = await import("./albumCovers");
    const result = await resolveAlbumCovers(
      makeTrack({
        album: { id: "402984846", name: "二十七 (27)" },
        cover: "http://p4.music.126.net/main27/109951174189830273.jpg?param=300y300",
        coverOriginal: "http://p1.music.126.net/main27/109951174189830273.jpg",
      }),
    );
    expect(result.map((o) => o.id)).toEqual(["main", "alt-a", "alt-b"]);
    expect(result[1].url).toBe("https://p2.music.126.net/covera/109951174236633038.jpg");
    expect(result[2].url).toBe("https://p2.music.126.net/coverb/109951174236635028.jpg");
  });

  it("网易云当用户在网易云设置了封面 A 为默认显示封面时，仍将官方 default 归为主封面而不互换主封面与 A", async () => {
    mockNeteaseCreateRequest.mockResolvedValue({
      status: 200,
      body: {
        code: 200,
        data: {
          multipleType: 1,
          albumSimpleData: {
            albumId: 402984846,
            coverUrl: "http://p2.music.126.net/covera/109951174236633038.jpg",
          },
          multipleVersionInfos: [
            {
              albumVersionId: "album_ver_402984846_1",
              coverUrl: "http://p2.music.126.net/covera/109951174236633038.jpg",
              coverTitle: "封面A",
            },
            {
              albumVersionId: "default",
              coverUrl: "http://p2.music.126.net/main27/109951174189830273.jpg",
              coverTitle: "主封面",
            },
            {
              albumVersionId: "album_ver_402984846_2",
              coverUrl: "http://p2.music.126.net/coverb/109951174236635028.jpg",
              coverTitle: "封面B",
            },
          ],
        },
      },
    });

    const { resolveAlbumCovers } = await import("./albumCovers");
    const result = await resolveAlbumCovers(
      makeTrack({
        album: { id: "402984846", name: "二十七 (27)" },
        cover: "http://p4.music.126.net/covera/109951174236633038.jpg?param=300y300",
        coverOriginal: "http://p1.music.126.net/covera/109951174236633038.jpg",
      }),
    );
    expect(result.map((o) => o.id)).toEqual(["main", "alt-a", "alt-b"]);
    expect(result[0].url).toBe("https://p2.music.126.net/main27/109951174189830273.jpg");
    expect(result[1].url).toBe("https://p2.music.126.net/covera/109951174236633038.jpg");
    expect(result[2].url).toBe("https://p2.music.126.net/coverb/109951174236635028.jpg");
  });

  it("网易云 detail/v2 返回 multipleType=0 或 mismatched albumId 时返回空数组", async () => {
    mockNeteaseCreateRequest.mockResolvedValue({
      status: 200,
      body: {
        code: 200,
        data: {
          multipleType: 0,
          albumSimpleData: { albumId: 9001, coverUrl: "http://p1.music.126.net/abc/1.jpg" },
          multipleVersionInfos: null,
        },
      },
    });
    const { resolveAlbumCovers } = await import("./albumCovers");
    expect(await resolveAlbumCovers(makeTrack({}))).toEqual([]);

    const { clearAlbumCoverCacheForTests } = await import("./albumCovers");
    clearAlbumCoverCacheForTests();
    mockNeteaseCreateRequest.mockResolvedValue({
      status: 200,
      body: {
        code: 200,
        data: {
          multipleType: 1,
          albumSimpleData: { albumId: 999999, coverUrl: "http://p1.music.126.net/other/1.jpg" },
          multipleVersionInfos: [
            { albumVersionId: "default", coverUrl: "http://p1.music.126.net/other/1.jpg" },
            { albumVersionId: "v2", coverUrl: "http://p1.music.126.net/other/2.jpg" },
          ],
        },
      },
    });
    expect(await resolveAlbumCovers(makeTrack({}))).toEqual([]);
  });

  it("QQ 音乐普通专辑 GetAlbumBaseSaleInfo 返回 10100001 时返回空数组", async () => {
    const normalTrack = makeTrack({
      source: "qqmusic",
      album: { id: "000MkMni19ClKG", name: "叶惠美" },
      cover: "https://y.gtimg.cn/music/photo_new/T002R300x300M000000MkMni19ClKG.jpg",
    });
    mockQmRequest.mockResolvedValue({ code: 10100001 });

    const { resolveAlbumCovers } = await import("./albumCovers");
    expect(await resolveAlbumCovers(normalTrack)).toEqual([]);
  });

  it("非数字专辑平台（如 local / kugou）直接返回空数组", async () => {
    const { resolveAlbumCovers } = await import("./albumCovers");
    expect(
      await resolveAlbumCovers(makeTrack({ source: "local", album: { id: "", name: "A" } })),
    ).toEqual([]);
    expect(await resolveAlbumCovers(makeTrack({ source: "kugou" }))).toEqual([]);
  });
});
