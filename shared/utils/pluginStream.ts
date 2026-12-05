/**
 * 插件媒体流的本地代理地址工具
 *
 * 某些 CDN（例如 B 站音轨）强制校验 Referer，而原生音频引擎取流时不发自定义头，
 * 直接给原始地址会被 403。插件把「取流需要哪些头」声明出来，宿主把地址改写成
 * `plugin-stream://` 本地协议，由主进程代发请求并补齐头部。
 *
 * 编码：`plugin-stream://m/<base64url(目标地址)>?h=<base64url(JSON 头)>`
 * 用 base64url 而不是直接拼 URL，避免目标地址自带的查询串与协议分隔符冲突。
 */

/** 协议方案名，必须与主进程注册的一致 */
export const PLUGIN_STREAM_SCHEME = "plugin-stream";

/** 允许转发的头部白名单，避免被拿来做任意请求伪造 */
export const PLUGIN_STREAM_HEADER_ALLOWLIST = new Set([
  "referer",
  "origin",
  "user-agent",
  "cookie",
  "accept",
  "accept-language",
]);

/**
 * 把需要附加头的媒体地址包装成本地代理地址
 * @param url - 插件解析出的原始 http(s) 地址
 * @param headers - 取流时需要附加的请求头
 * @returns 供播放器使用的本地协议地址；地址非法时返回 undefined
 */
export const toPluginStreamUrl = (
  url: string,
  headers: Record<string, string> = {},
): string | undefined => {
  try {
    const target = new URL(url);
    if (target.protocol !== "http:" && target.protocol !== "https:") return undefined;
    if (target.username || target.password) return undefined;
    const allowed: Record<string, string> = {};
    for (const [key, value] of Object.entries(headers)) {
      if (!PLUGIN_STREAM_HEADER_ALLOWLIST.has(key.toLowerCase())) continue;
      if (typeof value === "string" && value) allowed[key] = value;
    }
    if (Object.keys(allowed).length === 0) return undefined;
    const encode = (text: string): string => {
      // 渲染端与主进程都能用 Buffer；浏览器环境退回 btoa
      if (typeof Buffer !== "undefined") return Buffer.from(text, "utf8").toString("base64url");
      return btoa(unescape(encodeURIComponent(text)))
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");
    };
    return `${PLUGIN_STREAM_SCHEME}://m/${encode(target.toString())}?h=${encode(JSON.stringify(allowed))}`;
  } catch {
    return undefined;
  }
};
