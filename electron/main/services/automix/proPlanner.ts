import { rm, stat } from "node:fs/promises";
import { getEngine } from "@main/services/engine";
import type { JsAutoMixFeatures } from "@splayer/audio-engine";
import type {
  AutoMixEnvelope,
  AutoMixPlan,
  AutoMixProDspPlan,
  AutoMixProPresetId,
  AutoMixProfile,
  AutoMixStemWindow,
} from "@shared/types/automix";
import { playerLog } from "@main/utils/logger";
import { getCurrentLyricEndMs } from "../nowPlaying";
import { analyzeAutoMixTracks, type AnalysisTrack } from "./analysisHost";
import { getAutoMixComponentStatus } from "./components";
import { runAutoMixTask } from "./inference";
import { resolveAutoMixProPreset } from "./proPresets";
import { MAX_SEPARATION_MS, separateAutoMixStems, type Separation } from "./stems";
import { measureVocalActivity } from "./vocals";

/** 梅尔谱固定帧率（22050 Hz / 441 hop = 50 fps）与频带数 */
const MEL_FPS = 50;
const MEL_BINS = 128;

/** 本地分析缓存上限，避免重复解码同一首曲目的首尾特征 */
const MAX_PRO_CACHE = 64;
const proCache = new Map<string, ProTrackSummary>();

/** 单个首尾窗口的纯 DSP 音乐结构摘要 */
export interface ProTrackSummary {
  startMs: number;
  endMs: number;
  firstAudibleMs: number;
  lastAudibleMs: number;
  bodyEndMs: number;
  bpm: number | null;
  periodMs: number | null;
  stability: number;
  downbeats: number[];
  /** 100ms 步长的 RMS 能量包络 */
  levels: number[];
  /** 100ms 步长的十二音级归一化能量 */
  chroma: number[];
  /** 100ms 步长的人声频段活跃度估算（0~1） */
  vocalDensity: number[];
  /** Krumhansl 调性主音（0~11）与大/小调 */
  keyIndex: number;
  keyMinor: boolean;
  /** 窗口有效主体均方根电平（用于 -16 LUFS 近似响度对齐） */
  bodyRms: number;
}

const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

/**
 * 计算两个十二维向量的皮尔逊相关系数
 * @param a - 观测音级向量
 * @param b - 调性模板
 * @param shift - 旋转偏移（主音半音号）
 * @returns 相关系数（-1~1）
 */
const correlateShifted = (a: number[], b: number[], shift: number): number => {
  let meanA = 0;
  let meanB = 0;
  for (let i = 0; i < 12; i++) {
    meanA += a[i] ?? 0;
    meanB += b[i] ?? 0;
  }
  meanA /= 12;
  meanB /= 12;
  let num = 0;
  let denA = 0;
  let denB = 0;
  for (let i = 0; i < 12; i++) {
    const da = (a[(i + shift) % 12] ?? 0) - meanA;
    const db = (b[i] ?? 0) - meanB;
    num += da * db;
    denA += da * da;
    denB += db * db;
  }
  const denom = Math.sqrt(denA * denB);
  return denom > 1e-8 ? num / denom : 0;
};

/**
 * 从窗口十二音级分布估算主调性与大小调
 * @param chroma - 100ms 步长的十二维音级能量
 * @returns 主音索引（0~11）与是否小调
 */
const detectKey = (chroma: number[]): { keyIndex: number; keyMinor: boolean } => {
  const sum = new Array<number>(12).fill(0);
  const steps = Math.floor(chroma.length / 12);
  for (let t = 0; t < steps; t++) {
    for (let k = 0; k < 12; k++) sum[k] += chroma[t * 12 + k] ?? 0;
  }
  let best = -2;
  let keyIndex = 0;
  let keyMinor = false;
  for (let root = 0; root < 12; root++) {
    const maj = correlateShifted(sum, MAJOR_PROFILE, root);
    if (maj > best) {
      best = maj;
      keyIndex = root;
      keyMinor = false;
    }
    const min = correlateShifted(sum, MINOR_PROFILE, root);
    if (min > best) {
      best = min;
      keyIndex = root;
      keyMinor = true;
    }
  }
  return { keyIndex, keyMinor };
};

/**
 * 评估两曲调性的 Camelot 五度圈兼容度
 * @param a - 淡出曲调性
 * @param b - 淡入曲调性
 * @returns 0~1 之间的和声兼容度（>=0.75 为相容，可走黄金长融合）
 */
const camelotCompatibility = (
  a: { keyIndex: number; keyMinor: boolean },
  b: { keyIndex: number; keyMinor: boolean },
): number => {
  // 把十二半音映射到五度圈位置（0..11）
  const fifthPos = (pc: number, minor: boolean) => ((((minor ? pc + 3 : pc) * 7) % 12) + 12) % 12;
  const posA = fifthPos(a.keyIndex, a.keyMinor);
  const posB = fifthPos(b.keyIndex, b.keyMinor);
  const dist = Math.min((posA - posB + 12) % 12, (posB - posA + 12) % 12);
  if (dist === 0 && a.keyMinor === b.keyMinor) return 1.0;
  if (dist === 0 && a.keyMinor !== b.keyMinor) return 0.92;
  if (dist === 1 && a.keyMinor === b.keyMinor) return 0.88;
  if (dist <= 2 && a.keyMinor === b.keyMinor) return 0.72;
  return 0.45;
};

/**
 * 从 50fps 128 维梅尔谱直接提取起音包络、BPM、重拍网格与人声频段密度，无需下载外部模型
 * @param feature - 原生引擎导出的轻量声学特征
 * @returns 曲目首尾结构摘要
 */
const summarizeFeatures = (feature: JsAutoMixFeatures): ProTrackSummary => {
  const startMs = feature.startSeconds * 1000;
  const endMs = feature.endSeconds * 1000;
  const firstAudibleMs = feature.firstAudibleSeconds * 1000;
  const lastAudibleMs = feature.lastAudibleSeconds * 1000;
  const levels = Array.from(feature.levels);
  const chroma = Array.from(feature.chroma);
  const mel = feature.mel;
  const frames = Math.floor(mel.length / MEL_BINS);

  // 1. 逐帧计算打击乐加权正谱通量（Onset Strength）及每 100ms 的人声中频密度
  const onset = new Float32Array(frames);
  const vocalSteps = Math.max(1, levels.length);
  const vocalDensity = new Array<number>(vocalSteps).fill(0);
  const vocalCounts = new Array<number>(vocalSteps).fill(0);

  for (let f = 1; f < frames; f++) {
    const curOff = f * MEL_BINS;
    const prevOff = (f - 1) * MEL_BINS;
    let flux = 0;
    let vocalEnergy = 0;
    let totalEnergy = 0;
    for (let b = 0; b < MEL_BINS; b++) {
      const cur = mel[curOff + b] ?? 0;
      const diff = cur - (mel[prevOff + b] ?? 0);
      if (diff > 0) {
        // 低频底鼓与高频军鼓/踩镲给更高起音权重
        const w = b < 24 ? 1.45 : b > 68 ? 1.15 : 0.85;
        flux += diff * w;
      }
      const lin = Math.max(0, cur);
      totalEnergy += lin;
      // 梅尔带 24..72 约覆盖 300Hz–3400Hz 人声基频与核心共振峰
      if (b >= 24 && b <= 72) vocalEnergy += lin;
    }
    onset[f] = flux;
    const step = Math.min(vocalSteps - 1, Math.floor(f / 5));
    if (totalEnergy > 1e-4) {
      vocalDensity[step] += vocalEnergy / totalEnergy;
      vocalCounts[step] += 1;
    }
  }
  for (let i = 0; i < vocalSteps; i++) {
    const ratio = vocalCounts[i] > 0 ? vocalDensity[i] / vocalCounts[i] : 0;
    // 归一化为相对人声密度：常规伴奏均值约 0.36，纯唱段中频集中度常高于 0.46
    const levelGate = (levels[i] ?? 0) > 0.015 ? 1 : 0;
    vocalDensity[i] = levelGate * Math.min(1, Math.max(0, (ratio - 0.38) / 0.22));
  }

  // 2. 在 65–185 BPM 区间用自相关寻找最稳健拍周期与稳定度
  let meanOnset = 0;
  for (let i = 0; i < frames; i++) meanOnset += onset[i];
  meanOnset /= Math.max(1, frames);
  const centered = new Float32Array(frames);
  let energy0 = 0;
  for (let i = 0; i < frames; i++) {
    const v = Math.max(0, onset[i] - meanOnset * 0.75);
    centered[i] = v;
    energy0 += v * v;
  }

  const minLag = Math.max(14, Math.floor((60 / 185) * MEL_FPS));
  const maxLag = Math.min(Math.floor(frames / 3), Math.ceil((60 / 65) * MEL_FPS));
  let bestLag = 0;
  let bestScore = 0;
  for (let lag = minLag; lag <= maxLag; lag++) {
    let ac = 0;
    const count = frames - lag;
    for (let i = 0; i < count; i++) ac += centered[i] * centered[i + lag];
    const norm = ac / Math.max(1e-6, energy0);
    // 结合倍频（2*lag 小节强拍）与 110–135 BPM 自然先验抑制半拍/倍拍误判
    let harmonic = 0;
    if (lag * 2 < frames) {
      for (let i = 0; i < frames - lag * 2; i++) harmonic += centered[i] * centered[i + lag * 2];
      harmonic /= Math.max(1e-6, energy0);
    }
    const bpm = (60 * MEL_FPS) / lag;
    const prior = Math.exp(-0.5 * Math.pow(Math.log2(bpm / 120) / 0.65, 2));
    const score = (norm * 0.7 + harmonic * 0.3) * (0.78 + 0.22 * prior);
    if (score > bestScore) {
      bestScore = score;
      bestLag = lag;
    }
  }

  let periodMs: number | null = null;
  let bpm: number | null = null;
  let stability = 0;
  const downbeats: number[] = [];

  if (bestLag > 0 && bestScore > 0.08) {
    // 抛物线插值细化拍周期到亚帧精度
    periodMs = (bestLag / MEL_FPS) * 1000;
    bpm = 60_000 / periodMs;
    stability = Math.min(1, bestScore * 2.2);

    // 3. 寻找能量最强的 4/4 小节强拍相位，生成全局重拍网格
    const barFrames = Math.max(4, Math.round(bestLag * 4));
    let bestPhase = 0;
    let bestPhaseScore = -1;
    for (let phase = 0; phase < barFrames; phase++) {
      let s = 0;
      for (let f = phase; f < frames; f += barFrames) {
        const beatSum =
          (centered[f] ?? 0) * 1.4 +
          (centered[f + bestLag] ?? 0) * 0.8 +
          (centered[f + bestLag * 2] ?? 0) * 1.0 +
          (centered[f + bestLag * 3] ?? 0) * 0.8;
        s += beatSum;
      }
      if (s > bestPhaseScore) {
        bestPhaseScore = s;
        bestPhase = phase;
      }
    }
    const barMs = periodMs * 4;
    for (let t = startMs + (bestPhase / MEL_FPS) * 1000; t <= endMs; t += barMs) {
      downbeats.push(t);
    }
  }

  // 4. 估算曲目主体收尾位置与主体 RMS 响度
  const sorted = [...levels].sort((a, b) => a - b);
  const ref = Math.max(0.01, sorted[Math.floor(sorted.length * 0.8)] ?? 0.05);
  const bodyThreshold = ref * 0.2;
  let bodyEndMs = lastAudibleMs;
  for (let i = levels.length - 1; i >= 2; i--) {
    if (levels[i] >= bodyThreshold && levels[i - 1] >= bodyThreshold) {
      bodyEndMs = Math.min(lastAudibleMs, startMs + (i + 1) * 100);
      break;
    }
  }
  const activeLevels = levels.filter((v) => v >= ref * 0.25);
  const bodyRms = activeLevels.length
    ? Math.sqrt(activeLevels.reduce((acc, v) => acc + v * v, 0) / activeLevels.length)
    : ref;

  const { keyIndex, keyMinor } = detectKey(chroma);
  return {
    startMs,
    endMs,
    firstAudibleMs,
    lastAudibleMs,
    bodyEndMs,
    bpm,
    periodMs,
    stability,
    downbeats,
    levels,
    chroma,
    vocalDensity,
    keyIndex,
    keyMinor,
    bodyRms,
  };
};

/**
 * 将 Beat This! 模型档案转换为 Pro 结构摘要：节拍周期、稳定度与重拍网格全部来自模型
 * @param profile - 模型节拍分析后的有限档案
 * @returns 与纯 DSP 摘要同构的曲目结构
 */
const summarizeProfile = (profile: AutoMixProfile): ProTrackSummary => {
  const levels = profile.levels;
  const chroma = profile.chroma;
  const sorted = [...levels].sort((a, b) => a - b);
  const ref = Math.max(0.01, sorted[Math.floor(sorted.length * 0.8)] ?? 0.05);
  const activeLevels = levels.filter((value) => value >= ref * 0.25);
  const bodyRms = activeLevels.length
    ? Math.sqrt(activeLevels.reduce((acc, value) => acc + value * value, 0) / activeLevels.length)
    : ref;
  const { keyIndex, keyMinor } = detectKey(chroma);
  return {
    startMs: profile.startMs,
    endMs: profile.endMs,
    firstAudibleMs: profile.firstAudibleMs,
    lastAudibleMs: profile.lastAudibleMs,
    bodyEndMs: profile.bodyEndMs,
    bpm: profile.periodMs ? 60_000 / profile.periodMs : null,
    periodMs: profile.periodMs,
    stability: profile.stability,
    downbeats: profile.downbeats,
    levels,
    chroma,
    vocalDensity: new Array<number>(levels.length).fill(0),
    keyIndex,
    keyMinor,
    bodyRms,
  };
};

/**
 * 计算交接段的声部分离窗口：覆盖声部包络实际发生变化的源时间区间（包络到达稳态后
 * 各路增益相等或归零，干声残差与模型声部权重差为 0，无需模型声部），前后各留 150ms
 * 余量（容纳 StemWindow 自身 100ms 边缘淡化），并约束在 worker 的 2–24 秒窗口范围内；
 * 超界时返回空回退零模型分频
 * @param tracks - 两路音源范围
 * @param outgoingSpan - 当前曲需要模型声部的绝对毫秒区间
 * @param incomingSpan - 下一曲需要模型声部的绝对毫秒区间
 * @returns 两路分离窗口或空
 */
const separationRanges = (
  tracks: AnalysisTrack[],
  outgoingSpan: { startMs: number; endMs: number },
  incomingSpan: { startMs: number; endMs: number },
): { startMs: number; endMs: number }[] | null => {
  const build = (
    track: AnalysisTrack,
    startMs: number,
    endMs: number,
  ): { startMs: number; endMs: number } | null => {
    const limitStart = track.startMs;
    const limitEnd = track.endMs ?? Number.POSITIVE_INFINITY;
    let start = Math.max(limitStart, startMs - 150);
    let end = Math.min(limitEnd, endMs + 150);
    if (end - start < 2000) {
      const mid = (start + end) / 2;
      start = Math.max(limitStart, mid - 1000);
      end = Math.min(limitEnd, mid + 1000);
    }
    if (end - start < 2000 || end - start > MAX_SEPARATION_MS) return null;
    return { startMs: Math.round(start), endMs: Math.round(end) };
  };
  const outgoing = build(tracks[0], outgoingSpan.startMs, outgoingSpan.endMs);
  const incoming = build(tracks[1], incomingSpan.startMs, incomingSpan.endMs);
  return outgoing && incoming ? [outgoing, incoming] : null;
};

/**
 * 将 Demucs 分离出的人声实际电平折算到摘要的 100ms 时间轴，用于 Vocal-Safe 门控与动态前导窗
 * @param summaries - 两曲结构摘要
 * @param separation - 分离结果（含逐百毫秒人声电平）
 * @returns 带真实人声密度的摘要
 */
const applyStemVocalDensity = (
  summaries: ProTrackSummary[],
  separation: Separation,
): ProTrackSummary[] =>
  summaries.map((summary, index) => {
    const window = separation.windows[index];
    const levels = separation.vocals[index] ?? [];
    if (!window || !levels.length) return summary;
    const activity = measureVocalActivity(summary, levels, window.startMs);
    const density = new Array<number>(summary.levels.length).fill(0);
    for (let i = 0; i < activity.weights.length; i++) {
      const at = Math.floor((activity.startMs + i * 100 - summary.startMs) / 100);
      if (at >= 0 && at < density.length) density[at] = Math.max(density[at], activity.weights[i]);
    }
    return { ...summary, vocalDensity: density };
  });

/**
 * 提取两曲的纯本地 DSP 音乐特征摘要（无需下载 ONNX/Demucs 模型，跨平台通用）
 * @param tracks - 当前曲尾与下一曲首的本地音源范围
 * @param signal - 预载取消信号
 * @returns 两曲摘要数组
 */
const analyzeProTracks = async (
  tracks: AnalysisTrack[],
  signal: AbortSignal,
  options?: { windowSeconds?: number },
): Promise<ProTrackSummary[] | null> => {
  if (tracks.some((track) => track.source.includes("://"))) return null;
  const keys = await Promise.all(
    tracks.map(async (track) => {
      const info = await stat(track.source);
      return JSON.stringify([
        "pro",
        options?.windowSeconds ?? 40,
        track,
        info.size,
        info.mtimeMs,
        info.ctimeMs,
      ]);
    }),
  );
  signal.throwIfAborted();
  const summaries: (ProTrackSummary | null)[] = keys.map((key) => {
    const hit = proCache.get(key);
    if (hit) {
      proCache.delete(key);
      proCache.set(key, hit);
      return hit;
    }
    return null;
  });
  // iOS 27 Pro 曲对分析：两首歌的曲尾/曲首特征互不依赖，并行解码与 FFT 可把低配机器上的
  // 分析等待接近减半（原生 analyzeAutoMix 在后台阻塞线程池执行，单次调用内部为单线程）
  const pending: number[] = [];
  for (let i = 0; i < tracks.length; i++) {
    if (!summaries[i]) pending.push(i);
  }
  if (pending.length) {
    const features = await Promise.all(
      pending.map(async (index) => {
        signal.throwIfAborted();
        const track = tracks[index];
        return getEngine().analyzeAutoMix(
          track.source,
          track.startMs / 1000,
          track.endMs == null ? undefined : track.endMs / 1000,
          track.tail,
          options?.windowSeconds,
        );
      }),
    );
    signal.throwIfAborted();
    for (const [slot, index] of pending.entries()) {
      const summary = summarizeFeatures(features[slot]);
      proCache.set(keys[index], summary);
      while (proCache.size > MAX_PRO_CACHE) proCache.delete(proCache.keys().next().value!);
      summaries[index] = summary;
    }
  }
  return summaries as ProTrackSummary[];
};

/**
 * 统计指定时间窗口内的平均人声活跃密度（用于 ios27_pro 人声安全门控）
 * @param summary - 曲目结构摘要
 * @param fromMs - 窗口起点毫秒
 * @param toMs - 窗口终点毫秒
 * @returns 平均人声密度（0~1）
 */
const averageVocalDensity = (summary: ProTrackSummary, fromMs: number, toMs: number): number => {
  const i0 = Math.max(0, Math.floor((fromMs - summary.startMs) / 100));
  const i1 = Math.min(summary.vocalDensity.length, Math.ceil((toMs - summary.startMs) / 100));
  if (i1 <= i0) return 0;
  let sum = 0;
  for (let i = i0; i < i1; i++) sum += summary.vocalDensity[i] ?? 0;
  return sum / (i1 - i0);
};

/**
 * 归一化并校验单条声部包络，确保严格满足 0 <= startMs < endMs <= durationMs
 * @param startMs - 起始毫秒
 * @param endMs - 结束毫秒
 * @param durationMs - 过渡总时长毫秒
 * @returns 安全有界的声部包络区间
 */
const clampEnvelope = (startMs: number, endMs: number, durationMs: number): AutoMixEnvelope => {
  const minSpan = Math.min(40, durationMs * 0.1);
  let s = Math.max(0, Math.min(durationMs - minSpan, startMs));
  let e = Math.max(s + minSpan, Math.min(durationMs, endMs));
  if (e <= s) {
    s = 0;
    e = durationMs;
  }
  return { startMs: s, endMs: e };
};

/**
 * 计算指定时间窗口内的均方根能量，用于候选窗口打分
 * @param summary - 曲目结构摘要
 * @param fromMs - 起始毫秒
 * @param toMs - 结束毫秒
 * @returns 窗口均方根电平（最小 1e-4）
 */
const measureWindowLevel = (summary: ProTrackSummary, fromMs: number, toMs: number): number => {
  const i0 = Math.max(0, Math.floor((fromMs - summary.startMs) / 100));
  const i1 = Math.min(summary.levels.length, Math.ceil((toMs - summary.startMs) / 100));
  if (i1 <= i0) return Math.max(1e-4, summary.bodyRms);
  let sumSq = 0;
  for (let i = i0; i < i1; i++) {
    const v = summary.levels[i] ?? 0;
    sumSq += v * v;
  }
  return Math.max(1e-4, Math.sqrt(sumSq / (i1 - i0)));
};

/**
 * 确定性 0~1 哈希值，用于按预设 loop_probability 稳定门控微循环（同一曲对可复现）
 * @param seed - 由曲目特征构成的数值种子
 * @returns 归一化到 [0, 1) 的确定性分数
 */
const deterministicHash01 = (seed: number): number => {
  let x = Math.imul(Math.floor(seed) ^ 0x9e3779b1, 0x85ebca6b) >>> 0;
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35) >>> 0;
  return ((x ^ (x >>> 16)) >>> 0) / 0x100000000;
};

/**
 * 按 AutoMix Pro Section 6 & 6.2 声部错开交接规格生成 8 条声部包络（鼓/贝斯/人声/伴奏 × 淡出/淡入）
 * 设计原则（结合 iOS 26 早融合与 iOS 27 分层换手）：
 * 1. 下一曲伴奏与鼓从重叠第 0ms 即开始平滑叠入，杜绝前十几秒“听不出混音”；
 * 2. 每一对（A 出 / B 入）区间成对靠近且共享终点窗口，避免引擎 hypot 归一化把先到 1 的一侧压出凹陷；
 * 3. 换手顺序：伴奏与鼓先融合 → 贝斯错拍交接 → 人声在 1 小节级窗内接力（handoff 留小呼吸口防调性冲突）；
 * 4. 所有 B 包络在 overlap 结束前到达 1、所有 A 包络在 overlap 结束前归零，保证 endTime 提交切歌零跳变。
 * @param strategy - 交接策略（phrase / handoff / bridge）
 * @param durationMs - 重叠乐句时长（毫秒）
 * @param beatPeriodMs - 对齐拍周期（毫秒）
 * @param incoming - 下一曲结构摘要
 * @param inStartMs - 下一曲切入点（毫秒）
 * @returns 8 条严格有界的声部包络（相对重叠起点，未含前导窗偏移）
 */
const buildProEnvelopes = (
  strategy: AutoMixPlan["strategy"],
  durationMs: number,
  beatPeriodMs: number,
  incoming: ProTrackSummary,
  inStartMs: number,
  enhanced = false,
): AutoMixEnvelope[] => {
  const beat = Math.min(950, Math.max(260, beatPeriodMs));
  const bar = beat * 4;
  const finish = (spans: [number, number][]): AutoMixEnvelope[] =>
    spans.map(([startMs, endMs]) => clampEnvelope(startMs, endMs, durationMs));

  const isPhrase = strategy === "phrase";
  const target = durationMs * (isPhrase ? 0.4 : 0.35);
  const lower = durationMs * (isPhrase ? 0.28 : 0.24);
  const upper = durationMs * (isPhrase ? 0.52 : 0.44);
  const candidates = incoming.downbeats
    .map((t) => t - inStartMs)
    .filter((t) => t >= lower && t <= upper);
  const drumAt = candidates.length
    ? candidates.reduce((best, t) => (Math.abs(t - target) < Math.abs(best - target) ? t : best))
    : target;
  const bassAt = Math.min(durationMs * 0.54, drumAt + bar * 0.45);
  const vocalAt = Math.min(
    durationMs * (isPhrase ? 0.62 : 0.58),
    drumAt + bar * (isPhrase ? 0.95 : 0.85),
  );
  const vocalInStart = isPhrase ? vocalAt - bar * 0.45 : vocalAt - bar * 0.1;

  if (enhanced) {
    // iOS 27 Pro 听感优先包络：
    // 1) 每一对声部（A 出 / B 入）共享完全相同的区间，等功率 cos/sin 互补使过渡期总能量恒定，
    //    不再出现前半段 B 已接近满电平、A 仍满电平造成的响度驼峰；
    // 2) 鼓、贝斯、伴奏都从 overlap 起点 [0, endTime] 全程匀速换手：B 从几乎听不见的极低电平
    //    连续渐入（不是中途才"冒出来"），A 从 overlap 起点连续缓慢消失到 endTime 才归零；
    // 3) 所有声部区间一直延伸到 overlap 结束（endTime）才归零/到满，且原生在 A 干声归零的
    //    同一时刻提交切歌——绝不出现"上一首已经听不见了但还没切歌"；
    // 4) 人声仍然错开：上一曲人声较长地缓慢淡出到 endTime，下一曲人声稍后进入，避免歌词相撞。
    const pairEnd = durationMs;
    const vocalOutStart = Math.max(0, vocalAt - bar * 0.5);
    const vocalEnd = pairEnd;
    const vocalStartIn = Math.min(
      Math.max(vocalEnd - bar * 0.35, 0),
      Math.max(vocalOutStart + bar * 0.15, vocalAt - bar * (isPhrase ? 0.2 : 0.05)),
    );
    return finish([
      // 当前曲鼓：与下一曲鼓同区间，重叠全程缓慢换手
      [0, pairEnd],
      // 当前曲贝斯
      [0, pairEnd],
      // 当前曲人声：长淡出到 overlap 末尾
      [vocalOutStart, vocalEnd],
      // 当前曲伴奏
      [0, pairEnd],
      // 下一曲鼓
      [0, pairEnd],
      // 下一曲贝斯
      [0, pairEnd],
      // 下一曲人声：晚于上一曲人声进入，在 overlap 末尾完全到位
      [vocalStartIn, vocalEnd],
      // 下一曲伴奏
      [0, pairEnd],
    ]);
  }

  if (strategy === "bridge") {
    // 特效/不兼容桥接：取代原先 250ms 鼓弹入与 600ms 人声弹入，全部改为秒级平滑曲线
    return finish([
      [durationMs * 0.2, durationMs * 0.64],
      [durationMs * 0.28, durationMs * 0.7],
      [durationMs * 0.36, durationMs * 0.86],
      [durationMs * 0.08, durationMs * 0.88],
      [durationMs * 0.04, durationMs * 0.5],
      [durationMs * 0.16, durationMs * 0.56],
      [durationMs * 0.3, durationMs * 0.84],
      [0, durationMs * 0.44],
    ]);
  }

  return finish([
    // 当前曲鼓：重叠中段平滑退出（约 1 小节窗）
    [drumAt - bar * 0.35, Math.min(durationMs * 0.78, drumAt + bar * 0.6)],
    // 当前曲贝斯：紧随鼓之后释放
    [drumAt + bar * 0.1, Math.min(durationMs * 0.8, bassAt + bar * 0.55)],
    // 当前曲人声：在 vocalAt 前后柔和淡出，到 overlap 前已归零
    [vocalAt - bar * 0.55, Math.min(durationMs * 0.86, vocalAt + bar * 0.55)],
    // 当前曲伴奏：长缓退托底，避免中段只剩 other 或尾端突然抽空
    [durationMs * 0.08, durationMs * 0.88],
    // 下一曲鼓：从重叠起点平滑渐入，快速融入原曲节拍网格
    [0, drumAt + bar * 0.3],
    // 下一曲贝斯：与 A 贝斯错拍交叠
    [Math.max(0, drumAt - bar * 0.3), Math.min(durationMs * 0.74, bassAt + bar * 0.4)],
    // 下一曲人声：phrase 轻微叠合接力；handoff 留出小呼吸口避免不同调人声相撞
    [vocalInStart, Math.min(durationMs * 0.9, vocalAt + bar * (isPhrase ? 0.65 : 0.85))],
    // 下一曲伴奏：从头缓入并尽早到达满电平
    [0, Math.min(durationMs * 0.5, drumAt + bar * 0.8)],
  ]);
};

/**
 * 构造 AutoMix Pro 过渡计划：结合预设参数完成 8/4/2 小节候选打分、对拍、调性、响度对齐与 8 声部错开交接编排
 * @param tracks - 当前曲尾与下一曲首音源
 * @param currentEndMs - 当前曲有效终点（毫秒）
 * @param presetId - 预设档位（ios27_pro / ios27 / ios26）
 * @param signal - 预载取消信号
 * @returns 可直接提交给原生引擎的 AutoMix Pro 计划，无法平滑过渡时返回 undefined
 */
export interface AutoMixProOptions {
  /** 是否启用 Beat This! 节拍与 Demucs 分轨模型；缺省为纯 DSP */
  useModels?: boolean;
}

export const planAutoMixPro = async (
  tracks: AnalysisTrack[],
  currentEndMs: number,
  presetId: AutoMixProPresetId | undefined,
  signal: AbortSignal,
  options: AutoMixProOptions = {},
): Promise<AutoMixPlan | undefined> => {
  const preset = resolveAutoMixProPreset(presetId);
  // iOS 27 Pro 专属增强路径：其它预设（ios26 / ios27）保持原有行为、库与固件完全不变
  const enhanced = preset.id === "ios27_pro";
  const lyricEndMs = enhanced ? getCurrentLyricEndMs() : undefined;
  const analysisOptions = enhanced
    ? { compactBeats: true, windowSeconds: 70, lyricEndMs, beatCache: true }
    : { compactBeats: true };
  const modelStartAt = performance.now();
  let beatMs = 0;
  let stemsMs = 0;
  let summaries: ProTrackSummary[] | null = null;
  let models = { beat: false, stems: false };
  if (options.useModels) {
    const components = await getAutoMixComponentStatus();
    if (components.models.every((model) => model.state === "ready")) {
      const beatStartAt = performance.now();
      const profiles = await analyzeAutoMixTracks(tracks, signal, analysisOptions).catch(
        (error) => {
          if (!signal.aborted) {
            playerLog.warn("AutoMix Pro 节拍模型分析失败，回退纯 DSP 节拍网格", error);
          }
          return null;
        },
      );
      if (profiles) {
        beatMs = performance.now() - beatStartAt;
        summaries = profiles.map(summarizeProfile);
        models.beat = true;
      }
    } else if (!signal.aborted) {
      playerLog.info("AutoMix Pro 模型组件未全部就绪，回退纯 DSP（可在模型管理中安装）");
    }
  }
  if (!summaries)
    summaries = await analyzeProTracks(
      tracks,
      signal,
      enhanced ? { windowSeconds: 70 } : undefined,
    );
  if (!summaries || summaries.length < 2) return undefined;
  const list: ProTrackSummary[] = summaries;
  let [outgoing, incoming] = list;

  // iOS 27 Pro：歌词结束后若仍有大段伴奏，用歌词结束时间（或音频人声密度代理）作为提前过渡锚点
  let vocalTailStartMs: number | undefined;
  if (enhanced) {
    if (lyricEndMs != null && lyricEndMs > outgoing.startMs && lyricEndMs < outgoing.endMs) {
      vocalTailStartMs = lyricEndMs;
    } else if (outgoing.vocalDensity.length >= 20) {
      const sorted = [...outgoing.vocalDensity].sort((a, b) => a - b);
      const ref = sorted[Math.floor(sorted.length * 0.8)] ?? 0;
      let highRun = 0;
      let lastVocal = -1;
      for (let i = 0; i < outgoing.vocalDensity.length; i++) {
        if ((outgoing.vocalDensity[i] ?? 0) >= ref * 0.85 && ref > 0.05) {
          highRun++;
          if (highRun >= 20) lastVocal = i;
        } else {
          highRun = 0;
        }
      }
      // 仅当最后一段连续 >=2s 的唱段之后还有 >=2s 低人声密度尾奏时才认为人声已结束
      if (lastVocal >= 0 && outgoing.vocalDensity.length - 1 - lastVocal >= 20) {
        vocalTailStartMs = outgoing.startMs + lastVocal * 100;
      }
    }
  }
  const outLimitMs = enhanced
    ? Math.min(
        currentEndMs,
        Math.max(
          outgoing.lastAudibleMs + 250,
          vocalTailStartMs != null ? vocalTailStartMs + 3000 : 0,
        ),
        outgoing.endMs,
      )
    : Math.min(currentEndMs, outgoing.lastAudibleMs + 250, outgoing.endMs);
  const tailBudgetMs =
    enhanced && vocalTailStartMs != null && outLimitMs - vocalTailStartMs >= 5000
      ? Math.max(outgoing.startMs + 250, Math.min(vocalTailStartMs + 300, outLimitMs - 4500))
      : undefined;
  const rawEntryMs = Math.max(incoming.startMs, incoming.firstAudibleMs - 80);
  // 遵循前奏保护（ios27_pro=12s, ios27=6s, ios26=0s）限制跳过弱前奏的幅度
  const maxIntroSkipMs = Math.max(
    0,
    Math.min(8000, preset.introProtectionMs > 0 ? preset.introProtectionMs * 0.35 : 8000),
  );
  const inSorted = [...incoming.levels].sort((a, b) => a - b);
  const inRef = Math.max(0.01, inSorted[Math.floor(inSorted.length * 0.8)] ?? 0.05);
  let activeInMs = rawEntryMs;
  for (let i = 0; i + 2 < incoming.levels.length; i++) {
    if (incoming.levels[i] >= inRef * 0.1 && incoming.levels[i + 1] >= inRef * 0.09) {
      activeInMs = Math.max(rawEntryMs, incoming.startMs + i * 100);
      break;
    }
  }
  const inEntryMs =
    activeInMs - rawEntryMs > 1000 && activeInMs - rawEntryMs <= maxIntroSkipMs
      ? rawEntryMs + (activeInMs - rawEntryMs) * preset.cueInAggression
      : rawEntryMs;

  // Sound Check 响度对齐：限制在 [0.65, 1.55] 区间防止静音段过度拉升
  const levelRatio = Math.min(
    1.55,
    Math.max(0.65, outgoing.bodyRms / Math.max(0.008, incoming.bodyRms)),
  );

  const keyCompat = camelotCompatibility(outgoing, incoming);
  let beatMatched = false;
  let earlyCandidate: { out: number; dur: number; score: number } | undefined;
  let outgoingRate = 1.0;
  let outStartMs = Math.max(outgoing.startMs + 200, outgoing.bodyEndMs - preset.shortCrossfadeMs);
  let inStartMs = inEntryMs;
  let durationMs = preset.shortCrossfadeMs;
  let strategy: AutoMixPlan["strategy"] = "bridge";
  let beatPeriodMs = outgoing.periodMs ?? incoming.periodMs ?? 500;

  if (
    outgoing.bpm &&
    incoming.bpm &&
    outgoing.periodMs &&
    incoming.periodMs &&
    outgoing.stability >= 0.34 &&
    incoming.stability >= 0.34 &&
    outgoing.downbeats.length > 0 &&
    incoming.downbeats.length > 0
  ) {
    // 允许半倍/两倍拍折叠匹配
    const folds = [0.5, 1, 2];
    let bestRate = 1;
    let bestDiff = Infinity;
    for (const fold of folds) {
      const candidateBpm = outgoing.bpm * fold;
      const diff = Math.abs(candidateBpm - incoming.bpm);
      if (diff < bestDiff) {
        bestDiff = diff;
        bestRate = incoming.bpm / candidateBpm;
      }
    }
    const maxScaleDelta = Math.min(0.16, Math.max(0.04, preset.tempoScaleMax - 1));
    const barMs = incoming.periodMs * 4;
    if (bestDiff <= preset.bpmDeltaMax && Math.abs(bestRate - 1) <= maxScaleDelta + 1e-6) {
      const preferredMs = Math.min(
        preset.longBlendMaxMs,
        Math.max(preset.longBlendMinMs, keyCompat >= 0.72 ? 16_000 : 8000),
      );
      const inAnchor =
        incoming.downbeats.find((t) => t >= inEntryMs && t <= inEntryMs + barMs * 2) ?? inEntryMs;
      let bestScore = Infinity;
      // 评估 8 / 4 / 2 小节乐句候选（3.5s–18s），综合长度偏离、收尾偏离、段落能量、响度差与调性冲突打分
      for (const bars of [8, 4, 2]) {
        const candidateDur = bars * barMs;
        if (
          candidateDur < Math.max(3500, preset.longBlendMinMs * 0.75) ||
          candidateDur > Math.min(18_000, preset.longBlendMaxMs + barMs * 0.5) ||
          inAnchor + candidateDur > incoming.endMs - 250
        ) {
          continue;
        }
        for (const chosenOut of outgoing.downbeats) {
          const finish = chosenOut + candidateDur * bestRate;
          if (
            chosenOut < outgoing.startMs + 250 ||
            finish > outLimitMs ||
            (!enhanced && finish < outgoing.bodyEndMs - barMs * 1.5)
          ) {
            continue;
          }
          const outWinLevel = measureWindowLevel(outgoing, chosenOut, finish);
          const inWinLevel = measureWindowLevel(incoming, inAnchor, inAnchor + candidateDur);
          const energyCost =
            Math.max(0, Math.log(Math.max(1e-4, outgoing.bodyRms) / outWinLevel)) +
            Math.max(0, Math.log(Math.max(1e-4, incoming.bodyRms) / inWinLevel));
          const loudnessCost = Math.abs(Math.log(outWinLevel / inWinLevel)) * 0.1;
          const startCost = tailBudgetMs != null ? Math.abs(chosenOut - tailBudgetMs) / barMs : 0;
          const score =
            Math.abs(candidateDur - preferredMs) / preferredMs +
            (Math.abs(finish - outgoing.bodyEndMs) / barMs) * (enhanced ? 0.05 : 0.2) +
            energyCost * (enhanced ? 0.12 : 0.4) +
            loudnessCost +
            ((1 - keyCompat) * candidateDur) / 8000 +
            (enhanced ? startCost * 1.2 : 0);
          if (tailBudgetMs != null && chosenOut >= tailBudgetMs - barMs * 0.75) {
            const earlyScore = Math.abs(chosenOut - tailBudgetMs) / barMs;
            if (!earlyCandidate || earlyScore < earlyCandidate.score) {
              earlyCandidate = { out: chosenOut, dur: candidateDur, score: earlyScore };
            }
          }
          if (score < bestScore) {
            bestScore = score;
            beatMatched = true;
            outgoingRate = bestRate;
            outStartMs = chosenOut;
            inStartMs = inAnchor;
            durationMs = candidateDur;
            beatPeriodMs = incoming.periodMs;
            strategy = keyCompat >= 0.72 ? "phrase" : "handoff";
          }
        }
      }
    } else if (Math.abs(bestRate - 1) <= 0.25 + 1e-6) {
      // 折叠拍速差 <= 25% 时走原速 20 拍桥接（取整到小节），250ms 鼓/贝斯瞬时换手
      const bridgeRoom = Math.min(
        incoming.periodMs * 20,
        18_000,
        outLimitMs - outgoing.startMs - 250,
        incoming.endMs - 250 - inEntryMs,
      );
      const bridgeDur = Math.floor(bridgeRoom / barMs) * barMs;
      if (bridgeDur >= Math.max(3500, barMs * 2)) {
        outStartMs = Math.max(
          outgoing.startMs + 250,
          Math.min(outLimitMs, outgoing.bodyEndMs + bridgeDur * 0.5) - bridgeDur,
        );
        inStartMs = inEntryMs;
        durationMs = bridgeDur;
        beatPeriodMs = incoming.periodMs;
        strategy = "bridge";
        beatMatched = true;
        outgoingRate = 1.0;
      }
    }
  }

  if (
    enhanced &&
    tailBudgetMs != null &&
    beatMatched &&
    earlyCandidate &&
    outStartMs > tailBudgetMs + 2000
  ) {
    // 常规打分仍偏向曲尾时，回退到歌词结束后最近的可对齐重拍，不让用户干等长段纯伴奏
    outStartMs = earlyCandidate.out;
    durationMs = earlyCandidate.dur;
    playerLog.info("AutoMix Pro 歌词尾奏提前过渡", {
      lyricEndMs: vocalTailStartMs,
      tailBudgetMs,
      outStartMs,
      durationMs,
    });
  }

  if (!beatMatched) {
    // 节奏或调性不兼容：采用预设 FX 桥接（4s）或短交叉过渡
    durationMs = Math.max(
      2500,
      preset.fxBridgeMs > 0 ? preset.fxBridgeMs : preset.shortCrossfadeMs,
    );
    outStartMs = Math.max(
      outgoing.startMs + 250,
      Math.min(
        tailBudgetMs ?? outgoing.bodyEndMs - durationMs * 0.85,
        outLimitMs - durationMs - 150,
      ),
    );
    inStartMs = inEntryMs;
    if (outLimitMs - outStartMs < 1800 || incoming.endMs - inStartMs < 2000) return undefined;
    durationMs = Math.min(
      durationMs,
      outLimitMs - outStartMs - 100,
      incoming.endMs - inStartMs - 200,
    );
    if (durationMs < 1500) return undefined;
    strategy = "bridge";
  }

  // 声部包络只依赖策略、时长、拍长与下一曲重拍，提前算出以精确限定 Demucs 分离区间：
  // 覆盖两曲全部非稳态声部增益区间，避免换手途中由模型声部掉回分频器造成音色跳变
  const rawEnvelopes = buildProEnvelopes(
    strategy,
    durationMs,
    beatPeriodMs,
    incoming,
    inStartMs,
    enhanced,
  );
  const minStart = (from: number, to: number): number =>
    rawEnvelopes.slice(from, to).reduce((min, env) => Math.min(min, env.startMs), durationMs);
  const maxEnd = (from: number, to: number): number =>
    rawEnvelopes.slice(from, to).reduce((max, env) => Math.max(max, env.endMs), 0);
  const outgoingSpan = {
    startMs: outStartMs + minStart(0, 4) * outgoingRate,
    endMs: outStartMs + maxEnd(0, 4) * outgoingRate,
  };
  const incomingSpan = {
    startMs: inStartMs + minStart(4, 8),
    endMs: inStartMs + maxEnd(4, 8),
  };

  // Section 6.3 模型声部分离：用 Demucs 四声部替换零模型分频器，真实人声电平用于门控与动态前导窗
  let stems: AutoMixPlan["stems"];
  if (models.beat) {
    const ranges = separationRanges(tracks, outgoingSpan, incomingSpan);
    if (ranges) {
      const stemsStartAt = performance.now();
      const separation = await runAutoMixTask(signal, () =>
        separateAutoMixStems(tracks, ranges, signal),
      ).catch((error) => {
        if (!signal.aborted) {
          playerLog.warn("AutoMix Pro 分轨模型不可用，回退零模型分频器", error);
        }
        return undefined;
      });
      if (separation) {
        stemsMs = performance.now() - stemsStartAt;
        const voiced = applyStemVocalDensity(list, separation);
        [outgoing, incoming] = voiced;
        const stem = (index: number): AutoMixStemWindow => ({
          path: separation.windows[index].output,
          startMs: separation.windows[index].startMs,
          frames: separation.frames[index],
        });
        stems = { outgoing: stem(0), incoming: stem(1) };
        models = { ...models, stems: true };
        await Promise.all(
          separation.windows.map((window) =>
            window.input ? rm(window.input, { force: true }) : undefined,
          ),
        );
      }
    } else if (!signal.aborted) {
      playerLog.info("AutoMix Pro 分离窗口超出 24 秒或不足 2 秒，回退零模型分频器");
    }
  }

  // Section 6.1 固件动态时间规则（firmware_timing）：依据每对歌曲的小节网格、节拍稳定度、入曲前导人声与最大跨度动态求解前导效果窗，绝不硬编码固定时长
  const handoverDurationMs = durationMs;
  const barMsForLead = Math.min(3800, Math.max(1200, beatPeriodMs * 4));
  const stabilityWeight = Math.min(
    1,
    Math.max(0.35, (outgoing.stability + incoming.stability) * 0.5),
  );
  const incomingLeadVocal = averageVocalDensity(
    incoming,
    inStartMs,
    Math.min(incoming.endMs, inStartMs + barMsForLead * 2),
  );
  // 节拍越稳、入曲前导人声越低，动态前导小节数越充裕；不兼容桥接自动压缩至 2 小节内
  // iOS 27 / 27 Pro 前导效果窗最多 2 小节：前导窗内 B 只有空气层，过长会稀释混音存在感；
  // iOS 26 保留原 4 小节上限（其 modelPolicy=off 走纯 DSP 节奏编排）
  const leadBarsCap = preset.id === "ios26" ? 4 : 2;
  const maxLeadBars = Math.max(
    1,
    Math.min(
      leadBarsCap,
      Math.round((beatMatched ? 4 : 2) * stabilityWeight * (1 - incomingLeadVocal * 0.45)),
    ),
  );
  const dynamicBudgetMs = Math.max(
    0,
    preset.maxTransitionDurationMs - handoverDurationMs - preset.maxBoundaryOffsetMs,
  );
  const maxLeadByRoom = Math.max(
    0,
    (outStartMs - outgoing.startMs - 500) / Math.max(0.5, outgoingRate),
  );
  const leadOverlapCap = preset.id === "ios26" ? 0.72 : 0.5;
  const rawDynamicLeadMs = beatMatched
    ? Math.min(
        maxLeadBars * barMsForLead,
        dynamicBudgetMs,
        maxLeadByRoom,
        handoverDurationMs * leadOverlapCap,
      )
    : Math.min(
        barMsForLead * (preset.id === "ios26" ? 1.5 : 1),
        dynamicBudgetMs,
        maxLeadByRoom,
        handoverDurationMs * 0.5,
      );
  const effectiveLeadMs = rawDynamicLeadMs >= 1500 ? rawDynamicLeadMs : 0;

  // Section 6.2 Outgoing 释放尾段（1 小节，限幅 0.75–2.8s）：endTime 后干声 A 连续归零，预淡出 mid 送入的扩散尾音与拍同步回声继续自然消散
  const outgoingBeatMs = outgoing.periodMs ?? beatPeriodMs;
  const targetTailMs = Math.min(
    preset.outgoingTailMaxMs,
    Math.max(preset.outgoingTailMinMs, outgoingBeatMs * preset.outgoingTailBeats),
  );
  const incomingTailRoomMs = Math.max(0, incoming.endMs - (inStartMs + handoverDurationMs) - 300);
  const outgoingTailMs =
    incomingTailRoomMs >= preset.outgoingTailMinMs ? Math.min(targetTailMs, incomingTailRoomMs) : 0;

  const overlapEndMs = effectiveLeadMs + handoverDurationMs;
  const totalDurationMs = overlapEndMs + outgoingTailMs;
  const finalOutStartMs = outStartMs - effectiveLeadMs * outgoingRate;
  const effectLeadRatio = totalDurationMs > 0 ? effectiveLeadMs / totalDurationMs : 0;
  const outgoingTailRatio = totalDurationMs > 0 ? outgoingTailMs / totalDurationMs : 0;
  const preRollHandoffRatio =
    effectiveLeadMs > 0 && totalDurationMs > 0 ? Math.min(0.15, 300 / totalDurationMs) : 0;

  // Section 6.3 Vocal-Safe 全窗门控：ios27_pro 同时覆盖 FxBridge 与 BeatMatchLong，且叠加确定性 loop_probability
  const vocalDensity = averageVocalDensity(
    outgoing,
    outStartMs,
    outStartMs + handoverDurationMs * outgoingRate,
  );
  const loopHash = deterministicHash01(
    Math.round(outStartMs) * 31 + Math.round(inStartMs) * 17 + Math.round(beatPeriodMs),
  );
  // 模型模式使用真实声部换手：节拍微循环会破坏模型三路与干声的时间对齐，故模型计划不启用循环
  const allowLoop =
    !models.beat &&
    !enhanced &&
    preset.loopEnabled &&
    preset.loopProbability > 0 &&
    loopHash <= preset.loopProbability &&
    (!preset.vocalSafeFx || vocalDensity <= preset.maxVocalDensityForLoop) &&
    (!preset.fxOnlyForIncompatible ||
      !beatMatched ||
      strategy === "bridge" ||
      preset.id === "ios27_pro");

  const useReverbDelay = !preset.fxOnlyForIncompatible || strategy === "bridge" || keyCompat < 0.72;
  // 包络仅覆盖 overlapBegin → endTime；进入 outgoingTail 后干声 A 已连续归零、B 保持满电平
  const envelopes = rawEnvelopes.map((env) =>
    clampEnvelope(env.startMs + effectiveLeadMs, env.endMs + effectiveLeadMs, overlapEndMs),
  );

  // iOS 27 Pro 交接段局部响度匹配：整曲 RMS 只能保证两首歌整体一样响，无法反映
  // "上一曲尾奏已经变安静、下一曲开头却是高潮"的瞬时落差。这里取 A 的 overlap 段实际电平
  // 与 B 进入段实际电平（按整曲匹配增益 bodyGain 换算后）的比值作为下一曲进入时的额外增益，
  // 原生在 overlap 起点先按该增益贴合上一曲尾奏电平，再随 overlap 平滑回到 1.0；
  // 提交后 B 仍保持整曲匹配增益，因此过渡与切歌后的响度连续、无跳变。
  const bodyGain = Math.min(1.55, Math.max(0.65, levelRatio));
  let incomingEntryGain = 1;
  let entryGainLog: Record<string, number> | undefined;
  if (enhanced) {
    const tailLevel = measureWindowLevel(
      outgoing,
      outStartMs,
      Math.min(outgoing.endMs, outStartMs + handoverDurationMs * outgoingRate * 0.6),
    );
    const headLevel = measureWindowLevel(
      incoming,
      inStartMs,
      Math.min(incoming.endMs, inStartMs + handoverDurationMs * 0.6),
    );
    incomingEntryGain =
      Math.round(
        Math.min(1.5, Math.max(0.55, tailLevel / Math.max(1e-4, headLevel * bodyGain))) * 1000,
      ) / 1000;
    entryGainLog = {
      tailLevel: Math.round(tailLevel * 1e4) / 1e4,
      headLevel: Math.round(headLevel * 1e4) / 1e4,
      bodyGain: Math.round(bodyGain * 1000) / 1000,
      incomingEntryGain,
    };
  }

  // Section 6.2 拍同步回声：延迟 = outgoing 拍长（110–900ms），ios26 关闭
  const outgoingDelayMs =
    preset.outgoingDelayBeats > 0
      ? Math.min(
          preset.outgoingDelayMaxMs,
          Math.max(preset.outgoingDelayMinMs, outgoingBeatMs * preset.outgoingDelayBeats),
        )
      : 0;
  const proDsp: AutoMixProDspPlan = {
    preset: preset.id,
    subBassSwap: preset.subBassSwap,
    subBassCrossoverHz: preset.subBassCrossoverHz,
    subBassDepth: preset.subBassDepth,
    filterSweep: preset.filterSweep,
    sweepStartHz: preset.sweepStartHz,
    sweepEndHz: preset.sweepEndHz,
    sweepQ: preset.sweepQ,
    loopEnabled: allowLoop,
    loopBeatMs: Math.min(900, Math.max(280, beatPeriodMs)),
    loopRepetitions: allowLoop ? preset.loopRepetitions : 0,
    reverbWet: useReverbDelay ? preset.reverbWet : Math.max(0.05, preset.reverbWet),
    delayWet: useReverbDelay ? preset.delayWet : 0,
    delayMs: Math.min(600, Math.max(180, beatPeriodMs * 0.5)),
    effectLeadRatio,
    outgoingTailRatio,
    preRollHandoffRatio,
    outgoingDelayFeedback: preset.outgoingDelayFeedback,
    outgoingDelayWet: preset.outgoingDelayWet,
    outgoingDelayMs,
    enhanced,
    incomingEntryGain: enhanced ? incomingEntryGain : undefined,
  };

  if (enhanced) {
    playerLog.info("AutoMix Pro 尾奏与计划", {
      lyricEndMs: vocalTailStartMs,
      tailBudgetMs,
      outStartMs: finalOutStartMs,
      outLimitMs,
      totalDurationMs,
      outgoingRate,
      useModels: options.useModels,
      modelStems: stems != null,
      ...entryGainLog,
    });
  }
  if (options.useModels) {
    playerLog.info("AutoMix Pro 模型分析耗时", {
      beatMs: Math.round(beatMs),
      stemsMs: Math.round(stemsMs),
      totalMs: Math.round(performance.now() - modelStartAt),
      modelStems: stems != null,
    });
  }

  return {
    outStartMs: finalOutStartMs,
    inStartMs,
    durationMs: totalDurationMs,
    outgoingRate,
    levelRatio,
    envelopes,
    strategy,
    proDsp,
    stems,
    modelBacked: models.beat,
    armStartMs: enhanced ? finalOutStartMs : undefined,
  };
};
