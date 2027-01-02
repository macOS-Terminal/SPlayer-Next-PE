import { createHash } from "node:crypto";
import path from "node:path";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { getEngine } from "@main/services/engine";
import { playerLog } from "@main/utils/logger";
import { automixCacheDir, automixDirs } from "@main/utils/paths";
import type { JsAutoMixFeatures } from "@splayer/audio-engine";
import type { AutoMixProfile } from "@shared/types/automix";
import { getAutoMixComponentStatus } from "./components";
import { runAutoMixModel, runAutoMixTask } from "./inference";
import { createAutoMixProfile } from "./features";

/** 节拍模型的固定输出帧数（29.76 秒）与梅尔维度 */
const MODEL_FRAMES = 1488;
const MEL_BINS = 128;

/** 节拍模型分析选项 */
export interface AnalyzeAutoMixOptions {
  /**
   * 仅对曲尾/曲首有效区域跑一段 29.76 秒节拍推理（Pro 模式使用）：
   * 曲尾窗口对齐到最后可听位置之后 0.5 秒，曲首窗口对齐到首次可听位置之前 0.2 秒，
   * 既覆盖固件动态时间规则的最大跨度，又把每首曲子的节拍前向次数从 2 次降为 1 次
   */
  compactBeats?: boolean;
  /** iOS 27 Pro 专属：曲尾分析窗口秒数（40~90），覆盖歌词结束后的伴奏段重拍 */
  windowSeconds?: number;
  /** 歌词结束位置，用于把紧凑节拍推理窗口对齐到歌词尾声与后续伴奏 */
  lyricEndMs?: number;
  /** iOS 27 Pro 专属：按梅尔输入哈希持久化 Beat This! 输出，重启后同曲对零推理 */
  beatCache?: boolean;
}

/** 复用最近二十四个紧凑档案（LRU），不保留频谱、PCM 或模型张量 */
const MAX_PROFILE_CACHE = 48;
const cache = new Map<string, AutoMixProfile>();

export interface AnalysisTrack {
  source: string;
  startMs: number;
  endMs?: number;
  tail: boolean;
}

/**
 * 按需分析两曲的首尾窗口，模型完成或取消后立即归还进程内存
 * @param tracks - 当前曲尾和下一曲头的本地音源范围
 * @param signal - 本次预载的取消信号
 * @returns 可用档案，组件缺失或不足模型上下文时为空
 */
export const analyzeAutoMixTracks = (
  tracks: AnalysisTrack[],
  signal: AbortSignal,
  options: AnalyzeAutoMixOptions = {},
): Promise<AutoMixProfile[] | null> =>
  runAutoMixTask(signal, async () => {
    const components = await getAutoMixComponentStatus();
    const missing = components.models.filter((model) => model.state !== "ready");
    if (missing.length) {
      playerLog.info(
        `AutoMix 组件未就绪：${missing.map((model) => model.id).join("、")}，请在设置中安装`,
      );
      return null;
    }
    if (tracks.some((track) => track.source.includes("://"))) return null;
    const keys = await Promise.all(
      tracks.map(async (track) => {
        const info = await stat(track.source);
        return JSON.stringify([
          options.compactBeats ? "pro-compact" : "pro",
          options.windowSeconds ?? 40,
          track,
          info.size,
          info.mtimeMs,
          info.ctimeMs,
        ]);
      }),
    );
    signal.throwIfAborted();
    const profiles = keys.map((key) => {
      const hit = cache.get(key);
      if (hit) {
        // 命中后刷新为最新，形成真 LRU 淘汰
        cache.delete(key);
        cache.set(key, hit);
        return hit;
      }
      return null;
    });
    const pending = profiles.flatMap((profile, index) => (profile ? [] : [index]));
    if (!pending.length) return profiles as AutoMixProfile[];
    await mkdir(automixCacheDir, { recursive: true });
    const directory = await mkdtemp(path.join(automixCacheDir, "beats-"));
    try {
      const prepared = await Promise.all(
        pending.map(async (index) => {
          signal.throwIfAborted();
          const track = tracks[index];
          const feature = await getEngine().analyzeAutoMix(
            track.source,
            track.startMs / 1000,
            track.endMs == null ? undefined : track.endMs / 1000,
            track.tail,
            options.windowSeconds,
          );
          const { mel, ...metadata } = feature;
          const totalFrames = Math.floor(mel.length / MEL_BINS);
          if (totalFrames < MODEL_FRAMES) return null;
          const input = path.join(directory, `${index}.mel`);
          const output = path.join(directory, `${index}.beats`);
          let startFrame = 0;
          let frames = totalFrames;
          if (options.compactBeats && totalFrames > MODEL_FRAMES) {
            const startMs = metadata.startSeconds * 1000;
            const target = track.tail
              ? options.lyricEndMs != null
                ? (options.lyricEndMs - startMs) / 20 - MODEL_FRAMES * 0.35
                : (metadata.lastAudibleSeconds * 1000 + 500 - startMs) / 20 - MODEL_FRAMES
              : (metadata.firstAudibleSeconds * 1000 - 200 - startMs) / 20;
            startFrame = Math.max(0, Math.min(totalFrames - MODEL_FRAMES, Math.round(target)));
            frames = MODEL_FRAMES;
          }
          const startSample = startFrame * MEL_BINS;
          const endSample = startSample + frames * MEL_BINS;
          const slice = mel.subarray(startSample, endSample);
          await writeFile(input, Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength));
          return {
            metadata,
            startFrame,
            totalFrames,
            window: { input, output, frames },
          };
        }),
      );
      if (prepared.some((item) => item == null)) return null;
      const valid = prepared as {
        metadata: Omit<JsAutoMixFeatures, "mel">;
        startFrame: number;
        totalFrames: number;
        window: { input: string; output: string; frames: number };
      }[];
      const features = valid.map((item) => item.metadata);
      const windows = valid.map((item) => item.window);
      const useBeatCache = options.beatCache === true && options.compactBeats === true;
      const cacheDir = useBeatCache ? path.join(automixCacheDir, "beat-cache") : "";
      const cachePaths = new Array<string>(windows.length).fill("");
      const modelWindows = useBeatCache ? ([] as typeof windows) : windows;
      if (useBeatCache) await mkdir(cacheDir, { recursive: true });
      let modelStamp = "";
      if (useBeatCache) {
        try {
          const model = await stat(path.join(automixDirs.beat, "beat-this.onnx"));
          modelStamp = `${model.size}:${model.mtimeMs}`;
        } catch {
          modelStamp = "unknown";
        }
      }
      for (let offset = 0; offset < windows.length; offset++) {
        const win = windows[offset];
        if (!useBeatCache) continue;
        // 缓存键必须由梅尔输入的真实内容生成：win.input 位于每次随机命名的临时目录，
        // 若把路径拼进哈希，重启后永远无法命中（跨会话缓存形同虚设）
        const melBytes = await readFile(win.input);
        const hash = createHash("sha256").update(modelStamp).update(melBytes).digest("hex");
        const file = path.join(cacheDir, `${hash}.beats`);
        cachePaths[offset] = file;
        try {
          const cached = await stat(file);
          if (cached.size === win.frames * 8) {
            win.output = file;
            continue;
          }
        } catch {
          // 缓存未命中，交由 Beat This! 推理
        }
        modelWindows.push(win);
      }
      await runAutoMixModel("beat", modelWindows, signal);
      if (useBeatCache && modelWindows.length) {
        // 约束持久化节拍缓存数量，避免长期使用占满磁盘（按名字升序淘汰最旧哈希）
        try {
          const files = (await readdir(cacheDir)).filter((name) => name.endsWith(".beats"));
          if (files.length > 128) {
            for (const name of files.slice(0, files.length - 128)) {
              await rm(path.join(cacheDir, name), { force: true });
            }
          }
        } catch {
          // 清理失败不影响本次分析
        }
      }
      for (const [offset, index] of pending.entries()) {
        const data = await readFile(windows[offset].output);
        if (useBeatCache && cachePaths[offset] && windows[offset].output !== cachePaths[offset]) {
          const part = `${cachePaths[offset]}.part`;
          await writeFile(part, data);
          await rename(part, cachePaths[offset]);
        }
        const expectedFrames = windows[offset].frames;
        if (data.byteLength !== expectedFrames * 8) throw new Error("节拍预测帧数不匹配");
        const scores = new Float32Array(data.buffer, data.byteOffset, data.byteLength / 4);
        let fullScores = scores;
        if (valid[offset].startFrame > 0 || valid[offset].totalFrames > expectedFrames) {
          fullScores = new Float32Array(valid[offset].totalFrames * 2).fill(-1000);
          fullScores.set(scores, valid[offset].startFrame * 2);
        }
        const profile = createAutoMixProfile(features[offset], fullScores, tracks[index].tail);
        cache.set(keys[index], profile);
        profiles[index] = profile;
      }
      while (cache.size > MAX_PROFILE_CACHE) cache.delete(cache.keys().next().value!);
      return profiles as AutoMixProfile[];
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
