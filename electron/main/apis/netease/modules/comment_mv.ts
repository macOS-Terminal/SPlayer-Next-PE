/**
 * NCM MV 评论
 * params:
 * - id: MV 数字 ID
 * - limit: 每页数量
 * - offset: 偏移量
 * - before: 分页时间游标
 */

import { createOption } from "../core/option";
import type { NeteaseModule } from "../core/types";

/**
 * 获取 NCM MV 热门与最新评论
 * @param query - 包含 MV ID 与分页参数
 * @param request - NCM 加密请求函数
 * @returns NCM 原始响应
 */
const comment_mv: NeteaseModule = (query, request) => {
  const id = String(query.id ?? "");
  const data = {
    rid: id,
    limit: query.limit ?? 20,
    offset: query.offset ?? 0,
    beforeTime: query.before ?? 0,
  };
  return request(`/api/v1/resource/comments/R_MV_5_${id}`, data, createOption(query, "weapi"));
};

export default comment_mv;
