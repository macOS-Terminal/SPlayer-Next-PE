import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { automixCacheDir } from "@main/utils/paths";
import { playerLog } from "@main/utils/logger";

/** 分离结果缓存根目录，每个窗口一条独立记录便于单独命中 */
const cacheRoot = path.join(automixCacheDir, "stems");

/** 缓存总字节上限，超出后按最近使用时间淘汰整条记录 */
const MAX_CACHE_BYTES = 512 * 1024 * 1024;

/** 条目清单，记录帧数与逐百毫秒人声电平 */
const MANIFEST = "stem.json";

/** 一个窗口的分离结果 */
export interface CachedStem {
  file: string;
  frames: number;
  vocals: number[];
  bytes: number;
}

/**
 * 计算分离缓存键，模型身份或窗口变化后旧结果自动失效
 * @param identity - 音源路径、大小与修改时间拼成的身份
 * @param startMs - 窗口绝对起点
 * @param endMs - 窗口绝对终点
 * @param modelTag - 分离模型文件的大小与修改时间
 * @returns 稳定的十六进制键
 */
export const stemCacheKey = (
  identity: string,
  startMs: number,
  endMs: number,
  modelTag: string,
): string =>
  createHash("sha1")
    .update(`${identity}|${Math.round(startMs)}|${Math.round(endMs)}|${modelTag}`)
    .digest("hex");

/**
 * 读取一个窗口的分离结果，清单缺失或长度不符时视为未命中
 * @param key - 缓存键
 * @returns 命中的窗口结果，未命中时为 null
 */
export const readStemCache = async (key: string): Promise<CachedStem | null> => {
  const directory = path.join(cacheRoot, key);
  const manifestPath = path.join(directory, MANIFEST);
  try {
    const raw = await readFile(manifestPath, "utf8");
    const manifest = JSON.parse(raw) as { frames: number; vocals: number[] };
    const file = path.join(directory, "stem.pcm");
    const size = (await stat(file)).size;
    if (size !== manifest.frames * 24) return null;
    // 命中后重写清单刷新修改时间，淘汰顺序按最近使用而非写入时间
    await writeFile(manifestPath, raw);
    return { file, frames: manifest.frames, vocals: manifest.vocals, bytes: size };
  } catch {
    return null;
  }
};

/**
 * 写入一个窗口的分离结果并回收超出配额的最旧条目
 * @param key - 缓存键
 * @param source - 本次分离输出的临时文件
 * @param frames - 有效双声道帧数
 * @param vocals - 逐百毫秒人声电平
 * @returns 缓存文件路径，写入失败时为 null
 */
export const writeStemCache = async (
  key: string,
  source: string,
  frames: number,
  vocals: number[],
): Promise<string | null> => {
  const directory = path.join(cacheRoot, key);
  try {
    await mkdir(directory, { recursive: true });
    const file = path.join(directory, "stem.pcm");
    await copyFile(source, file + ".part");
    await rename(file + ".part", file);
    const bytes = (await stat(file)).size;
    const manifest = JSON.stringify({ frames, vocals, bytes });
    await writeFile(path.join(directory, MANIFEST + ".part"), manifest);
    await rename(path.join(directory, MANIFEST + ".part"), path.join(directory, MANIFEST));
    void trimStemCache();
    return file;
  } catch (error) {
    playerLog.warn("AutoMix 分离缓存写入失败", error);
    await rm(directory, { recursive: true, force: true }).catch(() => {});
    return null;
  }
};

/**
 * 按总字节上限淘汰最旧条目，只删除完整记录，避免留下半份缓存
 * @returns 本次回收的条目数
 */
export const trimStemCache = async (): Promise<number> => {
  let entries: { directory: string; bytes: number; at: number }[];
  try {
    const names = await readdir(cacheRoot);
    entries = (
      await Promise.all(
        names.map(async (name) => {
          const directory = path.join(cacheRoot, name);
          try {
            const manifestPath = path.join(directory, MANIFEST);
            const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as { bytes?: number };
            const info = await stat(manifestPath);
            return { directory, bytes: manifest.bytes ?? 0, at: info.mtimeMs };
          } catch {
            return { directory, bytes: 0, at: 0 };
          }
        }),
      )
    ).filter((entry) => entry.bytes > 0);
  } catch {
    return 0;
  }
  let total = entries.reduce((sum, entry) => sum + entry.bytes, 0);
  if (total <= MAX_CACHE_BYTES) return 0;
  entries.sort((left, right) => left.at - right.at);
  let removed = 0;
  for (const entry of entries) {
    if (total <= MAX_CACHE_BYTES) break;
    await rm(entry.directory, { recursive: true, force: true }).catch(() => {});
    total -= entry.bytes;
    removed++;
  }
  if (removed) playerLog.info("AutoMix 分离缓存已回收", { removed, bytes: total });
  return removed;
};
