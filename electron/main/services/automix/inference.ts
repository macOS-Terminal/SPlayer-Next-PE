import { spawn, type ChildProcess } from "node:child_process";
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

/** 常驻分析进程的空闲回收时间：超过该时间没有新请求则退出，释放模型内存与 CPU */
const RESIDENT_IDLE_MS = 120_000;
/** 常驻能力探测超时：探测阶段会关闭 stdin，旧版 worker 解析失败会立即退出，超时仅兜底 */
const PROBE_TIMEOUT_MS = 6_000;
/** 单次模型请求超时（与旧一次性进程保持一致） */
const REQUEST_TIMEOUT_MS = 120_000;
/** 输出上限：保护主进程不被异常输出撑爆内存 */
const OUTPUT_LIMIT = 256_000;

/** 已确认支持常驻行协议的 worker 可执行文件集合 */
const residentSupported = new Set<string>();
/** 已确认不支持常驻协议的 worker 可执行文件集合，后续直接走一次性调用 */
const unsupportedResident = new Set<string>();

/** 模型请求回包：窗口元数据、内存峰值、耗时与执行后端 */
interface WorkerReply<T> {
  windows: T[];
  memoryMb?: number;
  seconds?: number;
  backend?: string;
  persistent?: boolean;
}

/** 常驻分析进程状态：一行 JSON 请求对应一行 JSON 回包 */
interface ResidentWorker {
  key: string;
  child: ChildProcess;
  buffer: string;
  stderr: string;
  exited: boolean;
  idle: NodeJS.Timeout | null;
  pending: { resolve: (value: unknown) => void; reject: (error: Error) => void } | null;
}

/** 常驻进程当前实例：同一时刻只保留一个（worker 内部最多缓存节拍与分离两个会话） */
let residentSlot: ResidentWorker | undefined;

/** 常驻进程意外退出：上层可回退一次性调用重试 */
class ResidentExitError extends Error {}

/** 常驻协议异常：上层不再尝试常驻 */
class WorkerProtocolError extends Error {}

/** 常驻进程返回的业务错误（如模型校验失败、窗口无效）：直接上报，不重试 */
class WorkerResponseError extends Error {}

/** 请求超时：不重试，避免二次长时间占用 CPU */
class AutoMixTimeout extends Error {}

/** 探测结果：支持常驻、回退一次性（可携带尚未使用的子进程）或已取消 */
type ProbeResult =
  { kind: "supported" } | { kind: "fallback"; child?: ChildProcess } | { kind: "aborted" };

shutdown.signal.addEventListener("abort", () => {
  if (residentSlot) stopResident(residentSlot, new ResidentExitError("应用退出"));
});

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
 * 生成模型/worker 文件签名：任一文件被替换（组件升级）时重建常驻进程，避免沿用旧会话
 * @param file - 文件路径
 * @returns 大小与修改时间组成的签名；不可访问时为空
 */
const fileSignature = (file: string): string => {
  try {
    const info = statSync(file);
    return `${info.size}:${Math.round(info.mtimeMs)}`;
  } catch {
    return "";
  }
};

/**
 * 生成常驻进程缓存键：worker、线程数与 beat/demucs 模型文件任一变化都会换进程
 * @param workerPath - worker 可执行文件
 * @param maxThreads - 线程上限
 * @returns 常驻进程键
 */
const residentKey = (workerPath: string, maxThreads: number): string =>
  [
    workerPath,
    maxThreads,
    fileSignature(workerPath),
    fileSignature(path.join(automixDirs.beat, "beat-this.onnx")),
    fileSignature(path.join(automixDirs.demucs, "htdemucs.onnx")),
  ].join("|");

/**
 * 启动推理子进程并降低其调度优先级
 * @param workerPath - worker 可执行文件
 * @param maxThreads - 线程上限
 * @returns 已创建的子进程
 */
const spawnWorker = (workerPath: string, maxThreads: number): ChildProcess => {
  const child = spawn(workerPath, [], {
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      OMP_NUM_THREADS: String(maxThreads),
      OPENBLAS_NUM_THREADS: String(maxThreads),
      MKL_NUM_THREADS: String(maxThreads),
      // 仅分析进程存活期间允许自旋等待，减少 OpenMP/ORT 线程屏障唤醒延迟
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
  return child;
};

/**
 * 停止常驻进程并结算在途请求
 * @param resident - 要停止的常驻进程
 * @param error - 拒绝当前在途请求的原因
 */
const stopResident = (resident: ResidentWorker, error?: Error): void => {
  if (resident.idle) {
    clearTimeout(resident.idle);
    resident.idle = null;
  }
  if (residentSlot === resident) residentSlot = undefined;
  const waiting = resident.pending;
  resident.pending = null;
  const alive = !resident.exited;
  resident.exited = true;
  if (alive) {
    try {
      resident.child.stdin?.end?.();
    } catch {
      // stdin 已关闭时忽略
    }
    try {
      resident.child.kill();
    } catch {
      // 进程已退出时忽略
    }
  }
  if (waiting) waiting.reject(error ?? new ResidentExitError("AutoMix 分析进程已关闭"));
};

/**
 * 常驻进程空闲计时：到期后退出，释放模型内存
 * @param resident - 常驻进程
 */
const scheduleIdle = (resident: ResidentWorker): void => {
  if (resident.exited) return;
  if (resident.idle) clearTimeout(resident.idle);
  const timer: NodeJS.Timeout = setTimeout(() => {
    resident.idle = null;
    if (!resident.exited && !resident.pending && residentSlot === resident) {
      stopResident(resident);
    }
  }, RESIDENT_IDLE_MS);
  timer.unref?.();
  resident.idle = timer;
};

/**
 * 消费常驻进程的标准输出：按行解析 JSON 回包并结算当前请求
 * @param resident - 常驻进程
 * @param chunk - 新到达的输出片段
 */
const consumeResident = (resident: ResidentWorker, chunk: Buffer): void => {
  resident.buffer += String(chunk);
  if (resident.buffer.length > OUTPUT_LIMIT) {
    stopResident(resident, new WorkerProtocolError("AutoMix 分析输出超出限制"));
    return;
  }
  let newline = resident.buffer.indexOf("\n");
  while (newline >= 0) {
    const line = resident.buffer.slice(0, newline).trim();
    resident.buffer = resident.buffer.slice(newline + 1);
    if (line) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        parsed = undefined;
      }
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        if (typeof record.error === "string") {
          stopResident(resident, new WorkerResponseError(record.error));
        } else {
          const waiting = resident.pending;
          resident.pending = null;
          waiting?.resolve(parsed);
        }
      }
    }
    newline = resident.buffer.indexOf("\n");
  }
};

/**
 * 注册或复用常驻进程：模型/worker 更新或线程数变化时重建
 * @param workerPath - worker 可执行文件
 * @param maxThreads - 线程上限
 * @param combined - 合并后的取消信号
 * @returns 可用的常驻进程
 */
const ensureResident = (
  workerPath: string,
  maxThreads: number,
  combined: AbortSignal,
): ResidentWorker => {
  if (combined.aborted) throw combined.reason;
  const key = residentKey(workerPath, maxThreads);
  if (residentSlot) {
    if (!residentSlot.exited && residentSlot.key === key) {
      if (residentSlot.idle) {
        clearTimeout(residentSlot.idle);
        residentSlot.idle = null;
      }
      return residentSlot;
    }
    stopResident(residentSlot, new ResidentExitError("AutoMix 分析配置已变更"));
  }
  const child = spawnWorker(workerPath, maxThreads);
  if (typeof child.stdin?.write !== "function") {
    try {
      child.kill();
    } catch {
      // 进程已退出时忽略
    }
    throw new WorkerProtocolError("AutoMix 分析进程不支持常驻协议");
  }
  const resident: ResidentWorker = {
    key,
    child,
    buffer: "",
    stderr: "",
    exited: false,
    idle: null,
    pending: null,
  };
  const finalize = (error: Error | undefined, code: number | null): void => {
    if (resident.idle) {
      clearTimeout(resident.idle);
      resident.idle = null;
    }
    const waiting = resident.pending;
    resident.pending = null;
    resident.exited = true;
    if (residentSlot === resident) residentSlot = undefined;
    if (waiting) {
      waiting.reject(
        error ??
          new ResidentExitError(
            resident.stderr.trim() || `AutoMix 分析进程退出: ${code ?? "未知"}`,
          ),
      );
    }
  };
  child.once("error", (error: Error) => finalize(error, null));
  child.once("close", (code: number | null) => finalize(undefined, code));
  child.stderr?.on("data", (chunk: Buffer) => {
    resident.stderr = (resident.stderr + String(chunk)).slice(-8192);
  });
  child.stdout?.on("data", (chunk: Buffer) => consumeResident(resident, chunk));
  child.stdin?.on("error", () => {});
  residentSlot = resident;
  return resident;
};

/**
 * 探测 worker 是否支持常驻行协议：写入单行 probe 并关闭 stdin，新版会回写
 * `{"persistent":true}` 后正常退出，旧版解析失败退出或超时；未走行协议时直接复用
 * 该子进程执行一次性调用，避免重复启动进程
 * @param workerPath - worker 可执行文件
 * @param maxThreads - 线程上限
 * @param combined - 合并后的取消信号
 * @returns 探测结果
 */
const probeResident = (
  workerPath: string,
  maxThreads: number,
  combined: AbortSignal,
): ProbeResult | Promise<ProbeResult> => {
  let child: ChildProcess;
  try {
    child = spawnWorker(workerPath, maxThreads);
  } catch {
    return { kind: "fallback" };
  }
  if (combined.aborted) {
    try {
      child.kill();
    } catch {
      // 进程已退出时忽略
    }
    return { kind: "aborted" };
  }
  if (typeof child.stdin?.write !== "function") {
    // 无法按行写入（如受限环境或测试桩）：同步跳过探测，直接复用该进程
    // 执行一次性调用，保证只启动一次子进程且保持同步写入行为
    return { kind: "fallback", child };
  }
  return new Promise((resolve) => {
    let out = "";
    let settled = false;
    const cleanup = (kill: boolean): void => {
      clearTimeout(timer);
      combined.removeEventListener("abort", onAbort);
      child.removeListener("error", onError);
      child.removeListener("close", onClose);
      child.stdout?.removeListener("data", onData);
      child.stderr?.removeListener("data", onIgnore);
      if (kill) {
        try {
          child.kill();
        } catch {
          // 进程已退出时忽略
        }
      }
    };
    const settle = (result: ProbeResult, kill: boolean): void => {
      if (settled) return;
      settled = true;
      cleanup(kill);
      resolve(result);
    };
    const onAbort = (): void => settle({ kind: "aborted" }, true);
    const onError = (): void => settle({ kind: "fallback" }, false);
    const onClose = (): void =>
      settle({ kind: out.includes('"persistent":true') ? "supported" : "fallback" }, false);
    const onData = (chunk: Buffer): void => {
      out = (out + String(chunk)).slice(-4096);
      if (out.includes('"persistent":true')) settle({ kind: "supported" }, true);
    };
    const onIgnore = (): void => {};
    child.once("error", onError);
    child.once("close", onClose);
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onIgnore);
    child.stdin?.on("error", onIgnore);
    combined.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => settle({ kind: "fallback" }, true), PROBE_TIMEOUT_MS);
    try {
      child.stdin?.end('{"probe":true}\n');
    } catch {
      settle({ kind: "fallback" }, true);
    }
  });
};

/**
 * 向常驻进程发送一行请求并等待一行回包；取消或超时立即回收进程
 * @param resident - 常驻进程
 * @param payload - 请求体
 * @param combined - 合并后的取消信号
 * @returns 解析后的回包
 */
const exchange = <T>(
  resident: ResidentWorker,
  payload: unknown,
  combined: AbortSignal,
): Promise<WorkerReply<T>> =>
  new Promise((resolve, reject) => {
    if (resident.exited) {
      reject(new ResidentExitError("AutoMix 分析进程已退出"));
      return;
    }
    if (resident.pending) {
      reject(new Error("AutoMix 分析进程忙"));
      return;
    }
    if (combined.aborted) {
      reject(combined.reason);
      return;
    }
    if (resident.idle) {
      clearTimeout(resident.idle);
      resident.idle = null;
    }
    let settled = false;
    const settle = (action: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      combined.removeEventListener("abort", onAbort);
      if (resident.pending === handle) resident.pending = null;
      scheduleIdle(resident);
      action();
    };
    const handle = {
      resolve: (value: unknown): void => settle(() => resolve(value as WorkerReply<T>)),
      reject: (error: Error): void => settle(() => reject(error)),
    };
    const onAbort = (): void => {
      const error = new Error("AutoMix 分析已取消");
      settle(() => reject(error));
      stopResident(resident, error);
    };
    const timer = setTimeout(() => {
      const error = new AutoMixTimeout("AutoMix 分析超时");
      settle(() => reject(error));
      stopResident(resident, error);
    }, REQUEST_TIMEOUT_MS);
    combined.addEventListener("abort", onAbort, { once: true });
    resident.pending = handle;
    let line: string;
    try {
      line = `${JSON.stringify(payload)}\n`;
    } catch (error) {
      settle(() => reject(error instanceof Error ? error : new Error(String(error))));
      return;
    }
    try {
      resident.child.stdin?.write(line, (error?: Error | null) => {
        if (!error) return;
        const failure = new ResidentExitError(error.message || "AutoMix 分析写入失败");
        settle(() => reject(failure));
        stopResident(resident, failure);
      });
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      settle(() => reject(failure));
      stopResident(resident, failure);
    }
  });

/**
 * 一次性调用：启动独立分析进程、写入完整请求并等待进程退出后读取结果；
 * 兼容未升级的官方 worker（不支持常驻行协议）
 * @param workerPath - worker 可执行文件
 * @param maxThreads - 线程上限
 * @param payload - 请求体
 * @param combined - 合并后的取消信号
 * @param existing - 探测阶段已创建且尚未使用的子进程
 * @returns 解析后的回包
 */
const runOneShot = <T>(
  workerPath: string,
  maxThreads: number,
  payload: Record<string, unknown>,
  combined: AbortSignal,
  existing?: ChildProcess,
): Promise<WorkerReply<T>> =>
  new Promise((resolve, reject) => {
    const child = existing ?? spawnWorker(workerPath, maxThreads);
    let stdout = "";
    let stderr = "";
    let failure: Error | undefined;
    child.once("error", (error: Error) => {
      failure ??= error;
    });
    child.once("close", (code: number | null) => {
      clearTimeout(timer);
      combined.removeEventListener("abort", abort);
      const error =
        failure ?? (code === 0 ? undefined : new Error(stderr || `AutoMix exited: ${code}`));
      if (error) reject(error);
      else {
        try {
          resolve(JSON.parse(stdout) as WorkerReply<T>);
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
    const timer = setTimeout(() => stop(new Error("AutoMix 分析超时")), REQUEST_TIMEOUT_MS);
    combined.addEventListener("abort", abort, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += String(chunk);
      if (stdout.length > OUTPUT_LIMIT) stop(new Error("AutoMix 分析输出超出限制"));
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + String(chunk)).slice(-8192);
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(JSON.stringify(payload));
  });

/**
 * 接受模型回包：校验窗口数量、落盘校验凭证并记录日志
 * @param context - 本次请求上下文
 * @param reply - worker 回包
 * @returns 每个窗口的紧凑元数据
 */
const acceptReply = <T>(
  context: {
    kind: "beat" | "demucs";
    windows: { input: string; output: string }[];
    validationKey: string;
    stamp: string;
    skipValidate: boolean;
  },
  reply: WorkerReply<T>,
): T[] => {
  if (!Array.isArray(reply.windows) || reply.windows.length !== context.windows.length) {
    throw new Error("分析窗口数量不匹配");
  }
  if (!context.skipValidate) persistValidationStamp(context.validationKey, context.stamp);
  if (validatedModels.size >= 8) validatedModels.clear();
  validatedModels.add(context.validationKey);
  playerLog.info(context.kind === "beat" ? "AutoMix 节拍分析完成" : "AutoMix 声部分离完成", {
    memoryMb: reply.memoryMb,
    seconds: Math.round((reply.seconds ?? 0) * 1000) / 1000,
    backend: reply.backend,
  });
  return reply.windows;
};

/** 模型执行上下文：请求参数与校验信息 */
interface ModelContext {
  kind: "beat" | "demucs";
  windows: { input: string; output: string }[];
  payload: Record<string, unknown>;
  validationKey: string;
  stamp: string;
  skipValidate: boolean;
  workerPath: string;
  maxThreads: number;
  combined: AbortSignal;
}

/**
 * 通过常驻进程执行一次请求；常驻意外退出或协议异常时返回 undefined 供上层回退一次性
 * @param workerPath - worker 可执行文件
 * @param maxThreads - 线程上限
 * @param payload - 请求体
 * @param combined - 合并后的取消信号
 * @returns 回包；需要回退一次性时为空
 */
const exchangeViaResident = async <T>(
  workerPath: string,
  maxThreads: number,
  payload: Record<string, unknown>,
  combined: AbortSignal,
): Promise<WorkerReply<T> | undefined> => {
  try {
    const resident = ensureResident(workerPath, maxThreads, combined);
    return await exchange<T>(resident, payload, combined);
  } catch (error) {
    if (combined.aborted) throw combined.reason;
    if (error instanceof AutoMixTimeout || error instanceof WorkerResponseError) throw error;
    if (error instanceof WorkerProtocolError) unsupportedResident.add(workerPath);
    // 常驻意外退出或协议异常时回退一次性调用，保证本次分析仍能完成
    return undefined;
  }
};

/**
 * 依次尝试常驻进程与一次性进程执行模型请求
 * @param context - 模型执行上下文
 * @returns 每个窗口的紧凑元数据
 */
const performModel = async <T>(context: ModelContext): Promise<T[]> => {
  const { workerPath, maxThreads, payload, combined } = context;
  let reply: WorkerReply<T> | undefined;
  let reusedChild: ChildProcess | undefined;
  if (!unsupportedResident.has(workerPath)) {
    if (residentSupported.has(workerPath)) {
      reply = await exchangeViaResident<T>(workerPath, maxThreads, payload, combined);
    } else {
      const probed = probeResident(workerPath, maxThreads, combined);
      const probe = probed instanceof Promise ? await probed : probed;
      if (probe.kind === "aborted" || combined.aborted) throw combined.reason;
      if (probe.kind === "supported") {
        residentSupported.add(workerPath);
        reply = await exchangeViaResident<T>(workerPath, maxThreads, payload, combined);
      } else {
        // 旧版 worker：后续不再探测，直接一次性调用；若探测阶段已创建空闲子进程则复用
        unsupportedResident.add(workerPath);
        reusedChild = probe.child;
      }
    }
  }
  if (reply === undefined) {
    reply = await runOneShot<T>(workerPath, maxThreads, payload, combined, reusedChild);
  }
  return acceptReply<T>(context, reply);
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
 * 在分析进程推理有限窗口：优先复用常驻进程与已加载的模型会话，空闲回收或
 * 旧版 worker 不支持常驻时回退独立一次性进程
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
  const combined = AbortSignal.any([signal, shutdown.signal]);
  if (combined.aborted) return Promise.reject(combined.reason);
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
  const workerPath = resolveAutoMixWorkerPath();
  const payload = {
    kind,
    model: modelPath,
    windows,
    maxThreads,
    skipValidate,
    // 低配机器核显（如 UHD 620）不参与推理，统一使用 CPU 并限制线程数，避免抢占音频与界面
    cpuOnly: true,
    persistent: true,
  };
  return performModel<T>({
    kind,
    windows,
    payload,
    validationKey,
    stamp,
    skipValidate,
    workerPath,
    maxThreads,
    combined,
  });
};
