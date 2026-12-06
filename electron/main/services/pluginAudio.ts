/**
 * 插件加密音频本地回环服务
 *
 * 用途：酷我等音源的高解析度档位会返回 mflac（QMC 加密容器），原生音频引擎只接受
 * http(s) 直链，插件沙箱又没有写文件与监听端口的能力，因此由主进程把解密结果以
 * HTTP Range 服务暴露在 127.0.0.1 上，再把该地址交给引擎。
 *
 * 密钥由插件自行推导（插件内已有完整的 kwDES 实现），宿主只接收 base64 的 QMC 密钥，
 * 未实现 DES，避免体积膨胀。此处仅需 QMC 流密码与 HTTP 服务两部分。
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import { coreLog } from "@main/utils/logger";

/** QMC 分段 RC4 的段长 */
const QMC_SEGMENT_SIZE = 5120;
/** QMC 首段处理长度 */
const QMC_FIRST_SEGMENT_SIZE = 128;
/** 会话上限，避免长时间运行后无限累积 */
const MAX_SESSIONS = 64;
/** 会话有效期：足够覆盖一次完整播放与拖动定位 */
const SESSION_TTL_MS = 2 * 60 * 60 * 1000;
/** 上游失败时的重试次数 */
const UPSTREAM_RETRIES = 2;

/** 一个可解密的远程音频 */
interface QmcSession {
  /** 上游加密音频地址 */
  url: string;
  /** 取上游所需的请求头（Referer / User-Agent 等） */
  headers: Record<string, string>;
  /** 解密后的总字节数，未探测到时为 0 */
  total: number;
  /** 音频时长（秒），供引擎修正首播时长 */
  duration: number;
  /** 回写的 Content-Type */
  contentType: string;
  /** 过期时间戳 */
  expiresAt: number;
  /** 解密函数；明文透传时为 null */
  decipher: ((buf: Buffer, offset: number) => Buffer) | null;
}

const sessions = new Map<string, QmcSession>();
let server: Server | null = null;
let listening: Promise<number> | null = null;

/** QMC 分段 RC4：首段 128 字节按 key 直异或，其后按 5120 字节分块，每块独立 KSA */
const createQmcRc4Cipher = (key: Buffer): ((buf: Buffer, offset: number) => Buffer) => {
  const n = key.length;
  const box = Buffer.alloc(n);
  for (let i = 0; i < n; i++) box[i] = i & 0xff;
  let j = 0;
  for (let i = 0; i < n; i++) {
    j = (j + box[i] + key[i % n]) % n;
    const t = box[i];
    box[i] = box[j];
    box[j] = t;
  }
  // 由密钥派生的段跳过量，用于让每个分块的 KSA 起点不同
  let hash = 1 >>> 0;
  for (let i = 0; i < n; i++) {
    const v = key[i];
    if (v === 0) continue;
    const next = Math.imul(hash, v) >>> 0;
    if (next === 0 || next <= hash) break;
    hash = next;
  }
  const segmentSkip = (id: number): number => {
    const seed = key[id % n];
    const idx = Math.trunc((hash / ((id + 1) * seed)) * 100.0);
    return ((idx % n) + n) % n;
  };
  const firstSegment = (buf: Buffer, offset: number): void => {
    for (let i = 0; i < buf.length; i++) buf[i] ^= key[segmentSkip(offset + i)];
  };
  const aSegment = (buf: Buffer, offset: number): void => {
    const work = Buffer.from(box);
    let jj = 0;
    let kk = 0;
    const skipLen =
      (offset % QMC_SEGMENT_SIZE) + segmentSkip(Math.floor(offset / QMC_SEGMENT_SIZE));
    for (let i = -skipLen; i < buf.length; i++) {
      jj = (jj + 1) % n;
      kk = ((work[jj] & 0xff) + kk) % n;
      const t = work[jj];
      work[jj] = work[kk];
      work[kk] = t;
      if (i >= 0) buf[i] ^= work[(work[jj] + work[kk]) % n];
    }
  };
  return (buf, offset) => {
    let toProcess = buf.length;
    let processed = 0;
    let at = offset;
    const mark = (p: number): boolean => {
      at += p;
      toProcess -= p;
      processed += p;
      return toProcess === 0;
    };
    if (at < QMC_FIRST_SEGMENT_SIZE) {
      const size = Math.min(toProcess, QMC_FIRST_SEGMENT_SIZE - at);
      firstSegment(buf.subarray(0, size), at);
      if (mark(size)) return buf;
    }
    if (at % QMC_SEGMENT_SIZE !== 0) {
      const size = Math.min(toProcess, QMC_SEGMENT_SIZE - (at % QMC_SEGMENT_SIZE));
      aSegment(buf.subarray(processed, processed + size), at);
      if (mark(size)) return buf;
    }
    while (toProcess > QMC_SEGMENT_SIZE) {
      aSegment(buf.subarray(processed, processed + QMC_SEGMENT_SIZE), at);
      mark(QMC_SEGMENT_SIZE);
    }
    if (toProcess > 0) aSegment(buf.subarray(processed), at);
    return buf;
  };
};

/** QMC Map 型（256 字节密钥）：按偏移做旋转异或 */
const createQmcMapCipher = (key: Buffer): ((buf: Buffer, offset: number) => Buffer) => {
  const size = key.length;
  const rotate = (value: number, bits: number): number => {
    const rot = (bits + 4) % 8;
    return ((value << rot) | (value >> rot)) & 0xff;
  };
  return (buf, offset) => {
    for (let i = 0; i < buf.length; i++) {
      let pos = offset + i;
      if (pos > 0x7fff) pos %= 0x7fff;
      const idx = (pos * pos + 71214) % size;
      buf[i] ^= rotate(key[idx], idx & 0x7);
    }
    return buf;
  };
};

/**
 * 按密钥长度选流密码：>300 字节走分段 RC4，其余走 Map
 * @param key - QMC 密钥
 * @returns 解密函数
 */
const cipherFor = (key: Buffer): ((buf: Buffer, offset: number) => Buffer) =>
  key.length > 300 ? createQmcRc4Cipher(key) : createQmcMapCipher(key);

/** 解析 `bytes start-end/total` 形式的总长度 */
const parseContentRangeTotal = (value: string | null): number => {
  const match = value && /\/\s*(\d+)\s*$/.exec(value);
  return match ? Number(match[1]) : 0;
};

/** 解析请求的 Range 头，返回闭区间；无 Range 时返回 null */
const parseRange = (
  value: string | undefined,
  total: number,
): { start: number; end: number } | null => {
  if (!value) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(value.trim());
  if (!match) return null;
  const [, rawStart, rawEnd] = match;
  if (rawStart === "" && rawEnd === "") return null;
  if (rawStart === "") {
    const length = Number(rawEnd);
    if (!length) return null;
    return { start: Math.max(0, total - length), end: total - 1 };
  }
  const start = Number(rawStart);
  const end = rawEnd === "" ? total - 1 : Math.min(Number(rawEnd), total - 1);
  if (!Number.isFinite(start) || start > end) return null;
  return { start, end };
};

/** 探测上游音频的总字节数，优先用 Content-Range，其次 Content-Length */
const probeTotal = async (session: QmcSession): Promise<number> => {
  const res = await fetch(session.url, {
    headers: { ...session.headers, Range: "bytes=0-0" },
  });
  if (!res.ok) throw new Error(`上游探测失败 HTTP ${res.status}`);
  const total =
    parseContentRangeTotal(res.headers.get("content-range")) ||
    Number(res.headers.get("content-length")) ||
    0;
  await res.arrayBuffer().catch(() => undefined);
  return total;
};

/** 向上游请求指定区间并返回响应流 */
const openUpstream = async (session: QmcSession, start: number, end: number): Promise<Response> => {
  let lastError = "";
  for (let attempt = 0; attempt <= UPSTREAM_RETRIES; attempt++) {
    try {
      const res = await fetch(session.url, {
        headers: { ...session.headers, Range: `bytes=${start}-${end}` },
      });
      // 上游若忽略 Range 返回 200，说明不支持分段，无法可靠对位解密
      if (res.status !== 206) {
        await res.arrayBuffer().catch(() => undefined);
        throw new Error(`上游不支持分段请求 HTTP ${res.status}`);
      }
      return res;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  throw new Error(lastError || "上游请求失败");
};

/** 逐块读出上游区间并解密，写出到响应 */
const pipeDecrypted = async (
  session: QmcSession,
  res: Response,
  start: number,
  response: ServerResponse,
): Promise<void> => {
  if (!res.body) {
    response.end();
    return;
  }
  const reader = res.body.getReader();
  let offset = start;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const raw = Buffer.from(value);
      const chunk = session.decipher ? session.decipher(raw, offset) : raw;
      offset += chunk.length;
      if (!response.write(chunk)) {
        await new Promise<void>((resolve) => response.once("drain", resolve));
      }
    }
    response.end();
  } catch (err) {
    coreLog.warn("[plugin-audio] 解密转发中断:", err);
    response.destroy();
  } finally {
    reader.cancel().catch(() => undefined);
  }
};

/** 处理一次音频请求 */
const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const id = url.pathname.replace(/^\/qmc\//, "");
  const session = sessions.get(id);
  if (!session || session.expiresAt < Date.now()) {
    sessions.delete(id);
    res.writeHead(404).end("not found");
    return;
  }
  if (req.method === "OPTIONS") {
    res
      .writeHead(204, {
        "access-control-allow-origin": "*",
        "access-control-allow-headers": "range",
        "access-control-expose-headers": "content-range,content-length,accept-ranges",
      })
      .end();
    return;
  }
  try {
    if (!session.total) session.total = await probeTotal(session);
    const total = session.total;
    const range = parseRange(req.headers.range, total);
    const start = range ? range.start : 0;
    const end = range ? range.end : total - 1;
    const headers: Record<string, string> = {
      "content-type": session.contentType,
      "accept-ranges": "bytes",
      "access-control-allow-origin": "*",
      "access-control-expose-headers": "content-range,content-length,accept-ranges",
      "cache-control": "no-store",
    };
    if (range) {
      headers["content-range"] = `bytes ${start}-${end}/${total}`;
      headers["content-length"] = String(end - start + 1);
    } else {
      headers["content-length"] = String(total);
    }
    if (req.method === "HEAD") {
      res.writeHead(range ? 206 : 200, headers).end();
      return;
    }
    const upstream = await openUpstream(session, start, end);
    res.writeHead(range ? 206 : 200, headers);
    await pipeDecrypted(session, upstream, start, res);
  } catch (err) {
    coreLog.warn("[plugin-audio] 请求失败:", err);
    if (!res.headersSent) res.writeHead(502).end("upstream failed");
    else res.destroy();
  }
};

/** 启动（或复用）本地回环服务，返回监听端口 */
const ensureServer = (): Promise<number> => {
  if (listening) return listening;
  listening = new Promise<number>((resolve, reject) => {
    const instance = createServer((req, res) => {
      void handleRequest(req, res);
    });
    instance.on("error", (err) => {
      listening = null;
      reject(err);
    });
    // 不阻止进程退出
    instance.unref();
    instance.listen(0, "127.0.0.1", () => {
      server = instance;
      const address = instance.address();
      const port = typeof address === "object" && address ? address.port : 0;
      if (!port) {
        reject(new Error("插件音频服务未能获取端口"));
        return;
      }
      coreLog.info(`[plugin-audio] 本地解密服务已启动 127.0.0.1:${port}`);
      resolve(port);
    });
  });
  return listening;
};

/** 清理过期会话 */
const sweep = (): void => {
  const now = Date.now();
  for (const [id, session] of sessions) {
    if (session.expiresAt < now) sessions.delete(id);
  }
};

/**
 * 注册一段加密音频并返回本地可播放地址
 * @param args - 上游地址、QMC 密钥、请求头与时长
 * @returns 本地回环地址（已带 size / duration 参数），密钥无效时返回 null
 */
export const registerEncryptedAudio = async (args: {
  url: string;
  qmcKey?: string;
  headers?: Record<string, string>;
  duration?: number;
  size?: number;
  contentType?: string;
}): Promise<string | null> => {
  const encodedKey = String(args.qmcKey || "");
  const key = encodedKey ? Buffer.from(encodedKey, "base64") : null;
  if (encodedKey && (!key || key.length < 16)) {
    coreLog.warn("[plugin-audio] QMC 密钥无效，跳过解密");
    return null;
  }
  let port: number;
  try {
    port = await ensureServer();
  } catch (err) {
    coreLog.warn("[plugin-audio] 本地服务启动失败:", err);
    return null;
  }
  sweep();
  if (sessions.size >= MAX_SESSIONS) {
    const oldest = sessions.keys().next();
    if (!oldest.done) sessions.delete(oldest.value);
  }
  const id = randomUUID();
  const session: QmcSession = {
    url: args.url,
    headers: args.headers ?? {},
    total: Number(args.size) || 0,
    duration: Number(args.duration) || 0,
    contentType: args.contentType || (key ? "audio/flac" : "audio/mpeg"),
    expiresAt: Date.now() + SESSION_TTL_MS,
    decipher: key ? cipherFor(key) : null,
  };
  // 生成本地地址前先确保总长度可用：引擎探测要求确定的 content-length
  if (!session.total) {
    try {
      session.total = await probeTotal(session);
    } catch (err) {
      coreLog.warn("[plugin-audio] 上游长度探测失败:", err);
      return null;
    }
  }
  if (!session.total) return null;
  sessions.set(id, session);
  const params = new URLSearchParams({ size: String(session.total) });
  if (!session.decipher) params.set("plain", "1");
  if (session.duration > 0) params.set("duration", String(session.duration));
  const local = `http://127.0.0.1:${port}/qmc/${id}?${params.toString()}`;
  coreLog.info(
    `[plugin-audio] 已注册${session.decipher ? "解密" : "代理"}音频 ${session.total} 字节 → ${id}`,
  );
  return local;
};

/** 关闭本地服务，供应用退出时调用 */
export const stopPluginAudioServer = (): void => {
  sessions.clear();
  server?.close();
  server = null;
  listening = null;
};
