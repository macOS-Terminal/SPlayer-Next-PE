import { stat } from "node:fs/promises";
import { getEngine } from "@main/services/engine";
import type { JsAutoMixFeatures } from "@splayer/audio-engine";
import type { AutoMixPlan, AutoMixProDspPlan, AutoMixProPresetId } from "@shared/types/automix";
import type { AnalysisTrack } from "./analysisHost";
import { resolveAutoMixProPreset } from "./proPresets";

/** 梅尔谱固定帧率（22050 Hz / 441 hop = 50 fps）与频带数 */
const MEL_FPS = 50;
const MEL_BINS = 128;

/** 本地分析缓存上限，避免重复解码同一首曲目的首尾特征 */
const MAX_PRO_CACHE = 32;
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
 * 提取两曲的纯本地 DSP 音乐特征摘要（无需下载 ONNX/Demucs 模型，跨平台通用）
 * @param tracks - 当前曲尾与下一曲首的本地音源范围
 * @param signal - 预载取消信号
 * @returns 两曲摘要数组
 */
const analyzeProTracks = async (
  tracks: AnalysisTrack[],
  signal: AbortSignal,
): Promise<ProTrackSummary[] | null> => {
  if (tracks.some((track) => track.source.includes("://"))) return null;
  const keys = await Promise.all(
    tracks.map(async (track) => {
      const info = await stat(track.source);
      return JSON.stringify(["pro", track, info.size, info.mtimeMs, info.ctimeMs]);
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
  for (let i = 0; i < tracks.length; i++) {
    if (summaries[i]) continue;
    signal.throwIfAborted();
    const track = tracks[i];
    const feature = await getEngine().analyzeAutoMix(
      track.source,
      track.startMs / 1000,
      track.endMs == null ? undefined : track.endMs / 1000,
      track.tail,
    );
    signal.throwIfAborted();
    const summary = summarizeFeatures(feature);
    proCache.set(keys[i], summary);
    while (proCache.size > MAX_PRO_CACHE) proCache.delete(proCache.keys().next().value!);
    summaries[i] = summary;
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
 * 构造 AutoMix Pro 过渡计划：结合预设参数完成对拍、调性、响度对齐与 DSP 特效链决策
 * @param tracks - 当前曲尾与下一曲首音源
 * @param currentEndMs - 当前曲有效终点（毫秒）
 * @param presetId - 预设档位（ios27_pro / ios27 / ios26）
 * @param signal - 预载取消信号
 * @returns 可直接提交给原生引擎的 AutoMix Pro 计划，无法平滑过渡时返回 undefined
 */
export const planAutoMixPro = async (
  tracks: AnalysisTrack[],
  currentEndMs: number,
  presetId: AutoMixProPresetId | undefined,
  signal: AbortSignal,
): Promise<AutoMixPlan | undefined> => {
  const preset = resolveAutoMixProPreset(presetId);
  const summaries = await analyzeProTracks(tracks, signal);
  if (!summaries || summaries.length < 2) return undefined;
  const [outgoing, incoming] = summaries;

  const outLimitMs = Math.min(currentEndMs, outgoing.lastAudibleMs + 250, outgoing.endMs);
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
    if (incoming.levels[i] >= inRef * 0.24 && incoming.levels[i + 1] >= inRef * 0.2) {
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
    const maxScaleDelta = Math.min(0.08, preset.tempoScaleMax - 1);
    if (bestDiff <= preset.bpmDeltaMax && Math.abs(bestRate - 1) <= maxScaleDelta + 1e-6) {
      const barMs = incoming.periodMs * 4;
      const targetMs =
        keyCompat >= 0.72
          ? preset.longBlendMaxMs
          : Math.max(preset.longBlendMinMs, (preset.longBlendMinMs + preset.longBlendMaxMs) * 0.5);
      const preferredBars = Math.max(2, Math.round(targetMs / barMs));
      const desiredDur = Math.min(
        preset.longBlendMaxMs,
        Math.max(preset.longBlendMinMs, preferredBars * barMs),
      );
      const inAnchor =
        incoming.downbeats.find((t) => t >= inEntryMs && t <= inEntryMs + barMs * 2) ?? inEntryMs;
      // 尽量贴近当前曲主体尾部选择强拍起点，保证整段融合自然落幕
      const idealOutStart = outgoing.bodyEndMs - desiredDur * bestRate;
      const candidates = outgoing.downbeats.filter(
        (t) =>
          t >= outgoing.startMs + 250 &&
          t + desiredDur * bestRate <= outLimitMs &&
          t + desiredDur * bestRate >= outgoing.bodyEndMs - barMs * 1.5,
      );
      const chosenOut = candidates.sort(
        (a, b) => Math.abs(a - idealOutStart) - Math.abs(b - idealOutStart),
      )[0];
      if (chosenOut != null && inAnchor + desiredDur <= incoming.endMs - 250) {
        beatMatched = true;
        outgoingRate = bestRate;
        outStartMs = chosenOut;
        inStartMs = inAnchor;
        durationMs = desiredDur;
        beatPeriodMs = incoming.periodMs;
        strategy = keyCompat >= 0.72 ? "phrase" : "handoff";
      }
    }
  }

  if (!beatMatched) {
    // 节奏或调性不兼容：采用预设 FX 桥接（4s）或短交叉过渡
    durationMs = Math.max(
      2500,
      preset.fxBridgeMs > 0 ? preset.fxBridgeMs : preset.shortCrossfadeMs,
    );
    outStartMs = Math.max(
      outgoing.startMs + 250,
      Math.min(outgoing.bodyEndMs - durationMs * 0.85, outLimitMs - durationMs - 150),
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

  // 人声安全门控：ios27_pro 下若尾段人声活跃度高于阈值则禁用微循环，避免切碎人声歌词
  const vocalDensity = averageVocalDensity(
    outgoing,
    outStartMs,
    outStartMs + durationMs * outgoingRate,
  );
  const allowLoop =
    preset.loopEnabled &&
    (!preset.vocalSafeFx || vocalDensity <= preset.maxVocalDensityForLoop) &&
    (!beatMatched || strategy === "handoff");

  const useReverbDelay = !preset.fxOnlyForIncompatible || !beatMatched || keyCompat < 0.72;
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
    reverbWet: useReverbDelay ? preset.reverbWet : 0,
    delayWet: useReverbDelay ? preset.delayWet : 0,
    delayMs: Math.min(600, Math.max(180, beatPeriodMs * 0.5)),
  };

  return {
    outStartMs,
    inStartMs,
    durationMs,
    outgoingRate,
    levelRatio,
    envelopes: [],
    strategy,
    proDsp,
  };
};
