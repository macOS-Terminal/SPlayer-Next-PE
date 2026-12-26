// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import yauzl from "yauzl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "@shared/types/player";

let mockDb: DatabaseSync;
let tempRoot = "";

/** 将 node:sqlite 包装为与 better-sqlite3 一致的调用形态 */
const createSqliteAdapter = (rawDb: DatabaseSync) => ({
  prepare: (sql: string) => {
    const stmt = rawDb.prepare(sql);
    return {
      run: (...params: unknown[]) => stmt.run(...(params as never[])),
      get: (...params: unknown[]) => stmt.get(...(params as never[])),
      all: (...params: unknown[]) => stmt.all(...(params as never[])),
    };
  },
  exec: (sql: string) => rawDb.exec(sql),
  transaction:
    <Args extends unknown[], R>(fn: (...args: Args) => R) =>
    (...args: Args): R => {
      rawDb.exec("BEGIN");
      try {
        const result = fn(...args);
        rawDb.exec("COMMIT");
        return result;
      } catch (error) {
        rawDb.exec("ROLLBACK");
        throw error;
      }
    },
});

vi.mock("./index", () => ({
  getDb: () => createSqliteAdapter(mockDb),
}));

vi.mock("electron", () => ({
  app: { on: vi.fn() },
  BrowserWindow: { getFocusedWindow: () => null },
  dialog: {
    showOpenDialog: vi.fn(),
    showSaveDialog: vi.fn(),
  },
}));

vi.mock("@main/utils/config", () => ({
  getAppCacheDir: () => path.join(tempRoot, "cache"),
  getCoverCacheDir: () => path.join(tempRoot, "cache", "covers"),
}));

vi.mock("@main/utils/paths", () => ({
  get dataRoot() {
    return tempRoot;
  },
  configDir: path.join(os.tmpdir(), "splayer-playlist-test", "config"),
}));

vi.mock("@main/utils/protocol", () => ({
  toCacheUrl: (diskPath: string) => `cache://covers/${path.basename(diskPath)}`,
}));

import {
  addPlaylistTracks,
  createPlaylist,
  getPlaylist,
  getPlaylists,
  removePlaylistTracks,
  setPlaylistCustomCover,
} from "./playlists";
import {
  readAndImportPlaylistZipFromPath,
  writePlaylistZipToPath,
} from "../services/playlistArchive";

const SCHEMA_SQL = `
  CREATE TABLE tracks (
    id TEXT PRIMARY KEY,
    path TEXT NOT NULL UNIQUE,
    cue_path TEXT,
    cue_audio_path TEXT,
    cue_start_ms INTEGER,
    cue_end_ms INTEGER,
    title TEXT NOT NULL,
    track INTEGER,
    artists TEXT NOT NULL DEFAULT '[]',
    album TEXT,
    duration INTEGER NOT NULL,
    cover TEXT,
    codec TEXT,
    sample_rate INTEGER,
    bit_rate INTEGER,
    channels INTEGER,
    bits_per_sample INTEGER,
    file_size INTEGER NOT NULL,
    file_mtime INTEGER,
    file_ctime INTEGER,
    scanned_at INTEGER NOT NULL
  );

  CREATE TABLE playlists (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL CHECK(type = 'local'),
    title TEXT NOT NULL,
    description TEXT,
    cover TEXT,
    custom_cover TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE playlist_tracks (
    playlist_id TEXT NOT NULL,
    track_id TEXT NOT NULL,
    track_json TEXT,
    position INTEGER NOT NULL,
    added_at INTEGER NOT NULL,
    PRIMARY KEY (playlist_id, track_id)
  );
`;

/** 列出 ZIP 压缩包内的全部条目名称 */
const listZipEntries = (zipPath: string): Promise<string[]> =>
  new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true }, (err, zip) => {
      if (err || !zip) {
        reject(err ?? new Error("无法打开 ZIP"));
        return;
      }
      const names: string[] = [];
      zip.on("entry", (entry) => {
        names.push(entry.fileName);
        zip.readEntry();
      });
      zip.on("end", () => {
        zip.close();
        resolve(names);
      });
      zip.on("error", reject);
      zip.readEntry();
    });
  });

describe("本地多平台歌单数据库与 ZIP 归档", () => {
  beforeEach(() => {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "splayer-playlist-test-"));
    mockDb = new DatabaseSync(":memory:");
    mockDb.exec(SCHEMA_SQL);
  });

  afterEach(() => {
    mockDb.close();
    if (tempRoot && fs.existsSync(tempRoot)) {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("支持混存 NCM / QM / KG / 灰歌 / 未购数字专辑 / 云盘 / 本地歌曲且默认使用首曲封面", () => {
    const localAudio = path.join(tempRoot, "local-song.flac");
    fs.writeFileSync(localAudio, Buffer.from("FAKE_FLAC_DATA"));

    const playlist = createPlaylist({ type: "local", title: "全平台混编测试" });
    const mixedTracks: Track[] = [
      {
        id: "ncm-grey-1",
        title: "灰色无版权曲",
        artists: [{ id: "a1", name: "歌手甲" }],
        duration: 210000,
        source: "netease",
        cover: "https://example.com/ncm-grey.jpg",
        fee: 1,
      },
      {
        id: "ncm-album-4",
        title: "未购买数字专辑曲目",
        artists: [{ id: "a2", name: "歌手乙" }],
        duration: 240000,
        source: "netease",
        cover: "https://example.com/ncm-digital.jpg",
        fee: 4,
      },
      {
        id: "ncm-cloud-1",
        title: "云盘歌曲",
        artists: [{ id: "a3", name: "云盘歌手" }],
        duration: 185000,
        source: "netease",
        cover: "https://example.com/cloud.jpg",
        cloud: true,
      },
      {
        id: "qm-001",
        title: "QQ 音乐曲目",
        artists: [{ id: "q1", name: "QM 歌手" }],
        duration: 198000,
        source: "qqmusic",
        cover: "https://example.com/qm.jpg",
      },
      {
        id: "kg-001",
        title: "酷狗曲目",
        artists: [{ id: "k1", name: "KG 歌手" }],
        duration: 205000,
        source: "kugou",
        cover: "https://example.com/kg.jpg",
      },
      {
        id: "local-1",
        title: "本地无损曲目",
        artists: [{ id: "l1", name: "本地歌手" }],
        duration: 230000,
        source: "local",
        path: localAudio,
        cover: "cache://covers/local-first.jpg",
      },
    ];

    const added = addPlaylistTracks(playlist.id, mixedTracks);
    expect(added).toBe(6);

    const detail = getPlaylist(playlist.id);
    expect(detail).not.toBeNull();
    expect(detail?.tracks).toHaveLength(6);
    expect(detail?.cover).toBe("https://example.com/ncm-grey.jpg");
    expect(detail?.tracks.map((t) => `${t.source}:${t.id}`)).toEqual([
      "netease:ncm-grey-1",
      "netease:ncm-album-4",
      "netease:ncm-cloud-1",
      "qqmusic:qm-001",
      "kugou:kg-001",
      "local:local-1",
    ]);
    expect(detail?.tracks[1].fee).toBe(4);
    expect(detail?.tracks[2].cloud).toBe(true);

    // 移除首曲后，默认封面自动更新为新的首曲封面；设定自定义封面则优先覆盖
    removePlaylistTracks(playlist.id, ["ncm-grey-1"]);
    expect(getPlaylist(playlist.id)?.cover).toBe("https://example.com/ncm-digital.jpg");

    setPlaylistCustomCover(playlist.id, "cache://covers/custom-cover.png");
    const customDetail = getPlaylist(playlist.id);
    expect(customDetail?.cover).toBe("cache://covers/custom-cover.png");
    expect(customDetail?.customCover).toBe("cache://covers/custom-cover.png");
  });

  it("按追加模式导入待播列表时严格保持原始顺序", () => {
    const playlist = createPlaylist({ type: "local", title: "待播快照" });
    const q1: Track[] = [
      { id: "101", title: "第一首", artists: [], duration: 1000, source: "qqmusic" },
      { id: "102", title: "第二首", artists: [], duration: 1000, source: "kugou" },
      { id: "103", title: "第三首", artists: [], duration: 1000, source: "netease" },
    ];
    addPlaylistTracks(playlist.id, q1, { append: true });

    const q2: Track[] = [
      { id: "104", title: "第四首", artists: [], duration: 1000, source: "local", path: "/a.mp3" },
      { id: "105", title: "第五首", artists: [], duration: 1000, source: "netease" },
    ];
    addPlaylistTracks(playlist.id, q2, { append: true });

    const detail = getPlaylist(playlist.id);
    expect(detail?.tracks.map((t) => t.title)).toEqual([
      "第一首",
      "第二首",
      "第三首",
      "第四首",
      "第五首",
    ]);
  });

  it("ZIP 导出与导入支持完整打包本地音频，也支持开启选项后排除本地音频", async () => {
    const coversDir = path.join(tempRoot, "cache", "covers");
    fs.mkdirSync(coversDir, { recursive: true });
    const customCoverFile = path.join(coversDir, "cover-demo.png");
    fs.writeFileSync(customCoverFile, Buffer.from("FAKE_PNG_DATA"));

    const audioFile = path.join(tempRoot, "demo-track.mp3");
    fs.writeFileSync(audioFile, Buffer.from("FAKE_MP3_PAYLOAD_12345"));

    const playlist = createPlaylist({ type: "local", title: "我的跨平台归档" });
    setPlaylistCustomCover(playlist.id, "cache://covers/cover-demo.png");
    addPlaylistTracks(
      playlist.id,
      [
        {
          id: "local-zip-1",
          title: "本地歌单测试曲",
          artists: [{ id: "1", name: "测试" }],
          duration: 150000,
          source: "local",
          path: audioFile,
        },
        {
          id: "kg-zip-2",
          title: "酷狗灰歌",
          artists: [{ id: "2", name: "KG" }],
          duration: 180000,
          source: "kugou",
          cover: "https://example.com/kg2.jpg",
          fee: 1,
          extId: "kg-hash-demo",
        },
      ],
      { append: true },
    );

    const detail = getPlaylist(playlist.id)!;
    const fullZip = path.join(tempRoot, "with-audio.zip");
    const lightZip = path.join(tempRoot, "without-audio.zip");

    await writePlaylistZipToPath(detail, fullZip, {
      excludeLocalAudio: false,
      cacheRootDir: path.join(tempRoot, "cache"),
    });
    await writePlaylistZipToPath(detail, lightZip, {
      excludeLocalAudio: true,
      cacheRootDir: path.join(tempRoot, "cache"),
    });

    const fullEntries = await listZipEntries(fullZip);
    const lightEntries = await listZipEntries(lightZip);
    expect(fullEntries).toContain("playlist.json");
    expect(fullEntries).toContain("cover.png");
    expect(fullEntries.some((name) => name.startsWith("audio/"))).toBe(true);

    expect(lightEntries).toContain("playlist.json");
    expect(lightEntries).toContain("cover.png");
    expect(lightEntries.some((name) => name.startsWith("audio/"))).toBe(false);

    // 验证开启“不包含本地歌曲”导入后仅恢复元数据，且包含本地音频的 ZIP 导入后会更新为解包磁盘路径
    const importsRoot = path.join(tempRoot, "imports");
    const importedFull = await readAndImportPlaylistZipFromPath(fullZip, {
      importsRootDir: importsRoot,
      coversDir,
      resolveCoverUrl: (p) => `cache://covers/${path.basename(p)}`,
    });
    const importedDetail = getPlaylist(importedFull.playlist!.id)!;
    expect(importedDetail.title).toBe("我的跨平台归档 (2)");
    expect(importedDetail.customCover).toMatch(/^cache:\/\/covers\/pl_cover_/);
    expect(importedDetail.tracks).toHaveLength(2);
    expect(importedDetail.tracks[0].path).not.toBe(audioFile);
    expect(fs.readFileSync(importedDetail.tracks[0].path!).toString()).toBe(
      "FAKE_MP3_PAYLOAD_12345",
    );
    expect(importedDetail.tracks[1].source).toBe("kugou");
    expect(importedDetail.tracks[1].fee).toBe(1);
    expect(importedDetail.tracks[1].extId).toBe("kg-hash-demo");

    const importedLight = await readAndImportPlaylistZipFromPath(lightZip, {
      importsRootDir: importsRoot,
      coversDir,
      resolveCoverUrl: (p) => `cache://covers/${path.basename(p)}`,
    });
    const importedLightDetail = getPlaylist(importedLight.playlist!.id)!;
    expect(importedLightDetail.tracks).toHaveLength(2);
    expect(importedLightDetail.tracks[0].path).toBe(audioFile);
    expect(getPlaylists().length).toBe(3);
  });

  it("支持含冒号的本地 ID 歌曲、旁路 TTML/LRC 歌词及云盘歌曲随包导出与导入恢复", async () => {
    const audioDir = path.join(tempRoot, "music");
    fs.mkdirSync(audioDir, { recursive: true });
    const colonTrackFile = path.join(audioDir, "晴天.flac");
    fs.writeFileSync(colonTrackFile, Buffer.from("FLAC_COLON_PAYLOAD"));
    const sidecarTtml = path.join(audioDir, "晴天.ttml");
    const sidecarLrc = path.join(audioDir, "晴天.lrc");
    fs.writeFileSync(sidecarTtml, "<tt><body><p>晴天 TTML</p></body></tt>", "utf8");
    fs.writeFileSync(sidecarLrc, "[00:01.00]晴天 LRC", "utf8");

    mockDb
      .prepare(
        `INSERT INTO tracks (id, path, title, artists, album, duration, file_size, scanned_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "local:colon-1",
        colonTrackFile,
        "晴天",
        JSON.stringify([{ id: "1", name: "周杰伦" }]),
        JSON.stringify({ id: "a1", name: "叶惠美" }),
        269000,
        1024,
        Date.now(),
      );

    const playlist = createPlaylist({ type: "local", title: "云盘与歌词归档" });
    addPlaylistTracks(
      playlist.id,
      [
        {
          id: "local:colon-1",
          title: "晴天",
          artists: [{ id: "1", name: "周杰伦" }],
          duration: 269000,
          source: "local",
        },
        {
          id: "ncm-cloud-99",
          title: "云盘私藏曲",
          artists: [{ id: "2", name: "CloudArtist" }],
          duration: 200000,
          source: "netease",
          cloud: true,
        },
      ],
      { append: true },
    );

    const detail = getPlaylist(playlist.id)!;
    expect(detail.tracks[0].path).toBe(colonTrackFile);

    const fullZip = path.join(tempRoot, "cloud-and-lyric.zip");
    await writePlaylistZipToPath(detail, fullZip, {
      excludeLocalAudio: false,
      cacheRootDir: path.join(tempRoot, "cache"),
      resolveCloudAudio: async (track) =>
        track.cloud ? { buffer: Buffer.from("CLOUD_AUDIO_BYTES"), ext: ".mp3" } : null,
    });

    const entries = await listZipEntries(fullZip);
    expect(entries.some((name) => name.startsWith("audio/") && name.includes("晴天"))).toBe(true);
    expect(entries.some((name) => name.startsWith("cloud/") && name.includes("云盘私藏曲"))).toBe(
      true,
    );
    expect(entries.some((name) => name.startsWith("lyrics/") && name.endsWith(".ttml"))).toBe(true);
    expect(entries.some((name) => name.startsWith("lyrics/") && name.endsWith(".lrc"))).toBe(true);

    const excludeZip = path.join(tempRoot, "exclude-audio.zip");
    await writePlaylistZipToPath(detail, excludeZip, {
      excludeLocalAudio: true,
      cacheRootDir: path.join(tempRoot, "cache"),
      resolveCloudAudio: async () => ({ buffer: Buffer.from("SHOULD_NOT_WRITE"), ext: ".mp3" }),
    });
    const excludeEntries = await listZipEntries(excludeZip);
    expect(excludeEntries.some((name) => name.startsWith("audio/"))).toBe(false);
    expect(excludeEntries.some((name) => name.startsWith("cloud/"))).toBe(false);
    expect(excludeEntries.some((name) => name.startsWith("lyrics/"))).toBe(true);

    const excludeCloudOnlyZip = path.join(tempRoot, "exclude-cloud-only.zip");
    await writePlaylistZipToPath(detail, excludeCloudOnlyZip, {
      excludeLocalAudio: false,
      excludeCloudAudio: true,
      cacheRootDir: path.join(tempRoot, "cache"),
      resolveCloudAudio: async () => ({ buffer: Buffer.from("SHOULD_NOT_WRITE"), ext: ".mp3" }),
    });
    const excludeCloudOnlyEntries = await listZipEntries(excludeCloudOnlyZip);
    expect(excludeCloudOnlyEntries.some((name) => name.startsWith("audio/"))).toBe(true);
    expect(excludeCloudOnlyEntries.some((name) => name.startsWith("cloud/"))).toBe(false);
    expect(excludeCloudOnlyEntries.some((name) => name.startsWith("lyrics/"))).toBe(true);

    const cloudOnlyZip = path.join(tempRoot, "cloud-only.zip");
    await writePlaylistZipToPath(detail, cloudOnlyZip, {
      excludeLocalAudio: true,
      excludeCloudAudio: false,
      cacheRootDir: path.join(tempRoot, "cache"),
      resolveCloudAudio: async (track) =>
        track.cloud ? { buffer: Buffer.from("CLOUD_AUDIO_BYTES"), ext: ".mp3" } : null,
    });
    const cloudOnlyEntries = await listZipEntries(cloudOnlyZip);
    expect(cloudOnlyEntries.some((name) => name.startsWith("audio/"))).toBe(false);
    expect(cloudOnlyEntries.some((name) => name.startsWith("cloud/"))).toBe(true);
    expect(cloudOnlyEntries.some((name) => name.startsWith("lyrics/"))).toBe(true);

    const importsRoot = path.join(tempRoot, "imports");
    const imported = await readAndImportPlaylistZipFromPath(fullZip, {
      importsRootDir: importsRoot,
      coversDir: path.join(tempRoot, "cache", "covers"),
      resolveCoverUrl: (p) => `cache://covers/${path.basename(p)}`,
    });
    const importedDetail = getPlaylist(imported.playlist!.id)!;
    expect(importedDetail.tracks).toHaveLength(2);

    const importedAudio = importedDetail.tracks[0].path!;
    const importedStem = path.parse(importedAudio).name;
    const importedDir = path.dirname(importedAudio);
    expect(fs.readFileSync(importedAudio).toString()).toBe("FLAC_COLON_PAYLOAD");
    expect(fs.readFileSync(path.join(importedDir, `${importedStem}.ttml`), "utf8")).toContain(
      "晴天 TTML",
    );
    expect(fs.readFileSync(path.join(importedDir, `${importedStem}.lrc`), "utf8")).toContain(
      "晴天 LRC",
    );

    expect(importedDetail.tracks[1].source).toBe("local");
    expect(importedDetail.tracks[1].cloud).toBe(true);
    expect(fs.readFileSync(importedDetail.tracks[1].path!).toString()).toBe("CLOUD_AUDIO_BYTES");
  });
});
