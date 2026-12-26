import type { Track } from "@shared/types/player";
import type { CoverItem } from "@/types/artist";
import type { NeteaseSong, PersonalFmOptions } from "@shared/types/platform/netease";
import { netease as neteaseApi } from "@/apis/netease";
import { qqmusic as qqmusicApi } from "@/apis/qqmusic";
import { songsToTracks, withPicSize, toPlaylist, toArtist, toAlbum } from "@/utils/format/netease";
import { playlistToCoverItem, artistToCoverItem, albumToCoverItem } from "@/utils/format/coverItem";
import { useSettingsStore } from "@/stores/settings";

/** 每日推荐歌曲（每日 30 首，需登录） */
export const fetchDailySongs = async (): Promise<Track[]> => {
  const body = await neteaseApi.recommend_songs({ timestamp: Date.now() });
  return songsToTracks(body?.data?.dailySongs);
};

/**
 * 心动模式智能播放列表
 * @param seedId - 种子歌曲 id
 * @param playlistId - 歌单 id（「我喜欢的音乐」）
 * @returns 智能推荐的 Track 列表
 */
export const fetchHeartModeList = async (seedId: string, playlistId: string): Promise<Track[]> => {
  const body = await neteaseApi.playmode_intelligence<{ data?: { songInfo: NeteaseSong }[] }>({
    id: seedId,
    pid: playlistId,
  });
  return songsToTracks((body?.data ?? []).map((item) => item.songInfo));
};

/**
 * 获取一批私人 FM 推荐曲目
 * @param options - 可选的 FM 模式与场景选项
 * @returns 推荐的 Track 列表
 */
export const fetchPersonalFm = async (options?: PersonalFmOptions): Promise<Track[]> => {
  const body = await neteaseApi.personal_fm<{ data?: NeteaseSong[] }>({
    ...(options?.mode ? { mode: options.mode } : {}),
    ...(options?.submode ? { submode: options.submode } : {}),
    ...(options?.limit ? { limit: options.limit } : {}),
  });
  return songsToTracks(body?.data ?? []);
};

/**
 * 私人 FM 减少推荐
 * @param songId - 歌曲 id
 * @param playedSec - 实际播放秒数，作为算法反馈
 */
export const submitFmTrash = async (songId: string, playedSec?: number): Promise<void> => {
  await neteaseApi.fm_trash({
    id: songId,
    ...(playedSec !== undefined ? { time: playedSec } : {}),
  });
};

/** 首页推荐区块展示数 */
const HOME_GRID_LIMIT = 12;
/** personalized 拉取数 */
const PERSONALIZED_FETCH_LIMIT = 20;

interface RawRecommendPlaylist {
  id: number | string;
  name: string;
  picUrl?: string;
  copywriter?: string;
  trackCount?: number;
}

/** 推荐歌单原始结构 → 封面卡片 */
const playlistToCover = (raw: RawRecommendPlaylist): CoverItem => ({
  id: String(raw.id),
  source: "netease",
  title: raw.name,
  cover: withPicSize(raw.picUrl),
  subtitle: raw.copywriter || undefined,
  trackCount: raw.trackCount ?? 0,
});

/**
 * 拉取无 Cookie QQ 音乐精选推荐歌单作为免登兜底
 * @param limit - 最大返回数量
 * @returns 歌单封面卡片列表
 */
const fetchQmPublicRecommendPlaylists = async (limit: number): Promise<CoverItem[]> => {
  try {
    const res = await qqmusicApi.recommend_playlists<{
      playlists?: Array<{
        id: string;
        name: string;
        cover?: string;
        subtitle?: string;
        trackCount?: number;
      }>;
    }>({ limit });
    return (res?.playlists ?? []).slice(0, limit).map((item) => ({
      id: item.id,
      source: "qqmusic" as const,
      title: item.name,
      cover: item.cover,
      subtitle: item.subtitle,
      trackCount: item.trackCount ?? 0,
    }));
  } catch {
    return [];
  }
};

/**
 * 推荐歌单
 * 开启无 Cookie 推荐后（无论是否已登录）均强制拉取免登公共推荐歌单（网易云无 Cookie 接口，失败时回落 QQ 音乐公开推荐）；
 * 默认关闭时按登录态获取（已登录取每日专属歌单，未登录取访客推荐）；
 * 过滤掉「私人雷达」类个性化歌单
 * @param loggedIn - 是否已登录
 * @returns 歌单封面卡片列表
 */
export const fetchRecommendPlaylists = async (loggedIn: boolean): Promise<CoverItem[]> => {
  const forceCookieFree = Boolean(useSettingsStore().general.cookieFreeRecommend);
  const usePersonalized = forceCookieFree || !loggedIn;
  const list = usePersonalized
    ? ((
        await neteaseApi
          .personalized<{ result?: RawRecommendPlaylist[] }>({
            limit: PERSONALIZED_FETCH_LIMIT,
            ...(forceCookieFree ? { cookie: "" } : {}),
          })
          .catch(() => null)
      )?.result ?? [])
    : ((await neteaseApi.recommend_resource<{ recommend?: RawRecommendPlaylist[] }>())?.recommend ??
      []);
  const covers = list
    .filter((raw) => !raw.name.includes("雷达"))
    .slice(0, HOME_GRID_LIMIT)
    .map(playlistToCover);
  if (forceCookieFree && covers.length === 0) {
    const topBody = await neteaseApi
      .top_playlist<{
        playlists?: Array<{
          id: number | string;
          name: string;
          coverImgUrl?: string;
          description?: string;
          trackCount?: number;
        }>;
      }>({ limit: PERSONALIZED_FETCH_LIMIT, order: "hot", cookie: "" })
      .catch(() => null);
    const topCovers = (topBody?.playlists ?? [])
      .filter((raw) => !raw.name.includes("雷达"))
      .slice(0, HOME_GRID_LIMIT)
      .map((raw) =>
        playlistToCover({
          id: raw.id,
          name: raw.name,
          picUrl: raw.coverImgUrl,
          copywriter: raw.description,
          trackCount: raw.trackCount,
        }),
      );
    if (topCovers.length > 0) return topCovers;
    return fetchQmPublicRecommendPlaylists(HOME_GRID_LIMIT);
  }
  return covers;
};

/** 雷达歌单固定 id（私人 / 会员 / 时光 / 乐迷 / 宝藏 / 新歌 / 神秘） */
const RADAR_PLAYLIST_IDS = [
  "3136952023",
  "8402996200",
  "5320167908",
  "5327906368",
  "5362359247",
  "5300458264",
  "5341776086",
];

/**
 * 雷达歌单
 * 按固定 id 逐个取歌单详情组装成封面卡片，个别失败不影响整体
 * @returns 雷达歌单封面卡片列表
 */
export const fetchRadarPlaylists = async (): Promise<CoverItem[]> => {
  const results = await Promise.allSettled(
    RADAR_PLAYLIST_IDS.map((id) => neteaseApi.playlist_detail({ id })),
  );
  const covers: CoverItem[] = [];
  for (const result of results) {
    if (result.status === "fulfilled" && result.value?.playlist) {
      covers.push(playlistToCoverItem(toPlaylist(result.value.playlist)));
    }
  }
  return covers;
};

/**
 * 热门歌手
 * @returns 歌手封面卡片列表
 */
export const fetchArtists = async (): Promise<CoverItem[]> => {
  const body = await neteaseApi.top_artists<{ artists?: unknown[] }>({ limit: HOME_GRID_LIMIT });
  return (body?.artists ?? []).map((raw) => artistToCoverItem(toArtist(raw)));
};

/**
 * 新碟上架
 * @returns 专辑封面卡片列表
 */
export const fetchNewAlbums = async (): Promise<CoverItem[]> => {
  const body = await neteaseApi.album_new<{ albums?: unknown[] }>({ limit: HOME_GRID_LIMIT });
  return (body?.albums ?? []).map((raw) => albumToCoverItem(toAlbum(raw)));
};
