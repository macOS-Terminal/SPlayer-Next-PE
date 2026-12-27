import type { NeteaseModule } from "../core/types";
import {
  buildCookieStr,
  buildMetaJson,
  buildRecords,
  doUpload,
  extractContext,
} from "../core/ncbl";
import {
  buildPld,
  buildPlv,
  parseCookie,
  toNcblSourceType,
  type NcblEndReason,
  type PlaybackLogResource,
} from "../core/playLog";

/**
 * 归一化 NCBL 结束原因，确保仅发送服务端识别的枚举值
 * @param value - 调用方传入的结束原因
 * @param played - 实际播放秒数
 * @param total - 曲目总秒数
 * @returns 合法的 NCBL end 字段
 */
const resolveEndReason = (value: unknown, played: number, total: number): NcblEndReason => {
  if (value === "playend" || value === "ui" || value === "interrupt") return value;
  return played >= total ? "playend" : "ui";
};

/**
 * NCBL 加密日志单动作上报：起播发送 `_plv`、结算发送 `_pld`，保持真实时间差并透传会话指纹与 realIP
 * @param query - 动作（startPlay / play）、曲目、来源、实际收听时长、结束原因与会话凭据
 * @returns 单次日志上传结果
 */
const scrobbleV1: NeteaseModule = async (query) => {
  const resourceId = Number(query.id);
  if (!resourceId || Number.isNaN(resourceId)) {
    return { status: 400, body: { code: 400, msg: "缺少有效的资源 ID" }, cookie: [] };
  }
  const action = query.action === "startPlay" ? "startPlay" : "play";
  const playTime = Number(query.time);
  if (action === "play" && (Number.isNaN(playTime) || playTime <= 0)) {
    return { status: 400, body: { code: 400, msg: "缺少有效的 time (播放时长)" }, cookie: [] };
  }

  const totalTime =
    Number(query.total) || (Number.isFinite(playTime) && playTime > 0 ? playTime : 0);
  const sourceId = String(query.sourceid || query.sourceId || "");
  const resourceType = query.resourceType === "dj" ? "dj" : "song";
  const sourceType = typeof query.sourceType === "string" ? query.sourceType : "song";
  const ncblSourceType = toNcblSourceType(resourceType, sourceType);
  const rawFee = Number(query.fee);
  const fee = rawFee === 1 || rawFee === 4 || rawFee === 8 ? rawFee : 0;
  const rawCookie = query.cookie || "";
  // 浅拷贝避免污染调用方共享的会话 Cookie 引用
  const cookieObj = { ...parseCookie(rawCookie), os: "pc" };
  const ctx = extractContext(cookieObj);
  if (!ctx.auth.token) {
    return { status: 401, body: { code: 401, msg: "缺少 MUSIC_U 鉴权令牌" }, cookie: [] };
  }

  const realIP = typeof query.realIP === "string" && query.realIP ? query.realIP : undefined;
  const resource: PlaybackLogResource = {
    id: resourceId,
    type: resourceType,
    categoryId: Number.isFinite(Number(query.categoryId)) ? Number(query.categoryId) : undefined,
    name: typeof query.name === "string" ? query.name : "",
    artist: typeof query.artist === "string" ? query.artist : "",
    bitrate: Number(query.bitrate) || 320,
    level: typeof query.level === "string" ? query.level : "exhigh",
    fee,
    time: totalTime,
  };
  const source = {
    id: sourceId || String(resourceId),
    type: ncblSourceType,
    name: ncblSourceType,
  };
  const metaJson = buildMetaJson(ctx);
  const cookieStr = buildCookieStr(ctx);
  const ts = Math.floor(Date.now() / 1000);

  try {
    if (action === "startPlay") {
      const plvBody = buildRecords([
        { time: ts, action: "_plv", data: buildPlv(ctx, resource, source) },
      ]);
      const plv = await doUpload(ctx, metaJson, plvBody, cookieStr, realIP);
      if (!plv.success) {
        const rate = plv.respBody?.data?.rate;
        return {
          status: 502,
          body: {
            code: 502,
            msg: `PLV 上报失败${rate != null ? ` (rate=${rate})` : ""}`,
            details: plv.respBody,
          },
          cookie: [],
        };
      }
      return {
        status: 200,
        body: {
          code: 200,
          data: "success",
          details: { plv: { fileName: plv.fileName, payloadSize: plv.payload.length } },
        },
        cookie: [],
      };
    }

    const played = totalTime > 0 ? Math.min(playTime, totalTime) : playTime;
    const end = resolveEndReason(query.end, played, totalTime);
    const pldBody = buildRecords([
      { time: ts, action: "_pld", data: buildPld(ctx, resource, source, played, end) },
    ]);
    const pld = await doUpload(ctx, metaJson, pldBody, cookieStr, realIP);
    if (!pld.success) {
      return {
        status: 502,
        body: { code: 502, msg: "PLD 上报失败", details: pld.respBody },
        cookie: [],
      };
    }
    return {
      status: 200,
      body: {
        code: 200,
        data: "success",
        details: { pld: { fileName: pld.fileName, payloadSize: pld.payload.length } },
      },
      cookie: [],
    };
  } catch (err) {
    return {
      status: 502,
      body: { code: 502, msg: `请求异常: ${err instanceof Error ? err.message : String(err)}` },
      cookie: [],
    };
  }
};

export default scrobbleV1;
