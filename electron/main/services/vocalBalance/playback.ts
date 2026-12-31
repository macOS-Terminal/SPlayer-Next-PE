import type { AudioPlayer, VocalAnalysisReader } from "@splayer/audio-engine";
import type { PlayerState } from "@shared/types/player";
import type { VocalBalanceState } from "@shared/types/vocalBalance";
import { getEngine } from "@main/services/engine";
import * as songCache from "@main/services/songCache";
import { playerLog } from "@main/utils/logger";
import { vocalModelDir } from "@main/utils/paths";
import { applyVocalTailBlend, openVocalCacheSession, type VocalCacheSession } from "./cache";
import { createVocalSeparator, type VocalSeparator } from "./model";
import { BLEND, joinVocals, readStart, SAMPLE_RATE, SEGMENT_FRAMES, vocalWindows } from "./windows";

type Status = VocalBalanceState["status"];
type RunMode = "active" | "precompute";

/** 预载槽位已接收的帧范围及接续时需要的交叉淡化尾部 */
export interface VocalIntro {
  start: number;
  next: number;
  tail: Float32Array;
}

type VocalWindow = ReturnType<typeof vocalWindows> extends AsyncGenerator<infer T> ? T : never;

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
  pending?: Promise<void>;
  done: boolean;
  publishedUntil: number;
}

/** 前台缓冲充裕时的最小冷却间隔（ms） */
const ACTIVE_COOLDOWN_MIN_MS = 60;
/** 前台缓冲充裕时的冷却上限（ms），仅在建立超充裕前瞻后轻度平摊峰值 */
const ACTIVE_COOLDOWN_MAX_MS = 180;
/** 触发前台冷却休眠的最低缓冲余量（ms，约 4 完整分片 ≈ 19s），低于该阈值全速连续推理严防掉队 */
const ACTIVE_COOLDOWN_BUFFER_MS = 19000;
/** 触发前台降低子进程优先级的最低缓冲余量（ms，约 4.6 完整分片 ≈ 22s） */
const ACTIVE_LOW_PRIORITY_BUFFER_MS = 22000;
/** 后台预计算最小间隔（ms），把后台占空比压低至 ~30% 以内做到无感运行 */
const PRECOMPUTE_COOLDOWN_MIN_MS = 320;
/** 后台预计算间隔上限（ms） */
const PRECOMPUTE_COOLDOWN_MAX_MS = 1500;
/** 下一首预载片段间的柔和节流间隔（ms） */
const INTRO_YIELD_MS = 100;
/** 下一首预载片数（约 9.66 秒），足够平滑切歌 */
const INTRO_SEGMENTS = 2;
/** 空闲后保留热推理进程的时间（ms），3 分钟内切歌/跳播/开关零冷启开销 */
const WORKER_IDLE_MS = 180_000;
/** 活跃分离前瞻覆盖片数（6 片 ≈ 28.98 秒，彻底抵御瞬时系统负载波动） */
const ACTIVE_LOOKAHEAD_SEGMENTS = 6;
/** 数字近静音检测阈值（-80 dBFS，纯静音片段跳过模型推理） */
const SILENCE_PEAK_THRESHOLD = 1e-4;

let target = 0;
let precomputeEnabled = false;
let trackLoadEpoch = 0;
let run: Run | undefined;
let separator: VocalSeparator | undefined;
let inFlight: Promise<Float32Array> | undefined;
// 首次使用按半秒估算，后续按实际模型耗时自适应
let inferenceMs = 500;
let releaseTimer: ReturnType<typeof setTimeout> | undefined;
let paceTimer: ReturnType<typeof setTimeout> | undefined;
let status: Status = "idle";
let notify: ((value: Status) => void) | undefined;
let cueEnd: number | undefined;
let failedGeneration: number | undefined;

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

/** 释放分离子进程的模型权重与推理工作集 */
const releaseModel = (): void => {
  clearTimeout(releaseTimer);
  releaseTimer = undefined;
  separator?.close();
  separator = undefined;
  inFlight = undefined;
};

/** 排程推理进程空闲回收，切歌与跳播期间维持热会话零冷启开销 */
const scheduleModelRelease = (): void => {
  clearTimeout(releaseTimer);
  releaseTimer = setTimeout(releaseModel, WORKER_IDLE_MS);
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
 * 串行复用同一个热推理进程，按前后台场景动态切换进程优先级；纯静音窗口零开销跳过
 * @param pcm - 包含模型上下文的双声道输入
 * @param canStart - 排队后窗口是否仍需推理
 * @param signal - 预载槽位的取消信号
 * @param lowPriority - 是否为低优先级任务（后台预计算或前瞻充裕时的平滑冷却任务）
 * @returns 与输入对齐的人声预测，跳过过期窗口时为空
 */
const predict = async (
  pcm: Float32Array,
  canStart: () => boolean,
  signal?: AbortSignal,
  lowPriority = false,
): Promise<Float32Array | undefined> => {
  if (!canStart()) return;
  if (isSilentWindow(pcm)) return new Float32Array(pcm.length);
  while (inFlight) await inFlight.catch(() => {});
  if (!canStart()) return;
  clearTimeout(releaseTimer);
  releaseTimer = undefined;
  const isColdStart = !separator;
  const begin = performance.now();
  separator ??= createVocalSeparator(vocalModelDir);
  separator.setLowPriority(lowPriority);
  const request = separator.separate(pcm);
  inFlight = request;
  // 预载取消时只放弃等待结果，不强杀热推理进程以免拖慢下一首切歌响应
  try {
    const samples = await request;
    if (inFlight !== request) return;
    if (signal?.aborted) return;
    const elapsed = performance.now() - begin;
    // 将动态短步长窗口的实际耗时折算回标准 256 步满片耗时，确保跳片与余量估算准确
    const winFrames = pcm.length / 2;
    const rawSteps = Math.ceil((winFrames + 8192) / 1024) + 1;
    const usedSteps = Math.min(256, Math.max(64, Math.ceil(rawSteps / 32) * 32));
    const normalizedElapsed = elapsed * (256 / usedSteps);
    // 冷启动包含进程拉起与会话初始化，不将其峰值直接灌入耗时估算，避免后续过度跳片
    if (isColdStart) {
      inferenceMs = Math.min(2200, Math.max(300, Math.round(normalizedElapsed * 0.7)));
    } else {
      inferenceMs = Math.min(
        4000,
        Math.max(150, Math.round(inferenceMs * 0.4 + normalizedElapsed * 0.6)),
      );
    }
    return samples;
  } catch (error) {
    if (inFlight === request) releaseModel();
    throw error;
  } finally {
    if (inFlight === request) {
      inFlight = undefined;
      scheduleModelRelease();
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
 * 在交接前用同一个模型或配对缓存分离下一曲开头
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
      // 当前曲不足一个分片时先补齐，避免预载抢占推理导致原声短暂漏出
      while (current() && run?.pending && run.publishedUntil - run.frame < SEGMENT_FRAMES)
        await run.pending;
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
        const prediction = await predict(window.pcm, current, signal, false);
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
 * 停止当前读头；默认保留热推理进程供切歌与跳播即时复用，仅在出错、卸载或退出时释放进程
 * @param result - 停止后的分离状态
 * @param generation - 发生错误的原生播放代次
 * @param forceRelease - 是否立即终止推理子进程
 */
const stopRun = (result: "idle" | "error", generation?: number, forceRelease = false): void => {
  clearTimeout(paceTimer);
  paceTimer = undefined;
  run?.reader?.cancel();
  run = undefined;
  failedGeneration = generation;
  if (forceRelease) {
    releaseModel();
  } else if (separator && !inFlight) {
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
 * 应用滑块目标并启动或取消后台准备；开启瞬间优先复用预计算/缓存结果并在热进程上全速响应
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
  // 从后台预计算切换为前台激活：立刻恢复正常优先级并从当前播放位置读取缓存或推理
  separator?.setLowPriority(false);
  if (run?.mode === "precompute") {
    stopRun("idle");
  }
  if (!run) {
    failedGeneration = undefined;
    updateVocalPlayback(player, undefined, endMs);
  }
};

/**
 * 按实际播放进度或预计算顺序处理一个有效区：优先命中内存/磁盘缓存（<1ms），未命中时流水线解码+推理并写回缓存
 * @param player - 当前播放器
 * @param active - 拥有当前预读任务的播放代次
 */
const prepare = async (player: AudioPlayer, active: Run): Promise<void> => {
  let phase = "读取";
  let fromCache = false;
  try {
    const cache = await active.cachePromise;
    if (run !== active) return;
    if (!active.windows) {
      let splitFirstSegment = false;
      if (active.mode === "precompute") {
        // 后台预计算启动前先跳过所有已缓存分片；若整曲已缓存则零解码直接结束
        const missingStart = cache.firstMissingStart(active.next, active.endFrame);
        if (missingStart == null) {
          active.done = true;
          return;
        }
        active.next = missingStart;
      } else if (active.publishedUntil < 0) {
        // 前台首次启动先查对齐缓存：命中则零延迟生效；未命中时启用 80->128 Ki 两级动态短步长启播，
        // 并在播放中跳过听者身后的无效音频（首片 T=128 仅 ~0.89s），兼顾极速出声、重负载 >500ms 缓冲余量与 208 Ki 缓存对齐
        const alignedStart = active.next;
        const hit = cache.get(alignedStart, SEGMENT_FRAMES);
        if (!hit) {
          splitFirstSegment = true;
          if (active.playing) {
            const speed = Math.max(0.25, player.getSpeed());
            const firstChunkMs = inferenceMs * (128 / 256);
            const firstCostFrames = Math.round((firstChunkMs * SAMPLE_RATE * speed) / 1000);
            const nextAligned = alignedStart + SEGMENT_FRAMES;
            const behindFrames = active.frame - alignedStart;
            const leadStart = Math.min(
              active.endFrame,
              Math.max(alignedStart, active.frame + Math.round(firstCostFrames * 0.75)),
            );
            // 若当前播放点已明显越过对齐起点，或按首片耗时需前移以保证落地即生效，则前移起点
            if (
              behindFrames > 24 * 1024 ||
              alignedStart + 80 * 1024 - active.frame < firstCostFrames
            ) {
              const snapped =
                nextAligned >= leadStart &&
                nextAligned - leadStart <= Math.round(0.45 * SAMPLE_RATE)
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
    }
    if (!active.windows || !active.reader) {
      active.done = true;
      return;
    }
    const nextPromise = active.prefetched ?? active.windows.next();
    active.prefetched = undefined;
    const result = await nextPromise;
    if (run !== active) return;
    if (result.done) {
      active.done = true;
      active.reader.cancel();
      return;
    }
    const window = result.value;
    active.next = window.start + window.frames;
    // 在推理或查缓存的同时并行预解码下一片，消除读取与模型推理串行等待
    active.prefetched = active.windows.next();
    if (active.mode === "active" && active.next <= active.frame) {
      active.tail = undefined;
      return;
    }
    const cached = cache.get(window.start, window.frames);
    if (cached) {
      fromCache = true;
      if (active.mode === "precompute") {
        active.tail = cached.tail;
        active.publishedUntil = active.next;
        return;
      }
      phase = "投递";
      const winStart = window.offset * 2;
      const vocals = applyVocalTailBlend(cached.rawVocals, active.tail);
      const reference = window.pcm.subarray(winStart, winStart + window.frames * 2);
      active.tail = cached.tail;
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
        active.publishedUntil = active.next;
      }
      return;
    }
    phase = "推理";
    const isPrecompute = active.mode === "precompute";
    // 前台至少拥有 2 片安全余量时才降为低优先级，确保推理速度始终领先播放位置
    const speed = Math.max(0.25, player.getSpeed());
    const bufferMs = ((active.publishedUntil - active.frame) / SAMPLE_RATE / speed) * 1000;
    const lowPriorityThresholdMs = Math.max(ACTIVE_LOW_PRIORITY_BUFFER_MS, inferenceMs * 2.4);
    const useLowPriority =
      isPrecompute || (active.publishedUntil > active.frame && bufferMs >= lowPriorityThresholdMs);
    const prediction = await predict(
      window.pcm,
      () => {
        if (run !== active) return false;
        if (isPrecompute) return precomputeEnabled && target === 0;
        if (active.next <= active.frame) return false;
        if (!active.playing || active.frame <= window.start) return true;
        // 若尚未覆盖当前位置，按本片实际窗口步长折算推理耗时判断是否来得及落地，缩短首次响应等待
        const hasNext = window.pcm.length > (window.offset + window.frames) * 2;
        const winSteps = Math.min(
          256,
          Math.max(64, Math.ceil((Math.ceil((window.pcm.length / 2 + 8192) / 1024) + 1) / 32) * 32),
        );
        const cost = (inferenceMs * (winSteps / 256) * SAMPLE_RATE * speed) / 1000;
        const threshold =
          active.publishedUntil <= active.frame
            ? Math.min(window.frames * 0.85, 1.1 * cost)
            : Math.min(window.frames, 1.8 * cost);
        return !hasNext || active.next - active.frame >= threshold;
      },
      undefined,
      useLowPriority,
    );
    if (!prediction) {
      if (run === active) {
        active.start = active.next;
        active.tail = undefined;
      }
      return;
    }
    // 即使在推理途中发生模式切换或跳播，已完成的分片依然写入缓存供新读头瞬间命中
    const parts = extractRawVocalParts(window, prediction);
    cache.set(window.start, window.frames, parts.rawVocals, parts.tail);
    if (run !== active) return;
    if (isPrecompute) {
      active.tail = parts.tail;
      active.publishedUntil = active.next;
      return;
    }
    phase = "投递";
    const { vocals, reference, tail } = joinVocals(window, prediction, active.tail);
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
      active.publishedUntil = active.next;
    }
  } catch {
    if (run !== active) return;
    if (active.mode === "precompute") {
      // 后台预计算出错仅静默中止当前曲，不向界面报错或干扰正常播放
      playerLog.warn("后台人声预计算中止", { phase, generation: active.generation });
      stopRun("idle", active.generation, true);
      return;
    }
    // 不记录包含签名地址或认证参数的原始异常
    playerLog.warn("人声分离失败", { phase, generation: active.generation });
    stopRun("error", active.generation, true);
  } finally {
    active.pending = undefined;
    if (run === active) {
      updateVocalPlayback(player, undefined, cueEnd, undefined, fromCache);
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
    const pausedBeforeStart = run && !run.pending && state === "paused" && frame < run.start;
    if (!run || !sameGeneration || pausedBeforeStart || intro) {
      if (sameGeneration || (intro && !inFlight)) run?.reader?.cancel();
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
        done: intro?.tail.length === 0,
        publishedUntil: intro?.next ?? -1,
      };
    } else {
      run.frame = frame;
      run.playing = state === "playing";
    }

    if (mode === "precompute") {
      announce("idle");
      if (!run.pending && !run.done) {
        if (lastFromCache) {
          clearTimeout(paceTimer);
          paceTimer = undefined;
          run.pending = prepare(player, run);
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
              !run.pending &&
              !run.done &&
              target === 0 &&
              precomputeEnabled &&
              run.playing
            ) {
              run.pending = prepare(player, run);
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
    if (
      !run.pending &&
      !run.done &&
      run.next <= frame + SEGMENT_FRAMES * ACTIVE_LOOKAHEAD_SEGMENTS
    ) {
      const speed = Math.max(0.25, player.getSpeed());
      const segmentMs = (SEGMENT_FRAMES / SAMPLE_RATE / speed) * 1000;
      const bufferMs = ((run.publishedUntil - frame) / SAMPLE_RATE / speed) * 1000;
      const cooldownThresholdMs = Math.max(ACTIVE_COOLDOWN_BUFFER_MS, inferenceMs * 2.2);
      // 命中缓存、尚未覆盖当前位置或缓冲低于安全阈值时立即全速推理；余量充足时短暂冷却平摊负载
      if (lastFromCache || !covered || bufferMs < cooldownThresholdMs) {
        clearTimeout(paceTimer);
        paceTimer = undefined;
        run.pending = prepare(player, run);
      } else if (!paceTimer) {
        const scheduledRun = run;
        const slackMs = Math.max(0, segmentMs - inferenceMs);
        const cooldown = Math.min(
          ACTIVE_COOLDOWN_MAX_MS,
          Math.max(ACTIVE_COOLDOWN_MIN_MS, Math.round(slackMs * 0.45)),
        );
        paceTimer = setTimeout(() => {
          paceTimer = undefined;
          if (run === scheduledRun && !run.pending && !run.done && target !== 0) {
            run.pending = prepare(player, run);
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
