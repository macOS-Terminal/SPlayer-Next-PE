/** 支持 MV 播放与下载的音乐平台标识 */
export type MvPlatform = "netease" | "qqmusic" | "kugou";

/** MV 参演歌手信息 */
export interface MvArtist {
  id?: string;
  name: string;
  avatar?: string;
}

/** MV 单档清晰度视频流 */
export interface MvSourceUrl {
  /** 清晰度展示标签（如 1080P / 720P / 480P / 240P） */
  label: string;
  /** 清晰度数值（用于排序，如 1080 / 720 / 480 / 240） */
  resolution: number;
  /** 平台原始清晰度参数（NCM 码率 / QM filetype / KG 档位键） */
  qualityKey: string;
  /** 视频直链（空字符串表示可按需解析） */
  url: string;
  /** 文件大小（字节，可选） */
  size?: number;
}

/** 相关/推荐 MV 条目 */
export interface MvRelatedItem {
  id: string;
  source: MvPlatform;
  title: string;
  artist: string;
  cover?: string;
  /** 时长（毫秒） */
  duration: number;
  playCount?: number;
}

/** MV 评论条目 */
export interface MvCommentItem {
  id: string;
  userName: string;
  avatar?: string;
  content: string;
  time?: number;
  timeStr?: string;
  likedCount?: number;
}

/** 统一 MV 详情结构 */
export interface MvDetail {
  id: string;
  source: MvPlatform;
  title: string;
  artists: MvArtist[];
  cover?: string;
  /** 时长（毫秒） */
  duration: number;
  playCount?: number;
  publishTime?: string;
  desc?: string;
  subCount?: number;
  likeCount?: number;
  commentCount?: number;
  /** 按清晰度从高到低排列的可用视频流 */
  sources: MvSourceUrl[];
  /** 相关 MV 推荐列表 */
  related: MvRelatedItem[];
}

/** MV 评论分页结果 */
export interface MvCommentPage {
  total: number;
  hasMore: boolean;
  comments: MvCommentItem[];
}

/** MV 下载请求参数 */
export interface MvDownloadRequest {
  source: MvPlatform;
  mvId: string;
  title: string;
  artist: string;
  qualityKey: string;
  qualityLabel: string;
  url: string;
}

/** MV 下载进度推送负载 */
export interface MvDownloadProgress {
  taskId: string;
  mvId: string;
  source: MvPlatform;
  qualityLabel: string;
  status: "downloading" | "done" | "error" | "canceled";
  receivedBytes: number;
  totalBytes: number;
  progress: number;
  filePath?: string;
  error?: string;
}

/** MV 下载启动结果 */
export interface MvDownloadResult {
  ok: boolean;
  taskId?: string;
  filePath?: string;
  error?: string;
}

/** 歌曲批量补查 MV ID 请求项 */
export interface TrackMvLookupItem {
  id: string;
  extId?: string;
  source: MvPlatform;
}

/** 渲染进程调用的 MV 跨进程接口 */
export interface MvApi {
  getDetail: (
    source: MvPlatform,
    mvId: string,
  ) => Promise<{ ok: boolean; data?: MvDetail; error?: string }>;
  getUrl: (
    source: MvPlatform,
    mvId: string,
    qualityKey?: string,
  ) => Promise<{ ok: boolean; data?: MvSourceUrl; error?: string }>;
  getComments: (
    source: MvPlatform,
    mvId: string,
    page?: number,
    limit?: number,
  ) => Promise<{ ok: boolean; data?: MvCommentPage; error?: string }>;
  resolveTrackMvIds: (items: TrackMvLookupItem[]) => Promise<Record<string, string>>;
  download: (req: MvDownloadRequest) => Promise<MvDownloadResult>;
  cancelDownload: (taskId: string) => Promise<void>;
  onDownloadProgress: (callback: (progress: MvDownloadProgress) => void) => () => void;
}

