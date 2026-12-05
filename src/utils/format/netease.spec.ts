import { describe, expect, it } from "vitest";
import type { NeteaseSong } from "@shared/types/platform/netease";
import { songToTrack } from "./netease";

describe("NCM歌曲歌手格式化", () => {
  it.each(["ar", "artists"])("过滤 %s 中的空名称，保留有效歌手", (field) => {
    const song = {
      id: 325,
      name: "云盘歌曲",
      [field]: [{ id: 0, name: null }, { id: 1 }, { id: 2, name: " " }, { id: 3, name: " 歌手 " }],
    } as unknown as NeteaseSong;

    expect(songToTrack(song).artists).toEqual([{ id: "3", name: "歌手" }]);
  });

  it("歌手名称为空的云盘歌曲仍可生成播放信息", () => {
    const song = {
      id: 325,
      name: "云盘歌曲",
      ar: [{ id: 0, name: null }],
      pc: {},
    } as unknown as NeteaseSong;

    expect(songToTrack(song)).toMatchObject({
      id: "325",
      title: "云盘歌曲",
      artists: [],
      cloud: true,
    });
  });
});

describe("NCM歌曲脏标解析", () => {
  it("根据 mark 的脏标位识别 Explicit 版本", () => {
    const track = songToTrack({ id: 1, name: "Lose Yourself", mark: 1 << 20 } as NeteaseSong);

    expect(track).toMatchObject({ title: "Lose Yourself", explicit: true });
  });

  it("不通过歌名后缀猜测脏标", () => {
    const track = songToTrack({ id: 1, name: "Lose Yourself (Explicit)" } as NeteaseSong);

    expect(track.title).toBe("Lose Yourself (Explicit)");
    expect(track.explicit).toBeUndefined();
  });
});

describe("NCM歌曲碟片解析", () => {
  it.each([
    ["1 致天堂的信 Letters to Heaven", { disc: 1, discTitle: "致天堂的信 Letters to Heaven" }],
    ["02", { disc: 2, discTitle: undefined }],
    ["CD3", { disc: 3, discTitle: undefined }],
    ["", { disc: undefined, discTitle: undefined }],
  ])("解析 %j", (cd, expected) => {
    const song = { id: 1, name: "歌曲", cd } as unknown as NeteaseSong;
    const track = songToTrack(song);
    expect({ disc: track.disc, discTitle: track.discTitle }).toEqual(expected);
  });
});

describe("NCM歌曲音质档位", () => {
  it("云端只有无损时不给高解析度档位", () => {
    const song = {
      id: 1,
      name: "歌曲",
      sq: { br: 1411200, fid: 0, size: 0, vd: 0, sr: 44100 },
    } as unknown as NeteaseSong;

    expect(songToTrack(song).quality).toMatchObject({ level: "lossless" });
  });

  it("hr 是空壳（采样率/码率均为 0）时退回无损，不再当作 Hi-Res", () => {
    const song = {
      id: 1,
      name: "歌曲",
      hr: { br: 0, fid: 0, size: 0, vd: 0, sr: 0 },
      sq: { br: 1411200, fid: 0, size: 0, vd: 0, sr: 44100 },
    } as unknown as NeteaseSong;

    expect(songToTrack(song).quality).toMatchObject({ level: "lossless" });
  });

  it("云端确实有 Hi-Res 时按 hi-res 归档", () => {
    const song = {
      id: 1,
      name: "歌曲",
      hr: { br: 2304000, fid: 0, size: 0, vd: 0, sr: 48000 },
    } as unknown as NeteaseSong;

    const quality = songToTrack(song).quality;
    expect(quality).toMatchObject({ level: "hi-res", sampleRate: 48000, bitsPerSample: 24 });
  });

  it("权限声明的最高档位低于元数据时以权限为准", () => {
    const song = {
      id: 1,
      name: "歌曲",
      hr: { br: 2304000, fid: 0, size: 0, vd: 0, sr: 48000 },
      sq: { br: 1411200, fid: 0, size: 0, vd: 0, sr: 44100 },
      privilege: { id: 1, maxBrLevel: "lossless" },
    } as unknown as NeteaseSong;

    expect(songToTrack(song).quality).toMatchObject({ level: "lossless" });
  });

  it("maxBrLevel 为 jymaster 但元数据没有 hr 档时不误标为高解析度无损", () => {
    const song = {
      id: 1,
      name: "歌曲",
      sq: { br: 1411200, fid: 0, size: 0, vd: 0, sr: 44100 },
      privilege: { id: 1, maxBrLevel: "jymaster" },
    } as unknown as NeteaseSong;

    expect(songToTrack(song).quality).toMatchObject({ level: "lossless" });
  });

  it("只有 320k 时按 hq 标注", () => {
    const song = {
      id: 1,
      name: "歌曲",
      h: { br: 320000, fid: 0, size: 0, vd: 0, sr: 44100 },
    } as unknown as NeteaseSong;

    expect(songToTrack(song).quality).toMatchObject({ level: "hq", codec: "mp3" });
  });
});
