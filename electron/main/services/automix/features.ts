import type { JsAutoMixFeatures } from "@splayer/audio-engine";
import type { AutoMixProfile } from "@shared/types/automix";
import { measureBeatPeriod, pickBeatPeaks } from "./beats";

/**
 * 测量实际候选片段的有效电平与音级分布，避免残响和空前奏支配决策
 * @param profile - 有限分析档案
 * @param startMs - 片段绝对起点
 * @param endMs - 片段绝对终点
 * @returns 有效电平与归一化音级能量
 */
export const measureMixWindow = (
  profile: AutoMixProfile,
  startMs: number,
  endMs: number,
): { level: number; chroma: number[] } => {
  const first = Math.max(0, Math.floor((startMs - profile.startMs) / 100));
  const last = Math.min(profile.levels.length, Math.ceil((endMs - profile.startMs) / 100));
  const levels = profile.levels.slice(first, last).sort((left, right) => left - right);
  const level = Math.max(0.001, levels[Math.floor(levels.length * 0.65)] ?? 0);
  const chroma = Array<number>(12).fill(0);
  const gate = level * 0.25;
  for (let index = first; index < last; index++) {
    if (profile.levels[index] < gate) continue;
    const base = index * 12;
    for (let pitch = 0; pitch < 12; pitch++) chroma[pitch] += profile.chroma[base + pitch];
  }
  const norm = Math.hypot(...chroma);
  if (norm > 0) for (let pitch = 0; pitch < 12; pitch++) chroma[pitch] /= norm;
  return { level, chroma };
};

/** 在有序拍点数组中二分查找距 target 最近的拍点 */
const findNearestBeat = (beats: number[], target: number): number => {
  let lo = 0;
  let hi = beats.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (beats[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && Math.abs(beats[lo - 1] - target) <= Math.abs(beats[lo] - target)) {
    return beats[lo - 1];
  }
  return beats[lo];
};

/**
 * 将原生频谱和模型预测转换为有限的音乐档案，不保留模型输入
 * 使用前缀和与二分搜索将新奇度曲线与重拍吸附从 O(N²) 降至 O(N)，零中间数组切片分配
 * @param features - 原生窗口特征，时间单位为秒
 * @param scores - 交错排列的拍点和重拍预测
 * @param tail - 是否优先使用靠近曲尾的稳定节拍
 * @returns 使用绝对毫秒时间的选点证据
 */
export const createAutoMixProfile = (
  features: Omit<JsAutoMixFeatures, "mel">,
  scores: Float32Array,
  tail = false,
): AutoMixProfile => {
  const startMs = features.startSeconds * 1000;
  const levels = Array.from(features.levels);
  const n = levels.length;
  const sorted = [...levels].sort((left, right) => left - right);
  const threshold = Math.max(0.001, (sorted[Math.floor(sorted.length * 0.8)] ?? 0) * 0.25);
  let bodyEnd = -1;
  let run = 0;
  for (let index = 0; index < n; index++) {
    run = levels[index] >= threshold ? run + 1 : 0;
    if (run >= 3) bodyEnd = index + 1;
  }

  // 单遍拆分交错的拍点与重拍得分，避免 scores.filter() 两次全量遍历与 GC 分配
  const half = scores.length >> 1;
  const beatScores = new Float32Array(half);
  const downbeatScores = new Float32Array(half);
  for (let i = 0; i < half; i++) {
    beatScores[i] = scores[i * 2];
    downbeatScores[i] = scores[i * 2 + 1];
  }
  const beats = pickBeatPeaks(beatScores).map((time) => time + startMs);
  const rawDownbeats = pickBeatPeaks(downbeatScores);
  const period = measureBeatPeriod(beats, tail);
  let snap = (beat: number): number => beat;
  const { periodMs, gridStartMs, gridEndMs } = period;
  if (periodMs && gridStartMs != null && gridEndMs != null) {
    let originSum = 0;
    let gridCount = 0;
    for (let i = 0; i < beats.length; i++) {
      const beat = beats[i];
      if (beat >= gridStartMs && beat <= gridEndMs) {
        originSum += beat - gridCount * periodMs;
        gridCount++;
      }
    }
    if (gridCount > 0) {
      // 网格内的重拍落到整段拟合直线上，单拍的帧量化和前奏起音偏差不会传给对拍相位
      const origin = originSum / gridCount;
      snap = (beat) =>
        beat >= gridStartMs - 1 && beat <= gridEndMs + 1
          ? origin + Math.round((beat - origin) / periodMs) * periodMs
          : beat;
    }
  }

  const downbeatSet = new Set<number>();
  if (beats.length > 0) {
    for (let i = 0; i < rawDownbeats.length; i++) {
      const target = startMs + rawDownbeats[i];
      const nearest = findNearestBeat(beats, target);
      if (Math.abs(nearest - target) <= 80) {
        downbeatSet.add(snap(nearest));
      }
    }
  }
  const downbeats = [...downbeatSet];

  const chroma = Array.from(features.chroma);
  // 构建电平与 12 维音级的前缀和，将窗口差分计算从 O(N * 144) 降至 O(N * 12) 且零 slice 分配
  const levelPrefix = new Float64Array(n + 1);
  const chromaPrefix = new Float64Array((n + 1) * 12);
  for (let i = 0; i < n; i++) {
    levelPrefix[i + 1] = levelPrefix[i] + levels[i];
    const prevBase = i * 12;
    const nextBase = (i + 1) * 12;
    for (let p = 0; p < 12; p++) {
      chromaPrefix[nextBase + p] = chromaPrefix[prevBase + p] + (chroma[prevBase + p] ?? 0);
    }
  }

  const novelty = new Float64Array(n);
  const inv12 = 1 / 12;
  for (let index = 12; index + 12 < n; index++) {
    const preBase = (index - 12) * 12;
    const midBase = index * 12;
    const postBase = (index + 12) * 12;
    let distance = 0;
    for (let pitch = 0; pitch < 12; pitch++) {
      const beforeChroma = chromaPrefix[midBase + pitch] - chromaPrefix[preBase + pitch];
      const afterChroma = chromaPrefix[postBase + pitch] - chromaPrefix[midBase + pitch];
      const diff = (afterChroma - beforeChroma) * inv12;
      distance += diff * diff;
    }
    const beforeLevel = levelPrefix[index] - levelPrefix[index - 12];
    const afterLevel = levelPrefix[index + 12] - levelPrefix[index];
    novelty[index] =
      Math.sqrt(distance) +
      Math.min(2, Math.abs(Math.log((afterLevel + 0.01) / (beforeLevel + 0.01)))) * 0.3;
  }

  const boundaries: number[] = [];
  for (let index = 0; index < n; index++) {
    const value = novelty[index];
    if (value <= 0.35) continue;
    const lo = Math.max(0, index - 15);
    const hi = Math.min(n, index + 16);
    let isMax = true;
    for (let j = lo; j < hi; j++) {
      if (novelty[j] > value) {
        isMax = false;
        break;
      }
    }
    if (isMax) boundaries.push(startMs + index * 100);
  }

  return {
    startMs,
    endMs: features.endSeconds * 1000,
    firstAudibleMs: features.firstAudibleSeconds * 1000,
    lastAudibleMs: features.lastAudibleSeconds * 1000,
    bodyEndMs:
      bodyEnd < 0
        ? features.lastAudibleSeconds * 1000
        : Math.min(features.endSeconds * 1000, startMs + bodyEnd * 100),
    levels,
    chroma,
    boundaries,
    downbeats,
    ...period,
  };
};
