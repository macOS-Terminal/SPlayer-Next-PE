import type { Track } from "@shared/types/player";
import type { CollectionType } from "@/types/collection";
import { decodePluginCollectionId } from "@/stores/pluginAccount";
import type { LoadCollectionOptions } from "./types";

const PAGE_SIZE = 100;
const MAX_PAGES = 30;

/**
 * 加载插件账号曲库中的歌单，逐页回填曲目
 * @param type - 合集类型，仅支持歌单
 * @param id - 由插件、来源与歌单 ID 组成的合集 ID
 * @param options - 回调与取消信号
 */
export const loadPluginCollection = async (
  type: CollectionType,
  id: string,
  options: LoadCollectionOptions,
): Promise<void> => {
  const target = type === "playlist" ? decodePluginCollectionId(id) : null;
  if (!target) {
    options.onUpdate(null);
    return;
  }
  const tracks: Track[] = [];
  const seen = new Set<string>();
  let title = options.fallbackName ?? target.playlistId;
  let cover: string | undefined;
  let description: string | undefined;
  let creator: string | undefined;
  let trackCount: number | undefined;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const result = await window.api.plugins.libraryPlaylist({
      pluginId: target.pluginId,
      source: target.source,
      id: target.playlistId,
      page,
      limit: PAGE_SIZE,
    });
    if (options.signal?.aborted) return;
    if (result.info) {
      title = result.info.name;
      cover = result.info.cover ?? cover;
      description = result.info.description ?? description;
      creator = result.info.creator ?? creator;
      trackCount = result.info.trackCount ?? trackCount;
    }
    for (const track of result.items) {
      if (seen.has(track.id)) continue;
      seen.add(track.id);
      tracks.push(track);
    }
    const done = !result.hasMore || result.items.length === 0;
    options.onUpdate({
      id,
      type,
      source: "plugin",
      title,
      cover: cover ?? tracks[0]?.cover,
      description,
      creator,
      tracks: tracks.slice(),
      trackCount: done ? tracks.length : (trackCount ?? tracks.length),
    });
    if (done) break;
  }
};
