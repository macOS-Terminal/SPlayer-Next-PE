import { readFileSync, readdirSync } from "node:fs";
import { availableParallelism, cpus, totalmem } from "node:os";
import type { AudioPlayer, VocalAnalysisReader } from "@splayer/audio-engine";
import type { PlayerState } from "@shared/types/player";
import type { VocalBalanceState } from "@shared/types/vocalBalance";
import { getEngine } from "@main/services/engine";
import * as songCache from "@main/services/songCache";
import { playerLog } from "@main/utils/logger";
import { vocalModelDir } from "@main/utils/paths";
import { applyVocalTailBlend, openVocalCacheSession, type VocalCacheSession } from "./cache";
import { createVocalSeparator, type VocalSeparator, type VocalWorkerBackend } from "./model";
import { BLEND, joinVocals, readStart, SAMPLE_RATE, SEGMENT_FRAMES, vocalWindows } from "./windows";

/** 针对当前主机物理核心与内存自适应计算出的多工作进程并发拓扑 */
export interface VocalWorkerTopology {
  /** 物理核心估算数 */
  physicalCores: number;
  /** CPU 模式下允许并行的最大工作进程数（GPU 模式自动收敛为 1） */
  maxWorkers: number;
  /** 每个工作进程分配的 ORT 算子内线程数 */
  threadsPerWorker: number;
  /** 是否开启 ORT 自旋等待（单进程开启提速，多进程关闭避免互抢核心） */
  allowSpinning: boolean;
}

/**
 * 估算当前主机的物理核心数：Linux 精确读取 sysfs 拓扑，x86_64 Windows/macOS 按 SMT 折算，
 * 避免超线程在 AVX2 卷积中互抢 FMA 执行单元导致反向降速
 * @returns 物理核心数（至少 2）
 */
export const detectPhysicalCores = (): number => {
  const logical =
    typeof availableParallelism === "function" ? availableParallelism() : cpus().length;
  if (process.platform === "linux") {
    try {
      const pairs = new Set<string>();
      for (const name of readdirSync("/sys/devices/system/cpu")) {
        if (!/^cpu\d+$/.test(name)) continue;
        const pkg = readFileSync(
          `/sys/devices/system/cpu/${name}/topology/physical_package_id`,
          "utf8",
        ).trim();
        const core = readFileSync(
          `/sys/devices/system/cpu/${name}/topology/core_id`,
          "utf8",
        ).trim();
        pairs.add(`${pkg}:${core}`);
      }
      if (pairs.size > 0) return pairs.size;
    } catch {
      // 无法读取 sysfs 时回退逻辑核心估算
    }
  }
  if ((process.arch === "x64" || process.arch === "ia32") && logical >= 4 && logical % 2 === 0) {
    return Math.max(2, Math.floor(logical / 2));
  }
  return Math.max(2, logical);
};

/**
 * 根据物理核心与系统内存计算最优的人声分离并发拓扑：
 * - <= 4 物理核（如 4C/8T 轻薄本）：单进程独占全部物理核（4T + 自旋），首片延迟最低且省内存
 * - 6~7 物理核（如 6C/12T）：2 进程 × 3T 并发（无超线程争抢，翻倍吞吐）
 * - 8~11 物理核（如 8C/16T）：2 进程 × 4T 并发（双进程各自跑在最佳 4 核甜蜜点）
 * - 12~15 物理核（如 12C/24T）：3 进程 × 4T 并发（内存 >= 12GB）
 * - >= 16 物理核（如 16C/32T）：4 进程 × 4T 并发（内存 >= 16GB）
 * @returns 推荐的多进程并发拓扑
 */
export const resolveVocalWorkerTopology = (): VocalWorkerTopology => {
  const physicalCores = detectPhysicalCores();
  const totalMemGb = totalmem() / (1024 * 1024 * 1024);

  if (physicalCores <= 4 || totalMemGb < 7) {
    return {
      physicalCores,
      maxWorkers: 1,
      threadsPerWorker: Math.max(2, Math.min(4, physicalCores)),
      allowSpinning: true,
    };
  }
  if (physicalCores <= 7) {
    return {
      physicalCores,
      maxWorkers: 2,
      threadsPerWorker: Math.max(3, Math.floor(physicalCores / 2)),
      allowSpinning: false,
    };
  }
  if (physicalCores <= 11 || totalMemGb < 12) {
    return {
      physicalCores,
      maxWorkers: 2,
      threadsPerWorker: Math.min(5, Math.floor(physicalCores / 2)),
      allowSpinning: false,
    };
  }
  if (physicalCores <= 15 || totalMemGb < 16) {
    return {
      physicalCores,
      maxWorkers: 3,
      threadsPerWorker: Math.min(5, Math.floor(physicalCores / 3)),
      allowSpinning: false,
    };
  }
  return {
    physicalCores,
    maxWorkers: 4,
    threadsPerWorker: Math.min(5, Math.floor(physicalCores / 4)),
    allowSpinning: false,
  };
};

type Status = VocalBalanceState["status"];
type RunMode = "active" | "precompute";

/** 预载槽位已接收的帧范围及接续时需要的交叉淡化尾部 */
export interface VocalIntro {
  start: number;
  next: number;
  tail: Float32Array;
}

type VocalWindow = ReturnType<typeof vocalWindows> extends AsyncGenerator<infer T> ? T : never;

interface ReadyChunk {
  window: VocalWindow;
  rawVocals: Float32Array;
  tail: Float32Array;
  fromCache: boolean;
}

interface WorkerSlot {
  separator: VocalSeparator;
  inFlight?: Promise<Float32Array>;
  idleTimer?: ReturnType<typeof setTimeout>;
}

interface Run {
  mode: RunMode;
  generation: number;
  source: string;
  endFrame: number;
  reader?: VocalAnalysisReader;
  windows?: ReturnType<typeof vocalWindows>;
  prefetched?: Promise<IteratorResult<VocalWindow>>;
  cachePromise: Promise<VocalCacheSession>;
  next: number;
  start: number;
  frame: number;
  playing: boolean;
  tail?: Float32Array;
  /** 当前仍处于读取或推理中的并发分片数量 */
  inFlightCount: number;
  /** 按分片起始帧排队等待严格顺序提交给播放器的已就绪结果（保障段间 93ms 交叉淡化无乱序） */
  commitOrder: number[];
  readyChunks: Map<number, ReadyChunk>;
  /** 防止并发读头同时重入推进 */
  pumping: boolean;
  done: boolean;
  publishedUntil: number;
}

/** 前台缓冲充裕时的最小冷却间隔（ms） */
const ACTIVE_COOLDOWN_MIN_MS = 50;
/** 前台缓冲充裕时的冷却上限（ms），仅在建立超充裕前瞻后轻度平摊峰值 */
const ACTIVE_COOLDOWN_MAX_MS = 160;
/** 触发前台冷却休眠的最低缓冲余量（ms，约 5.5 完整分片 ≈ 26.5s），低于该阈值全速并发推理严防掉队 */
const ACTIVE_COOLDOWN_BUFFER_MS = 26_500;
/** 触发前台降低子进程优先级的最低缓冲余量（ms，约 6 完整分片 ≈ 29s） */
const ACTIVE_LOW_PRIORITY_BUFFER_MS = 29_000;
/** 后台预计算最小间隔（ms），把后台占空比压低至 ~30% 以内做到无感运行 */
const PRECOMPUTE_COOLDOWN_MIN_MS = 320;
/** 后台预计算间隔上限（ms） */
const PRECOMPUTE_COOLDOWN_MAX_MS = 1500;
/** 下一首预载片段间的柔和节流间隔（ms） */
const INTRO_YIELD_MS = 80;
/** 下一首预载片数（约 9.66 秒），足够平滑切歌 */
const INTRO_SEGMENTS = 2;
/** 主推理进程空闲保留时间（ms），3 分钟内切歌/跳播/开关零冷启开销 */
const WORKER_IDLE_MS = 180_000;
/** 多进程池中辅助进程空闲回收时间（ms），空闲 30 秒迅速释放多余内存 */
const EXTRA_WORKER_IDLE_MS = 30_000;
/** 活跃分离前瞻覆盖片数（8 片 ≈ 38.6 秒，多核并发池快速拉满缓冲抗负载波动） */
const ACTIVE_LOOKAHEAD_SEGMENTS = 8;
/** 数字近静音检测阈值（-80 dBFS，纯静音片段跳过模型推理） */
const SILENCE_PEAK_THRESHOLD = 1e-4;

const topology = resolveVocalWorkerTopology();

let target = 0;
let precomputeEnabled = false;
let trackLoadEpoch = 0;
let run: Run | undefined;
let detectedBackend: VocalWorkerBackend = "unknown";
const workerPool: WorkerSlot[] = [];
const slotWaiters: Array<() => void> = [];
// 首次使用按半秒估算，后续按实际模型耗时自适应
let inferenceMs = 500;
let releaseTimer: ReturnType<typeof setTimeout> | undefined;
let paceTimer: ReturnType<typeof setTimeout> | undefined;
let status: Status = "idle";
let notify: ((value: Status) => void) | undefined;
let cueEnd: number | undefined;
let failedGeneration: number | undefined;

/**
 * 计算当前允许并行的推理进程数上限：GPU 后端与后台预计算固定单进程，多核 CPU 前台按物理核扩展
 * @param mode - 当前运行模式（active 或 precompute）
 * @returns 允许并行的最大进程数
 */
const activePoolLimit = (mode: RunMode): number => {
  if (mode === "precompute" || detectedBackend === "gpu") return 1;
  return topology.maxWorkers;
};

/** 唤醒一个正在等待空闲推理槽位的任务 */
const wakeSlotWaiter = (): void => {
  const next = slotWaiters.shift();
  if (next) next();
};

/**
 * 异步让出短暂时间片，支持取消信号立即中断等待
 * @param ms - 等待毫秒数
 * @param signal - 可选取消信号
 */
const yieldSlice = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (ms <= 0 || signal?.aborted) return resolve();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

/**
 * 判断音源是否严格来自当前歌曲缓存目录
 * @param source - 播放音源路径或地址
 * @returns 属于歌曲缓存文件时返回 true
 */
const isCachedSongFile = (source: string): boolean => {
  if (typeof songCache.isCachedSongPath !== "function") return false;
  return songCache.isCachedSongPath(source);
};

/**
 * 读取播放端的偏向供主进程发布状态
 * @returns 原生播放器已接受的目标偏向
 */
export const getVocalTarget = (): number => target;

/**
 * 查询后台预计算是否开启
 * @returns 预计算开启状态
 */
export const isVocalPrecomputeEnabled = (): boolean => precomputeEnabled;

/**
 * 每次正式加载新音源时推进加载代次，保证非缓存曲目重新拉取必然重算
 */
export const onVocalTrackLoad = (): void => {
  trackLoadEpoch += 1;
};

/**
 * 监听播放侧分离状态，仅在状态变化时通知主窗口
 * @param listener - 负责发送用户界面状态的回调
 */
export const onVocalStatus = (listener: (value: Status) => void): void => {
  notify = listener;
};

/**
 * 更新当前可听效果的状态
 * @param value - 可用、准备或失败状态
 */
const announce = (value: Status): void => {
  if (status === value) return;
  status = value;
  notify?.(value);
};

/** 判断是否仍有任意推理进程在途 */
const hasAnyInFlight = (): boolean => workerPool.some((slot) => Boolean(slot.inFlight));

/** 释放指定工作槽位并从池中移除 */
const closeWorkerSlot = (slot: WorkerSlot): void => {
  if (slot.idleTimer) {
    clearTimeout(slot.idleTimer);
    slot.idleTimer = undefined;
  }
  slot.separator.close();
  const idx = workerPool.indexOf(slot);
  if (idx !== -1) workerPool.splice(idx, 1);
};

/** 释放全部辅助推理进程，仅保留主热进程 */
const releaseExtraWorkers = (): void => {
  for (let i = workerPool.length - 1; i >= 1; i--) {
    const slot = workerPool[i];
    if (slot && !slot.inFlight) closeWorkerSlot(slot);
  }
};

/** 释放全部推理子进程的模型权重与工作集 */
const releaseModel = (): void => {
  clearTimeout(releaseTimer);
  releaseTimer = undefined;
  while (workerPool.length > 0) {
    const slot = workerPool.pop()!;
    if (slot.idleTimer) clearTimeout(slot.idleTimer);
    slot.separator.close();
  }
  while (slotWaiters.length > 0) wakeSlotWaiter();
};

/** 排程推理进程空闲回收，切歌与跳播期间维持主热进程零冷启开销 */
const scheduleModelRelease = (): void => {
  clearTimeout(releaseTimer);
  releaseTimer = setTimeout(releaseModel, WORKER_IDLE_MS);
};

/** 调整所有在池进程优先级 */
const setPoolLowPriority = (low: boolean): void => {
  for (const slot of workerPool) {
    slot.separator.setLowPriority(low);
  }
};

/**
 * 快速抽样检测窗口是否为数字静音，纯静音前奏/尾奏直接返回零向量免去模型推理
 * @param pcm - 交错双声道输入采样
 * @returns 峰值低于静音阈值时返回 true
 */
const isSilentWindow = (pcm: Float32Array): boolean => {
  for (let i = 0; i < pcm.length; i += 4) {
    if (Math.abs(pcm[i]!) >= SILENCE_PEAK_THRESHOLD) return false;
  }
  return true;
};

/**
 * 申请一个空闲推理槽位；若多核 CPU 允许扩展且池未满则按需懒创建新进程
 * @param maxConcurrency - 当前任务允许的最大并发进程数
 * @param canStart - 等待期间校验任务是否仍然有效
 * @param signal - 可选取消信号
 * @returns 分配到的独占槽位，任务失效时返回 undefined
 */
const acquireWorkerSlot = async (
  maxConcurrency: number,
  canStart: () => boolean,
  signal?: AbortSignal,
): Promise<{ slot: WorkerSlot; isColdStart: boolean } | undefined> => {
  while (true) {
    if (!canStart() || signal?.aborted) return undefined;
    // 清理异常退出的僵尸槽位
    for (let i = workerPool.length - 1; i >= 0; i--) {
      if (workerPool[i]!.separator.isClosed()) closeWorkerSlot(workerPool[i]!);
    }
    const effectiveLimit = Math.min(
      maxConcurrency,
      detectedBackend === "gpu" ? 1 : topology.maxWorkers,
    );
    for (let i = 0; i < Math.min(workerPool.length, effectiveLimit); i++) {
      const candidate = workerPool[i]!;
      if (!candidate.inFlight) {
        if (candidate.idleTimer) {
          clearTimeout(candidate.idleTimer);
          candidate.idleTimer = undefined;
        }
        return { slot: candidate, isColdStart: false };
      }
    }
    if (workerPool.length < effectiveLimit) {
      const slot: WorkerSlot = {
        separator: createVocalSeparator(vocalModelDir, {
          intraThreads: topology.threadsPerWorker,
          allowSpinning: topology.allowSpinning,
          onBackendDetected: (backend) => {
            detectedBackend = backend;
            if (backend === "gpu") releaseExtraWorkers();
          },
        }),
      };
      workerPool.push(slot);
      return { slot, isColdStart: true };
    }
    await new Promise<void>((resolve) => {
      const onAbort = () => {
        const idx = slotWaiters.indexOf(wake);
        if (idx !== -1) slotWaiters.splice(idx, 1);
        resolve();
      };
      const wake = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      slotWaiters.push(wake);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
};

/**
 * 在自适应多进程池中推理单个音频窗口；纯静音窗口零开销跳过，多核 CPU 并发执行互不阻塞
 * @param pcm - 包含模型上下文的双声道输入
 * @param canStart - 排队后窗口是否仍需推理
 * @param signal - 预载槽位的取消信号
 * @param lowPriority - 是否为低优先级任务（后台预计算或前瞻充裕时的平滑冷却任务）
 * @param maxConcurrency - 允许使用的最大并发进程数（后台预计算固定为 1）
 * @returns 与输入对齐的人声预测，跳过过期窗口时为空
 */
const predict = async (
  pcm: Float32Array,
  canStart: () => boolean,
  signal?: AbortSignal,
  lowPriority = false,
  maxConcurrency = 1,
): Promise<Float32Array | undefined> => {
  if (!canStart()) return;
  if (isSilentWindow(pcm)) return new Float32Array(pcm.length);
  const acquired = await acquireWorkerSlot(maxConcurrency, canStart, signal);
  if (!acquired) return;
  const { slot, isColdStart } = acquired;
  if (!canStart() || signal?.aborted) {
    wakeSlotWaiter();
    return;
  }
  clearTimeout(releaseTimer);
  releaseTimer = undefined;
  const begin = performance.now();
  slot.separator.setLowPriority(lowPriority);
  const request = slot.separator.separate(pcm);
  slot.inFlight = request;
  // 预载取消时只放弃等待结果，不强杀热推理进程以免拖慢下一首切歌响应
  try {
    const samples = await request;
    if (slot.inFlight !== request) return;
    if (signal?.aborted) return;
    const elapsed = performance.now() - begin;
    // 将动态短步长窗口的实际耗时折算回标准 256 步满片耗时，确保跳片与余量估算准确
    const winFrames = pcm.length / 2;
    const rawSteps = Math.ceil((winFrames + 8192) / 1024) + 1;
    const usedSteps = Math.min(256, Math.max(64, Math.ceil(rawSteps / 32) * 32));
    const normalizedElapsed = elapsed * (256 / usedSteps);
    // 冷启动包含进程拉起与会话初始化，不将其峰值直接灌入耗时估算，避免后续过度跳片
    if (isColdStart) {
      inferenceMs = Math.min(2200, Math.max(250, Math.round(normalizedElapsed * 0.7)));
    } else {
      inferenceMs = Math.min(
        4000,
        Math.max(120, Math.round(inferenceMs * 0.4 + normalizedElapsed * 0.6)),
      );
    }
    return samples;
  } catch (error) {
    if (slot.inFlight === request) closeWorkerSlot(slot);
    throw error;
  } finally {
    if (slot.inFlight === request) {
      slot.inFlight = undefined;
      const slotIdx = workerPool.indexOf(slot);
      if (slotIdx >= 1) {
        // 辅助进程空闲 30 秒自动释放，严守常驻内存边界
        slot.idleTimer = setTimeout(() => {
          if (!slot.inFlight) closeWorkerSlot(slot);
        }, EXTRA_WORKER_IDLE_MS);
      }
      if (!hasAnyInFlight()) scheduleModelRelease();
      wakeSlotWaiter();
    }
  }
};

/**
 * 取出窗口中未混合的原始人声与尾部切片，供缓存持久化与零损耗复现
 * @param window - 模型输入窗口
 * @param prediction - 模型输出预测
 * @returns 原始人声和尾部切片
 */
const extractRawVocalParts = (
  window: VocalWindow,
  prediction: Float32Array,
): { rawVocals: Float32Array; tail: Float32Array } => {
  const { frames, pcm, offset } = window;
  if (prediction.length !== pcm.length) throw new Error("分轨输出未对齐");
  const start = offset * 2;
  const end = start + frames * 2;
  const blendSamples = BLEND * 2;
  return {
    rawVocals: prediction.slice(start, end),
    tail: prediction.slice(end, Math.min(prediction.length, end + blendSamples)),
  };
};

/**
 * 在交接前用热推理池或配对缓存分离下一曲开头
 * @param slot - 就绪的本地音源、预载槽位和 CUE 范围
 * @param signal - 预载槽位取消信号
 */
export const prepareVocalIntro = async (
  slot: {
    player: AudioPlayer;
    id: string;
    source: string;
    startMs: number;
    endMs?: number;
    vocals?: VocalIntro;
  },
  signal: AbortSignal,
): Promise<void> => {
  const { player, id, source, startMs, endMs } = slot;
  /** 预载槽位和当前调节都仍然有效 */
  const current = () => target !== 0 && !signal.aborted;
  if (!current()) return;
  const start = Math.floor((startMs * SAMPLE_RATE) / 1000 / SEGMENT_FRAMES) * SEGMENT_FRAMES;
  const end = endMs == null ? Infinity : Math.ceil((endMs * SAMPLE_RATE) / 1000);
  const reader = new (getEngine().VocalAnalysisReader)(source, readStart(start));
  const cache = await openVocalCacheSession(source, 0, isCachedSongFile(source));
  /** 立即停止解码或文件读取 */
  const cancel = () => reader.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    let count = 0;
    for await (const window of vocalWindows((size) => reader.read(size), start, end)) {
      // 当前曲不足一个分片时先让位给当前曲，避免预载抢占推理导致原声短暂漏出
      while (
        current() &&
        run &&
        run.inFlightCount > 0 &&
        run.publishedUntil - run.frame < SEGMENT_FRAMES
      ) {
        await yieldSlice(40, signal);
      }
      if (!current()) break;
      const cached = cache.get(window.start, window.frames);
      let vocals: Float32Array;
      let reference: Float32Array;
      let tail: Float32Array;
      let fromCache = false;
      if (cached) {
        fromCache = true;
        const winStart = window.offset * 2;
        reference = window.pcm.subarray(winStart, winStart + window.frames * 2);
        vocals = applyVocalTailBlend(cached.rawVocals, slot.vocals?.tail);
        tail = cached.tail;
      } else {
        const prediction = await predict(
          window.pcm,
          current,
          signal,
          false,
          activePoolLimit("active"),
        );
        if (!prediction || !current()) break;
        const parts = extractRawVocalParts(window, prediction);
        cache.set(window.start, window.frames, parts.rawVocals, parts.tail);
        const segment = joinVocals(window, prediction, slot.vocals?.tail);
        vocals = segment.vocals;
        reference = segment.reference;
        tail = segment.tail;
      }
      if (!player.pushVocalSegment(id, window.start, vocals, reference, reader.fileOrigin)) break;
      slot.vocals = { start, next: window.start + window.frames, tail };
      if (++count >= INTRO_SEGMENTS) break;
      if (!fromCache) await yieldSlice(INTRO_YIELD_MS, signal);
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    if (!signal.aborted) cancel();
  }
};

/**
 * 停止当前读头；默认保留主热推理进程供切歌与跳播即时复用，仅在出错、卸载或退出时释放全部进程
 * @param result - 停止后的分离状态
 * @param generation - 发生错误的原生播放代次
 * @param forceRelease - 是否立即终止全部推理子进程
 */
const stopRun = (result: "idle" | "error", generation?: number, forceRelease = false): void => {
  clearTimeout(paceTimer);
  paceTimer = undefined;
  run?.reader?.cancel();
  run = undefined;
  failedGeneration = generation;
  if (forceRelease) {
    releaseModel();
  } else if (workerPool.length > 0 && !hasAnyInFlight()) {
    scheduleModelRelease();
  }
  announce(result);
};

/**
 * 在换歌、跳播和复位前取消当前读头，丢弃旧会话的推进状态
 * @param disable - 退出或关闭总开关时同时关闭当前调节偏向
 * @param forceRelease - 是否立即回收推理子进程（如出错、移除模型或应用退出）
 */
export const resetVocalPlayback = (disable = false, forceRelease = false): void => {
  if (disable) target = 0;
  stopRun("idle", undefined, forceRelease || disable);
};

/**
 * 切换后台预计算开关；关闭且当前未开启人声偏向时立即停止后台任务
 * @param enabled - 是否允许未开启人声分离时也在后台预先计算
 * @param player - 可选的当前播放器，开启时立即对正在播放的曲目启动预计算
 * @param endMs - 当前 CUE 子曲目的绝对终点
 */
export const setVocalPrecompute = (
  enabled: boolean,
  player?: AudioPlayer,
  endMs?: number,
): void => {
  if (precomputeEnabled === enabled) return;
  precomputeEnabled = enabled;
  if (!enabled) {
    if (target === 0 && run?.mode === "precompute") {
      stopRun("idle");
    }
    return;
  }
  if (target === 0 && player && !run) {
    failedGeneration = undefined;
    updateVocalPlayback(player, undefined, endMs);
  }
};

/**
 * 应用滑块目标并启动或取消后台准备；开启瞬间优先复用预计算/缓存结果并在多进程池上全速响应
 * @param player - 当前原生播放器
 * @param value - 从负一到一的人声偏向
 * @param endMs - 中途开启时当前 CUE 子曲目的绝对终点
 */
export const setVocalTarget = (player: AudioPlayer, value: number, endMs?: number): void => {
  player.setVocalBalance(value);
  target = value;
  if (value === 0 || status === "error") {
    stopRun("idle", undefined, status === "error");
    if (value === 0 && precomputeEnabled) {
      failedGeneration = undefined;
      updateVocalPlayback(player, undefined, endMs);
    }
    return;
  }
  // 从后台预计算切换为前台激活：立刻恢复正常优先级并从当前播放位置读取缓存或并发推理
  setPoolLowPriority(false);
  if (run?.mode === "precompute") {
    stopRun("idle");
  }
  if (!run) {
    failedGeneration = undefined;
    updateVocalPlayback(player, undefined, endMs);
  }
};

/**
 * 按分片起始帧严格顺序将已就绪人声段混合尾部并投递至播放器，确保并发推理乱序完成时仍无任何段间接缝
 * @param player - 当前播放器
 * @param active - 当前运行上下文
 * @returns 本次是否提交了至少一段缓存命中结果
 */
const flushReadyChunks = (player: AudioPlayer, active: Run): boolean => {
  let anyFromCache = false;
  while (active.commitOrder.length > 0) {
    const headStart = active.commitOrder[0]!;
    const ready = active.readyChunks.get(headStart);
    if (!ready) break;
    active.commitOrder.shift();
    active.readyChunks.delete(headStart);
    anyFromCache = anyFromCache || ready.fromCache;
    const { window, rawVocals, tail } = ready;
    const chunkEnd = window.start + window.frames;
    if (active.mode === "precompute") {
      active.tail = tail;
      active.publishedUntil = chunkEnd;
      continue;
    }
    if (!active.reader) break;
    const winStart = window.offset * 2;
    const vocals = applyVocalTailBlend(rawVocals, active.tail);
    const reference = window.pcm.subarray(winStart, winStart + window.frames * 2);
    active.tail = tail;
    if (
      player.pushVocalSegment(
        active.generation,
        window.start,
        vocals,
        reference,
        active.reader.fileOrigin,
      )
    ) {
      if (active.publishedUntil !== window.start) active.start = window.start;
      active.publishedUntil = chunkEnd;
    }
  }
  return anyFromCache;
};

/**
 * 移除已跳过或过期的待提交分片，避免阻塞后续分片的顺序投递
 * @param active - 当前运行上下文
 * @param startFrame - 被跳过分片的起始帧
 */
const dropPendingCommit = (active: Run, startFrame: number): void => {
  const idx = active.commitOrder.indexOf(startFrame);
  if (idx !== -1) active.commitOrder.splice(idx, 1);
  active.readyChunks.delete(startFrame);
  if (idx === 0) active.tail = undefined;
};

/**
 * 确保当前运行上下文已打开缓存与解码读头；前台首次未命中缓存时启用 56->152 Ki 两级极速启播并智能前移起点
 * @param player - 当前播放器
 * @param active - 当前运行上下文
 * @returns 已就绪的缓存会话，任务失效时返回 undefined
 */
const ensureReaderAndCache = async (
  player: AudioPlayer,
  active: Run,
): Promise<VocalCacheSession | undefined> => {
  const cache = await active.cachePromise;
  if (run !== active) return undefined;
  if (active.windows) return cache;

  let splitFirstSegment = false;
  if (active.mode === "precompute") {
    // 后台预计算启动前先跳过所有已缓存分片；若整曲已缓存则零解码直接结束
    const missingStart = cache.firstMissingStart(active.next, active.endFrame);
    if (missingStart == null) {
      active.done = true;
      return undefined;
    }
    active.next = missingStart;
  } else if (active.publishedUntil < 0) {
    // 前台首次启动先查对齐缓存：命中零延迟；未命中时启用 56->152 Ki 两级动态步长启播（首片 T=96 约 430ms），
    // 多核电脑同时在第二工作进程并行起算第二片 152 Ki，兼顾极速首帧出声与 208 Ki 缓存对齐
    const alignedStart = active.next;
    const hit = cache.get(alignedStart, SEGMENT_FRAMES);
    if (!hit) {
      splitFirstSegment = true;
      if (active.playing) {
        const speed = Math.max(0.25, player.getSpeed());
        const firstChunkMs = inferenceMs * (96 / 256);
        const firstCostFrames = Math.round((firstChunkMs * SAMPLE_RATE * speed) / 1000);
        const nextAligned = alignedStart + SEGMENT_FRAMES;
        const behindFrames = active.frame - alignedStart;
        const leadStart = Math.min(
          active.endFrame,
          Math.max(alignedStart, active.frame + Math.round(firstCostFrames * 0.65)),
        );
        if (behindFrames > 20 * 1024 || alignedStart + 56 * 1024 - active.frame < firstCostFrames) {
          const snapped =
            nextAligned >= leadStart && nextAligned - leadStart <= Math.round(0.35 * SAMPLE_RATE)
              ? nextAligned
              : leadStart;
          if (snapped < active.endFrame) {
            active.start = snapped;
            active.next = snapped;
            active.tail = undefined;
          }
        }
      }
    }
  }
  const reader = new (getEngine().VocalAnalysisReader)(active.source, readStart(active.next));
  active.reader = reader;
  active.windows = vocalWindows(
    (size) => reader.read(size),
    active.next,
    active.endFrame,
    splitFirstSegment,
  );
  return cache;
};

/**
 * 异步推进并发解码与推理流水线：按主机物理核心并发填满工作进程池，顺序投递并持久化缓存
 * @param player - 当前播放器
 * @param active - 拥有当前任务的运行上下文
 */
const pumpPipeline = async (player: AudioPlayer, active: Run): Promise<void> => {
  if (active.pumping || active.done) return;
  active.pumping = true;
  let phase = "读取";
  try {
    const cache = await ensureReaderAndCache(player, active);
    if (!cache || run !== active || active.done || !active.windows || !active.reader) return;

    const maxConcurrency = activePoolLimit(active.mode);
    const lookaheadEnd = active.frame + SEGMENT_FRAMES * ACTIVE_LOOKAHEAD_SEGMENTS;

    while (
      run === active &&
      !active.done &&
      active.inFlightCount < maxConcurrency &&
      (active.mode === "precompute" || active.next <= lookaheadEnd)
    ) {
      // 前台已积累充裕缓冲时停止多片并发连发，退回单步平滑节流以兼顾能效与帧率
      if (active.mode === "active" && active.inFlightCount > 0) {
        const speed = Math.max(0.25, player.getSpeed());
        const bufferMs = ((active.publishedUntil - active.frame) / SAMPLE_RATE / speed) * 1000;
        if (bufferMs >= Math.max(ACTIVE_COOLDOWN_BUFFER_MS, inferenceMs * 2.4)) break;
      }

      const nextPromise = active.prefetched ?? active.windows.next();
      active.prefetched = undefined;
      const result = await nextPromise;
      if (run !== active) return;
      if (result.done) {
        active.done = true;
        active.reader.cancel();
        break;
      }
      const window = result.value;
      const windowEnd = window.start + window.frames;
      active.next = windowEnd;
      // 并行预解码下一窗口，消除文件解码与 ONNX 推理串行等待
      active.prefetched = active.windows.next();

      if (active.mode === "active" && windowEnd <= active.frame) {
        active.tail = undefined;
        continue;
      }

      const cached = cache.get(window.start, window.frames);
      if (cached) {
        active.commitOrder.push(window.start);
        active.readyChunks.set(window.start, {
          window,
          rawVocals: cached.rawVocals,
          tail: cached.tail,
          fromCache: true,
        });
        flushReadyChunks(player, active);
        continue;
      }

      // 未命中缓存：挂入并发推理池（多核机器可同时拉起 2~4 片），完成后按 commitOrder 严格顺序提交
      active.commitOrder.push(window.start);
      active.inFlightCount += 1;
      phase = "推理";
      const isPrecompute = active.mode === "precompute";
      const speed = Math.max(0.25, player.getSpeed());
      const bufferMs = ((active.publishedUntil - active.frame) / SAMPLE_RATE / speed) * 1000;
      const lowPriorityThresholdMs = Math.max(ACTIVE_LOW_PRIORITY_BUFFER_MS, inferenceMs * 2.6);
      const useLowPriority =
        isPrecompute ||
        (active.publishedUntil > active.frame && bufferMs >= lowPriorityThresholdMs);

      void (async () => {
        let fromCache = false;
        try {
          const prediction = await predict(
            window.pcm,
            () => {
              if (run !== active) return false;
              if (isPrecompute) return precomputeEnabled && target === 0;
              if (windowEnd <= active.frame) return false;
              if (!active.playing || active.frame <= window.start) return true;
              const hasNext = window.pcm.length > (window.offset + window.frames) * 2;
              const winSteps = Math.min(
                256,
                Math.max(
                  64,
                  Math.ceil((Math.ceil((window.pcm.length / 2 + 8192) / 1024) + 1) / 32) * 32,
                ),
              );
              const cost = (inferenceMs * (winSteps / 256) * SAMPLE_RATE * speed) / 1000;
              const threshold =
                active.publishedUntil <= active.frame
                  ? Math.min(window.frames * 0.85, 1.1 * cost)
                  : Math.min(window.frames, 1.8 * cost);
              return !hasNext || windowEnd - active.frame >= threshold;
            },
            undefined,
            useLowPriority,
            maxConcurrency,
          );
          if (!prediction) {
            if (run === active) {
              dropPendingCommit(active, window.start);
              if (active.publishedUntil < windowEnd && active.start <= window.start) {
                active.start = windowEnd;
              }
            }
            return;
          }
          // 即使在推理途中发生模式切换或跳播，已完成的分片依然写入缓存供新读头瞬间命中
          const parts = extractRawVocalParts(window, prediction);
          cache.set(window.start, window.frames, parts.rawVocals, parts.tail);
          if (run !== active) return;
          active.readyChunks.set(window.start, {
            window,
            rawVocals: parts.rawVocals,
            tail: parts.tail,
            fromCache: false,
          });
          fromCache = flushReadyChunks(player, active);
        } catch {
          if (run !== active) return;
          if (active.mode === "precompute") {
            playerLog.warn("后台人声预计算中止", { phase: "推理", generation: active.generation });
            stopRun("idle", active.generation, true);
            return;
          }
          playerLog.warn("人声分离失败", { phase: "推理", generation: active.generation });
          stopRun("error", active.generation, true);
        } finally {
          active.inFlightCount = Math.max(0, active.inFlightCount - 1);
          if (run === active) {
            updateVocalPlayback(player, undefined, cueEnd, undefined, fromCache);
          }
        }
      })();
    }
  } catch {
    if (run !== active) return;
    if (active.mode === "precompute") {
      playerLog.warn("后台人声预计算中止", { phase, generation: active.generation });
      stopRun("idle", active.generation, true);
      return;
    }
    playerLog.warn("人声分离失败", { phase, generation: active.generation });
    stopRun("error", active.generation, true);
  } finally {
    active.pumping = false;
    if (run === active && !active.done && active.inFlightCount < activePoolLimit(active.mode)) {
      const speed = Math.max(0.25, player.getSpeed());
      const bufferMs = ((active.publishedUntil - active.frame) / SAMPLE_RATE / speed) * 1000;
      if (
        active.mode === "active" &&
        active.next <= active.frame + SEGMENT_FRAMES * ACTIVE_LOOKAHEAD_SEGMENTS &&
        bufferMs < Math.max(ACTIVE_COOLDOWN_BUFFER_MS, inferenceMs * 2.4)
      ) {
        void pumpPipeline(player, active);
      }
    }
  }
};

/**
 * 随真实播放事件补齐有限前瞻或在预计算模式下后台缓存整曲；未开启任何功能时零开销跳过
 * @param player - 产生事件的播放器
 * @param state - 当前播放状态
 * @param endMs - CUE 子曲目的绝对终点，单位为毫秒
 * @param intro - 原生播放器确认沿用的预载分片
 * @param lastFromCache - 上一片是否来自缓存命中（命中时零延迟连续推进）
 */
export const updateVocalPlayback = (
  player: AudioPlayer,
  state?: PlayerState,
  endMs?: number,
  intro?: VocalIntro,
  lastFromCache = false,
): void => {
  const mode: RunMode | null = target !== 0 ? "active" : precomputeEnabled ? "precompute" : null;
  if (!mode) return;
  cueEnd = endMs;
  let generation = run?.generation;
  try {
    state ??= player.getStatus().state as PlayerState;
    const position =
      state === "playing" || state === "paused" ? player.getVocalBalancePosition() : null;
    if (!position) {
      stopRun("idle");
      return;
    }
    // 后台预计算仅在播放态推进，暂停时停止新增计算避免静置耗电
    if (mode === "precompute" && state !== "playing") {
      clearTimeout(paceTimer);
      paceTimer = undefined;
      if (run) run.playing = false;
      return;
    }
    generation = position.generation;
    if (failedGeneration === generation) return;
    const frame = Math.round(position.position * SAMPLE_RATE);
    const sameGeneration = run?.generation === generation && run?.mode === mode;
    const pausedBeforeStart =
      run && run.inFlightCount === 0 && !run.pumping && state === "paused" && frame < run.start;
    if (!run || !sameGeneration || pausedBeforeStart || intro) {
      if (sameGeneration || (intro && !hasAnyInFlight())) run?.reader?.cancel();
      else {
        if (run || failedGeneration != null) stopRun("idle");
        if (mode === "active") player.setVocalBalance(target);
      }
      const start = Math.floor(Math.max(0, frame) / SEGMENT_FRAMES) * SEGMENT_FRAMES;
      const next = Math.max(start, intro?.next ?? 0);
      const end = endMs == null ? Infinity : Math.ceil((endMs * SAMPLE_RATE) / 1000);
      // 延迟到校验缓存后再创建解码读头：命中缓存零延迟，未命中时可就地前移首片起点提速响应
      run = {
        mode,
        generation,
        source: position.source,
        endFrame: end,
        reader: undefined,
        windows: undefined,
        cachePromise: openVocalCacheSession(
          position.source,
          trackLoadEpoch,
          isCachedSongFile(position.source),
        ),
        start: intro?.start ?? start,
        next,
        tail: intro?.next === next ? intro.tail : undefined,
        frame,
        playing: state === "playing",
        inFlightCount: 0,
        commitOrder: [],
        readyChunks: new Map(),
        pumping: false,
        done: intro?.tail.length === 0,
        publishedUntil: intro?.next ?? -1,
      };
    } else {
      run.frame = frame;
      run.playing = state === "playing";
    }

    if (mode === "precompute") {
      announce("idle");
      if (run.inFlightCount === 0 && !run.pumping && !run.done) {
        if (lastFromCache) {
          clearTimeout(paceTimer);
          paceTimer = undefined;
          void pumpPipeline(player, run);
        } else if (!paceTimer) {
          const scheduledRun = run;
          const cooldown = Math.min(
            PRECOMPUTE_COOLDOWN_MAX_MS,
            Math.max(PRECOMPUTE_COOLDOWN_MIN_MS, Math.round(inferenceMs * 1.5)),
          );
          paceTimer = setTimeout(() => {
            paceTimer = undefined;
            if (
              run === scheduledRun &&
              run.inFlightCount === 0 &&
              !run.pumping &&
              !run.done &&
              target === 0 &&
              precomputeEnabled &&
              run.playing
            ) {
              void pumpPipeline(player, run);
            }
          }, cooldown);
        }
      }
      return;
    }

    const covered =
      frame >= run.start &&
      (frame < run.publishedUntil || (run.done && run.publishedUntil === run.next));
    const missed =
      frame >= (run.publishedUntil < 0 ? run.start + SEGMENT_FRAMES : run.publishedUntil);
    announce(covered ? "ready" : missed ? "slow" : "preparing");
    const maxConcurrency = activePoolLimit("active");
    if (
      !run.pumping &&
      !run.done &&
      run.inFlightCount < maxConcurrency &&
      run.next <= frame + SEGMENT_FRAMES * ACTIVE_LOOKAHEAD_SEGMENTS
    ) {
      const speed = Math.max(0.25, player.getSpeed());
      const segmentMs = (SEGMENT_FRAMES / SAMPLE_RATE / speed) * 1000;
      const bufferMs = ((run.publishedUntil - frame) / SAMPLE_RATE / speed) * 1000;
      const cooldownThresholdMs = Math.max(ACTIVE_COOLDOWN_BUFFER_MS, inferenceMs * 2.4);
      // 命中缓存、尚未覆盖当前位置或缓冲低于安全阈值时立即全速并发填满推理池；余量充裕后短暂冷却平摊负载
      if (lastFromCache || !covered || bufferMs < cooldownThresholdMs) {
        clearTimeout(paceTimer);
        paceTimer = undefined;
        void pumpPipeline(player, run);
      } else if (run.inFlightCount === 0 && !paceTimer) {
        const scheduledRun = run;
        const slackMs = Math.max(0, segmentMs - inferenceMs);
        const cooldown = Math.min(
          ACTIVE_COOLDOWN_MAX_MS,
          Math.max(ACTIVE_COOLDOWN_MIN_MS, Math.round(slackMs * 0.45)),
        );
        paceTimer = setTimeout(() => {
          paceTimer = undefined;
          if (
            run === scheduledRun &&
            run.inFlightCount === 0 &&
            !run.pumping &&
            !run.done &&
            target !== 0
          ) {
            void pumpPipeline(player, run);
          }
        }, cooldown);
      }
    }
  } catch {
    if (mode === "precompute") {
      playerLog.warn("后台人声预计算初始化失败", { generation });
      stopRun("idle", generation);
      return;
    }
    playerLog.warn("人声预读初始化失败", { generation });
    stopRun("error", generation, true);
  }
};
