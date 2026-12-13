import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "@shared/types/player";
import { ErrorCode } from "@shared/types/errors";

const mocks = vi.hoisted(() => ({
  netease: vi.fn(),
  qqmusic: vi.fn(),
  kugou: vi.fn(),
  error: vi.fn(),
  lookup: vi.fn(),
  cacheLookup: vi.fn(),
  pluginList: [] as any[],
  resolveUrl: vi.fn(),
  settings: {
    player: { songLevel: "hq", allowTrialPlay: false, preferPluginSource: false },
    system: { cache: { songCache: { enabled: false } } },
  },
}));
vi.mock("@/stores/settings", () => ({
  useSettingsStore: () => mocks.settings,
}));
vi.mock("@/stores/plugins", () => ({ usePluginsStore: () => ({ list: mocks.pluginList }) }));
vi.mock("@/stores/user", () => ({ useUserStore: () => ({ isLoggedIn: false }) }));
vi.mock("@/apis/song/netease", () => ({ resolveNeteaseUrl: mocks.netease }));
vi.mock("@/apis/song/qqmusic", () => ({ resolveQQMusicUrl: mocks.qqmusic }));
vi.mock("@/apis/song/kugou", () => ({ resolveKugouUrl: mocks.kugou }));
vi.mock("@/utils/errors", () => ({ handleError: mocks.error }));
import { resolveTrackSource } from "./audioSource";
import { resolveDownloadSource } from "./download/source";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.lookup.mockReset().mockResolvedValue(null);
  mocks.cacheLookup.mockReset().mockResolvedValue(null);
  mocks.pluginList = [];
  mocks.resolveUrl.mockReset();
  mocks.settings.player.allowTrialPlay = false;
  mocks.settings.system.cache.songCache.enabled = false;
  mocks.settings.player.preferPluginSource = false;
  Object.assign(window, {
    api: {
      download: { lookup: mocks.lookup },
      cache: { song: { lookup: mocks.cacheLookup } },
      plugins: { resolveUrl: mocks.resolveUrl },
    },
  });
});

describe("KG 试听音源", () => {
  const track: Track = { id: "kg", title: "KG", source: "kugou", artists: [], duration: 260_000 };
  const preview = {
    available: true,
    url: "http://fs.youthandroid2.kugou.com/preview.mp3",
    isTrial: true,
  };

  it("只有开启试听时才使用试听直链，且不缓存", async () => {
    mocks.settings.system.cache.songCache.enabled = true;
    mocks.kugou.mockResolvedValueOnce(preview).mockResolvedValueOnce(preview);
    const onError = vi.fn();
    expect(await resolveTrackSource(track, { silent: true, onError })).toBeNull();
    expect(onError).toHaveBeenCalledWith(ErrorCode.NETEASE_TRIAL_DISABLED);
    mocks.settings.player.allowTrialPlay = true;
    expect(await resolveTrackSource(track)).toEqual({
      source: preview.url,
      fromCache: false,
      provider: "trial",
    });
  });

  it("下载跳过只有试听的歌曲", async () => {
    mocks.kugou.mockResolvedValueOnce(preview);
    expect(await resolveDownloadSource(track, "hq", true)).toBeNull();
  });
});

describe("优先播放下载文件", () => {
  it("远端流媒体只返回身份占位符，凭据和播放会话由主进程解析", async () => {
    const result = await resolveTrackSource({
      id: "server:remote",
      source: "streaming",
      serverId: "server",
      originalId: "remote",
      title: "歌曲",
      artists: [],
      duration: 1000,
    });
    expect(result?.source).toBe("streaming://server/remote");
  });
  it("命中下载后跳过缓存和在线地址解析", async () => {
    mocks.settings.system.cache.songCache.enabled = true;
    mocks.lookup.mockResolvedValueOnce("C:/downloads/song.flac");
    const track: Track = { id: "1", title: "test", source: "netease", artists: [], duration: 1000 };
    expect(await resolveTrackSource(track)).toEqual({
      source: "C:/downloads/song.flac",
      fromCache: false,
      provider: "download",
    });
    expect(mocks.lookup).toHaveBeenCalledExactlyOnceWith({ source: "netease", id: "1" });
    expect(mocks.cacheLookup).not.toHaveBeenCalled();
    expect(mocks.netease).not.toHaveBeenCalled();
  });

  it("流媒体下载按服务器身份查询，并跳过远端地址解析", async () => {
    mocks.lookup.mockResolvedValueOnce("C:/downloads/stream.flac");
    await resolveTrackSource({
      id: "song",
      source: "streaming",
      serverId: "server",
      originalId: "remote",
      title: "stream",
      artists: [],
      duration: 1000,
    });
    expect(mocks.lookup).toHaveBeenCalledExactlyOnceWith({
      source: "streaming",
      id: "song",
      serverId: "server",
      originalId: "remote",
    });
  });

  it("下载查询异常时继续在线解析", async () => {
    mocks.lookup.mockRejectedValueOnce(new Error("database error"));
    mocks.netease.mockResolvedValueOnce({
      available: true,
      url: "https://music/song",
      isTrial: false,
    });
    const result = await resolveTrackSource({
      id: "1",
      source: "netease",
      title: "test",
      artists: [],
      duration: 1000,
    });
    expect(result?.source).toBe("https://music/song");
    expect(mocks.netease).toHaveBeenCalledOnce();
  });
});

describe("音源解析失败原因", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  it.each(["netease", "qqmusic", "kugou"] as const)(
    "%s API 异常不会被无插件覆盖",
    async (source) => {
      mocks[source].mockRejectedValueOnce(new Error("fetch failed"));
      const onError = vi.fn();
      const track: Track = { id: "1", title: "test", source, artists: [], duration: 1000 };
      expect(await resolveTrackSource(track, { silent: true, onError })).toBeNull();
      expect(onError).toHaveBeenCalledExactlyOnceWith(ErrorCode.NETWORK_ERROR);
      expect(mocks.error).not.toHaveBeenCalled();
    },
  );
  it("歌曲无版权仍保留单曲错误", async () => {
    mocks.netease.mockResolvedValueOnce({
      available: false,
      errorCode: ErrorCode.NETEASE_UNAVAILABLE,
    });
    await resolveTrackSource({
      id: "1",
      title: "test",
      source: "netease",
      artists: [],
      duration: 1000,
    });
    expect(mocks.error).toHaveBeenCalledExactlyOnceWith(ErrorCode.NETEASE_UNAVAILABLE);
  });
});

describe("音源插件瞬态重试", () => {
  const qqTrack: Track = {
    id: "001720849925",
    title: "Shape of You",
    source: "qqmusic",
    artists: [{ name: "Ed Sheeran" }],
    duration: 233000,
  };

  const txPlugin = {
    manifest: { id: "1412.qqmusic" },
    enabled: true,
    status: {
      state: "ready",
      sources: {
        tx: { actions: ["musicUrl"] },
      },
    },
  };

  it("遇上游冷启动超时异常时自动静默重试并在第二次成功返回", async () => {
    mocks.pluginList = [txPlugin];
    mocks.resolveUrl
      .mockRejectedValueOnce(new Error("plugin 1412.qqmusic request timeout"))
      .mockResolvedValueOnce({ url: "http://127.0.0.1:23331/tx-stream?test=1" });

    const result = await resolveTrackSource(qqTrack, { silent: true, skipOfficialOnline: true });
    expect(result).toEqual({
      source: "http://127.0.0.1:23331/tx-stream?test=1",
      fromCache: false,
      provider: "plugin",
      pluginId: "1412.qqmusic",
    });
    expect(mocks.resolveUrl).toHaveBeenCalledTimes(2);
  });

  it("不可恢复错误不重试直接失败", async () => {
    mocks.pluginList = [txPlugin];
    mocks.resolveUrl.mockRejectedValueOnce(new Error("track not found in catalog"));

    const result = await resolveTrackSource(qqTrack, { silent: true, skipOfficialOnline: true });
    expect(result).toBeNull();
    expect(mocks.resolveUrl).toHaveBeenCalledTimes(1);
  });

  it("网易云选择杜比全景声但服务端降级返回 standard 时自动改取 hi-res/lossless 避免退化为 LQ", async () => {
    mocks.settings.player.songLevel = "dolby";
    const track: Track = {
      id: "17271094",
      title: "Free Loop",
      source: "netease",
      artists: [{ name: "Daniel Powter" }],
      duration: 228000,
    };
    mocks.netease
      .mockResolvedValueOnce({
        available: true,
        url: "https://music/lq.mp4",
        level: "standard",
        isTrial: false,
      })
      .mockResolvedValueOnce({
        available: true,
        url: "https://music/lossless.flac",
        level: "lossless",
        isTrial: false,
      });

    const result = await resolveTrackSource(track, { silent: true });
    expect(result).toEqual({
      source: "https://music/lossless.flac",
      refreshAt: undefined,
      fromCache: false,
      provider: "official",
    });
    expect(track.quality?.level).toBe("lossless");
    expect(mocks.netease).toHaveBeenCalledTimes(2);
    expect(mocks.netease).toHaveBeenNthCalledWith(1, track, "dolby", expect.any(Object));
    expect(mocks.netease).toHaveBeenNthCalledWith(2, track, "hi-res", expect.any(Object));
  });

  it("偏好杜比且官方已给无损时不再白跑插件（避免每首歌多等数秒）", async () => {
    mocks.settings.player.songLevel = "dolby";
    mocks.pluginList = [
      {
        manifest: { id: "unlock" },
        enabled: true,
        status: { state: "ready", sources: { wy: { actions: ["musicUrl"] } } },
      },
    ];
    const track: Track = {
      id: "185904",
      title: "夜曲",
      source: "netease",
      artists: [{ name: "周杰伦" }],
      duration: 227000,
    };
    // 服务端没有杜比母带，降级给 lossless
    mocks.netease
      .mockResolvedValueOnce({
        available: true,
        url: "https://music/lq.mp4",
        level: "standard",
        isTrial: false,
      })
      .mockResolvedValueOnce({
        available: true,
        url: "https://music/lossless.flac",
        level: "lossless",
        isTrial: false,
      });

    const result = await resolveTrackSource(track, { silent: true });
    expect(result?.source).toBe("https://music/lossless.flac");
    // 关键断言：插件永远给不出真杜比，此时不应再调用它
    expect(mocks.resolveUrl).not.toHaveBeenCalled();
  });
});
