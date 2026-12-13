import type { Track } from "@shared/types/player";
import type {
  LegacyPlaylistRecord,
  PlaylistAddTracksOptions,
  PlaylistCreateInput,
  PlaylistDetail,
  PlaylistSummary,
  PlaylistType,
  PlaylistUpdateInput,
} from "@shared/types/playlist";
import { getDb } from "@main/database";
import { getTracksByIds } from "@main/database/queries";

interface PlaylistRow {
  id: string;
  type: PlaylistType;
  title: string;
  description: string | null;
  cover: string | null;
  custom_cover: string | null;
  first_track_cover: string | null;
  track_count: number;
  created_at: number;
  updated_at: number;
}

/**
 * 转换数据库歌单记录（优先展示自定义封面，否则默认取第一首歌曲封面）
 * @param row - 数据库查询结果
 * @returns renderer 可用的歌单列表项
 */
const toSummary = (row: PlaylistRow): PlaylistSummary => ({
  id: row.id,
  type: row.type,
  title: row.title,
  description: row.description ?? undefined,
  cover: row.custom_cover || row.first_track_cover || row.cover || undefined,
  customCover: row.custom_cover ?? undefined,
  trackCount: row.track_count,
  createTime: row.created_at,
  updateTime: row.updated_at,
});

const SELECT_PLAYLIST = `
  SELECT
    p.id,
    p.type,
    p.title,
    p.description,
    p.cover,
    p.custom_cover,
    (
      SELECT COALESCE(t.cover, json_extract(pt2.track_json, '$.cover'))
      FROM playlist_tracks pt2
      LEFT JOIN tracks t ON t.id = pt2.track_id
      WHERE pt2.playlist_id = p.id
      ORDER BY pt2.position ASC, pt2.added_at ASC, pt2.track_id ASC
      LIMIT 1
    ) AS first_track_cover,
    p.created_at,
    p.updated_at,
    COUNT(pt.track_id) AS track_count
  FROM playlists p
  LEFT JOIN playlist_tracks pt ON pt.playlist_id = p.id
`;

/** 为多平台曲目生成歌单内唯一键（本地歌曲沿用原 id 兼容已有扫描记录） */
export const resolvePlaylistTrackKey = (item: Track | string): string => {
  if (typeof item === "string") return item;
  return item.source === "local" ? item.id : `${item.source}:${item.id}`;
};

/** 从本地库补充封面与信息后解析存储行中的 Track */
const parseStoredTrack = (rawJson: string | null): Track | null => {
  if (!rawJson) return null;
  try {
    return JSON.parse(rawJson) as Track;
  } catch {
    return null;
  }
};

/** 同步歌单首曲默认封面缓存 */
const syncFirstTrackCover = (playlistId: string, updatedAt: number): void => {
  const database = getDb();
  const row = database
    .prepare(
      `SELECT COALESCE(t.cover, json_extract(pt.track_json, '$.cover')) AS cover
       FROM playlist_tracks pt
       LEFT JOIN tracks t ON t.id = pt.track_id
       WHERE pt.playlist_id = ?
       ORDER BY pt.position ASC, pt.added_at ASC, pt.track_id ASC
       LIMIT 1`,
    )
    .get(playlistId) as { cover?: string | null } | undefined;
  database
    .prepare("UPDATE playlists SET cover = ?, updated_at = ? WHERE id = ?")
    .run(row?.cover ?? null, updatedAt, playlistId);
};

/** 获取全部歌单列表 */
export const getPlaylists = (): PlaylistSummary[] => {
  const rows = getDb()
    .prepare(
      `${SELECT_PLAYLIST} WHERE p.type = 'local' GROUP BY p.id ORDER BY p.created_at DESC, p.id`,
    )
    .all() as PlaylistRow[];
  return rows.map(toSummary);
};

/**
 * 获取歌单详情（支持多平台曲目快照、灰色歌曲、未购买数字专辑、云盘与本地曲目）
 * @param id - 歌单 ID
 * @returns 歌单及有序歌曲
 */
export const getPlaylist = (id: string): PlaylistDetail | null => {
  const row = getDb()
    .prepare(`${SELECT_PLAYLIST} WHERE p.id = ? AND p.type = 'local' GROUP BY p.id`)
    .get(id) as PlaylistRow | undefined;
  if (!row) return null;
  const rows = getDb()
    .prepare(
      `SELECT pt.track_id, pt.track_json
       FROM playlist_tracks pt
       WHERE pt.playlist_id = ?
       ORDER BY pt.position, pt.added_at, pt.track_id`,
    )
    .all(id) as { track_id: string; track_json: string | null }[];

  const candidateIds = new Set<string>();
  const parsedByRow = rows.map((item) => {
    const snapshot = parseStoredTrack(item.track_json);
    candidateIds.add(item.track_id);
    if (item.track_id.startsWith("local:")) {
      candidateIds.add(item.track_id.slice(6));
    }
    if (snapshot?.source === "local" && snapshot.id) {
      candidateIds.add(snapshot.id);
    }
    return { item, snapshot };
  });
  const fetched = candidateIds.size > 0 ? getTracksByIds([...candidateIds]) : [];
  const byId = new Map(fetched.map((track) => [track.id, track]));

  const tracks = parsedByRow.flatMap(({ item, snapshot }) => {
    const strippedId = item.track_id.startsWith("local:") ? item.track_id.slice(6) : "";
    const liveLocal =
      byId.get(item.track_id) ??
      (strippedId ? byId.get(strippedId) : undefined) ??
      (snapshot?.source === "local" ? byId.get(snapshot.id) : undefined);
    if (liveLocal) return [liveLocal];
    return snapshot ? [snapshot] : [];
  });

  return {
    ...toSummary(row),
    tracks,
  };
};

/**
 * 创建歌单
 * @param input - 歌单信息
 * @returns 新歌单
 */
export const createPlaylist = (input: PlaylistCreateInput): PlaylistSummary => {
  const title = input.title.trim();
  if (!title) throw new Error("歌单名称不能为空");
  if (input.type !== "local") throw new Error("歌单类型无效");
  const now = Date.now();
  const id = `pl_${crypto.randomUUID()}`;
  getDb()
    .prepare(
      `INSERT INTO playlists
        (id, type, title, description, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(id, input.type, title, input.description?.trim() || null, now, now);
  return getPlaylists().find((playlist) => playlist.id === id)!;
};

/**
 * 更新歌单信息
 * @param id - 歌单 ID
 * @param input - 更新内容
 * @returns 更新后的歌单
 */
export const updatePlaylist = (id: string, input: PlaylistUpdateInput): PlaylistSummary | null => {
  const current = getPlaylists().find((playlist) => playlist.id === id);
  if (!current) return null;
  const title = input.title?.trim() ?? current.title;
  if (!title) throw new Error("歌单名称不能为空");
  getDb()
    .prepare(
      `UPDATE playlists
       SET title = ?, description = ?, cover = ?, updated_at = ?
       WHERE id = ?`,
    )
    .run(
      title,
      input.description === undefined ? (current.description ?? null) : input.description || null,
      input.cover === undefined ? (current.cover ?? null) : input.cover || null,
      Date.now(),
      id,
    );
  return getPlaylists().find((playlist) => playlist.id === id) ?? null;
};

/**
 * 设置本地歌单自定义封面
 * @param id - 歌单 ID
 * @param customCover - 自定义封面 URL
 * @returns 更新后的歌单摘要
 */
export const setPlaylistCustomCover = (
  id: string,
  customCover: string | null,
): PlaylistSummary | null => {
  const current = getPlaylists().find((playlist) => playlist.id === id);
  if (!current) return null;
  getDb()
    .prepare("UPDATE playlists SET custom_cover = ?, updated_at = ? WHERE id = ?")
    .run(customCover || null, Date.now(), id);
  return getPlaylists().find((playlist) => playlist.id === id) ?? null;
};

/**
 * 删除歌单
 * @param id - 歌单 ID
 */
export const deletePlaylist = (id: string): void => {
  getDb().transaction(() => {
    getDb().prepare("DELETE FROM playlist_tracks WHERE playlist_id = ?").run(id);
    getDb().prepare("DELETE FROM playlists WHERE id = ?").run(id);
  })();
};

/**
 * 添加多平台/云盘/灰色/未购买数字专辑/本地歌曲到歌单
 * @param id - 歌单 ID
 * @param items - 完整曲目列表或兼容的本地歌曲 ID 列表
 * @param options - 添加选项（append 为 true 时按原顺序追加在末尾）
 * @returns 实际新增数量
 */
export const addPlaylistTracks = (
  id: string,
  items: Array<Track | string>,
  options: PlaylistAddTracksOptions = {},
): number => {
  const playlist = getPlaylists().find((item) => item.id === id);
  if (!playlist || playlist.type !== "local" || items.length === 0) return 0;

  const database = getDb();
  return database.transaction(() => {
    const existingRows = database
      .prepare(
        "SELECT track_id, COALESCE(MAX(position), -1) AS max_pos FROM playlist_tracks WHERE playlist_id = ?",
      )
      .all(id) as { track_id: string | null; max_pos: number }[];
    const allExistingRows = database
      .prepare("SELECT track_id FROM playlist_tracks WHERE playlist_id = ?")
      .all(id) as { track_id: string }[];
    const existingKeys = new Set(allExistingRows.map((item) => item.track_id));

    const seenBatch = new Set<string>();
    const pending: Array<{ key: string; json: string | null }> = [];
    for (const entry of items) {
      const key = resolvePlaylistTrackKey(entry);
      if (!key || seenBatch.has(key) || existingKeys.has(key)) continue;
      if (typeof entry === "string") {
        if (!database.prepare("SELECT 1 FROM tracks WHERE id = ?").get(key)) continue;
        seenBatch.add(key);
        pending.push({ key, json: null });
      } else {
        seenBatch.add(key);
        pending.push({ key, json: JSON.stringify(entry) });
      }
    }
    if (pending.length === 0) return 0;

    const now = Date.now();
    const insert = database.prepare(
      `INSERT INTO playlist_tracks (playlist_id, track_id, track_json, position, added_at)
       VALUES (?, ?, ?, ?, ?)`,
    );

    if (options.append) {
      const basePos = (existingRows[0]?.max_pos ?? -1) + 1;
      pending.forEach((entry, idx) => insert.run(id, entry.key, entry.json, basePos + idx, now));
    } else {
      database
        .prepare("UPDATE playlist_tracks SET position = position + ? WHERE playlist_id = ?")
        .run(pending.length, id);
      pending.forEach((entry, idx) => insert.run(id, entry.key, entry.json, idx, now));
    }

    syncFirstTrackCover(id, now);
    return pending.length;
  })();
};

/**
 * 从本地歌单移除歌曲（兼容本地 ID 与多平台带源前缀键）
 * @param id - 歌单 ID
 * @param trackIds - 歌曲 ID 列表
 * @returns 实际移除数量
 */
export const removePlaylistTracks = (id: string, trackIds: string[]): number => {
  const playlist = getPlaylists().find((item) => item.id === id);
  if (!playlist || playlist.type !== "local") return 0;
  const ids = [...new Set(trackIds)].filter(Boolean);
  if (ids.length === 0) return 0;
  const idSet = new Set(ids);
  const database = getDb();
  return database.transaction(() => {
    const rows = database
      .prepare(
        "SELECT track_id, track_json FROM playlist_tracks WHERE playlist_id = ? ORDER BY position",
      )
      .all(id) as { track_id: string; track_json: string | null }[];

    const toDelete: string[] = [];
    const remaining: string[] = [];
    for (const row of rows) {
      const parsed = parseStoredTrack(row.track_json);
      const matched = idSet.has(row.track_id) || (parsed?.id ? idSet.has(parsed.id) : false);
      if (matched) toDelete.push(row.track_id);
      else remaining.push(row.track_id);
    }
    if (toDelete.length === 0) return 0;

    const del = database.prepare(
      "DELETE FROM playlist_tracks WHERE playlist_id = ? AND track_id = ?",
    );
    for (const key of toDelete) del.run(id, key);

    const updatePosition = database.prepare(
      "UPDATE playlist_tracks SET position = ? WHERE playlist_id = ? AND track_id = ?",
    );
    remaining.forEach((key, position) => updatePosition.run(position, id, key));

    syncFirstTrackCover(id, Date.now());
    return toDelete.length;
  })();
};

/**
 * 持久化本地歌单的新曲目顺序，未包含的旧曲目保留在末尾并同步首曲封面
 * @param id - 本地歌单 ID
 * @param trackIds - 新的有序曲目 ID 列表
 * @returns 是否成功更新顺序
 */
export const reorderPlaylistTracks = (id: string, trackIds: string[]): boolean => {
  const playlist = getPlaylists().find((item) => item.id === id);
  if (!playlist || playlist.type !== "local" || trackIds.length === 0) return false;

  const database = getDb();
  return database.transaction(() => {
    const rows = database
      .prepare(
        "SELECT track_id, track_json FROM playlist_tracks WHERE playlist_id = ? ORDER BY position",
      )
      .all(id) as { track_id: string; track_json: string | null }[];
    if (rows.length <= 1) return false;

    // 按请求顺序匹配每条存储行（兼容 track_id、去 local: 前缀以及快照内 id）
    const byLookup = new Map<string, string>();
    for (const row of rows) {
      byLookup.set(row.track_id, row.track_id);
      if (row.track_id.startsWith("local:")) {
        byLookup.set(row.track_id.slice(6), row.track_id);
      }
      const parsed = parseStoredTrack(row.track_json);
      if (parsed?.id) {
        byLookup.set(String(parsed.id), row.track_id);
      }
    }

    const orderedKeys: string[] = [];
    const placed = new Set<string>();
    for (const rawId of trackIds) {
      const matched = byLookup.get(String(rawId));
      if (matched && !placed.has(matched)) {
        orderedKeys.push(matched);
        placed.add(matched);
      }
    }
    for (const row of rows) {
      if (!placed.has(row.track_id)) {
        orderedKeys.push(row.track_id);
        placed.add(row.track_id);
      }
    }

    const updatePosition = database.prepare(
      "UPDATE playlist_tracks SET position = ? WHERE playlist_id = ? AND track_id = ?",
    );
    orderedKeys.forEach((key, position) => updatePosition.run(position, id, key));

    syncFirstTrackCover(id, Date.now());
    return true;
  })();
};

/**
 * 导入旧版 renderer 本地歌单
 * @param records - IndexedDB 歌单记录
 */
export const importLegacyPlaylists = (records: LegacyPlaylistRecord[]): void => {
  if (records.length === 0) return;
  const database = getDb();
  database.transaction(() => {
    const insertPlaylist = database.prepare(
      `INSERT OR IGNORE INTO playlists
        (id, type, title, description, cover, created_at, updated_at)
       VALUES (?, 'local', ?, ?, ?, ?, ?)`,
    );
    const insertTrack = database.prepare(
      `INSERT OR IGNORE INTO playlist_tracks (playlist_id, track_id, position, added_at)
       SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM tracks WHERE id = ?)`,
    );
    const now = Date.now();
    for (const record of records) {
      const createdAt = record.createTime ?? now;
      const updatedAt = record.updateTime ?? createdAt;
      insertPlaylist.run(
        record.id,
        record.title,
        record.description ?? null,
        record.cover ?? null,
        createdAt,
        updatedAt,
      );
      record.trackIds.forEach((trackId, position) =>
        insertTrack.run(record.id, trackId, position, updatedAt, trackId),
      );
    }
  })();
};

/** 清空全部歌单及歌曲关系 */
export const clearPlaylists = (): void => {
  const database = getDb();
  database.transaction(() => {
    database.prepare("DELETE FROM playlist_tracks").run();
    database.prepare("DELETE FROM playlists").run();
  })();
};
