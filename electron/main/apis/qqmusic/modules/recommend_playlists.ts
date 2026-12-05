/**
 * QQ 音乐无 Cookie 推荐歌单接口
 *
 * 使用 `music.playlist.PlaylistSquare.GetRecommendFeed` 获取精选公开歌单
 */

import { qmRequest } from "../core/request";
import type { QMModule } from "../core/types";

interface QmFeedResponse {
  List?: Array<{
    Playlist?: {
      basic?: {
        tid?: string | number;
        title?: string;
        desc?: string;
        cover?: { default_url?: string; medium_url?: string; small_url?: string };
        song_cnt?: number;
        creator?: { nick?: string };
      };
    };
  }>;
}

/**
 * 获取无需 Cookie 的 QQ 音乐精选推荐歌单
 * @param params - 包含分页数量 `limit` 的请求参数
 * @returns 归一化后的歌单列表
 */
const recommendPlaylists: QMModule = async (params) => {
  const limit = Math.max(1, Math.min(30, Number(params.limit ?? 12)));
  const data = await qmRequest<QmFeedResponse>(
    "music.playlist.PlaylistSquare",
    "GetRecommendFeed",
    { From: 0, Size: limit },
    { session: false, auth: false },
  );
  const playlists = (data.List ?? []).flatMap((entry) => {
    const basic = entry.Playlist?.basic;
    if (!basic?.tid || !basic.title) return [];
    const cover =
      basic.cover?.default_url || basic.cover?.medium_url || basic.cover?.small_url || "";
    return [
      {
        id: String(basic.tid),
        name: basic.title,
        cover: cover.replace(/^http:/i, "https:"),
        subtitle: basic.desc || basic.creator?.nick || undefined,
        trackCount: basic.song_cnt ?? 0,
      },
    ];
  });
  return { code: 200, playlists };
};

export default recommendPlaylists;
