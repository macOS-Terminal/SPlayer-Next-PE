/**
 * QM MV 详情、多清晰度播放地址、相关推荐与评论模块
 */

import { qmRequest } from "../core/request";
import type { QMModule } from "../core/types";

interface QMVideoSinger {
  id?: number;
  mid?: string;
  name?: string;
  picurl?: string;
}

interface QMVideoInfo {
  vid?: string;
  name?: string;
  cover_pic?: string;
  duration?: number;
  playcnt?: number;
  pubdate?: number;
  desc?: string;
  singers?: QMVideoSinger[];
  comment_cnt?: number;
  fav_cnt?: number;
}

interface QMMvFileEntry {
  filetype?: number;
  fileSize?: number;
  freeflow_url?: string[];
}

interface QMMvUrlEntry {
  mp4?: QMMvFileEntry[];
  hls?: QMMvFileEntry[];
}

interface QMRecVideoResp {
  list?: QMVideoInfo[];
}

interface QMCommentItem {
  Avatar?: string;
  CmId?: string;
  Content?: string;
  Nick?: string;
  PraiseNum?: number;
  PubTime?: number;
}

interface QMCommentResp {
  CommentList?: {
    Comments?: QMCommentItem[];
    HasMore?: number;
    Total?: number;
  };
}

/**
 * 将 QM MV filetype 映射为清晰度数值与展示标签
 * @param filetype - QM 视频流档位编码
 * @returns 清晰度分辨率数值与展示文本
 */
const mapFileTypeResolution = (filetype: number): { resolution: number; label: string } => {
  if (filetype >= 50) return { resolution: 1080, label: "1080P" };
  if (filetype >= 40) return { resolution: 1080, label: "1080P" };
  if (filetype >= 30) return { resolution: 720, label: "720P" };
  if (filetype >= 20) return { resolution: 480, label: "480P" };
  return { resolution: 240, label: "240P" };
};

/**
 * 获取 QM MV 基础元数据
 * @param params - 包含 vid / id 的参数
 * @returns QM MV 详情响应
 */
export const mv_detail: QMModule = async (params) => {
  const vid = String(params.vid ?? params.id ?? "").trim();
  if (!vid) return { code: 400, message: "vid required" };

  const data = await qmRequest<Record<string, QMVideoInfo>>(
    "video.VideoDataServer",
    "get_video_info_batch",
    {
      vidlist: [vid],
      required: [
        "vid",
        "type",
        "sid",
        "cover_pic",
        "duration",
        "singers",
        "video_switch",
        "msg",
        "name",
        "desc",
        "playcnt",
        "pubdate",
        "isfav",
        "gmid",
      ],
    },
    { session: false },
  );

  const info = data?.[vid];
  if (!info) return { code: 404, message: "mv not found" };
  return { code: 200, data: info };
};

/**
 * 获取 QM MV 全部可用清晰度的 MP4 播放与下载直链
 * @param params - 包含 vid / id 的参数
 * @returns 按分辨率降序排列的直链列表
 */
export const mv_url: QMModule = async (params) => {
  const vid = String(params.vid ?? params.id ?? "").trim();
  if (!vid) return { code: 400, message: "vid required" };

  const data = await qmRequest<Record<string, QMMvUrlEntry>>(
    "gosrf.Stream.MvUrlProxy",
    "GetMvUrls",
    {
      vids: [vid],
      request_typet: 10001,
      addrtype: 3,
      format: 264,
      maxFiletype: 60,
    },
    { session: false },
  );

  const entry = data?.[vid];
  const mp4List = entry?.mp4 ?? [];
  const byResolution = new Map<
    number,
    { label: string; resolution: number; qualityKey: string; url: string; size?: number }
  >();

  for (const item of mp4List) {
    const urls = (item.freeflow_url ?? []).filter(
      (u): u is string => typeof u === "string" && /^https?:\/\//i.test(u),
    );
    if (urls.length === 0) continue;
    const preferredUrl = (urls.find((u) => u.startsWith("https://")) ?? urls[0]!).replace(
      /^http:\/\//i,
      "https://",
    );
    const ft = Number(item.filetype ?? 0);
    const mapped = mapFileTypeResolution(ft);
    const existing = byResolution.get(mapped.resolution);
    if (!existing || (item.fileSize ?? 0) > (existing.size ?? 0)) {
      byResolution.set(mapped.resolution, {
        label: mapped.label,
        resolution: mapped.resolution,
        qualityKey: String(ft),
        url: preferredUrl,
        size: item.fileSize || undefined,
      });
    }
  }

  const sources = [...byResolution.values()].sort((a, b) => b.resolution - a.resolution);
  return { code: 200, sources };
};

/**
 * 获取 QM 相关推荐 MV 列表
 * @param params - 包含 vid / id 的参数
 * @returns 相关 MV 列表
 */
export const mv_simi: QMModule = async (params) => {
  const vid = String(params.vid ?? params.id ?? "").trim();
  if (!vid) return { code: 400, message: "vid required" };

  const data = await qmRequest<QMRecVideoResp>(
    "video.VideoLogicServer",
    "rec_video_byvid",
    {
      vid,
      required: ["vid", "type", "sid", "cover_pic", "duration", "singers", "name", "playcnt"],
      support: 1,
    },
    { session: false },
  );

  return { code: 200, list: data?.list ?? [] };
};

/**
 * 获取 QM MV 评论（BizType = 5）
 * @param params - 包含 vid / id、page、limit 的参数
 * @returns 评论分页结果
 */
export const mv_comment: QMModule = async (params) => {
  const vid = String(params.vid ?? params.id ?? "").trim();
  if (!vid) return { code: 400, message: "vid required" };
  const page = Math.max(1, Number(params.page ?? 1));
  const limit = Math.max(1, Number(params.limit ?? 20));

  const data = await qmRequest<QMCommentResp>(
    "music.globalComment.CommentRead",
    "GetHotCommentList",
    {
      BizType: 5,
      BizId: vid,
      LastCommentSeqNo: "",
      PageSize: limit,
      PageNum: page - 1,
      PicEnable: 1,
      HotType: 1,
      WithAirborne: 0,
    },
    { session: false },
  );

  const list = data?.CommentList;
  const comments = list?.Comments ?? [];
  return {
    code: 200,
    comments,
    total: list?.Total ?? comments.length,
    hasMore: list?.HasMore === 1,
  };
};
