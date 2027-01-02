import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises } from "@vue/test-utils";

const mocks = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: mocks.spawn, default: { spawn: mocks.spawn } }));
vi.mock("electron", () => ({ app: { once: vi.fn() } }));
vi.mock("@main/utils/logger", () => ({ playerLog: { info: vi.fn() } }));
vi.mock("./assets", () => ({ AUTOMIX_WORKER: "automix-worker.exe" }));
vi.mock("@main/utils/paths", () => ({
  automixCacheDir: undefined,
  automixDirs: { beat: "beat", demucs: "demucs", runtime: "runtime" },
}));

const windows = [{ input: "a.mel", output: "a.beats" }];

/** 创建行协议子进程桩：stdin 可写，stdout/stderr 可推送事件 */
const createLineChild = () =>
  Object.assign(new EventEmitter(), {
    pid: 999998,
    kill: vi.fn(),
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    stdin: Object.assign(new EventEmitter(), {
      write: vi.fn((_line: string, done?: (error?: Error | null) => void) => done?.()),
      end: vi.fn(),
    }),
  });

/** 读取 vi.fn 的调用记录 */
const callsOf = (fn: unknown): unknown[][] => (fn as { mock: { calls: unknown[][] } }).mock.calls;

describe("独立模型进程与串行任务", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.resetAllMocks();
  });

  it("旧模型取消后等待关闭再启动下一模型", async () => {
    const [firstChild, secondChild] = Array.from({ length: 2 }, () =>
      Object.assign(new EventEmitter(), {
        kill: vi.fn(),
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        stdin: Object.assign(new EventEmitter(), { end: vi.fn() }),
      }),
    );
    mocks.spawn.mockReturnValueOnce(firstChild).mockReturnValueOnce(secondChild);
    const { runAutoMixTask, runAutoMixModel } = await import("./inference");
    const controller = new AbortController();
    const first = runAutoMixTask(controller.signal, () =>
      runAutoMixModel("beat", windows, controller.signal),
    ).catch((error: Error) => error);
    await flushPromises();
    controller.abort();
    const signal = new AbortController().signal;
    const second = runAutoMixTask(signal, () => runAutoMixModel("demucs", windows, signal));
    await flushPromises();
    expect(mocks.spawn).toHaveBeenCalledOnce();
    expect(firstChild.kill).toHaveBeenCalledOnce();
    firstChild.emit("close", null);
    expect(await first).toBeInstanceOf(Error);
    await flushPromises();
    expect(mocks.spawn).toHaveBeenCalledTimes(2);
    secondChild.stdout.emit(
      "data",
      Buffer.from(JSON.stringify({ windows: [{ frames: 100 }], memoryMb: 100, seconds: 1 })),
    );
    secondChild.emit("close", 0);
    expect(await second).toEqual([{ frames: 100 }]);
  });

  it("排队期间已失效的任务不运行，后续有效任务仍可执行", async () => {
    const { runAutoMixTask } = await import("./inference");
    let release!: () => void;
    const first = runAutoMixTask(
      new AbortController().signal,
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const controller = new AbortController();
    const task = vi.fn();
    const skipped = runAutoMixTask(controller.signal, task).catch((error: Error) => error);
    await flushPromises();
    controller.abort();
    release();
    await first;
    expect(await skipped).toBeInstanceOf(Error);
    expect(task).not.toHaveBeenCalled();
    expect(await runAutoMixTask(new AbortController().signal, async () => 1)).toBe(1);
  });

  it("限制推理子进程线程并在二次同模型调用时跳过重复校验", async () => {
    const createChild = () =>
      Object.assign(new EventEmitter(), {
        pid: 999999,
        kill: vi.fn(),
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        stdin: Object.assign(new EventEmitter(), { end: vi.fn() }),
      });
    const firstChild = createChild();
    const secondChild = createChild();
    mocks.spawn.mockReturnValueOnce(firstChild).mockReturnValueOnce(secondChild);
    const { runAutoMixModel } = await import("./inference");

    const first = runAutoMixModel("beat", windows, new AbortController().signal);
    const spawnOptions = mocks.spawn.mock.calls[0]?.[2] as { env?: Record<string, string> };
    expect(spawnOptions.env?.OMP_WAIT_POLICY).toBe("ACTIVE");
    expect(spawnOptions.env?.GOMP_SPINCOUNT).toBeUndefined();
    expect(Number(spawnOptions.env?.OMP_NUM_THREADS)).toBeGreaterThanOrEqual(1);
    const firstPayload = JSON.parse(String(firstChild.stdin.end.mock.calls[0]?.[0])) as {
      skipValidate: boolean;
      maxThreads: number;
      cpuOnly: boolean;
    };
    expect(firstPayload.skipValidate).toBe(false);
    expect(firstPayload.maxThreads).toBeGreaterThanOrEqual(1);
    expect(firstPayload.cpuOnly).toBe(true);

    firstChild.stdout.emit(
      "data",
      Buffer.from(JSON.stringify({ windows: [{ frames: 10 }], memoryMb: 50, seconds: 0.5 })),
    );
    firstChild.emit("close", 0);
    await first;

    const second = runAutoMixModel("beat", windows, new AbortController().signal);
    const secondPayload = JSON.parse(String(secondChild.stdin.end.mock.calls[0]?.[0])) as {
      skipValidate: boolean;
    };
    expect(secondPayload.skipValidate).toBe(true);
    secondChild.stdout.emit(
      "data",
      Buffer.from(JSON.stringify({ windows: [{ frames: 10 }], memoryMb: 50, seconds: 0.4 })),
    );
    secondChild.emit("close", 0);
    await second;
  });

  it("常驻分析进程探测成功后复用同一进程，后续请求不再重启", async () => {
    const probe = createLineChild();
    const resident = createLineChild();
    mocks.spawn.mockReturnValueOnce(probe).mockReturnValueOnce(resident);
    const { runAutoMixModel } = await import("./inference");

    const first = runAutoMixModel("beat", windows, new AbortController().signal);
    await flushPromises();
    expect(probe.stdin.end).toHaveBeenCalledWith('{"probe":true}\n');
    probe.stdout.emit("data", Buffer.from('{"persistent":true}\n'));
    await flushPromises();
    expect(mocks.spawn).toHaveBeenCalledTimes(2);
    expect(probe.kill).toHaveBeenCalledOnce();

    const firstLine = String(callsOf(resident.stdin.write)[0]?.[0]);
    const firstRequest = JSON.parse(firstLine) as {
      persistent: boolean;
      skipValidate: boolean;
      cpuOnly: boolean;
    };
    expect(firstRequest.persistent).toBe(true);
    expect(firstRequest.skipValidate).toBe(false);
    expect(firstRequest.cpuOnly).toBe(true);
    resident.stdout.emit(
      "data",
      Buffer.from(
        JSON.stringify({
          windows: [{ frames: 10 }],
          memoryMb: 32,
          seconds: 0.2,
          backend: "CPU",
          persistent: true,
        }) + "\n",
      ),
    );
    expect(await first).toEqual([{ frames: 10 }]);

    const second = runAutoMixModel("beat", windows, new AbortController().signal);
    await flushPromises();
    // 第二次请求复用同一常驻进程，不重新探测也不重启
    expect(mocks.spawn).toHaveBeenCalledTimes(2);
    expect(callsOf(resident.stdin.write)).toHaveLength(2);
    const secondRequest = JSON.parse(String(callsOf(resident.stdin.write)[1]?.[0])) as {
      skipValidate: boolean;
    };
    expect(secondRequest.skipValidate).toBe(true);
    resident.stdout.emit(
      "data",
      Buffer.from(
        JSON.stringify({
          windows: [{ frames: 20 }],
          memoryMb: 32,
          seconds: 0.1,
          backend: "CPU",
        }) + "\n",
      ),
    );
    expect(await second).toEqual([{ frames: 20 }]);
  });

  it("旧版 worker 探测失败后回退一次性调用", async () => {
    const probe = createLineChild();
    const legacy = Object.assign(new EventEmitter(), {
      kill: vi.fn(),
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      stdin: Object.assign(new EventEmitter(), { end: vi.fn() }),
    });
    mocks.spawn.mockReturnValueOnce(probe).mockReturnValueOnce(legacy);
    const { runAutoMixModel } = await import("./inference");

    const pending = runAutoMixModel("beat", windows, new AbortController().signal);
    await flushPromises();
    // 旧版 worker 不识别 probe 行，解析失败退出
    probe.emit("close", 1);
    await flushPromises();
    expect(mocks.spawn).toHaveBeenCalledTimes(2);
    const payload = JSON.parse(String(legacy.stdin.end.mock.calls[0]?.[0])) as {
      persistent: boolean;
    };
    expect(payload.persistent).toBe(true);
    legacy.stdout.emit(
      "data",
      Buffer.from(JSON.stringify({ windows: [{ frames: 30 }], memoryMb: 48, seconds: 0.6 })),
    );
    legacy.emit("close", 0);
    expect(await pending).toEqual([{ frames: 30 }]);
  });
});
