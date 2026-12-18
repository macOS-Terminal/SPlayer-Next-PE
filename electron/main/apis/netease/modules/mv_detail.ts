/**
 * NCM MV 详情
 * params:
 * - mvid / id: MV 数字 ID
 */

import { createOption } from "../core/option";
import type { NeteaseModule } from "../core/types";

/**
 * 查询 NCM MV 详情及可用清晰度列表
 * @param query - 包含 mvid 或 id 的请求参数
 * @param request - NCM 加密请求函数
 * @returns NCM 原始响应
 */
const mv_detail: NeteaseModule = (query, request) => {
  const id = Number(query.mvid ?? query.id ?? 0);
  return request("/api/v1/mv/detail", { id }, createOption(query, "weapi"));
};

export default mv_detail;
