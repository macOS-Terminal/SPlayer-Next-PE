import { spawn } from "node:child_process";
import { constants as osConstants, setPriority } from "node:os";
import { join, resolve } from "node:path";
import { playerLog } from "@main/utils/logger";
import { isPackaged, resourcesRoot } from "@main/utils/runtime";

export type VocalSeparator = ReturnType<typeof createVocalSeparator>;
export type VocalWorkerBackend = "unknown" | "cpu" | "gpu";

export interface VocalSeparatorOptions {
  /** 覆盖 ORT 算子内并行线程数 */
  intraThreads?: number;
  /** 是否开启 ORT 自旋等待 */
  allowSpinning?: boolean;
  /** 收到子进程上报推理后端（cpu/gpu）时的回调 */
  onBackendDetected?: (backend: VocalWorkerBackend) => void;
}

/**
 * 创建可中断的独立推理进程，在同一进程上连续提交播放窗口
 * @param modelDirectory - 已校验的模型和动态库目录
 * @param options - 线程数、自旋开关与后端探测回调
 * @returns 一次处理一个窗口的分离器
 */
export const createVocalSeparator = (
  modelDirectory: string,
  options: VocalSeparatorOptions = {},
) => {
  const binary = process.platform === "win32" ? "vocal-worker.exe" : "vocal-worker";
  const root =
    isPackaged() || process.env.SPLAYER_RESOURCES_PATH
      ? join(resourcesRoot(), "native")
      : resolve(process.env.CARGO_TARGET_DIR ?? "target", "release");
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (process.platform === "win32") {
    env.PATH = `${modelDirectory};${process.env.PATH ?? ""}`;
  }
  if (options.intraThreads != null) {
    env.VOCAL_INTRA_THREADS = String(options.intraThreads);
  }
  if (options.allowSpinning != null) {
    env.VOCAL_SPINNING = options.allowSpinning ? "1" : "0";
  }
  const child = spawn(join(root, binary), [modelDirectory], {
    windowsHide: true,
    cwd: modelDirectory,
    env,
  });
  let lowPriority = false;
  let backend: VocalWorkerBackend = "unknown";
  let receiveBuf = new Uint8Array(0);
  let expectedBytes = 0;
  let received = 0;
  let closed: Error | undefined;
  let pending: PromiseWithResolvers<Float32Array> | undefined;

  /**
   * 调整推理子进程优先级：前台活跃分离保持正常优先级以保障响应，后台预计算降为低优先级避免抢占 UI
   * @param low - 是否切换为低于正常优先级
   */
  const setLowPriority = (low: boolean): void => {
    if (lowPriority === low || closed || !child.pid) return;
    lowPriority = low;
    try {
      setPriority(
        child.pid,
        low ? osConstants.priority.PRIORITY_BELOW_NORMAL : osConstants.priority.PRIORITY_NORMAL,
      );
    } catch {
      // 部分受限环境不允许调整进程优先级，忽略即可
    }
  };

  /**
   * 结束当前请求并回收进程，超时后即使原生推理仍阻塞也不能占用工作集
   * @param reason - 请求终止的原因
   */
  const stop = (reason: Error): void => {
    if (closed) return;
    closed = reason;
    pending?.reject(closed);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  };

  child.on("error", () => stop(new Error("人声分离进程异常")));
  child.stdin.on("error", stop);
  child.stdout.on("error", stop);
  child.stderr.on("data", (chunk: Buffer) => {
    const text = chunk.toString().trim();
    if (!text) return;
    for (const line of text.split(/\r?\n/)) {
      const match = line.match(/\[vocal-worker\]\s+ready\s+backend=(cpu|gpu)/);
      if (match) {
        backend = match[1] as VocalWorkerBackend;
        options.onBackendDetected?.(backend);
        continue;
      }
      if (line.trim()) playerLog.warn("人声分离", line.trim());
    }
  });
  child.on("exit", (code, signal) => stop(new Error(`人声分离进程已退出 (${signal ?? code})`)));
  child.stdout.on("data", (chunk: Buffer) => {
    if (!pending || received + chunk.length > expectedBytes)
      return stop(new Error("人声分离进程输出无效"));
    receiveBuf.set(chunk, received);
    received += chunk.length;
    if (received === expectedBytes) {
      // 从复用的接收缓冲切出本次结果，避免每次推理分配 2 MB 临时字节缓冲触发 GC 抖动
      const copy = new Float32Array(expectedBytes / 4);
      copy.set(new Float32Array(receiveBuf.buffer, 0, expectedBytes / 4));
      pending.resolve(copy);
    }
  });

  return {
    /** 当前进程是否正在推理中 */
    isBusy: () => Boolean(pending),
    /** 当前进程是否已退出或关闭 */
    isClosed: () => Boolean(closed),
    /** 返回已探测到的推理后端 */
    getBackend: () => backend,
    /**
     * 分离一个可包含重叠上下文的立体声窗口
     * @param pcm - 44.1 kHz 交错双声道采样
     * @returns 与输入等长的人声估计
     */
    async separate(pcm: Float32Array): Promise<Float32Array> {
      if (closed) throw closed;
      if (pending) throw new Error("人声分离进程正在处理上一窗口");
      pending = Promise.withResolvers<Float32Array>();
      const timeout = setTimeout(() => stop(new Error("人声分离推理超时")), 60_000);
      try {
        expectedBytes = pcm.byteLength;
        if (receiveBuf.byteLength < expectedBytes) {
          receiveBuf = new Uint8Array(expectedBytes);
        }
        received = 0;
        const header = Buffer.allocUnsafe(4);
        header.writeUInt32LE(pcm.length / 2);
        child.stdin.write(header);
        child.stdin.write(Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));
        return await pending.promise;
      } finally {
        clearTimeout(timeout);
        pending = undefined;
      }
    },
    /**
     * 动态调整推理进程优先级
     * @param low - 是否为后台预计算低优先级
     */
    setLowPriority,
    /** 终止在途推理并释放模型 */
    close() {
      stop(new Error("人声分离已取消"));
    },
  };
};
