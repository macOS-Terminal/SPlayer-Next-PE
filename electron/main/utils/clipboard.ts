import * as electron from "electron";
import { clipboard } from "electron";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { systemLog } from "@main/utils/logger";

const WL_COPY_TIMEOUT_MS = 1000;
const WL_PASTE_TIMEOUT_MS = 800;
const WL_PASTE_MAX_BYTES = 4 * 1024 * 1024;

export interface ClipboardServiceDeps {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  spawnProcess: typeof spawn;
  electronClipboard: typeof clipboard;
  clipboardItemCtor?: new (items: Record<string, string>) => unknown;
}

export interface ClipboardService {
  writeText: (text: string) => Promise<boolean>;
  readText: () => Promise<string>;
  writeUriList: (fileUrl: string) => Promise<boolean>;
}

/**
 * 判断当前是否运行在 Linux Wayland 会话下
 * @param platform - 操作系统平台标识
 * @param env - 进程环境变量
 * @returns 是否处于 Wayland 会话
 */
export const isWaylandSession = (platform: NodeJS.Platform, env: NodeJS.ProcessEnv): boolean =>
  platform === "linux" && Boolean(env.WAYLAND_DISPLAY);

/**
 * 创建跨平台主进程剪贴板服务（在 Wayland/niri 下优先通过 wl-copy 绕开窗口焦点限制）
 * @param overrides - 可选依赖覆盖，用于单元测试隔离系统剪贴板
 * @returns 剪贴板读写接口
 */
export const createClipboardService = (
  overrides: Partial<ClipboardServiceDeps> = {},
): ClipboardService => {
  const deps: ClipboardServiceDeps = {
    platform: overrides.platform ?? process.platform,
    env: overrides.env ?? process.env,
    spawnProcess: overrides.spawnProcess ?? spawn,
    electronClipboard: overrides.electronClipboard ?? clipboard,
    clipboardItemCtor:
      overrides.clipboardItemCtor ??
      (electron as unknown as Record<string, ClipboardServiceDeps["clipboardItemCtor"]>)
        .ClipboardItem,
  };

  let wlCopyMissing = false;
  let wlPasteMissing = false;
  // 串行化 Wayland 写入队列，防止快速连点复制时后发请求被先发请求覆盖
  let waylandWriteTail: Promise<void> = Promise.resolve();

  /**
   * 通过 wl-copy 写入 Wayland 剪贴板（基于 data-control 协议，无需窗口焦点且切工作区不失效）
   * @param payload - 写入剪贴板的文本或字节缓冲
   * @param args - 传递给 wl-copy 的命令行参数
   * @returns 是否写入成功
   */
  const runWlCopy = (payload: string | Buffer, args: string[]): Promise<boolean> => {
    if (wlCopyMissing) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(ok);
      };

      let child: ChildProcess;
      try {
        // stdout/stderr 必须 ignore，否则 wl-copy 派生的后台守护子进程会继承管道导致永不结束
        child = deps.spawnProcess("wl-copy", args, {
          stdio: ["pipe", "ignore", "ignore"],
          detached: true,
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
          wlCopyMissing = true;
        }
        finish(false);
        return;
      }

      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // 忽略已退出进程
        }
        finish(false);
      }, WL_COPY_TIMEOUT_MS);
      timer.unref?.();

      child.once("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") {
          wlCopyMissing = true;
        }
        finish(false);
      });
      child.once("exit", (code) => {
        finish(code === 0);
      });

      child.stdin?.on("error", () => {
        // 忽略子进程提前退出引发的 EPIPE
      });
      child.stdin?.end(payload);
      child.unref();
    });
  };

  /**
   * 将 Wayland 剪贴板写入任务接入串行队列执行
   * @param payload - 写入内容
   * @param args - wl-copy 参数列表
   * @returns 是否写入成功
   */
  const enqueueWlCopy = (payload: string | Buffer, args: string[]): Promise<boolean> => {
    const task = waylandWriteTail.then(() => runWlCopy(payload, args));
    waylandWriteTail = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  };

  /**
   * 通过 wl-paste 读取 Wayland 纯文本剪贴板，作为无焦点时的兜底读取方案
   * @returns 读取到的文本，失败时返回空串
   */
  const runWlPaste = (): Promise<string> => {
    if (wlPasteMissing) return Promise.resolve("");
    return new Promise<string>((resolve) => {
      let settled = false;
      const chunks: Buffer[] = [];
      let totalBytes = 0;

      const finish = (text: string): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(text);
      };

      let child: ChildProcess;
      try {
        child = deps.spawnProcess("wl-paste", ["--no-newline"], {
          stdio: ["ignore", "pipe", "ignore"],
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
          wlPasteMissing = true;
        }
        finish("");
        return;
      }

      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // 忽略已退出进程
        }
        finish("");
      }, WL_PASTE_TIMEOUT_MS);
      timer.unref?.();

      child.stdout?.on("data", (chunk: Buffer) => {
        if (totalBytes + chunk.length > WL_PASTE_MAX_BYTES) {
          try {
            child.kill();
          } catch {
            // 忽略已退出进程
          }
          finish("");
          return;
        }
        chunks.push(chunk);
        totalBytes += chunk.length;
      });
      child.once("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") {
          wlPasteMissing = true;
        }
        finish("");
      });
      child.once("close", (code) => {
        finish(code === 0 ? Buffer.concat(chunks).toString("utf8") : "");
      });
    });
  };

  /**
   * 使用 Electron 原生接口写入 text/uri-list 文件剪贴板
   * @param uriList - 带 CRLF 结尾的 file:// URI 列表
   */
  const writeElectronUriList = async (uriList: string): Promise<void> => {
    if (deps.clipboardItemCtor) {
      await (
        deps.electronClipboard as unknown as { write: (items: unknown[]) => Promise<void> | void }
      ).write([new deps.clipboardItemCtor({ "text/uri-list": uriList })]);
      return;
    }
    // Electron 40 移除了 clipboard.writeBuffer 的类型声明，旧版本仍可调用
    const writeBuffer = (
      deps.electronClipboard as unknown as { writeBuffer?: (format: string, data: Buffer) => void }
    ).writeBuffer;
    writeBuffer?.call(deps.electronClipboard, "text/uri-list", Buffer.from(uriList));
  };

  /**
   * 写入纯文本到系统剪贴板，不依赖窗口焦点并在 Wayland/niri 下切工作区立即可用
   * @param text - 要写入的纯文本
   * @returns 是否写入成功
   */
  const writeText = async (text: string): Promise<boolean> => {
    if (typeof text !== "string" || text.length === 0) return false;
    try {
      if (isWaylandSession(deps.platform, deps.env)) {
        // 不限制 --type，让 wl-copy 同时向 Wayland 与 XWayland 客户端提供完整纯文本 MIME 类型
        // 成功后不重复调用 Electron clipboard.writeText，避免 Ozone Wayland 在切回工作区时重放旧选择
        const copiedByWl = await enqueueWlCopy(text, []);
        if (copiedByWl) return true;
      }
      deps.electronClipboard.writeText(text);
      return true;
    } catch (error) {
      systemLog.error("写入文本剪贴板失败", error);
      return false;
    }
  };

  /**
   * 从系统剪贴板读取纯文本，在 Wayland 无焦点读取为空时自动回退 wl-paste
   * @returns 剪贴板中的纯文本
   */
  const readText = async (): Promise<string> => {
    try {
      const text = deps.electronClipboard.readText();
      if (text) return text;
      if (isWaylandSession(deps.platform, deps.env)) {
        return await runWlPaste();
      }
      return text;
    } catch (error) {
      systemLog.warn("读取文本剪贴板失败", error);
      if (isWaylandSession(deps.platform, deps.env)) {
        return await runWlPaste();
      }
      return "";
    }
  };

  /**
   * 写入单个文件 URI 到系统文件剪贴板
   * @param fileUrl - 合法的 file:// 地址
   * @returns 是否写入成功
   */
  const writeUriList = async (fileUrl: string): Promise<boolean> => {
    if (!fileUrl) return false;
    const uriList = `${fileUrl}\r\n`;
    try {
      if (isWaylandSession(deps.platform, deps.env)) {
        const copiedByWl = await enqueueWlCopy(uriList, ["--type", "text/uri-list"]);
        if (copiedByWl) return true;
      }
      await writeElectronUriList(uriList);
      return true;
    } catch (error) {
      systemLog.error("写入文件剪贴板失败", error);
      return false;
    }
  };

  return { writeText, readText, writeUriList };
};

const defaultClipboardService = createClipboardService();

/**
 * 写入纯文本到系统剪贴板
 * @param text - 待复制文本
 * @returns 是否成功
 */
export const writeClipboardText = (text: string): Promise<boolean> =>
  defaultClipboardService.writeText(text);

/**
 * 读取系统剪贴板纯文本
 * @returns 剪贴板纯文本
 */
export const readClipboardText = (): Promise<string> => defaultClipboardService.readText();

/**
 * 写入文件 URI 列表到系统剪贴板
 * @param fileUrl - file:// 文件链接
 * @returns 是否成功
 */
export const writeClipboardUriList = (fileUrl: string): Promise<boolean> =>
  defaultClipboardService.writeUriList(fileUrl);
