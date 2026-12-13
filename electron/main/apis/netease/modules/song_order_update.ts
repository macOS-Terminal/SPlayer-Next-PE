import { createOption } from "../core/option";
import type { NeteaseModule } from "../core/types";

/**
 * 调整歌单内歌曲显示顺序并同步至云端
 * @param query - 包含 pid（歌单 ID）与 ids（JSON 字符串化的全量曲目 ID 数组）
 * @param request - 统一 API 请求入口
 * @returns 服务端操作响应
 */
const songOrderUpdate: NeteaseModule = (query, request) => {
  const data = {
    pid: query.pid,
    trackIds: query.ids,
    op: "update",
  };
  return request("/api/playlist/manipulate/tracks", data, createOption(query, "weapi"));
};

export default songOrderUpdate;
