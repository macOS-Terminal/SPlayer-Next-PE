/**
 * 推荐歌单（无需登录，无 Cookie 时自动降级公开直连端点）
 *
 * 响应：`{ code, result: NeteasePlaylist[] }`
 */

import { fetchWithProxy } from "@main/utils/proxy";
import { createOption } from "../core/option";
import type { NeteaseModule } from "../core/types";

const PUBLIC_FETCH_HEADERS: Record<string, string> = {
  Referer: "https://music.163.com/",
  Origin: "https://music.163.com",
  Accept: "application/json, text/plain, */*",
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
};

const personalized: NeteaseModule = async (query, request) => {
  const limit = Number(query.limit ?? 30);
  try {
    const res = await request(
      "/api/personalized/playlist",
      { limit, total: true, n: 1000 },
      createOption(query, "weapi"),
    );
    if (Array.isArray(res.body?.result) && res.body.result.length > 0) {
      return res;
    }
  } catch {
    // 匿名 Cookie 失效或风控时转公开免登直连接口
  }

  try {
    const publicRes = await fetchWithProxy(
      `https://music.163.com/api/personalized/playlist?limit=${limit}`,
      {
        headers: PUBLIC_FETCH_HEADERS,
        signal: AbortSignal.timeout(8000),
      },
    );
    if (publicRes.ok) {
      const json = (await publicRes.json()) as { code?: number; result?: unknown[] };
      if (Array.isArray(json.result) && json.result.length > 0) {
        return { status: 200, cookie: [], body: { code: 200, result: json.result } };
      }
    }
  } catch {
    // 忽略并尝试热门公开歌单兜底
  }

  try {
    const hotRes = await fetchWithProxy(
      `https://music.163.com/api/playlist/list?order=hot&limit=${limit}&offset=0`,
      {
        headers: PUBLIC_FETCH_HEADERS,
        signal: AbortSignal.timeout(8000),
      },
    );
    if (hotRes.ok) {
      const hotJson = (await hotRes.json()) as {
        code?: number;
        playlists?: Array<{
          id: number | string;
          name: string;
          coverImgUrl?: string;
          description?: string;
          trackCount?: number;
          playCount?: number;
        }>;
      };
      const result = (hotJson.playlists ?? []).map((item) => ({
        id: item.id,
        name: item.name,
        picUrl: item.coverImgUrl ?? "",
        copywriter: item.description ?? "",
        trackCount: item.trackCount ?? 0,
        playCount: item.playCount ?? 0,
      }));
      if (result.length > 0) {
        return { status: 200, cookie: [], body: { code: 200, result } };
      }
    }
  } catch {
    // 返回非 200 状态避免空结果写入短期缓存
  }

  return { status: 502, cookie: [], body: { code: 502, result: [] } };
};

export default personalized;
