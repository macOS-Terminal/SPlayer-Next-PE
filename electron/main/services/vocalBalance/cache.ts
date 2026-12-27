import fsp from "node:fs/promises";
import path from "node:path";
import { store } from "@main/store";
import { getVocalCacheDir } from "@main/utils/config";
import { vocalModelDir } from "@main/utils/paths";
import { VOCAL_MODEL_FILENAME } from "./assets";
import { SAMPLE_RATE, SEGMENT_FRAMES } from "./windows";

/** 旧版存放于歌曲缓存目录内的遗留子目录名（用于清理迁移） */
export const LEGACY_VOCAL_CACHE_SUBDIR = ".vocals";
const VOCAL_CACHE_EXT = ".vcache";
const HEADER_MAGIC = 0x43565053; // "SPVC" (LE)
const HEADER_VERSION = 1;
const HEADER_BYTES = 48;
const RECORD_MAGIC = 0x47455356; // "VSEG" (LE)
const RECORD_END_MAGIC = 0x53444e45; // "ENDS" (LE)
const RECORD_HEADER_BYTES = 28;
const RECORD_TRAILER_BYTES = 4;
const MAX_I16 = 32767;

/** 内存缓存上限：最多保留 2 首曲目且总占用不超过 48 MB（Int16 紧凑存储，约可容纳 2 首完整歌曲） */
const MAX_RAM_TRACKS = 2;
const MAX_RAM_BYTES = 48 * 1024 * 1024;

/** 单段紧凑编码人声与淡化尾部（峰值归一化 Int16，96 dB 动态范围，零削波且解码 <0.3 ms） */
interface EncodedSegment {
  start: number;
  frames: number;
  tailFrames: number;
  vocalsPeak: number;
  tailPeak: number;
  vocalsI16: Int16Array;
  tailI16: Int16Array;
  byteSize: number;
}

/** 单曲内存缓存项 */
interface MemoryTrackEntry {
  key: string;
  songPath?: string;
  diskPath?: string;
  header?: Buffer;
  segments: Map<number, EncodedSegment>;
  totalBytes: number;
}

/** 解码后的未拼接人声分片与尾部 */
export interface CachedVocalSegment {
  rawVocals: Float32Array;
  tail: Float32Array;
}

/** 单曲人声缓存会话 */
export interface VocalCacheSession {
  /**
   * 按起始帧与帧数读取缓存分片
   * @param start - 44.1 kHz 源时间轴起始帧
   * @param frames - 期望有效帧数
   * @returns 命中时返回未拼接人声与尾部，未命中返回 undefined
   */
  get(start: number, frames: number): CachedVocalSegment | undefined;
  /**
   * 从指定对齐帧起寻找首个尚未缓存的分片起点，用于后台预计算跳过已缓存区间
   * @param fromFrame - 已按分片边界对齐的起始帧
   * @param endFrame - 曲目结束帧（无限制时为 Infinity）
   * @returns 首个缺失分片起点；若从起点至曲尾均已完整缓存则返回 null
   */
  firstMissingStart(fromFrame: number, endFrame: number): number | null;
  /**
   * 写入新计算的未拼接人声分片，缓存歌曲自动异步落盘到配对 .vcache
   * @param start - 44.1 kHz 源时间轴起始帧
   * @param frames - 有效帧数
   * @param rawVocals - 未经段间混合的原始人声预测
   * @param tail - 用于与下一片交叉淡化的尾部预测
   */
  set(start: number, frames: number, rawVocals: Float32Array, tail: Float32Array): void;
}

interface FileFingerprint {
  size: number;
  mtimeMs: number;
}

const memoryCache = new Map<string, MemoryTrackEntry>();
let totalMemoryBytes = 0;
const writeChains = new Map<string, Promise<void>>();

/**
 * 读取文件大小与修改时间指纹
 * @param filePath - 目标文件路径
 * @returns 文件指纹，读取失败返回 null
 */
const readFingerprint = async (filePath: string): Promise<FileFingerprint | null> => {
  try {
    const info = await fsp.stat(filePath);
    if (!info.isFile()) return null;
    return { size: info.size, mtimeMs: Math.trunc(info.mtimeMs) };
  } catch {
    return null;
  }
};

/**
 * 构造配对 .vcache 的 48 字节头部（绑定采样率、分片帧数、歌曲文件指纹与模型指纹）
 * @param song - 缓存歌曲文件指纹
 * @param model - 当前人声分离模型文件指纹
 * @returns 固定长度头部缓冲
 */
const buildHeader = (song: FileFingerprint, model: FileFingerprint): Buffer => {
  const buf = Buffer.allocUnsafe(HEADER_BYTES);
  buf.writeUInt32LE(HEADER_MAGIC, 0);
  buf.writeUInt32LE(HEADER_VERSION, 4);
  buf.writeUInt32LE(SAMPLE_RATE, 8);
  buf.writeUInt32LE(SEGMENT_FRAMES, 12);
  buf.writeDoubleLE(song.size, 16);
  buf.writeDoubleLE(song.mtimeMs, 24);
  buf.writeDoubleLE(model.size, 32);
  buf.writeDoubleLE(model.mtimeMs, 40);
  return buf;
};

/**
 * 将浮点音频峰值归一化压缩为 Int16Array
 * @param src - 交错立体声浮点采样
 * @returns 峰值系数与压缩数组
 */
const encodePeakI16 = (src: Float32Array): { peak: number; data: Int16Array } => {
  const len = src.length;
  const data = new Int16Array(len);
  if (len === 0) return { peak: 0, data };
  let peak = 0;
  for (let i = 0; i < len; i++) {
    const abs = Math.abs(src[i]!);
    if (abs > peak) peak = abs;
  }
  if (!(peak > 1e-9)) return { peak: 0, data };
  const scale = MAX_I16 / peak;
  for (let i = 0; i < len; i++) {
    data[i] = Math.round(src[i]! * scale);
  }
  return { peak, data };
};

/**
 * 将峰值归一化 Int16Array 还原为 Float32Array
 * @param data - 压缩采样
 * @param peak - 峰值系数
 * @returns 还原后的交错立体声浮点采样
 */
const decodePeakI16 = (data: Int16Array, peak: number): Float32Array => {
  const len = data.length;
  const out = new Float32Array(len);
  if (len === 0 || !(peak > 0)) return out;
  const scale = peak / MAX_I16;
  for (let i = 0; i < len; i++) {
    out[i] = data[i]! * scale;
  }
  return out;
};

/**
 * 在原始人声预测头部应用上一片尾部的线性交叉淡化（与 joinVocals 数学完全一致）
 * @param vocals - 可写人声数组（原地混合）
 * @param previous - 上一片尾部预测
 * @returns 混合完成的人声数组
 */
export const applyVocalTailBlend = (
  vocals: Float32Array,
  previous?: Float32Array,
): Float32Array => {
  if (!previous || previous.length === 0) return vocals;
  const blendFrames = Math.min(vocals.length / 2, previous.length / 2);
  for (let frame = 0; frame < blendFrames; frame++) {
    const gain = (frame + 1) / blendFrames;
    const l = frame * 2;
    const r = l + 1;
    vocals[l] = previous[l]! + gain * (vocals[l]! - previous[l]!);
    vocals[r] = previous[r]! + gain * (vocals[r]! - previous[r]!);
  }
  return vocals;
};

/**
 * 序列化单段记录（头 28B + Int16 载荷 + 尾魔数 4B）
 * @param seg - 编码后的分片数据
 * @returns 单次追加写入用的完整缓冲
 */
const serializeRecord = (seg: EncodedSegment): Buffer => {
  const vocalsBytes = seg.vocalsI16.byteLength;
  const tailBytes = seg.tailI16.byteLength;
  const payloadBytes = vocalsBytes + tailBytes;
  const buf = Buffer.allocUnsafe(RECORD_HEADER_BYTES + payloadBytes + RECORD_TRAILER_BYTES);
  buf.writeUInt32LE(RECORD_MAGIC, 0);
  buf.writeUInt32LE(seg.start, 4);
  buf.writeUInt32LE(seg.frames, 8);
  buf.writeUInt32LE(seg.tailFrames, 12);
  buf.writeFloatLE(seg.vocalsPeak, 16);
  buf.writeFloatLE(seg.tailPeak, 20);
  buf.writeUInt32LE(payloadBytes, 24);
  let offset = RECORD_HEADER_BYTES;
  if (vocalsBytes > 0) {
    buf.set(new Uint8Array(seg.vocalsI16.buffer, seg.vocalsI16.byteOffset, vocalsBytes), offset);
    offset += vocalsBytes;
  }
  if (tailBytes > 0) {
    buf.set(new Uint8Array(seg.tailI16.buffer, seg.tailI16.byteOffset, tailBytes), offset);
    offset += tailBytes;
  }
  buf.writeUInt32LE(RECORD_END_MAGIC, offset);
  return buf;
};

/**
 * 将字节区间拷贝到独立零偏移对齐的 Int16Array（规避 Node Buffer 共享内存池奇数偏移导致 Int16Array 构造抛错）
 * @param src - 源字节视图
 * @param byteOffset - 起始字节偏移
 * @param byteLength - 拷贝字节长度（需为偶数）
 * @returns 独立对齐的 Int16Array
 */
const copyToInt16Array = (src: Uint8Array, byteOffset: number, byteLength: number): Int16Array => {
  if (byteLength <= 0) return new Int16Array(0);
  const aligned = new Uint8Array(byteLength);
  aligned.set(src.subarray(byteOffset, byteOffset + byteLength));
  return new Int16Array(aligned.buffer, 0, byteLength / 2);
};
/**
 * 读取并校验磁盘 .vcache 文件中所有完整分片；头部不匹配时自动删除过期文件
 * @param diskPath - 配对的 .vcache 路径
 * @param expectedHeader - 期望的 48 字节头部
 * @returns 已校验分片映射与总字节数
 */
const loadDiskSegments = async (
  diskPath: string,
  expectedHeader: Buffer,
): Promise<{ segments: Map<number, EncodedSegment>; totalBytes: number }> => {
  const segments = new Map<number, EncodedSegment>();
  let totalBytes = 0;
  let data: Buffer;
  try {
    data = await fsp.readFile(diskPath);
  } catch {
    return { segments, totalBytes };
  }
  if (data.length < HEADER_BYTES || !data.subarray(0, HEADER_BYTES).equals(expectedHeader)) {
    await fsp.unlink(diskPath).catch(() => {});
    return { segments, totalBytes };
  }
  let offset = HEADER_BYTES;
  while (offset + RECORD_HEADER_BYTES + RECORD_TRAILER_BYTES <= data.length) {
    if (data.readUInt32LE(offset) !== RECORD_MAGIC) break;
    const start = data.readUInt32LE(offset + 4);
    const frames = data.readUInt32LE(offset + 8);
    const tailFrames = data.readUInt32LE(offset + 12);
    const vocalsPeak = data.readFloatLE(offset + 16);
    const tailPeak = data.readFloatLE(offset + 20);
    const payloadBytes = data.readUInt32LE(offset + 24);
    const expectedPayload = (frames + tailFrames) * 4;
    if (
      payloadBytes !== expectedPayload ||
      offset + RECORD_HEADER_BYTES + payloadBytes + RECORD_TRAILER_BYTES > data.length
    ) {
      break;
    }
    const trailerOffset = offset + RECORD_HEADER_BYTES + payloadBytes;
    if (data.readUInt32LE(trailerOffset) !== RECORD_END_MAGIC) break;
    const vocalsBytes = frames * 4;
    const tailBytes = tailFrames * 4;
    const payloadStart = offset + RECORD_HEADER_BYTES;
    const vocalsI16 = copyToInt16Array(data, payloadStart, vocalsBytes);
    const tailI16 = copyToInt16Array(data, payloadStart + vocalsBytes, tailBytes);
    const seg: EncodedSegment = {
      start,
      frames,
      tailFrames,
      vocalsPeak,
      tailPeak,
      vocalsI16,
      tailI16,
      byteSize: vocalsBytes + tailBytes,
    };
    const prev = segments.get(start);
    if (prev) totalBytes -= prev.byteSize;
    segments.set(start, seg);
    totalBytes += seg.byteSize;
    offset = trailerOffset + RECORD_TRAILER_BYTES;
  }
  return { segments, totalBytes };
};

/**
 * 按最后访问/修改时间淘汰超限的 K 歌计算缓存文件（独立于歌曲缓存上限管理）
 * @param vocalDir - K 歌计算缓存目录
 * @param protectPath - 当前刚写入、不可淘汰的 .vcache 路径
 */
const trimVocalCacheDir = async (vocalDir: string, protectPath?: string): Promise<void> => {
  const limitMb = store.get("cache.vocalCacheSizeLimitMb") ?? 512;
  if (!(limitMb > 0)) return;
  const limitBytes = limitMb * 1024 * 1024;
  let names: string[];
  try {
    names = await fsp.readdir(vocalDir);
  } catch {
    return;
  }
  const files = (
    await Promise.all(
      names
        .filter((name) => name.endsWith(VOCAL_CACHE_EXT))
        .map(async (name) => {
          const full = path.join(vocalDir, name);
          try {
            const st = await fsp.stat(full);
            return st.isFile() ? { full, size: st.size, mtime: st.mtimeMs } : null;
          } catch {
            return null;
          }
        }),
    )
  ).filter((item): item is { full: string; size: number; mtime: number } => item !== null);
  files.sort((left, right) => right.mtime - left.mtime);
  let total = 0;
  for (const file of files) {
    if (protectPath && file.full === protectPath) {
      total += file.size;
      continue;
    }
    total += file.size;
    if (total > limitBytes) {
      for (const [key, entry] of memoryCache) {
        if (entry.diskPath === file.full) {
          memoryCache.delete(key);
          totalMemoryBytes = Math.max(0, totalMemoryBytes - entry.totalBytes);
        }
      }
      await fsp.unlink(file.full).catch(() => {});
    }
  }
};

/**
 * 串行追加一条分片记录到配对 .vcache；落盘前确认原缓存歌曲仍在磁盘上，避免淘汰竞态留下孤儿文件
 * 写入完成后按独立 K 歌缓存上限执行 LRU 淘汰
 * @param songPath - 配对缓存歌曲路径
 * @param diskPath - 目标 .vcache 路径
 * @param header - 文件不存在时先写入的 48 字节头部
 * @param record - 序列化后的分片记录
 */
const enqueueDiskAppend = (
  songPath: string,
  diskPath: string,
  header: Buffer,
  record: Buffer,
): void => {
  const prev = writeChains.get(diskPath) ?? Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(async () => {
      await fsp.access(songPath);
      await fsp.mkdir(path.dirname(diskPath), { recursive: true });
      let needHeader = false;
      try {
        const info = await fsp.stat(diskPath);
        if (info.size < HEADER_BYTES) needHeader = true;
      } catch {
        needHeader = true;
      }
      if (needHeader) {
        await fsp.writeFile(diskPath, Buffer.concat([header, record]));
      } else {
        await fsp.appendFile(diskPath, record);
      }
      await trimVocalCacheDir(path.dirname(diskPath), diskPath);
    })
    .catch(() => {})
    .finally(() => {
      if (writeChains.get(diskPath) === next) writeChains.delete(diskPath);
    });
  writeChains.set(diskPath, next);
};

/**
 * 按 LRU 规则裁剪内存缓存，严格限制常驻内存上限
 * @param keepKey - 当前正在使用、不可淘汰的键
 */
const enforceMemoryBudget = (keepKey: string): void => {
  for (const [key, entry] of memoryCache) {
    if (memoryCache.size <= MAX_RAM_TRACKS && totalMemoryBytes <= MAX_RAM_BYTES) break;
    if (key === keepKey) continue;
    memoryCache.delete(key);
    totalMemoryBytes = Math.max(0, totalMemoryBytes - entry.totalBytes);
  }
  // 单曲极端超长时按最旧分片淘汰，避免突破内存硬上限
  const current = memoryCache.get(keepKey);
  if (current && totalMemoryBytes > MAX_RAM_BYTES) {
    for (const [start, seg] of current.segments) {
      if (totalMemoryBytes <= MAX_RAM_BYTES) break;
      current.segments.delete(start);
      current.totalBytes -= seg.byteSize;
      totalMemoryBytes = Math.max(0, totalMemoryBytes - seg.byteSize);
    }
  }
};

/**
 * 计算缓存歌曲对应的独立 .vcache 文件路径（存放于独立 K 歌计算缓存目录，不占用歌曲缓存空间）
 * @param vocalCacheDir - 独立 K 歌计算缓存目录（默认读取当前生效目录）
 * @param songFilename - 缓存歌曲文件名（如 hash-uuid.bin）
 * @returns 配对的 .vcache 绝对路径
 */
export const vocalCachePathForSong = (vocalCacheDir: string, songFilename: string): string =>
  path.join(vocalCacheDir, `${songFilename}${VOCAL_CACHE_EXT}`);

/**
 * 打开曲目对应的人声分离缓存会话
 *
 * 仅当音源严格位于歌曲缓存目录内时才读写独立 K 歌缓存目录中配对的磁盘 .vcache；
 * 非缓存来源（在线直连、重新拉取的网络流等）按加载代次隔离，仅限本次播放内跳播复用，重新拉取必然重算
 * @param source - 当前播放音源路径或网络地址
 * @param loadEpoch - 本次歌曲加载代次
 * @param isCachedSong - 当前 source 是否严格属于歌曲缓存文件
 * @param vocalCacheDir - 独立 K 歌计算缓存目录（缺省读取当前生效目录）
 * @returns 曲目人声缓存会话
 */
export const openVocalCacheSession = async (
  source: string,
  loadEpoch: number,
  isCachedSong = false,
  vocalCacheDir?: string,
): Promise<VocalCacheSession> => {
  let key = `session:${loadEpoch}:${source}`;
  let diskPath: string | undefined;
  let header: Buffer | undefined;

  if (isCachedSong) {
    const targetVocalDir = vocalCacheDir || getVocalCacheDir();
    const [songFp, modelFp] = await Promise.all([
      readFingerprint(source),
      readFingerprint(path.join(vocalModelDir, VOCAL_MODEL_FILENAME)),
    ]);
    if (songFp && modelFp) {
      key = `disk:${source}:${songFp.size}:${songFp.mtimeMs}:${modelFp.size}:${modelFp.mtimeMs}`;
      diskPath = vocalCachePathForSong(targetVocalDir, path.basename(source));
      header = buildHeader(songFp, modelFp);
    }
  }

  let entry = memoryCache.get(key);
  if (entry) {
    // 刷新 LRU 顺序
    memoryCache.delete(key);
    memoryCache.set(key, entry);
    if (entry.diskPath) {
      const now = new Date();
      void fsp.utimes(entry.diskPath, now, now).catch(() => {});
    }
  } else {
    let segments = new Map<number, EncodedSegment>();
    let totalBytes = 0;
    if (diskPath && header) {
      const loaded = await loadDiskSegments(diskPath, header);
      segments = loaded.segments;
      totalBytes = loaded.totalBytes;
      if (segments.size > 0) {
        const now = new Date();
        void fsp.utimes(diskPath, now, now).catch(() => {});
      }
    }
    entry = {
      key,
      songPath: diskPath ? source : undefined,
      diskPath,
      header,
      segments,
      totalBytes,
    };
    memoryCache.set(key, entry);
    totalMemoryBytes += totalBytes;
    enforceMemoryBudget(key);
  }

  const activeEntry = entry;
  return {
    get(start: number, frames: number): CachedVocalSegment | undefined {
      const seg = activeEntry.segments.get(start);
      if (!seg || seg.frames !== frames) return undefined;
      return {
        rawVocals: decodePeakI16(seg.vocalsI16, seg.vocalsPeak),
        tail: decodePeakI16(seg.tailI16, seg.tailPeak),
      };
    },
    firstMissingStart(fromFrame: number, endFrame: number): number | null {
      let cursor = fromFrame;
      while (cursor < endFrame) {
        const seg = activeEntry.segments.get(cursor);
        if (!seg) return cursor;
        if (seg.tailFrames === 0 || seg.frames <= 0) return null;
        cursor += seg.frames;
      }
      return null;
    },
    set(start: number, frames: number, rawVocals: Float32Array, tail: Float32Array): void {
      const existing = activeEntry.segments.get(start);
      if (existing && existing.frames === frames) return;
      const vocalsEnc = encodePeakI16(rawVocals);
      const tailEnc = encodePeakI16(tail);
      const byteSize = vocalsEnc.data.byteLength + tailEnc.data.byteLength;
      const seg: EncodedSegment = {
        start,
        frames,
        tailFrames: tail.length / 2,
        vocalsPeak: vocalsEnc.peak,
        tailPeak: tailEnc.peak,
        vocalsI16: vocalsEnc.data,
        tailI16: tailEnc.data,
        byteSize,
      };
      if (existing) {
        activeEntry.totalBytes -= existing.byteSize;
        totalMemoryBytes = Math.max(0, totalMemoryBytes - existing.byteSize);
      }
      activeEntry.segments.set(start, seg);
      activeEntry.totalBytes += byteSize;
      totalMemoryBytes += byteSize;
      enforceMemoryBudget(activeEntry.key);
      if (activeEntry.songPath && activeEntry.diskPath && activeEntry.header) {
        enqueueDiskAppend(
          activeEntry.songPath,
          activeEntry.diskPath,
          activeEntry.header,
          serializeRecord(seg),
        );
      }
    },
  };
};

/**
 * 删除单首缓存歌曲配对的人声分离缓存（在歌曲缓存 LRU 淘汰或失效时同步调用）
 * @param songFilename - 被删除的缓存歌曲文件名
 * @param vocalCacheDir - 独立 K 歌计算缓存目录（缺省读取当前生效目录）
 */
export const removeVocalCacheFile = async (
  songFilename: string,
  vocalCacheDir = getVocalCacheDir(),
): Promise<void> => {
  const target = vocalCachePathForSong(vocalCacheDir, songFilename);
  for (const [key, entry] of memoryCache) {
    if (entry.diskPath === target) {
      memoryCache.delete(key);
      totalMemoryBytes = Math.max(0, totalMemoryBytes - entry.totalBytes);
    }
  }
  await fsp.unlink(target).catch(() => {});
};

/**
 * 清理独立 K 歌计算缓存目录下的全部 .vcache 与内存索引（不影响歌曲文件缓存）
 * @param vocalCacheDir - 独立 K 歌计算缓存目录（缺省读取当前生效目录）
 */
export const clearAllVocalCacheFiles = async (
  vocalCacheDir = getVocalCacheDir(),
): Promise<void> => {
  clearVocalMemoryCache();
  let entries: string[];
  try {
    entries = await fsp.readdir(vocalCacheDir);
  } catch {
    return;
  }
  await Promise.all(
    entries.map((name) =>
      fsp.rm(path.join(vocalCacheDir, name), { recursive: true, force: true }).catch(() => {}),
    ),
  );
};

/**
 * 启动孤儿清理：移除没有对应有效缓存歌曲的孤立 .vcache 文件，并清理旧版 songs/.vocals 遗留目录
 * @param songCacheDir - 歌曲缓存根目录（用于清理旧版遗留子目录）
 * @param validSongFilenames - 当前有效的缓存歌曲文件名集合
 * @param vocalCacheDir - 独立 K 歌计算缓存目录（缺省读取当前生效目录）
 * @returns 删除的孤立缓存文件数
 */
export const pruneOrphanVocalCacheFiles = async (
  songCacheDir: string,
  validSongFilenames: Set<string>,
  vocalCacheDir = getVocalCacheDir(),
): Promise<number> => {
  // 清理历史版本遗留在歌曲缓存目录中的 .vocals 文件夹，彻底分离存储占用
  await fsp
    .rm(path.join(songCacheDir, LEGACY_VOCAL_CACHE_SUBDIR), { recursive: true, force: true })
    .catch(() => {});

  let entries: string[];
  try {
    entries = await fsp.readdir(vocalCacheDir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of entries) {
    if (!name.endsWith(VOCAL_CACHE_EXT)) {
      await fsp.unlink(path.join(vocalCacheDir, name)).catch(() => {});
      removed += 1;
      continue;
    }
    const songFilename = name.slice(0, -VOCAL_CACHE_EXT.length);
    if (!validSongFilenames.has(songFilename)) {
      await fsp.unlink(path.join(vocalCacheDir, name)).catch(() => {});
      removed += 1;
    }
  }
  await trimVocalCacheDir(vocalCacheDir);
  return removed;
};

/** 清空全部内存人声分片缓存（切换缓存目录或重置模型时调用） */
export const clearVocalMemoryCache = (): void => {
  memoryCache.clear();
  totalMemoryBytes = 0;
};
