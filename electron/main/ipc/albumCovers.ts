/**
 * 数字专辑多封面 IPC
 */

import { ipcMain } from "electron";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolveAlbumCovers } from "@main/services/albumCovers";
import { fetchBytes } from "@main/utils/fetchBytes";
import type { Track } from "@shared/types/player";

/** 封面 data URL 代理缓存上限与单图大小上限（5MB） */
const MAX_DATA_URL_CACHE = 8;
const MAX_COVER_BYTES = 5 * 1024 * 1024;
const coverDataUrlCache = new Map<string, string>();
const inFlightDataUrls = new Map<string, Promise<string | null>>();

/**
 * 写入有界 LRU 封面 data URL 缓存，避免主进程常驻多张 base64 大图
 * @param key - 原始封面地址
 * @param dataUrl - 同源 data URL
 */
const cacheCoverDataUrl = (key: string, dataUrl: string): void => {
  if (coverDataUrlCache.has(key)) coverDataUrlCache.delete(key);
  coverDataUrlCache.set(key, dataUrl);
  if (coverDataUrlCache.size > MAX_DATA_URL_CACHE) {
    const oldest = coverDataUrlCache.keys().next().value;
    if (oldest !== undefined) coverDataUrlCache.delete(oldest);
  }
};

/**
 * 根据文件头魔数推断图片 MIME，避免无 CORS 响应缺少 Content-Type 时无法解码
 * @param buf - 图片原始字节
 * @returns 对应的 MIME 类型
 */
const detectImageMime = (buf: Buffer): string => {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return "image/png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    buf.length >= 12 &&
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP"
  ) {
    return "image/webp";
  }
  if (buf.length >= 6 && buf.toString("ascii", 0, 6) === "GIF89a") {
    return "image/gif";
  }
  if (buf.length >= 12 && buf.toString("ascii", 4, 8) === "ftyp") {
    const brand = buf.toString("ascii", 8, 12);
    if (brand === "avif" || brand === "avis") return "image/avif";
  }
  return "image/jpeg";
};

/**
 * 读取任意来源封面字节并转成同源 data URL，供 WebGL 背景在跨域无 CORS 头时安全取样
 * @param url - 原始封面地址
 * @returns 编码后的 data URL，读取或校验失败时返回 null
 */
const fetchCoverDataUrl = async (url: string): Promise<string | null> => {
  const clean = url.trim();
  if (!clean || clean.startsWith("data:") || clean.startsWith("blob:")) return null;
  const cached = coverDataUrlCache.get(clean);
  if (cached) {
    cacheCoverDataUrl(clean, cached);
    return cached;
  }
  const existing = inFlightDataUrls.get(clean);
  if (existing) return existing;

  const task = (async (): Promise<string | null> => {
    try {
      let buf: Buffer | null = null;
      if (clean.startsWith("file://")) {
        buf = await readFile(fileURLToPath(clean));
      } else if (/^https?:\/\//i.test(clean)) {
        buf = await fetchBytes(clean, { requireImage: true });
      } else {
        return null;
      }
      if (!buf || buf.length === 0 || buf.length > MAX_COVER_BYTES) return null;
      const dataUrl = `data:${detectImageMime(buf)};base64,${buf.toString("base64")}`;
      cacheCoverDataUrl(clean, dataUrl);
      return dataUrl;
    } catch {
      return null;
    } finally {
      inFlightDataUrls.delete(clean);
    }
  })();

  inFlightDataUrls.set(clean, task);
  return task;
};

/** 注册数字专辑封面查询接口 */
export const registerAlbumCoversIpc = (): void => {
  ipcMain.handle("albumCovers:get", (_evt, track: Track) => resolveAlbumCovers(track));
  ipcMain.handle("albumCovers:fetchDataUrl", (_evt, url: string) => fetchCoverDataUrl(url));
};
