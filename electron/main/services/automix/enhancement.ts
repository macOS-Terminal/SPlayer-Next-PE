import path from "node:path";
import { mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { getEngine } from "@main/services/engine";
import { automixCacheDir, automixDirs } from "@main/utils/paths";
import type { AutoMixPlan, AutoMixProfile } from "@shared/types/automix";
import type { AnalysisTrack } from "./analysisHost";
import { runAutoMixModel, runAutoMixTask } from "./inference";
import { readStemCache, stemCacheKey, trimStemCache, writeStemCache } from "./stemCache";
import { measureVocalActivity, refineAutoMixVocals } from "./vocals";
import { measureMixWindow } from "./features";
import { playerLog } from "@main/utils/logger";
import type { AutoMixCandidate } from "./planner";

/** 只保留最近四对交接的磁盘窗口，不缓存 PCM 或模型张量 */
const completed = new Map<string, { plan: AutoMixPlan; directory: string | null }>();
let workspace: Promise<void> | undefined;
/** 声部分离窗口上限，对应 worker 与引擎的 1_058_444 帧（44.1kHz 下 24 秒） */
const MAX_SEPARATION_MS = 24_000;
/** 分离模型身份，模型升级后旧缓存自动失效 */
let modelTag: Promise<string> | undefined;

/** 一组分离窗口的磁盘结果 */
interface Separation {
  directory: string | null;
  windows: { input: string; output: string; startMs: number; endMs: number }[];
  frames: number[];
  vocals: number[][];
  cached: boolean;
}

/**
 * 读取分离模型文件身份，同一会话只统计一次
 * @returns 模型大小与修改时间拼成的标识
 */
const demucsTag = (): Promise<string> => {
  modelTag ??= stat(path.join(automixDirs.demucs, "htdemucs.onnx"))
    .then((info) => `${info.size}:${Math.round(info.mtimeMs)}`)
    .catch(() => "missing");
  return modelTag;
};

/**
 * 导出窗口并运行声部分离，命中缓存时直接复用上次结果
 * @param tracks - 两路实际音源
 * @param ranges - 绝对毫秒窗口，第一项属于当前曲
 * @param signal - 当前预载的取消信号
 * @returns 分离结果，调用方负责保留或删除目录
 */
const separate = async (
  tracks: AnalysisTrack[],
  ranges: { startMs: number; endMs: number }[],
  signal: AbortSignal,
): Promise<Separation> => {
  // 只清理上一会话遗留的临时窗口，跨会话复用的分离缓存保留
  workspace ??= mkdir(automixCacheDir, { recursive: true })
    .then(async () => {
      for (const name of await readdir(automixCacheDir)) {
        if (name === "stems") continue;
        await rm(path.join(automixCacheDir, name), { recursive: true, force: true }).catch(
          () => {},
        );
      }
    })
    .then(() => trimStemCache())
    .then(() => undefined);
  await workspace;
  const tag = await demucsTag();
  const keys = await Promise.all(
    ranges.map(async (range, index) => {
      const info = await stat(tracks[index].source);
      const identity = `${tracks[index].source}:${info.size}:${Math.round(info.mtimeMs)}`;
      return stemCacheKey(identity, range.startMs, range.endMs, tag);
    }),
  );
  const cached = await Promise.all(keys.map((key) => readStemCache(key)));
  if (cached.every((entry) => entry != null)) {
    playerLog.info("AutoMix 复用上次声部分离结果");
    return {
      directory: null,
      windows: ranges.map((range, index) => ({
        input: "",
        output: cached[index]!.file,
        startMs: range.startMs,
        endMs: range.endMs,
      })),
      frames: cached.map((entry) => entry!.frames),
      vocals: cached.map((entry) => entry!.vocals),
      cached: true,
    };
  }
  const directory = await mkdtemp(path.join(automixCacheDir, "mix-"));
  const windows = ranges.map((window, index) => ({
    input: path.join(directory, index + ".pcm"),
    output: path.join(directory, index + ".stems"),
    ...window,
  }));
  try {
    await Promise.all(
      windows.map(async (window, index) => {
        signal.throwIfAborted();
        await getEngine().exportAutoMixWindow(
          tracks[index === 0 ? 0 : 1].source,
          window.startMs / 1000,
          window.endMs / 1000,
          false,
          window.input,
        );
      }),
    );
    const results = await runAutoMixModel<{ structure: { vocals: number[] }; frames: number }>(
      "demucs",
      windows,
      signal,
    );
    const frames = results.map((result) => result.frames);
    const vocals = results.map((result) => result.structure.vocals);
    // 缓存写入失败不影响本次结果，下一对相同曲目再重算即可
    await Promise.all(
      keys.map((key, index) =>
        writeStemCache(key, windows[index].output, frames[index], vocals[index]),
      ),
    );
    return { directory, windows, frames, vocals, cached: false };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
};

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
    const separation = await separate(tracks, ranges, signal);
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
