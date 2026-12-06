import path from "node:path";
import { pathToFileURL } from "node:url";
import { net, protocol, session } from "electron";
import { PLUGIN_STREAM_HEADER_ALLOWLIST, PLUGIN_STREAM_SCHEME } from "@shared/utils/pluginStream";
import { getAppCacheDir } from "./config";

/** cache:// 协议方案名 */
const SCHEME = "cache";
const STREAMING_COVER_SCHEME = "streaming-cover";

export const MAIN_PARTITION = "persist:main";

/**
 * 注册 cache:// 协议方案
 * 必须在 app.whenReady 之前调用
 */
export const registerCacheScheme = (): void => {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: SCHEME,
      privileges: {
        standard: true,
        corsEnabled: true,
        secure: true,
        supportFetchAPI: true,
        bypassCSP: true,
        stream: true,
      },
    },
    {
      scheme: STREAMING_COVER_SCHEME,
      privileges: {
        standard: true,
        corsEnabled: true,
        secure: true,
        supportFetchAPI: true,
        bypassCSP: true,
        stream: true,
      },
    },
    {
      scheme: PLUGIN_STREAM_SCHEME,
      privileges: {
        standard: true,
        corsEnabled: true,
        secure: true,
        supportFetchAPI: true,
        bypassCSP: true,
        stream: true,
      },
    },
  ]);
};

/**
 * plugin-stream:// 的处理函数：代发请求并透传 Range
 * @param request - 播放器发起的请求
 * @returns 上游响应流
 */
const pluginStreamHandler = async (request: Request): Promise<Response> => {
  try {
    const parsed = new URL(request.url);
    const payload = parsed.pathname.replace(/^\/+/, "");
    const target = Buffer.from(payload, "base64url").toString("utf8");
    const url = new URL(target);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return new Response("unsupported protocol", { status: 400 });
    }
    const headers: Record<string, string> = {};
    const headParam = parsed.searchParams.get("h");
    if (headParam) {
      try {
        const extra = JSON.parse(Buffer.from(headParam, "base64url").toString("utf8")) as Record<
          string,
          unknown
        >;
        for (const [key, value] of Object.entries(extra)) {
          if (!PLUGIN_STREAM_HEADER_ALLOWLIST.has(key.toLowerCase())) continue;
          if (typeof value === "string") headers[key] = value;
        }
      } catch {
        // 头部解析失败就按无头处理
      }
    }
    // 透传 Range，保证引擎拖动进度条与 seek 正常工作
    const range = request.headers.get("range");
    if (range) headers.Range = range;
    const upstream = await net.fetch(url.toString(), { headers });
    // 把上游响应原样包装回去，保留 content-range 等头部
    const forward: Record<string, string> = {};
    upstream.headers.forEach((value, key) => {
      if (
        [
          "content-type",
          "content-length",
          "content-range",
          "accept-ranges",
          "etag",
          "last-modified",
        ].includes(key)
      ) {
        forward[key] = value;
      }
    });
    return new Response(upstream.body, { status: upstream.status, headers: forward });
  } catch {
    return new Response("plugin stream failed", { status: 502 });
  }
};

/** cache:// 协议的处理函数 */
const cacheHandler = (request: Request): Response | Promise<Response> => {
  // 剥离查询串：?v=xxx 仅用于封面替换后的缓存失效，不参与路径解析
  const withoutQuery = request.url.split("?")[0];
  const relativePath = decodeURIComponent(withoutQuery.slice(`${SCHEME}://`.length));
  const root = getAppCacheDir();
  const resolved = path.resolve(root, relativePath);
  // 防 cache://../ 逃逸：解析后的绝对路径必须仍在缓存根目录内
  const rootWithSep = root.endsWith(path.sep) ? root : root + path.sep;
  if (resolved !== root && !resolved.startsWith(rootWithSep)) {
    return new Response(null, { status: 403 });
  }
  return net.fetch(pathToFileURL(resolved).href);
};

/**
 * 注册 cache:// 协议处理
 * 在 app.whenReady 之后调用
 * 格式：cache://covers/xxx.jpg、cache://artists/xxx.jpg
 */
export const handleCacheProtocol = (): void => {
  protocol.handle(SCHEME, cacheHandler);
  protocol.handle(PLUGIN_STREAM_SCHEME, pluginStreamHandler);
};

/**
 * 在指定 partition 的 session 上注册 cache:// 协议处理
 */
export const handleCacheProtocolOnPartition = (partition: string): void => {
  session.fromPartition(partition).protocol.handle(SCHEME, cacheHandler);
};

/**
 * 将 app-cache 下的磁盘路径转为 cache:// 协议 URL
 * @param filePath 磁盘路径（如 C:/.../app-cache/covers/xxx.jpg）
 * @returns cache://covers/xxx.jpg 或 undefined
 */
export const toCacheUrl = (filePath: string | undefined | null): string | undefined => {
  if (!filePath) return undefined;
  const relative = path.relative(getAppCacheDir(), filePath);
  // 路径不在缓存根目录下时拒绝生成 URL，避免产出可逃逸的 cache:// 链接
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
  const encodedRelative = relative.replace(/\\/g, "/").split("/").map(encodeURIComponent).join("/");
  return `${SCHEME}://${encodedRelative}`;
};
