import { arrangeAutoMix, arrangeAutoMixBridge, INCOMING, STEM } from "./arrangement";
import type { AutoMixCandidate } from "./planner";
import type { AutoMixArrangement, AutoMixProfile } from "@shared/types/automix";

/** 有限窗口的人声强度，低电平垫唱和分离串音不等同于完整主唱 */
export interface VocalActivity {
  startMs: number;
  weights: number[];
}

/**
 * 用分离人声与原曲的相对电平估计活动区间，忽略短暂串音
 * @param profile - 原曲的有限电平档案
 * @param levels - 分离窗口内每百毫秒的人声电平
 * @param startMs - 分离窗口的绝对毫秒起点
 * @returns 音源绝对时间轴上的人声强度
 */
export const measureVocalActivity = (
  profile: Pick<AutoMixProfile, "startMs" | "levels">,
  levels: number[],
  startMs: number,
): VocalActivity => {
  const sorted = [...levels].sort((left, right) => left - right);
  const reference = Math.max(0.01, sorted[Math.floor(sorted.length * 0.9)] ?? 0);
  const threshold = Math.max(0.003, reference * 0.06);
  const n = levels.length;
  const weights = new Array<number>(n);
  for (let index = 0; index < n; index++) {
    const level = levels[index];
    const at = Math.floor((startMs + index * 100 - profile.startMs) / 100);
    const mix = profile.levels[at] ?? 0;
    weights[index] =
      level < threshold || mix < 0.003
        ? 0
        : Math.min(1, (level / reference) ** 2) * Math.min(1, level / (mix * 0.45));
  }
  for (let index = 0; index < n; index++) {
    if (weights[index] < 0.08) continue;
    const start = index;
    while (index + 1 < n) {
      const lookEnd = Math.min(n, index + 4);
      let hasActive = false;
      for (let k = index + 1; k < lookEnd; k++) {
        if (weights[k] >= 0.08) {
          hasActive = true;
          break;
        }
      }
      if (!hasActive) break;
      index++;
    }
    if (index - start < 2) {
      weights.fill(0, start, index + 1);
    }
  }
  return { startMs, weights };
};

/**
 * 测量被跳过或压低的等效主唱时长，微弱垫唱的代价低于持续主唱
 * @param activity - 音频实测的人声强度
 * @param startMs - 音源绝对起点
 * @param endMs - 音源绝对终点
 * @returns 按人声强度加权的毫秒数
 */
export const vocalExposure = (activity: VocalActivity, startMs: number, endMs: number): number => {
  if (endMs <= startMs || activity.weights.length === 0) return 0;
  const first = Math.max(0, Math.floor((startMs - activity.startMs) / 100));
  const last = Math.min(activity.weights.length, Math.ceil((endMs - activity.startMs) / 100));
  let sum = 0;
  for (let index = first; index < last; index++) {
    const at = activity.startMs + index * 100;
    const overlap = Math.min(endMs, at + 100) - Math.max(startMs, at);
    if (overlap > 0) sum += activity.weights[index] * overlap;
  }
  return sum;
};

/**
 * 依据收句和实际起音安排对拍路径的两路人声
 * 使用前缀和将候选窗口的人声损失判定优化至 O(1)
 * @param plan - 已选中的背景衔接
 * @param outgoing - 当前曲音频人声活动
 * @param incoming - 下一曲音频人声活动
 * @param beatMs - 混音时间轴上的拍长
 * @returns 保持背景编排的人声交接计划
 */
export const arrangeVocalHandoff = (
  plan: AutoMixArrangement,
  outgoing: VocalActivity,
  incoming: VocalActivity,
  beatMs = 500,
): AutoMixArrangement => {
  const fadeMs = Math.min(plan.durationMs, Math.max(400, Math.min(900, beatMs * 1.5)));
  const voices = [outgoing, incoming].map((activity, side) => {
    const cells: Array<{ time: number; weight: number }> = [];
    const cue = side ? plan.inStartMs : plan.outStartMs;
    const rate = side ? 1 : plan.outgoingRate;
    for (let index = 0; index < activity.weights.length; index++) {
      const weight = activity.weights[index];
      if (weight <= 0) continue;
      const time = (activity.startMs + index * 100 + 50 - cue) / rate;
      if (time >= 0 && time < plan.durationMs) {
        cells.push({ time, weight });
      }
    }
    return cells;
  });

  // 预计算 incoming 人声权重前缀和，使每步 center 循环中的人声曝光查询为 O(1)
  const inWeights = incoming.weights;
  const inPrefix = new Float64Array(inWeights.length + 1);
  for (let i = 0; i < inWeights.length; i++) {
    inPrefix[i + 1] = inPrefix[i] + inWeights[i] * 100;
  }
  const fastIncomingExposure = (rangeStartMs: number, rangeEndMs: number): number => {
    if (rangeEndMs <= rangeStartMs || inWeights.length === 0) return 0;
    const relStart = rangeStartMs - incoming.startMs;
    const relEnd = rangeEndMs - incoming.startMs;
    const first = Math.max(0, Math.floor(relStart / 100));
    const last = Math.min(inWeights.length, Math.ceil(relEnd / 100));
    if (first >= last) return 0;
    let total = inPrefix[last] - inPrefix[first];
    const firstAt = incoming.startMs + first * 100;
    if (rangeStartMs > firstAt) {
      total -= inWeights[first] * Math.min(100, rangeStartMs - firstAt);
    }
    const lastIdx = last - 1;
    const lastEnd = incoming.startMs + lastIdx * 100 + 100;
    if (rangeEndMs < lastEnd) {
      total -= inWeights[lastIdx] * Math.min(100, lastEnd - rangeEndMs);
    }
    return Math.max(0, total);
  };

  let best = { score: Infinity, startMs: 0, endMs: fadeMs };
  const halfPi = Math.PI * 0.5;
  for (let center = 0; center <= plan.durationMs + 50; center += 100) {
    const startMs = Math.max(0, Math.min(plan.durationMs - fadeMs, center - fadeMs / 2));
    const endMs = startMs + fadeMs;
    // 允许少量前句取舍，避免通过压低下一首整段主唱来制造交接空间
    if (fastIncomingExposure(plan.inStartMs, plan.inStartMs + endMs) > 1500) continue;
    let score = Math.abs(center - plan.durationMs * 0.5) * 0.002;
    for (let side = 0; side < 2; side++) {
      const cells = voices[side];
      for (let i = 0; i < cells.length; i++) {
        const { time, weight } = cells[i];
        const phase = Math.max(0, Math.min(1, (time - startMs) / fadeMs));
        const gain = side ? Math.sin(phase * halfPi) : Math.cos(phase * halfPi);
        const midSin = Math.sin(phase * Math.PI);
        // 呼吸间隙优先，避免在人声最强的字音中间完成淡化
        score += weight * (1 - gain * gain + midSin * midSin) * 100;
      }
    }
    if (score < best.score) best = { score, startMs, endMs };
  }
  const envelopes = [...plan.envelopes];
  envelopes[STEM.vocals] = { startMs: best.startMs, endMs: best.endMs };
  envelopes[STEM.vocals + INCOMING] = { startMs: best.startMs, endMs: best.endMs };
  return { ...plan, envelopes };
};

/**
 * 保留既有对拍编排，并拒绝依赖大段压低主唱才能成立的交接
 * @param plan - 已通过节奏检查的计划
 * @param profiles - 两路有限音乐档案
 * @param voices - 与分离窗口对应的主唱活动
 * @returns 可执行计划及两路等效主唱损失，冲突无法消除时不返回计划
 */
export const refineAutoMixVocals = (
  plan: AutoMixCandidate,
  profiles: AutoMixProfile[],
  voices: VocalActivity[],
): { plan?: AutoMixArrangement; vocalLossMs: number[] } => {
  if (plan.strategy === "bridge") {
    const bridged = arrangeVocalHandoff(
      arrangeAutoMixBridge(plan, profiles[1]),
      voices[0],
      voices[1],
    );
    const vocalLossMs = measureAutoMixVocalLoss(bridged, voices);
    if (vocalLossMs.some((loss) => loss > 1000)) return { vocalLossMs };
    return { plan: bridged, vocalLossMs };
  }
  const beat = Math.max(profiles[0].periodMs! / plan.outgoingRate, profiles[1].periodMs!);
  let result = arrangeVocalHandoff(
    arrangeAutoMix(plan, profiles[0], profiles[1]),
    voices[0],
    voices[1],
    beat,
  );
  const lostTail = vocalExposure(
    voices[0],
    plan.outStartMs + result.envelopes[STEM.vocals].endMs * plan.outgoingRate,
    plan.outStartMs + plan.durationMs * plan.outgoingRate,
  );
  const duration = Math.max(
    Math.ceil(6000 / (beat * 4)) * beat * 4,
    Math.round(plan.durationMs / (beat * 8)) * beat * 4,
  );
  const outStartMs = plan.outStartMs + (plan.durationMs - duration) * plan.outgoingRate;
  // 缩短仅限仍在可靠拍网内的乐句，不能悄悄改成原速桥接
  if (
    lostTail > 1500 &&
    duration < plan.durationMs &&
    outStartMs + beat * 4 * plan.outgoingRate <= profiles[0].gridEndMs! + profiles[0].periodMs!
  ) {
    result = arrangeVocalHandoff(
      arrangeAutoMix({ ...plan, outStartMs, durationMs: duration }, profiles[0], profiles[1]),
      voices[0],
      voices[1],
      beat,
    );
  }
  const vocalLossMs = measureAutoMixVocalLoss(result, voices);
  if (vocalLossMs.some((loss) => loss > 1000)) return { vocalLossMs };
  return { plan: result, vocalLossMs };
};

/**
 * 累计实际增益丢失的人声，包括选点之前已检测到的唱句
 * @param plan - 将执行的声部包络
 * @param voices - 两路人声证据，下一曲应覆盖全部候选入口
 * @returns 两路按声部强度加权的主唱损失毫秒数
 */
export const measureAutoMixVocalLoss = (
  plan: AutoMixArrangement,
  voices: VocalActivity[],
): number[] =>
  voices.map((activity, side) => {
    const cue = side ? plan.inStartMs : plan.outStartMs;
    const rate = side ? 1 : plan.outgoingRate;
    const span = plan.envelopes[STEM.vocals + (side ? INCOMING : 0)];
    const invSpan = 1 / (span.endMs - span.startMs);
    const halfPi = Math.PI * 0.5;
    let sum = 0;
    for (let index = 0; index < activity.weights.length; index++) {
      const weight = activity.weights[index];
      if (weight <= 0) continue;
      const sourceAt = activity.startMs + index * 100 + 50;
      const time = (sourceAt - cue) / rate;
      if (!side && time < 0) continue;
      if (side && time >= plan.durationMs) continue;
      // 下一曲入口之前已检测到的唱句也计入损失，不能通过后移入口逃避检查
      const phase = Math.max(0, Math.min(1, (time - span.startMs) * invSpan));
      const gain = side ? Math.sin(phase * halfPi) : Math.cos(phase * halfPi);
      sum += weight * (1 - gain * gain) * 100;
    }
    return sum;
  });
