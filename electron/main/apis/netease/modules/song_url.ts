/**
 * 获取歌曲播放地址（v1 端点，level 而非裸 br）
 *
 * params:
 * - id / ids   歌曲 id（单个或逗号分隔）
 * - level      音质 level，默认 exhigh（320k MP3）
 *              standard / exhigh / lossless / hires / jyeffect / sky / jymaster
 *
 * 响应：`{ code, data: [{ id, url, br, level, freeTrialInfo, ... }] }`
 * - url == null：VIP / 版权未开放
 * - freeTrialInfo != null：仅 30s 试听片段
 */

import { cookieToJson } from "../core/cookie";
import { createOption } from "../core/option";
import type { NeteaseModule } from "../core/types";

const song_url: NeteaseModule = (query, request) => {
  const ids = query.id ?? query.ids;
  const level = String(query.level ?? "exhigh");

  // 杜比全景声：必须用客户端 eapi v1 端点 + level=dolby + encodeType=mp4。
  // 网页端 weapi / 旧版 br=999000 都会被服务端降级成 flac 无损（实测），
  // 因此这里走 eapi（桌面客户端身份），并显式传入 os=pc 的 header（由请求层装配）。
  if (level === "dolby") {
    const data: Record<string, unknown> = {
      ids: `[${String(ids).split(",").join(",")}]`,
      level: "dolby",
      encodeType: "mp4",
    };
    const option = createOption(query, "eapi");
    // 兜底注入 Windows PC 客户端参数；清除可能残留的 Linux 字段避免 os/appver 冲突触发 -460
    const rawCookie = option.cookie;
    const parsedCookie =
      typeof rawCookie === "string" ? cookieToJson(rawCookie) : { ...(rawCookie || {}) };
    delete parsedCookie.appver;
    delete parsedCookie.osver;
    delete parsedCookie.channel;
    option.cookie = {
      ...parsedCookie,
      os: "pc",
    };
    return request("/api/song/enhance/player/url/v1", data, option);
  }

  const data: Record<string, unknown> = {
    ids: `[${String(ids).split(",").join(",")}]`,
    level,
    encodeType: "flac",
  };
  if (level === "sky") {
    data.immerseType = query.immerseType ?? "c51";
  }
  const option = createOption(query, "xeapi");
  if (level === "vivid") {
    data.encodeType = "mp3";
    const cookie = option.cookie;
    option.cookie = {
      ...(typeof cookie === "string" ? cookieToJson(cookie) : cookie),
      os: "android",
      appver: "9.5.61",
    };
  }
  return request("/api/song/enhance/player/url/v1", data, option);
};

export default song_url;
