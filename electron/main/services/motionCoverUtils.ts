import type { MotionCoverResult, MotionCoverVariant } from "@shared/types/player";
import { normalize } from "../apis/common/lyric/utils";

export interface MotionCoverArtwork {
  dictionary?: {
    motionDetailSquare?: { video?: string };
    motionDetailTall?: { video?: string };
  };
}

/** Apple Music `amp-api` catalog `editorialVideo` 字段结构 */
export interface EditorialVideoMap {
  motionDetailSquare?: { video?: string };
  motionSquareVideo1x1?: { video?: string };
  motionDetailTall?: { video?: string };
  motionTallVideo3x4?: { video?: string };
}

/** QQ 音乐专辑基础信息中的动态封面字段 */
export interface QMAlbumMotionCoverInfo {
  /** 竖屏 3:4 动态封面视频 ID */
  dynamicCoverVid?: string;
  /** 方形 1:1 专辑头图视频 ID */
  headVideoVid?: string;
  /** 备用方形头图媒体列表 */
  headMediaList?: Array<{ vid?: string }> | null;
}

/** QQ 音乐 MvUrlProxy 返回的单档位 mp4 条目 */
export interface QMMvMp4Entry {
  code?: number;
  filetype?: number;
  fileSize?: number;
  freeflow_url?: string[];
  url?: string[];
  comm_url?: string[];
}

/** 发行版本修饰词，括号内、空格分隔与短横线分隔三种写法共用 */
const ALBUM_EDITION_WORDS =
  "(?:version|deluxe|explicit|clean|remaster(?:ed)?|anniversary|expanded|special|platinum|bonus|edition|live|acoustic|single|ep|soundtrack|reissue|standard|explicit\\s+version|纪念|豪华|精选|特别|典藏|重置|重制|现场)(?:版)?";

/**
 * 匹配专辑名末尾的发行版本修饰，支持括号包裹、`-`/`:` 分隔与空格分隔三种写法
 * 例：`目标专辑 豪华版`、`Album (Deluxe)`、`Album - Single`
 */
const ALBUM_EDITION_SUFFIX_RE = new RegExp(
  "(?:\\s*[([（【][^)\\]）】]*" +
    ALBUM_EDITION_WORDS +
    "[^)\\]）】]*[)\\]）】]" +
    "|\\s*[-–:]\\s*(?:single|ep|deluxe(?:\\s+edition)?|remaster(?:ed)?|anniversary(?:\\s+edition)?)\\b.*$" +
    "|\\s+" +
    ALBUM_EDITION_WORDS +
    "$)",
  "gi",
);

/**
 * 剥离专辑名末尾的发行版本修饰后缀（如 Taylor's Version / Deluxe / Single 等），保留核心专辑名称
 * @param albumName - 原始专辑名
 * @returns 剥离版本后缀后的专辑主名称
 */
export const stripAlbumEditionSuffix = (albumName: string): string => {
  let prev = albumName.trim();
  for (let i = 0; i < 4; i++) {
    const next = prev.replace(ALBUM_EDITION_SUFFIX_RE, "").trim();
    if (next === prev) break;
    prev = next;
  }
  return prev || albumName.trim();
};

/** 专辑资料缺失时不据此误杀；双方都有资料时要求剥离版本后缀后的主专辑名完全一致，避免短单词子串串烧误匹配。 */
export const isRelatedAlbum = (trackAlbum: string, candidateAlbum: string): boolean => {
  const normalizedTrackAlbum = normalize(trackAlbum);
  const normalizedCandidateAlbum = normalize(candidateAlbum);
  if (!normalizedTrackAlbum || !normalizedCandidateAlbum) return true;
  if (normalizedTrackAlbum === normalizedCandidateAlbum) return true;
  const baseTrack = normalize(stripAlbumEditionSuffix(trackAlbum));
  const baseCandidate = normalize(stripAlbumEditionSuffix(candidateAlbum));
  return Boolean(baseTrack && baseCandidate && baseTrack === baseCandidate);
};

/** 按期望画幅从 Apple Music videoArtwork 挑选视频，仅命中另一画幅时自动双向兜底 */
export const selectMotionCoverVideo = (
  artwork: MotionCoverArtwork | undefined,
  preferred: MotionCoverVariant,
): MotionCoverResult | null => {
  const tall = artwork?.dictionary?.motionDetailTall?.video;
  const square = artwork?.dictionary?.motionDetailSquare?.video;
  if (preferred === "tall") {
    if (tall) return { url: tall, variant: "tall" };
    return square ? { url: square, variant: "square" } : null;
  }
  if (square) return { url: square, variant: "square" };
  return tall ? { url: tall, variant: "tall" } : null;
};

/**
 * 从 Apple Music 目录接口的 `editorialVideo` 字段挑选匹配画幅的 HLS 主列表地址
 * @param editorialVideo - Apple Music `attributes.editorialVideo` 对象
 * @param preferred - 期望画幅变体
 * @returns 选中的视频地址与实际画幅，均无数据时返回 null
 */
export const selectEditorialMotionCoverVideo = (
  editorialVideo: EditorialVideoMap | undefined,
  preferred: MotionCoverVariant,
): MotionCoverResult | null => {
  if (!editorialVideo) return null;
  const tallUrl =
    editorialVideo.motionDetailTall?.video || editorialVideo.motionTallVideo3x4?.video;
  const squareUrl =
    editorialVideo.motionDetailSquare?.video || editorialVideo.motionSquareVideo1x1?.video;
  if (preferred === "tall") {
    if (tallUrl) return { url: tallUrl, variant: "tall" };
    return squareUrl ? { url: squareUrl, variant: "square" } : null;
  }
  if (squareUrl) return { url: squareUrl, variant: "square" };
  return tallUrl ? { url: tallUrl, variant: "tall" } : null;
};

/**
 * 按优先画幅从 QQ 音乐专辑信息中选取动态封面 vid（竖屏首选 3:4，方形首选 1:1，均允许回退）
 * @param info - QQ 音乐专辑 basicInfo 动态字段
 * @param preferred - 期望画幅变体
 * @returns 选中的 vid 及实际画幅，均缺失时为 null
 */
export const selectQmMotionCoverVid = (
  info: QMAlbumMotionCoverInfo | undefined,
  preferred: MotionCoverVariant,
): { vid: string; variant: MotionCoverVariant } | null => {
  const tallVid = info?.dynamicCoverVid?.trim() || undefined;
  const squareVid =
    info?.headVideoVid?.trim() ||
    info?.headMediaList?.find((item) => item?.vid?.trim())?.vid?.trim() ||
    undefined;
  if (preferred === "tall") {
    if (tallVid) return { vid: tallVid, variant: "tall" };
    return squareVid ? { vid: squareVid, variant: "square" } : null;
  }
  if (squareVid) return { vid: squareVid, variant: "square" };
  return tallVid ? { vid: tallVid, variant: "tall" } : null;
};

/**
 * 从 MvUrlProxy 返回的 mp4 档位数组中选取不超体积上限的最高清晰度直链
 * @param entries - 同一 vid 的多档位 mp4 条目
 * @param maxFileBytes - 最大允许文件字节数
 * @returns 升级为 https 的 mp4 直链，无可用地址时为 null
 */
export const pickQmMotionCoverMp4Url = (
  entries: QMMvMp4Entry[] | undefined,
  maxFileBytes: number,
): string | null => {
  if (!entries?.length) return null;
  const candidates = entries
    .flatMap((entry) => {
      if (entry.code !== 0) return [];
      if (entry.fileSize && entry.fileSize > maxFileBytes) return [];
      const rawUrl =
        entry.freeflow_url?.find(Boolean) ||
        entry.url?.find(Boolean) ||
        entry.comm_url?.find(Boolean);
      if (!rawUrl) return [];
      return [
        {
          filetype: entry.filetype ?? 0,
          fileSize: entry.fileSize ?? 0,
          url: rawUrl.replace(/^http:/i, "https:"),
        },
      ];
    })
    .sort((left, right) => right.filetype - left.filetype || right.fileSize - left.fileSize);
  return candidates[0]?.url ?? null;
};
