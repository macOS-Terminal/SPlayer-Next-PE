import { rm, stat } from "node:fs/promises";
import type { AutoMixPlan, AutoMixProfile } from "@shared/types/automix";
import type { AnalysisTrack } from "./analysisHost";
import { runAutoMixTask } from "./inference";
import { MAX_SEPARATION_MS, separateAutoMixStems } from "./stems";
import { measureVocalActivity, refineAutoMixVocals } from "./vocals";
import { measureMixWindow } from "./features";
import { playerLog } from "@main/utils/logger";
import type { AutoMixCandidate } from "./planner";

/** 只保留最近四对交接的磁盘窗口，不缓存 PCM 或模型张量 */
const completed = new Map<string, { plan: AutoMixPlan; directory: string | null }>();

/**
 * 分析实际声部，唱句完整时安排分层对拍
 * @param candidate - 对拍候选
 * @param tracks - 两路实际音源
 * @param profiles - 可复用的首尾分析证据
 * @param currentEndMs - 当前曲目或 CUE 的有效终点
 * @param signal - 当前预载的取消信号
 * @returns 依据实际声部活动编排的计划，唱句会被截断时为空
 */
export const enhanceAutoMixPlan = (
  candidate: AutoMixCandidate,
  tracks: AnalysisTrack[],
  profiles: AutoMixProfile[],
  currentEndMs: number,
  signal: AbortSignal,
): Promise<AutoMixPlan | undefined> =>
  runAutoMixTask(signal, async () => {
    const identities = await Promise.all(
      tracks.map(async (track) => {
        const info = await stat(track.source);
        return [track.source, info.size, info.mtimeMs, info.ctimeMs];
      }),
    );
    const key = JSON.stringify([identities, candidate, currentEndMs]);
    signal.throwIfAborted();
    const cached = completed.get(key);
    if (cached) return cached.plan;
    const ranges = profiles.map((profile, index) => {
      const start = index ? candidate.inStartMs : candidate.outStartMs;
      // 下一曲从原始入口起分离，收紧前后缓冲至 650ms 以显著降低 Demucs 推理耗时
      const entry = index ? Math.min(start, profile.firstAudibleMs - 100) : start;
      return {
        startMs: Math.max(profile.startMs, entry - 650),
        endMs: Math.min(
          profile.endMs,
          start + candidate.durationMs * (index ? 1 : candidate.outgoingRate) + 650,
        ),
      };
    });
    if (ranges.some((range) => range.endMs - range.startMs > MAX_SEPARATION_MS)) {
      playerLog.info("AutoMix 跳过区间超出声部分离窗口，不做混音");
      return undefined;
    }
    const separation = await separateAutoMixStems(tracks, ranges, signal);
    const { directory, windows, frames, vocals } = separation;
    const voices = profiles.map((profile, index) =>
      measureVocalActivity(profile, vocals[index], windows[index].startMs),
    );
    const { plan, vocalLossMs } = refineAutoMixVocals(candidate, profiles, voices);
    if (!plan) {
      if (directory) await rm(directory, { recursive: true, force: true });
      playerLog.info("AutoMix 交接会截断唱句，不做混音", {
        vocalLossMs: vocalLossMs.map(Math.round),
      });
      return undefined;
    }
    const stem = (index: number) => ({
      path: windows[index].output,
      startMs: windows[index].startMs,
      frames: frames[index],
    });
    const span = plan.durationMs;
    const outgoing = measureMixWindow(
      profiles[0],
      plan.outStartMs,
      plan.outStartMs + span * plan.outgoingRate,
    ).level;
    const incoming = measureMixWindow(profiles[1], plan.inStartMs, plan.inStartMs + span).level;
    // 在对数域融合交接窗口电平比（70%）与歌曲主体电平比（30%），保证同响度曲目严格为 1.0，避免尾奏偏弱导致响度跳变
    const outBody = measureMixWindow(profiles[0], profiles[0].startMs, profiles[0].bodyEndMs).level;
    const inBody = measureMixWindow(
      profiles[1],
      profiles[1].firstAudibleMs,
      profiles[1].endMs,
    ).level;
    const windowRatio = Math.max(0.25, Math.min(4, incoming / Math.max(0.005, outgoing)));
    const bodyRatio = Math.max(0.25, Math.min(4, inBody / Math.max(0.005, outBody)));
    const matchedRatio = Math.pow(windowRatio, 0.7) * Math.pow(bodyRatio, 0.3);
    const result: AutoMixPlan = {
      ...plan,
      levelRatio: Math.max(0.5, Math.min(2, matchedRatio)),
      stems: { outgoing: stem(0), incoming: stem(1) },
    };
    await Promise.all(
      windows.map((window) => (window.input ? rm(window.input, { force: true }) : undefined)),
    );
    completed.set(key, { plan: result, directory });
    while (completed.size > 4) {
      const oldest = completed.keys().next().value!;
      const entry = completed.get(oldest)!;
      completed.delete(oldest);
      if (entry.directory) await rm(entry.directory, { recursive: true, force: true });
    }
    return result;
  });
