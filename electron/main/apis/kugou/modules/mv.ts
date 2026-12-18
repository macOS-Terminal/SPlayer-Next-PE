/**
 * KG MV 详情、多清晰度播放地址与相关推荐模块
 */

import { createHash } from "node:crypto";
import { decodeName, fillCover } from "../core/config";
import { kgGatewayRequest, kgRequest } from "../core/request";
import type { KGModule } from "../core/types";

interface KGMvStreamEntry {
  downurl?: string;
  backupdownurl?: string[];
  filesize?: number;
  bitrate?: number;
  hash?: string;
}

interface KGMvPayload {
  mvname?: string;
  songname?: string;
  singer?: string;
  singerid?: string | number;
  mvicon?: string;
  img?: string;
  timelength?: number;
  publish_date?: string;
  play_count?: number;
  history_heat?: number;
  remark?: string;
  intro?: string;
  mvdata?: Partial<Record<"rq" | "sq" | "hd" | "sd" | "le", KGMvStreamEntry>>;
  authors?: Array<{ author_id?: string | number; author_name?: string; avatar?: string }>;
}

interface KGMvRelateItem {
  hash?: string;
  mvhash?: string;
  video_name?: string;
  title?: string;
  mvname?: string;
  author_name?: string;
  singer?: string;
  img?: string;
  mvicon?: string;
  duration?: number;
  timelength?: number;
  play_count?: number;
}

const KG_QUALITY_META: Array<{
  key: "rq" | "sq" | "hd" | "sd" | "le";
  resolution: number;
  label: string;
}> = [
  { key: "rq", resolution: 1080, label: "1080P" },
  { key: "sq", resolution: 1080, label: "1080P" },
  { key: "hd", resolution: 720, label: "720P" },
  { key: "sd", resolution: 480, label: "480P" },
  { key: "le", resolution: 240, label: "240P" },
];

/**
 * 提取 KG MV 接口返回的多档清晰度直链并按分辨率降序去重
 * @param mvdata - KG 接口返回的各档视频流字典
 * @returns 归一化后的清晰度列表
 */
const extractKgSources = (
  mvdata: KGMvPayload["mvdata"],
): Array<{ label: string; resolution: number; qualityKey: string; url: string; size?: number }> => {
  if (!mvdata) return [];
  const byResolution = new Map<
    number,
    { label: string; resolution: number; qualityKey: string; url: string; size?: number }
  >();
  for (const meta of KG_QUALITY_META) {
    const entry = mvdata[meta.key];
    if (!entry) continue;
    const candidates = [entry.downurl, ...(entry.backupdownurl ?? [])].filter(
      (u): u is string => typeof u === "string" && /^https?:\/\//i.test(u),
    );
    if (candidates.length === 0) continue;
    const url = (candidates.find((u) => u.startsWith("https://")) ?? candidates[0]!).replace(
      /^http:\/\//i,
      "https://",
    );
    const existing = byResolution.get(meta.resolution);
    if (!existing || (entry.filesize ?? 0) > (existing.size ?? 0)) {
      byResolution.set(meta.resolution, {
        label: meta.label,
        resolution: meta.resolution,
        qualityKey: meta.key,
        url,
        size: entry.filesize || undefined,
      });
    }
  }
  return [...byResolution.values()].sort((a, b) => b.resolution - a.resolution);
};

/**
 * 获取 KG MV 详情及多清晰度视频直链（优先签名网关，失败回退公开移动端接口）
 * @param params - 包含 hash / id 的参数
 * @returns KG MV 详情与视频流列表
 */
export const mv_detail: KGModule = async (params) => {
  const hash = String(params.hash ?? params.id ?? "").trim();
  if (!hash) return { code: 400, message: "hash required" };

  let payload: KGMvPayload | undefined;
  try {
    const key = createHash("md5").update(`${hash}kugoumvcloud`).digest("hex");
    const gatewayResp = await kgGatewayRequest<KGMvPayload & { data?: KGMvPayload }>(
      "/v2/interface/index",
      {
        params: {
          cmd: 100,
          hash,
          ismp3: 0,
          ext: "mp4",
          pid: 6,
          key,
        },
        headers: { "x-router": "trackermv.kugou.com" },
      },
    );
    payload = gatewayResp?.mvdata ? gatewayResp : gatewayResp?.data;
  } catch {
    // 网关不可用时回退公开移动端 MV 接口
  }

  if (!payload || extractKgSources(payload.mvdata).length === 0) {
    try {
      const mobileResp = await kgRequest<KGMvPayload & { data?: KGMvPayload }>(
        `https://m.kugou.com/app/i/mv.php?cmd=100&hash=${encodeURIComponent(hash)}&ismp3=1&ext=mp4`,
      );
      const mobilePayload = mobileResp?.mvdata ? mobileResp : mobileResp?.data;
      if (mobilePayload) payload = mobilePayload;
    } catch {
      // 保留已有结果或交由下方空检查返回
    }
  }

  if (!payload) return { code: 404, message: "mv not found" };

  const sources = extractKgSources(payload.mvdata);
  const rawCover = payload.mvicon || payload.img;
  const durationRaw = Number(payload.timelength ?? 0);
  const duration = durationRaw > 10000 ? durationRaw : durationRaw * 1000;

  return {
    code: 200,
    data: {
      id: hash,
      title: decodeName(payload.mvname || payload.songname || ""),
      artist: decodeName(payload.singer || ""),
      artists: payload.authors?.length
        ? payload.authors
            .filter((a) => a.author_name)
            .map((a) => ({
              id: a.author_id !== undefined ? String(a.author_id) : undefined,
              name: decodeName(a.author_name),
              avatar: fillCover(a.avatar, 120),
            }))
        : (payload.singer || "")
            .split(/、|,|\//)
            .map((name) => decodeName(name.trim()))
            .filter(Boolean)
            .map((name, idx) => ({
              id: idx === 0 && payload?.singerid ? String(payload.singerid) : undefined,
              name,
            })),
      cover: fillCover(rawCover, 480),
      duration,
      playCount: payload.play_count ?? payload.history_heat ?? undefined,
      publishTime: payload.publish_date || undefined,
      desc: decodeName(payload.remark || payload.intro || "") || undefined,
      sources,
    },
  };
};

/**
 * 获取 KG 相关推荐 MV 列表
 * @param params - 包含 hash / id 的参数
 * @returns 相关 MV 列表
 */
export const mv_simi: KGModule = async (params) => {
  const hash = String(params.hash ?? params.id ?? "").trim();
  if (!hash) return { code: 200, list: [] };

  try {
    const resp = await kgGatewayRequest<{
      data?: { list?: KGMvRelateItem[]; lists?: KGMvRelateItem[] } | KGMvRelateItem[];
    }>("/kmr/v1/mv/relate", {
      method: "POST",
      data: { hash, page: 1, pagesize: 12 },
      headers: { "x-router": "openapi.kugou.com" },
    });
    const rawList = Array.isArray(resp.data)
      ? resp.data
      : (resp.data?.list ?? resp.data?.lists ?? []);
    const list = rawList
      .map((item) => {
        const mvHash = (item.hash || item.mvhash || "").trim();
        if (!mvHash) return null;
        const dur = Number(item.timelength ?? item.duration ?? 0);
        return {
          id: mvHash,
          title: decodeName(item.video_name || item.title || item.mvname || ""),
          artist: decodeName(item.author_name || item.singer || ""),
          cover: fillCover(item.img || item.mvicon, 300),
          duration: dur > 10000 ? dur : dur * 1000,
          playCount: item.play_count,
        };
      })
      .filter((item): item is NonNullable<typeof item> => Boolean(item));
    return { code: 200, list };
  } catch {
    return { code: 200, list: [] };
  }
};
