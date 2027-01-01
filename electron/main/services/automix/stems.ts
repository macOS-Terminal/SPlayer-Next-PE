import path from "node:path";
import { mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { getEngine } from "@main/services/engine";
import { automixCacheDir, automixDirs } from "@main/utils/paths";
import { playerLog } from "@main/utils/logger";
import type { AnalysisTrack } from "./analysisHost";
import { runAutoMixModel } from "./inference";
import { readStemCache, stemCacheKey, trimStemCache, writeStemCache } from "./stemCache";

/** 声部分离窗口上限，对应 worker 与引擎的 1_058_444 帧（44.1kHz 下 24 秒） */
export const MAX_SEPARATION_MS = 24_000;
/** 分离模型身份，模型升级后旧缓存自动失效 */
let modelTag: Promise<string> | undefined;
let workspace: Promise<void> | undefined;

/** 一组分离窗口的磁盘结果 */
export interface Separation {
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
 * 分离输出优先写入持久缓存，临时输入目录在全部写入成功后立即回收
 * @param tracks - 两路实际音源
 * @param ranges - 绝对毫秒窗口，第一项属于当前曲
 * @param signal - 当前预载的取消信号
 * @returns 分离结果，调用方负责删除临时输入（若存在）
 */
export const separateAutoMixStems = async (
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
    // 优先写入跨会话缓存；全部成功时输出改指向缓存文件，临时目录随后整体回收
    const cacheFiles = await Promise.all(
      keys.map((key, index) =>
        writeStemCache(key, windows[index].output, frames[index], vocals[index]),
      ),
    );
    if (cacheFiles.every((file) => file != null)) {
      await rm(directory, { recursive: true, force: true }).catch(() => {});
      return {
        directory: null,
        windows: windows.map((window, index) => ({
          input: "",
          output: cacheFiles[index]!,
          startMs: window.startMs,
          endMs: window.endMs,
        })),
        frames,
        vocals,
        cached: false,
      };
    }
    return {
      directory,
      windows: windows.map((window, index) => ({
        ...window,
        output: cacheFiles[index] ?? window.output,
      })),
      frames,
      vocals,
      cached: false,
    };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
};
