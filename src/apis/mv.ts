import type {
  MvCommentPage,
  MvDetail,
  MvDownloadRequest,
  MvDownloadResult,
  MvPlatform,
  MvSourceUrl,
  TrackMvLookupItem,
} from "@shared/types/mv";

/**
 * 判断曲目来源是否属于支持 MV 的平台（NCM / QM / KG）
 * @param source - 曲目音源标识
 * @returns 是否为受支持的 MV 平台
 */
export const isMvSupportedSource = (source: string | undefined): source is MvPlatform =>
  source === "netease" || source === "qqmusic" || source === "kugou";

/**
 * 获取 MV 详情、多档清晰度与相关推荐
 * @param source - 音乐平台
 * @param mvId - MV 标识
 * @returns MV 详情
 */
export const fetchMvDetail = async (source: MvPlatform, mvId: string): Promise<MvDetail> => {
  const res = await window.api.mv.getDetail(source, mvId);
  if (!res.ok || !res.data) {
    throw new Error(res.error || "获取 MV 信息失败");
  }
  return res.data;
};

/**
 * 重新解析指定清晰度的 MV 视频流地址
 * @param source - 音乐平台
 * @param mvId - MV 标识
 * @param qualityKey - 清晰度键
 * @returns 视频流信息
 */
export const fetchMvUrl = async (
  source: MvPlatform,
  mvId: string,
  qualityKey?: string,
): Promise<MvSourceUrl> => {
  const res = await window.api.mv.getUrl(source, mvId, qualityKey);
  if (!res.ok || !res.data) {
    throw new Error(res.error || "获取 MV 播放地址失败");
  }
  return res.data;
};

/**
 * 分页拉取 MV 评论
 * @param source - 音乐平台
 * @param mvId - MV 标识
 * @param page - 页码
 * @param limit - 每页条数
 * @returns 评论分页数据
 */
export const fetchMvComments = async (
  source: MvPlatform,
  mvId: string,
  page = 1,
  limit = 20,
): Promise<MvCommentPage> => {
  const res = await window.api.mv.getComments(source, mvId, page, limit);
  if (!res.ok || !res.data) {
    return { total: 0, hasMore: false, comments: [] };
  }
  return res.data;
};

/**
 * 批量补查歌曲列表缺失的 MV ID（用于历史播放记录卡片）
 * @param items - 待查询歌曲列表
 * @returns `source:id` → `mvId` 映射
 */
export const resolveTrackMvIds = async (
  items: TrackMvLookupItem[],
): Promise<Record<string, string>> => {
  if (items.length === 0) return {};
  return window.api.mv.resolveTrackMvIds(items);
};

/**
 * 启动 MV 下载任务
 * @param req - 下载请求参数
 * @returns 启动结果
 */
export const startMvDownload = async (req: MvDownloadRequest): Promise<MvDownloadResult> =>
  window.api.mv.download(req);

/**
 * 取消正在进行的 MV 下载任务
 * @param taskId - 下载任务标识
 */
export const cancelMvDownload = async (taskId: string): Promise<void> => {
  await window.api.mv.cancelDownload(taskId);
};
