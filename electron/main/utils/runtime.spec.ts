import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  isPackaged: false,
  appPath: "/repo/SPlayer-Next" as string,
}));

vi.mock("electron", () => ({
  app: {
    get isPackaged() {
      return state.isPackaged;
    },
    getAppPath: () => state.appPath,
  },
}));

describe("运行时资源根目录", () => {
  afterEach(() => {
    state.isPackaged = false;
    state.appPath = "/repo/SPlayer-Next";
    delete process.env.SPLAYER_RESOURCES_PATH;
  });

  it("开发环境指向项目内的 resources", async () => {
    const { isPackaged, resourcesRoot } = await import("./runtime");
    expect(isPackaged()).toBe(false);
    expect(resourcesRoot()).toBe(path.join(process.cwd(), "resources"));
  });

  it("常规打包环境指向 app.asar 所在目录", async () => {
    state.isPackaged = true;
    state.appPath = "/app/resources/app.asar";
    const { isPackaged, resourcesRoot } = await import("./runtime");
    expect(isPackaged()).toBe(true);
    expect(resourcesRoot()).toBe("/app/resources");
  });

  it("系统 electron 启动 app.asar 时不会被误判为开发环境", async () => {
    // Arch 包用 /usr/lib/electron/electron 启动，process.defaultApp 为 true
    state.isPackaged = false;
    state.appPath = "/opt/SPlayer-Next/resources/app.asar";
    const { isPackaged, resourcesRoot } = await import("./runtime");
    expect(isPackaged()).toBe(true);
    expect(resourcesRoot()).toBe("/opt/SPlayer-Next/resources");
  });

  it("SPLAYER_RESOURCES_PATH 优先于自动解析", async () => {
    state.isPackaged = true;
    state.appPath = "/app/resources/app.asar";
    process.env.SPLAYER_RESOURCES_PATH = "/custom/resources";
    const { resourcesRoot } = await import("./runtime");
    expect(resourcesRoot()).toBe("/custom/resources");
  });
});
