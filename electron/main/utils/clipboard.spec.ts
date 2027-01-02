import { EventEmitter } from "node:events";
import type { ChildProcess, spawn } from "node:child_process";
import type { clipboard } from "electron";
import { describe, expect, it, vi } from "vitest";
import { createClipboardService, isWaylandSession } from "./clipboard";

vi.mock("@main/utils/logger", () => ({
  systemLog: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

/**
 * 构造用于测试的假子进程对象
 * @returns 带标准输入输出流与事件发射器的模拟子进程
 */
const createFakeChild = () => {
  const child = new EventEmitter() as EventEmitter & {
    stdin: EventEmitter & { written: Array<string | Buffer>; end: ReturnType<typeof vi.fn> };
    stdout: EventEmitter;
    unref: ReturnType<typeof vi.fn>;
    kill: ReturnType<typeof vi.fn>;
  };
  const stdin = new EventEmitter() as EventEmitter & {
    written: Array<string | Buffer>;
    end: ReturnType<typeof vi.fn>;
  };
  stdin.written = [];
  stdin.end = vi.fn((chunk?: string | Buffer) => {
    if (chunk !== undefined) stdin.written.push(chunk);
  });
  child.stdin = stdin;
  child.stdout = new EventEmitter();
  child.unref = vi.fn();
  child.kill = vi.fn();
  return child;
};

describe("clipboard service", () => {
  it("仅在 Linux 且存在 WAYLAND_DISPLAY 时识别为 Wayland 会话", () => {
    expect(isWaylandSession("linux", { WAYLAND_DISPLAY: "wayland-1" })).toBe(true);
    expect(isWaylandSession("linux", {})).toBe(false);
    expect(isWaylandSession("win32", { WAYLAND_DISPLAY: "wayland-1" })).toBe(false);
    expect(isWaylandSession("darwin", { WAYLAND_DISPLAY: "wayland-1" })).toBe(false);
  });

  it("非 Wayland 平台直接调用 Electron clipboard.writeText 且不派生 wl-copy", async () => {
    const writeText = vi.fn();
    const spawnProcess = vi.fn();
    const service = createClipboardService({
      platform: "win32",
      env: {},
      spawnProcess: spawnProcess as unknown as typeof spawn,
      electronClipboard: { writeText, readText: vi.fn(() => "ok") } as unknown as typeof clipboard,
    });

    await expect(service.writeText("告死鸟")).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith("告死鸟");
    expect(spawnProcess).not.toHaveBeenCalled();
  });

  it("Wayland/niri 下优先通过 wl-copy 写入，成功后不触发 Electron 延迟写避免切回工作区覆盖", async () => {
    const writeText = vi.fn();
    const fakeChild = createFakeChild();
    const spawnProcess = vi.fn((_cmd: string, _args: readonly string[]) => {
      queueMicrotask(() => fakeChild.emit("exit", 0));
      return fakeChild as unknown as ChildProcess;
    });
    const service = createClipboardService({
      platform: "linux",
      env: { WAYLAND_DISPLAY: "wayland-1" },
      spawnProcess: spawnProcess as unknown as typeof spawn,
      electronClipboard: { writeText, readText: vi.fn(() => "") } as unknown as typeof clipboard,
    });

    await expect(service.writeText("https://music.163.com/#/song?id=3372975275")).resolves.toBe(
      true,
    );
    expect(spawnProcess).toHaveBeenCalledWith("wl-copy", [], {
      stdio: ["pipe", "ignore", "ignore"],
      detached: true,
    });
    expect(fakeChild.stdin.written).toEqual(["https://music.163.com/#/song?id=3372975275"]);
    expect(fakeChild.unref).toHaveBeenCalledOnce();
    expect(writeText).not.toHaveBeenCalled();
  });

  it("Wayland 下连续快速写入会按顺序串行执行，避免后发复制被先发覆盖", async () => {
    const children = [createFakeChild(), createFakeChild()];
    const order: string[] = [];
    const spawnProcess = vi.fn(() => {
      const idx = order.length;
      const child = children[idx];
      order.push(`spawn-${idx}`);
      return child as unknown as ChildProcess;
    });
    const service = createClipboardService({
      platform: "linux",
      env: { WAYLAND_DISPLAY: "wayland-1" },
      spawnProcess: spawnProcess as unknown as typeof spawn,
      electronClipboard: { writeText: vi.fn() } as unknown as typeof clipboard,
    });

    const p1 = service.writeText("第一条");
    const p2 = service.writeText("第二条");

    // 第二个 wl-copy 在第一个退出前不应被启动
    await Promise.resolve();
    expect(order).toEqual(["spawn-0"]);

    children[0].emit("exit", 0);
    await expect(p1).resolves.toBe(true);
    await Promise.resolve();
    expect(order).toEqual(["spawn-0", "spawn-1"]);

    children[1].emit("exit", 0);
    await expect(p2).resolves.toBe(true);
    expect(children[1].stdin.written).toEqual(["第二条"]);
  });

  it("wl-copy 缺失时记忆不可用状态并回退 Electron clipboard.writeText", async () => {
    const writeText = vi.fn();
    const spawnProcess = vi.fn(() => {
      const child = createFakeChild();
      const err = Object.assign(new Error("spawn wl-copy ENOENT"), { code: "ENOENT" });
      queueMicrotask(() => child.emit("error", err));
      return child as unknown as ChildProcess;
    });
    const service = createClipboardService({
      platform: "linux",
      env: { WAYLAND_DISPLAY: "wayland-1" },
      spawnProcess: spawnProcess as unknown as typeof spawn,
      electronClipboard: { writeText } as unknown as typeof clipboard,
    });

    await expect(service.writeText("首次")).resolves.toBe(true);
    await expect(service.writeText("二次")).resolves.toBe(true);
    expect(spawnProcess).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenNthCalledWith(1, "首次");
    expect(writeText).toHaveBeenNthCalledWith(2, "二次");
  });

  it("Wayland 下无焦点读取为空时回退 wl-paste --no-newline", async () => {
    const spawnProcess = vi.fn(() => {
      const child = createFakeChild();
      queueMicrotask(() => {
        child.stdout.emit("data", Buffer.from("告死鸟"));
        child.emit("close", 0);
      });
      return child as unknown as ChildProcess;
    });
    const service = createClipboardService({
      platform: "linux",
      env: { WAYLAND_DISPLAY: "wayland-1" },
      spawnProcess: spawnProcess as unknown as typeof spawn,
      electronClipboard: { readText: vi.fn(() => "") } as unknown as typeof clipboard,
    });

    await expect(service.readText()).resolves.toBe("告死鸟");
    expect(spawnProcess).toHaveBeenCalledWith("wl-paste", ["--no-newline"], {
      stdio: ["ignore", "pipe", "ignore"],
    });
  });

  it("Wayland 下复制文件 URI 优先使用 wl-copy --type text/uri-list", async () => {
    const write = vi.fn();
    const fakeChild = createFakeChild();
    const spawnProcess = vi.fn(() => {
      queueMicrotask(() => fakeChild.emit("exit", 0));
      return fakeChild as unknown as ChildProcess;
    });
    const service = createClipboardService({
      platform: "linux",
      env: { WAYLAND_DISPLAY: "wayland-1" },
      spawnProcess: spawnProcess as unknown as typeof spawn,
      electronClipboard: { write } as unknown as typeof clipboard,
    });

    await expect(service.writeUriList("file:///music/test.flac")).resolves.toBe(true);
    expect(spawnProcess).toHaveBeenCalledWith("wl-copy", ["--type", "text/uri-list"], {
      stdio: ["pipe", "ignore", "ignore"],
      detached: true,
    });
    expect(fakeChild.stdin.written).toEqual(["file:///music/test.flac\r\n"]);
    expect(write).not.toHaveBeenCalled();
  });
});
