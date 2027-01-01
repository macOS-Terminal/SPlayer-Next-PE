import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { app } from "electron";
import { playerLog } from "@main/utils/logger";
import { automixCacheDir, automixDirs } from "@main/utils/paths";
import { AUTOMIX_WORKER } from "./assets";

let pending: Promise<unknown> = Promise.resolve();
const shutdown = new AbortController();
/** 同会话已通过模型前向校验的模型键集合，避免每首切歌重复执行校验推理 */
const validatedModels = new Set<string>();
/** 跨会话校验凭证：模型/校验向量/worker 均未变化时，重启应用也无需重跑整段探测前向 */
let validationStamps: Record<string, string> | undefined;
let validationStampFile: string | undefined;
app.once("before-quit", () => shutdown.abort());

/**
 * 读取磁盘上记录的模型校验凭证
 * @returns 模型键到文件指纹的映射
 */
const loadValidationStamps = (): Record<string, string> => {
  if (validationStamps) return validationStamps;
  validationStamps = {};
  try {
    if (!automixCacheDir) return validationStamps;
    validationStampFile = path.join(automixCacheDir, "validated-models.json");
    const raw = JSON.parse(readFileSync(validationStampFile, "utf8")) as unknown;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      for (const [key, value] of Object.entries(raw)) {
        if (typeof value === "string") validationStamps[key] = value;
      }
    }
  } catch {
    // 首次运行、缓存缺失或损坏时按需要重新校验
  }
  return validationStamps;
};

/**
 * 解析推理 worker 可执行文件路径：优先使用运行时目录下的本地自编译覆盖版本
 * （`automix-worker.local.exe`，Windows），不存在时回退官方组件下载的 `automix-worker.exe`。
 * 本地覆盖版放在同一目录可直接复用组件包里的 onnxruntime.dll，且不改动官方组件文件。
 * @returns worker 可执行文件绝对路径
 */
const resolveAutoMixWorkerPath = (): string => {
  const localName =
    process.platform === "win32" ? "automix-worker.local.exe" : "automix-worker.local";
  const candidate = path.join(automixDirs.runtime, localName);
  try {
    if (existsSync(candidate)) return candidate;
  } catch {
    // 路径探测失败时使用官方组件
  }
  return path.join(automixDirs.runtime, AUTOMIX_WORKER);
};

/**
 * 生成模型校验指纹：应用版本、模型文件、校验向量与推理 worker 任一变化都会重新校验
 * @param kind - 节拍或声部分离模型
 * @param modelPath - 模型文件路径
 * @returns 指纹字符串；文件暂不可访问时为空
 */
const modelValidationStamp = (kind: "beat" | "demucs", modelPath: string): string => {
  try {
    if (!automixCacheDir) return "";
    const model = statSync(modelPath);
    const check = statSync(modelPath.replace(/\.onnx$/, ".check.json"));
    const workerPath = resolveAutoMixWorkerPath();
    const worker = statSync(workerPath);
    let version = "";
    try {
      version = app.getVersion?.() ?? "";
    } catch {
      version = "";
    }
    return [
      version,
      kind,
      modelPath,
      workerPath,
      model.size,
      Math.round(model.mtimeMs),
      check.size,
      Math.round(check.mtimeMs),
      worker.size,
      Math.round(worker.mtimeMs),
    ].join("|");
  } catch {
    return "";
  }
};

/**
 * 记录已经通过前向校验的模型，下次启动直接跳过探测推理
 * @param key - 模型键
 * @param stamp - 当前文件指纹
 */
const persistValidationStamp = (key: string, stamp: string): void => {
  if (!stamp || !automixCacheDir) return;
  try {
    const stamps = loadValidationStamps();
    stamps[key] = stamp;
    if (!validationStampFile)
      validationStampFile = path.join(automixCacheDir, "validated-models.json");
    mkdirSync(automixCacheDir, { recursive: true });
    const temp = `${validationStampFile}.part`;
    try {
      writeFileSync(temp, JSON.stringify(stamps));
      renameSync(temp, validationStampFile);
    } catch {
      writeFileSync(validationStampFile, JSON.stringify(stamps));
    }
  } catch {
    // 缓存目录不可写时退回仅本会话有效
  }
};

/**
 * 为推理子进程计算线程上限：按物理核估算，让 8565U 这类 4 核 8 线程低配本用满
 * 4 个物理核的矩阵算力，同时子进程保持低于普通优先级，实时音频与界面可随时抢占；
 * 2 核以下设备只给 1 线程，避免推理把系统拖住
 * @returns 推荐的最大算子线程数
 */
const computeWorkerThreads = (): number => {
  const logical = os.availableParallelism?.() ?? os.cpus().length;
  const physical = Math.max(1, Math.ceil(logical / 2));
  if (physical <= 2) return 1;
  return Math.min(4, physical);
};

/**
 * 顺序运行模型任务，旧进程退出前不启动下一次分析
 * @param signal - 当前预载代次的取消信号
 * @param task - 包含输入导出和进程关闭的完整任务
 * @returns 当前任务的结果，排队期间取消时直接拒绝
 */
export const runAutoMixTask = <T>(signal: AbortSignal, task: () => Promise<T>): Promise<T> => {
  const result = pending.then(() => {
    shutdown.signal.throwIfAborted();
    signal.throwIfAborted();
    return task();
  });
  pending = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
};

/**
 * 在独立分析进程推理有限窗口，关闭后才归还任务所有权和模型内存
 * @param kind - 节拍或声部分离模型
 * @param windows - 本次任务的临时输入输出文件
 * @param signal - 当前预载代次的取消信号
 * @returns 每个窗口的紧凑元数据，音频和预测张量通过临时文件传递
 */
export const runAutoMixModel = <T>(
  kind: "beat" | "demucs",
  windows: { input: string; output: string }[],
  signal: AbortSignal,
): Promise<T[]> => {
  if (!windows.length) return Promise.resolve([]);
  return new Promise((resolve, reject) => {
    const combined = AbortSignal.any([signal, shutdown.signal]);
    if (combined.aborted) {
      reject(combined.reason);
      return;
    }
    const modelPath = path.join(
      automixDirs[kind],
      kind === "beat" ? "beat-this.onnx" : "htdemucs.onnx",
    );
    const validationKey = `${kind}:${modelPath}`;
    const maxThreads = computeWorkerThreads();
    const stamp = modelValidationStamp(kind, modelPath);
    const skipValidate =
      validatedModels.has(validationKey) ||
      (stamp !== "" && loadValidationStamps()[validationKey] === stamp);
    const child = spawn(resolveAutoMixWorkerPath(), [], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        OMP_NUM_THREADS: String(maxThreads),
        OPENBLAS_NUM_THREADS: String(maxThreads),
        MKL_NUM_THREADS: String(maxThreads),
        // 仅在分析进程存活期间允许自旋等待，减少 OpenMP/ORT 线程屏障唤醒延迟
        OMP_WAIT_POLICY: "ACTIVE",
      },
    });
    if (typeof child.pid === "number") {
      try {
        os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
      } catch {
        // 子进程已退出或权限受限时忽略
      }
    }
    let stdout = "";
    let stderr = "";
    let failure: Error | undefined;
    child.once("error", (error) => {
      failure ??= error;
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      combined.removeEventListener("abort", abort);
      const error =
        failure ?? (code === 0 ? undefined : new Error(stderr || `AutoMix exited: ${code}`));
      if (error) reject(error);
      else {
        try {
          const result = JSON.parse(stdout) as {
            windows: T[];
            memoryMb: number;
            seconds: number;
            backend: "DirectML" | "CPU";
          };
          if (result.windows.length !== windows.length) throw new Error("分析窗口数量不匹配");
          if (!skipValidate) persistValidationStamp(validationKey, stamp);
          if (validatedModels.size >= 8) validatedModels.clear();
          validatedModels.add(validationKey);
          playerLog.info(kind === "beat" ? "AutoMix 节拍分析完成" : "AutoMix 声部分离完成", {
            memoryMb: result.memoryMb,
            seconds: Math.round(result.seconds * 1000) / 1000,
            backend: result.backend,
          });
          resolve(result.windows);
        } catch (reason) {
          reject(reason);
        }
      }
    });
    /**
     * 等待子进程关闭文件后再结算，防止取消后继续占用 Windows 临时文件
     * @param error - 取消或终止原因
     */
    const stop = (error: Error): void => {
      failure ??= error;
      child.kill();
    };
    /** 取消当前预载对应的模型进程 */
    const abort = (): void => stop(new Error("AutoMix 分析已取消"));
    const timer = setTimeout(() => stop(new Error("AutoMix 分析超时")), 120_000);
    combined.addEventListener("abort", abort, { once: true });
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += String(chunk);
      if (stdout.length > 256_000) stop(new Error("AutoMix 分析输出超出限制"));
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + String(chunk)).slice(-8192);
    });
    child.stdin.on("error", () => {});
    child.stdin.end(
      JSON.stringify({
        kind,
        model: modelPath,
        windows,
        maxThreads,
        skipValidate,
        // 低配机器核显（如 UHD 620）不参与推理，统一使用 CPU 并限制线程数，避免抢占音频与界面
        cpuOnly: true,
      }),
    );
  });
};
