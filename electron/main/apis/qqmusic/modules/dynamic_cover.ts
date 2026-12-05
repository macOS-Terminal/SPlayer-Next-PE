/**
 * QQ 音乐动态封面接口
 *
 * AlbumInfoServer.GetAlbumDetail 返回专辑动态封面 vid（dynamicCoverVid / headVideoVid）
 * 再通过 MvUrlProxy.GetMvUrls 解析可用 mp4 直链
 */

import type { MotionCoverVariant } from "@shared/types/player";
import {
  pickQmMotionCoverMp4Url,
  selectQmMotionCoverVid,
  type QMAlbumMotionCoverInfo,
  type QMMvMp4Entry,
} from "@main/services/motionCoverUtils";
import { formatSingerName } from "../core/config";
import { qmRequest } from "../core/request";
import type { QMAudioInfo } from "../core/song";
import type { QMModule } from "../core/types";

interface AlbumDetailResponse {
  basicInfo?: QMAlbumMotionCoverInfo;
}

interface MvUrlProxyResponse {
  [vid: string]: {
    mp4?: QMMvMp4Entry[];
  };
}

interface MobileSearchSongsResponse {
  body?: {
    item_song?: QMAudioInfo[];
  };
}

/** QQ 音乐单曲搜索返回的轻量专辑候选 */
export interface QmSearchAlbumCandidate {
  name: string;
  artist: string;
  album: string;
  albumMid: string;
  duration: number;
}

const DEFAULT_MAX_FILE_BYTES = 20 * 1024 * 1024;

/**
 * 获取 QQ 音乐专辑的动态封面 vid 与实际画幅
 * @param albumMid - QQ 音乐专辑 MID
 * @param preferred - 期望画幅变体
 * @param signal - 外部中止信号
 * @returns 选中的 vid 与画幅，无动态封面时为 null
 */
export const fetchQmAlbumDynamicCover = async (
  albumMid: string,
  preferred: MotionCoverVariant,
  signal?: AbortSignal,
): Promise<{ vid: string; variant: MotionCoverVariant } | null> => {
  const data = await qmRequest<AlbumDetailResponse>(
    "music.musichallAlbum.AlbumInfoServer",
    "GetAlbumDetail",
    { albumMid },
    { session: false, auth: false, signal },
  );
  return selectQmMotionCoverVid(data?.basicInfo, preferred);
};

/**
 * 根据 vid 获取 QQ 音乐动态封面的高码率 mp4 直链
 * @param vid - 视频 ID
 * @param maxFileBytes - 最大允许文件字节数
 * @param signal - 外部中止信号
 * @returns mp4 直链，未命中时为 null
 */
export const fetchQmMotionCoverMp4Url = async (
  vid: string,
  maxFileBytes: number,
  signal?: AbortSignal,
): Promise<string | null> => {
  const data = await qmRequest<MvUrlProxyResponse>(
    "music.stream.MvUrlProxy",
    "GetMvUrls",
    { vids: [vid], request_type: 10003, addrtype: 3, format: 264 },
    { session: false, auth: false, signal },
  );
  return pickQmMotionCoverMp4Url(data?.[vid]?.mp4, maxFileBytes);
};

/**
 * 在 QQ 音乐曲库搜索曲目候选，用于反查关联专辑 MID
 * @param keyword - 搜索关键词
 * @param signal - 外部中止信号
 * @returns 归一化后的曲目候选列表
 */
export const searchQmAlbumMidCandidates = async (
  keyword: string,
  signal?: AbortSignal,
): Promise<QmSearchAlbumCandidate[]> => {
  const data = await qmRequest<MobileSearchSongsResponse>(
    "music.search.SearchCgiService",
    "DoSearchForQQMusicMobile",
    {
      search_type: 0,
      query: keyword,
      page_num: 1,
      num_per_page: 10,
      highlight: 0,
      nqc_flag: 0,
      multi_zhida: 0,
      cat: 2,
      grp: 1,
      sin: 0,
      sem: 0,
    },
    { session: false, auth: false, signed: true, signal },
  );
  return (data.body?.item_song ?? []).flatMap((song) => {
    const albumMid = song.album?.mid?.trim();
    if (!albumMid) return [];
    return [
      {
        name: song.title ?? song.name ?? "",
        artist: formatSingerName(song.singer),
        album: song.album?.name || song.album?.title || "",
        albumMid,
        duration: (song.interval ?? 0) * 1000,
      },
    ];
  });
};

/**
 * QM 模块入口：支持传 vid 直查直链或传 albumMid 匹配动态封面
 * @param params - 包含 albumMid / vid 与可选 variant 的请求参数
 * @returns 解析结果
 */
const dynamicCover: QMModule = async (params) => {
  const preferred: MotionCoverVariant = params.variant === "tall" ? "tall" : "square";
  const vidParam = typeof params.vid === "string" ? params.vid.trim() : "";
  if (vidParam) {
    const url = await fetchQmMotionCoverMp4Url(vidParam, DEFAULT_MAX_FILE_BYTES);
    return { code: 200, vid: vidParam, variant: preferred, url };
  }
  const albumMid = typeof params.albumMid === "string" ? params.albumMid.trim() : "";
  if (!albumMid) return { code: 400, message: "albumMid or vid required" };
  const matched = await fetchQmAlbumDynamicCover(albumMid, preferred);
  if (!matched) return { code: 200, vid: null, variant: preferred, url: null };
  const url = await fetchQmMotionCoverMp4Url(matched.vid, DEFAULT_MAX_FILE_BYTES);
  return { code: 200, vid: matched.vid, variant: matched.variant, url };
};

export default dynamicCover;
