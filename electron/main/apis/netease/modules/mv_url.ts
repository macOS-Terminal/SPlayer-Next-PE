/**
 * NCM MV 播放地址
 * params:
 * - id: MV 数字 ID
 * - r: 清晰度码率（1080 / 720 / 480 / 240）
 */

import { createOption } from "../core/option";
import type { NeteaseModule } from "../core/types";

/**
 * 获取 NCM 指定清晰度的 MV 视频直链
 * @param query - 包含 id 与清晰度 r 的参数
 * @param request - NCM 加密请求函数
 * @returns NCM 原始响应
 */
const mv_url: NeteaseModule = (query, request) => {
  const data = {
    id: Number(query.id ?? 0),
    r: Number(query.r ?? 1080),
  };
  return request("/api/song/enhance/play/mv/url", data, createOption(query, "weapi"));
};

export default mv_url;
