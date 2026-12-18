/**
 * NCM 相似 MV 推荐
 * params:
 * - mvid / id: MV 数字 ID
 */

import { createOption } from "../core/option";
import type { NeteaseModule } from "../core/types";

/**
 * 获取与指定 NCM MV 相似的推荐 MV 列表
 * @param query - 包含 mvid 或 id 的参数
 * @param request - NCM 加密请求函数
 * @returns NCM 原始响应
 */
const simi_mv: NeteaseModule = (query, request) => {
  const mvid = Number(query.mvid ?? query.id ?? 0);
  return request("/api/discovery/simiMV", { mvid }, createOption(query, "weapi"));
};

export default simi_mv;
