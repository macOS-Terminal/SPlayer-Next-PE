import path from "node:path";
import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  app: {
    isPackaged: false,
    getAppPath: (): string => "/repo/SPlayer-Next",
    getName: () => "SPlayer",
    getVersion: () => "1.0.0",
  },
}));
vi.mock("electron", () => ({ app: mocks.app }));
vi.mock("@electron-toolkit/utils", () => ({ is: { dev: true } }));
vi.mock("@main/store", () => ({ store: { get: vi.fn() } }));
vi.mock("./paths", () => ({ defaultCacheDir: "cache", isPortableMode: false }));

describe("HRTF 资源路径", () => {
  it("开发目录与打包目录均定位到分发的 joc 资源", async () => {
    const { getJocHrtfPath } = await import("./config");
    expect(getJocHrtfPath("D2")).toBe(
      path.join(process.cwd(), "resources/joc/joc-hrtf-D2.jochrtf"),
    );
    mocks.app.isPackaged = true;
    mocks.app.getAppPath = () => "/app/resources/app.asar";
    try {
      expect(getJocHrtfPath("H20")).toBe(path.join("/app/resources/joc/joc-hrtf-H20.jochrtf"));
    } finally {
      mocks.app.isPackaged = false;
      mocks.app.getAppPath = () => "/repo/SPlayer-Next";
    }
  });

  it("系统 electron 加载 app.asar 时仍按打包态解析", async () => {
    // 发行版用 /usr/lib/electron/electron 启动 app.asar：isPackaged=false 但入口是 asar
    // isDev 是模块级常量，必须重置模块后重新求值
    vi.resetModules();
    mocks.app.isPackaged = false;
    mocks.app.getAppPath = () => "/opt/SPlayer-Next/resources/app.asar";
    try {
      const { getJocHrtfPath, isDev } = await import("./config");
      expect(getJocHrtfPath("H20")).toBe(
        path.join("/opt/SPlayer-Next/resources/joc/joc-hrtf-H20.jochrtf"),
      );
      expect(isDev).toBe(false);
    } finally {
      mocks.app.getAppPath = () => "/repo/SPlayer-Next";
    }
  });
});
