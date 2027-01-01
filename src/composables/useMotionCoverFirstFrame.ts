import { shallowRef } from "vue";
import type { Track } from "@shared/types/player";

/** 动态封面首帧快照，供流体与模糊背景在存在动态封面时作为取色与纹理源 */
export interface MotionCoverFirstFrame {
  trackKey: string;
  videoSrc: string;
  dataUrl: string;
}

/** 遵循内存纪律：背景采样缩略图最长边上限 300px，避免持有原分辨率帧 */
const MAX_FRAME_EDGE = 300;
/** 首帧编码结果有界 LRU 缓存上限，切回近期曲目或切换横竖屏时免重复抽帧 */
const MAX_FIRST_FRAME_CACHE = 16;

const firstFrameCache = new Map<string, string>();

/** 当前生效曲目的动态封面首帧快照 */
export const motionCoverFirstFrame = shallowRef<MotionCoverFirstFrame | null>(null);

/**
 * 构造与曲目唯一对应的动态封面首帧标识，确保切歌时不会跨曲目串帧
 * @param track - 目标曲目
 * @returns 曲目唯一标识，曲目为空时返回空串
 */
export const buildMotionTrackKey = (
  track: Pick<Track, "source" | "serverId" | "id"> | null | undefined,
): string => {
  if (!track?.id) return "";
  return `${track.source}:${track.serverId ?? ""}:${track.id}`;
};

/**
 * 写入有界首帧缓存并按 LRU 淘汰最旧条目
 * @param videoSrc - 动态封面视频地址
 * @param dataUrl - 已压缩的 JPEG Data URL
 */
const cacheFirstFrame = (videoSrc: string, dataUrl: string): void => {
  if (firstFrameCache.has(videoSrc)) firstFrameCache.delete(videoSrc);
  firstFrameCache.set(videoSrc, dataUrl);
  if (firstFrameCache.size > MAX_FIRST_FRAME_CACHE) {
    const oldest = firstFrameCache.keys().next().value;
    if (oldest !== undefined) firstFrameCache.delete(oldest);
  }
};

/**
 * 从已解码首帧的动态封面视频元素截取缩略图 Data URL（最长边不超过 300px）
 * 若远端视频缺少 CORS 响应头导致画布被污染，则静默返回 null 由上层回退静态封面
 * @param video - 已就绪的 HTMLVideoElement
 * @returns JPEG Data URL，失败或未就绪时返回 null
 */
export const captureVideoFirstFrame = (video: HTMLVideoElement): string | null => {
  if (typeof document === "undefined") return null;
  if (video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) return null;

  const vw = video.videoWidth;
  const vh = video.videoHeight;
  const scale = Math.min(1, MAX_FRAME_EDGE / Math.max(vw, vh));
  const width = Math.max(1, Math.round(vw * scale));
  const height = Math.max(1, Math.round(vh * scale));

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  try {
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(video, 0, 0, width, height);
    return canvas.toDataURL("image/jpeg", 0.88);
  } catch {
    return null;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
};

/**
 * 为当前曲目同步动态封面首帧：优先命中缓存，未命中时从视频截取首帧并写入共享状态
 * @param track - 当前曲目
 * @param videoSrc - 动态封面视频地址
 * @param video - 对应的视频元素
 * @returns 是否成功同步到有效首帧
 */
export const syncMotionCoverFirstFrame = (
  track: Pick<Track, "source" | "serverId" | "id"> | null | undefined,
  videoSrc: string,
  video: HTMLVideoElement | undefined,
): boolean => {
  const trackKey = buildMotionTrackKey(track);
  if (!trackKey || !videoSrc) return false;

  const current = motionCoverFirstFrame.value;
  if (current && current.trackKey === trackKey && current.videoSrc === videoSrc) {
    return true;
  }

  let dataUrl = firstFrameCache.get(videoSrc);
  if (dataUrl) {
    cacheFirstFrame(videoSrc, dataUrl);
  } else if (video) {
    dataUrl = captureVideoFirstFrame(video) ?? undefined;
    if (dataUrl) cacheFirstFrame(videoSrc, dataUrl);
  }
  if (!dataUrl) return false;

  motionCoverFirstFrame.value = { trackKey, videoSrc, dataUrl };
  return true;
};

/**
 * 清理指定曲目（或全部）的动态封面首帧快照，使背景回退至静态封面
 * @param trackKey - 可选，仅当当前快照属于该曲目时清理
 */
export const clearMotionCoverFirstFrame = (trackKey?: string): void => {
  if (!trackKey || motionCoverFirstFrame.value?.trackKey === trackKey) {
    motionCoverFirstFrame.value = null;
  }
};

/**
 * 清空模块级首帧缓存（仅用于测试隔离）
 */
export const resetMotionCoverFirstFrameCache = (): void => {
  firstFrameCache.clear();
  motionCoverFirstFrame.value = null;
};
