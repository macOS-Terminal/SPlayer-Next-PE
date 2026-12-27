import localforage from "localforage";
import type { Track } from "@shared/types/player";
import type {
  LegacyPlaylistRecord,
  PlaylistAddTracksOptions,
  PlaylistExportZipOptions,
  PlaylistSummary,
  PlaylistZipActionResult,
} from "@shared/types/playlist";
import type { Collection } from "@/types/collection";
import { queue as queueRef } from "@/stores/queue";
import { useSettingsStore } from "@/stores/settings";

const legacyDb = localforage.createInstance({ name: "splayer", storeName: "playlists" });

/** 将数据库歌单详情转为前端 Collection 视图结构 */
const toCollection = (
  detail: NonNullable<Awaited<ReturnType<typeof window.api.playlist.get>>>,
): Collection => ({
  id: detail.id,
  type: "playlist",
  source: "local",
  title: detail.title,
  description: detail.description,
  cover: detail.cover,
  customCover: detail.customCover,
  tracks: detail.tracks,
  trackCount: detail.tracks.length,
  createTime: detail.createTime,
  updateTime: detail.updateTime,
});

export const usePlaylistStore = defineStore("playlist", () => {
  /** 本地歌单列表 */
  const playlists = shallowRef<PlaylistSummary[]>([]);
  const initialized = ref(false);

  /** 将旧版 IndexedDB 本地歌单一次性导入主进程 */
  const migrateLegacy = async (): Promise<void> => {
    const records: LegacyPlaylistRecord[] = [];
    await legacyDb.iterate<LegacyPlaylistRecord, void>((record) => {
      records.push({
        id: record.id,
        title: record.title,
        description: record.description,
        cover: record.cover,
        trackIds: record.trackIds,
        createTime: record.createTime,
        updateTime: record.updateTime,
      });
    });
    if (records.length === 0) return;
    await window.api.playlist.importLegacy(records);
    await legacyDb.clear();
  };

  /** 刷新本地歌单列表 */
  const reload = async (): Promise<void> => {
    playlists.value = await window.api.playlist.list();
  };

  /** 加载全部类型的歌单列表 */
  const load = async (): Promise<void> => {
    await migrateLegacy();
    await reload();
    initialized.value = true;
  };

  /** 获取本地歌单完整数据 */
  const get = async (id: string): Promise<Collection | null> => {
    const detail = await window.api.playlist.get(id);
    if (!detail || detail.type !== "local") return null;
    return toCollection(detail);
  };

  /** 创建本地歌单 */
  const create = async (title: string, description?: string): Promise<Collection> => {
    const created = await window.api.playlist.create({
      type: "local",
      title,
      description,
    });
    playlists.value = [created, ...playlists.value];
    return {
      id: created.id,
      type: "playlist",
      source: "local",
      title: created.title,
      description: created.description,
      cover: created.cover,
      customCover: created.customCover,
      tracks: [],
      trackCount: 0,
      createTime: created.createTime,
      updateTime: created.updateTime,
    };
  };

  /** 更新歌单信息 */
  const update = async (
    id: string,
    data: Partial<Pick<PlaylistSummary, "title" | "description">>,
  ): Promise<void> => {
    const updated = await window.api.playlist.update(id, data);
    if (!updated) return;
    playlists.value = playlists.value.map((playlist) => (playlist.id === id ? updated : playlist));
  };

  /** 删除歌单 */
  const remove = async (id: string): Promise<void> => {
    await window.api.playlist.remove(id);
    playlists.value = playlists.value.filter((playlist) => playlist.id !== id);
  };

  /**
   * 添加歌曲到本地歌单（完整保留多平台、灰色曲目、未购买数字专辑、云盘与本地曲目信息）
   * @param id - 歌单 ID
   * @param tracks - 曲目列表
   * @param options - 插入选项（append 为 true 时按原顺序追加到末尾）
   * @returns 实际新增数量
   */
  const addTracks = async (
    id: string,
    tracks: Track[],
    options?: PlaylistAddTracksOptions,
  ): Promise<number> => {
    const rawTracks = tracks.map((track) => toRaw(track));
    const count = await window.api.playlist.addTracks(id, rawTracks, options);
    if (count > 0) {
      await reload();
    }
    return count;
  };

  /** 从本地歌单移除歌曲 */
  const removeTracks = async (id: string, trackIds: string[]): Promise<void> => {
    const count = await window.api.playlist.removeTracks(id, trackIds);
    if (count === 0) return;
    await reload();
  };

  /**
   * 调整本地歌单曲目顺序并持久化到 SQLite，同时刷新封面摘要
   * @param id - 本地歌单 ID
   * @param trackIds - 新的有序曲目 ID 列表
   * @returns 是否成功持久化
   */
  const reorderTracks = async (id: string, trackIds: string[]): Promise<boolean> => {
    const ok = await window.api.playlist.reorderTracks(id, trackIds);
    if (ok) await reload();
    return ok;
  };

  /** 选择并设置本地歌单自定义封面 */
  const setCustomCover = async (id: string): Promise<PlaylistSummary | null> => {
    const updated = await window.api.playlist.setCustomCover(id);
    if (!updated) return null;
    playlists.value = playlists.value.map((pl) => (pl.id === id ? updated : pl));
    return updated;
  };

  /** 清除自定义封面，恢复默认使用歌单首曲封面 */
  const clearCustomCover = async (id: string): Promise<PlaylistSummary | null> => {
    const updated = await window.api.playlist.clearCustomCover(id);
    if (!updated) return null;
    playlists.value = playlists.value.map((pl) => (pl.id === id ? updated : pl));
    return updated;
  };

  /**
   * 导出本地歌单为 ZIP 压缩包（默认读取导出本地/云盘设置开关，也允许按次覆盖）
   * @param id - 本地歌单 ID
   * @param options - 可选导出参数覆盖
   * @returns 导出结果
   */
  const exportZip = async (
    id: string,
    options?: PlaylistExportZipOptions,
  ): Promise<PlaylistZipActionResult> => {
    const settings = useSettingsStore();
    return window.api.playlist.exportZip(id, {
      excludeLocalAudio:
        options?.excludeLocalAudio ?? settings.general.excludeLocalAudioOnPlaylistExport,
      excludeCloudAudio:
        options?.excludeCloudAudio ?? settings.general.excludeCloudAudioOnPlaylistExport,
    });
  };

  /** 从 ZIP 压缩包导入为新本地歌单 */
  const importZip = async (): Promise<PlaylistZipActionResult> => {
    const res = await window.api.playlist.importZip();
    if (!res.canceled && res.playlist) {
      await reload();
    }
    return res;
  };

  /**
   * 一键将当前待播列表按完全一致的顺序导入本地歌单；
   * 同步到已有歌单时移除歌单中已被待播列表删除的曲目，并按当前待播队列精确对齐顺序
   * @param targetPlaylistId - 传入则同步到指定歌单；缺省则新建本地歌单
   * @param customTitle - 新建歌单标题（缺省按时间自动命名）
   * @returns 创建/目标歌单及实际导入曲目数
   */
  const importQueue = async (
    targetPlaylistId?: string,
    customTitle?: string,
  ): Promise<{ playlist: PlaylistSummary; added: number } | null> => {
    const entries = [...queueRef.value].map((track) => toRaw(track));
    if (entries.length === 0) return null;

    const toTrackKey = (track: Track): string =>
      track.source === "local" ? track.id : `${track.source}:${track.id}`;
    const orderedKeys = entries.map(toTrackKey);
    const queueKeySet = new Set(orderedKeys);

    let targetId = targetPlaylistId;
    if (!targetId) {
      const now = new Date();
      const pad = (n: number) => String(n).padStart(2, "0");
      const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
      const created = await create(customTitle?.trim() || stamp);
      targetId = created.id;
    } else {
      // 重新导入至已有歌单时，移除待播列表中已删除的旧曲目，避免 reorderTracks 将其留在歌单末尾
      const existing = await get(targetId);
      if (existing?.tracks.length) {
        const staleKeys = existing.tracks.map(toTrackKey).filter((key) => !queueKeySet.has(key));
        if (staleKeys.length > 0) {
          await removeTracks(targetId, staleKeys);
        }
      }
    }

    const added = await addTracks(targetId, entries, { append: true });
    if (targetPlaylistId && orderedKeys.length > 1) {
      await reorderTracks(targetId, orderedKeys);
    }
    const summary = playlists.value.find((p) => p.id === targetId);
    if (!summary) return null;
    return { playlist: summary, added: targetPlaylistId ? queueKeySet.size : added };
  };

  /** 清空全部歌单 */
  const clear = async (): Promise<void> => {
    await window.api.playlist.clear();
    await legacyDb.clear();
    playlists.value = [];
  };

  return {
    playlists,
    localPlaylists: playlists,
    initialized,
    load,
    reload,
    get,
    create,
    update,
    remove,
    addTracks,
    removeTracks,
    reorderTracks,
    setCustomCover,
    clearCustomCover,
    exportZip,
    importZip,
    importQueue,
    clear,
  };
});
