/**
 * Apple Music Web Developer Token 管理器
 * 专供动态封面接口使用，无感自动从 Apple Music 网页端抓取并提取公用 Developer Token
 */

import { net } from "electron";
import { coreLog } from "@main/utils/logger";

const APPLE_MUSIC_WEB_ORIGIN = "https://music.apple.com";

/** 内置保底 Token 种子（经官方前端提取并验证有效） */
const FALLBACK_TOKEN =
  "eyJ0eXAiOiJKV1QiLCJhbGciOiJFUzI1NiIsImtpZCI6IldlYlBsYXlLaWQifQ.eyJpc3MiOiJBTVBXZWJQbGF5IiwiaWF0IjoxNzg5Njg4NzA5LCJleHAiOjE3OTU3MzY3MDksInJvb3RfaHR0cHNfb3JpZ2luIjpbImFwcGxlLmNvbSJdfQ.y0gd6YWyrUrZx-YZNZS0xVHkDHGr-kGZ9RrsWRfApGc2-_NNC968VsD36hRU33s5BBs4KdB7LIZTmYqPra097Q";

/** 缓存有效期：默认 24 小时 */
const TOKEN_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
/** 提前 5 分钟判定 JWT 即将过期 */
const TOKEN_EXP_LEEWAY_SEC = 300;

interface CachedToken {
  token: string;
  fetchedAt: number;
}

let cached: CachedToken | null = null;
let inflightFetch: Promise<string> | null = null;

/**
 * 解析 JWT 的 exp 到期时间戳（秒），无法解析时返回 null
 * @param token - JWT 字符串
 * @returns 过期秒级时间戳
 */
const parseJwtExp = (token: string): number | null => {
  try {
    const payload = token.split(".")[1];
    if (!payload) return null;
    const json = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
      exp?: unknown;
    };
    return typeof json.exp === "number" ? json.exp : null;
  } catch {
    return null;
  }
};

/**
 * 判断令牌在当前时间是否仍未过期
 * @param token - JWT 字符串
 * @param nowMs - 当前毫秒时间戳
 * @returns 是否处于有效期内
 */
const isTokenFresh = (token: string, nowMs = Date.now()): boolean => {
  const exp = parseJwtExp(token);
  if (exp === null) return true;
  return exp - TOKEN_EXP_LEEWAY_SEC > nowMs / 1000;
};

/**
 * 从 Apple Music 官网提取最新的前端 Developer Token
 * @returns Developer Token 字符串
 */
const fetchWebDeveloperToken = async (): Promise<string> => {
  try {
    const htmlResp = await net.fetch(APPLE_MUSIC_WEB_ORIGIN, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
      },
    });
    if (!htmlResp.ok) {
      throw new Error(`Failed to load Apple Music web HTML: ${htmlResp.status}`);
    }
    const html = await htmlResp.text();

    // 匹配前端入口 JS（兼容不同哈希命名格式）
    const scriptMatches = [
      ...new Set(
        [...html.matchAll(/src="(\/assets\/[^"]*index[^"]+\.js|\/assets\/[^"]+\.js)"/g)].map(
          (m) => m[1],
        ),
      ),
    ];
    for (const scriptPath of scriptMatches) {
      const scriptUrl = `${APPLE_MUSIC_WEB_ORIGIN}${scriptPath}`;
      const jsResp = await net.fetch(scriptUrl, {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
        },
      });
      if (!jsResp.ok) continue;
      const jsContent = await jsResp.text();

      // 提取符合 Apple Music JWT 格式的 Token
      const tokenMatches = [
        ...jsContent.matchAll(
          /["'](eyJ0eXAiOiJKV1Qi[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)["']/g,
        ),
      ].map((m) => m[1]);

      if (tokenMatches.length > 0 && tokenMatches[0]) {
        coreLog.info("[motionCover] Successfully extracted Developer Token from web asset");
        return tokenMatches[0];
      }
    }
  } catch (err) {
    coreLog.warn("[motionCover] Failed to extract Developer Token from web:", err);
  }

  // 仅当兜底 Token 仍未过期时返回，避免拿过期令牌污染缓存
  return FALLBACK_TOKEN;
};

/**
 * 获取可用的 Apple Music Developer Token
 * @param forceRefresh - 是否强制重新抓取
 * @returns Developer Token 字符串
 */
export const getDeveloperToken = async (forceRefresh: boolean = false): Promise<string> => {
  const now = Date.now();
  if (
    !forceRefresh &&
    cached &&
    now - cached.fetchedAt < TOKEN_CACHE_TTL_MS &&
    isTokenFresh(cached.token, now)
  ) {
    return cached.token;
  }

  if (inflightFetch) {
    return inflightFetch;
  }

  inflightFetch = fetchWebDeveloperToken()
    .then((token) => {
      if (isTokenFresh(token)) {
        cached = { token, fetchedAt: Date.now() };
      } else {
        cached = null;
      }
      return token;
    })
    .finally(() => {
      inflightFetch = null;
    });

  return inflightFetch;
};

/**
 * 作废当前 Token 缓存（通常在收到 401 响应时触发）
 */
export const invalidateDeveloperToken = (): void => {
  cached = null;
};
