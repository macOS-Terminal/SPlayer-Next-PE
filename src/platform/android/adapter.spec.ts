import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  detectAndroidFormFactor,
  detectAndroidOrientation,
  installAndroidRuntime,
  isAndroidEnvironment,
} from "./index";

describe("Android 运行时与形态适配层", () => {
  beforeEach(() => {
    delete document.documentElement.dataset.platform;
    delete document.documentElement.dataset.formFactor;
    delete document.documentElement.dataset.orientation;
    delete document.documentElement.dataset.hasCutout;
    document.documentElement.style.removeProperty("--android-safe-top");
    document.documentElement.style.removeProperty("--android-safe-right");
    document.documentElement.style.removeProperty("--android-safe-bottom");
    document.documentElement.style.removeProperty("--android-safe-left");
    document.documentElement.style.removeProperty("--android-cutout-top");
    document.documentElement.style.removeProperty("--android-cutout-right");
    document.documentElement.style.removeProperty("--android-cutout-bottom");
    document.documentElement.style.removeProperty("--android-cutout-left");
    document.documentElement.style.removeProperty("--android-ime-height");
  });

  it("仅在 Android UA / SPlayerAndroid / Capacitor Android 下激活", () => {
    const winDesktop = {
      navigator: { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
    } as unknown as Window;
    expect(isAndroidEnvironment(winDesktop)).toBe(false);
    expect(installAndroidRuntime(winDesktop).active).toBe(false);

    const winBridge = {
      navigator: { userAgent: "Mozilla/5.0" },
      SPlayerAndroid: {},
    } as unknown as Window;
    expect(isAndroidEnvironment(winBridge)).toBe(true);

    const winCap = {
      navigator: { userAgent: "Mozilla/5.0" },
      Capacitor: { getPlatform: () => "android" },
    } as unknown as Window;
    expect(isAndroidEnvironment(winCap)).toBe(true);
  });

  it("按 Android sw600dp 规范正确区分手机与平板横竖屏形态", () => {
    expect(detectAndroidFormFactor(390, 844)).toBe("phone");
    expect(detectAndroidFormFactor(844, 390)).toBe("phone");
    expect(detectAndroidFormFactor(768, 1024)).toBe("tablet");
    expect(detectAndroidFormFactor(1280, 800)).toBe("tablet");
    expect(detectAndroidOrientation(768, 1024)).toBe("portrait");
    expect(detectAndroidOrientation(1280, 800)).toBe("landscape");
  });

  it("安装 window.api 垫片、安全区 CSS 变量并转发桥接与硬件返回事件", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "library:getTracks") return [{ id: "a1", title: "Track" }];
      return undefined;
    });
    const send = vi.fn();
    const exitApp = vi.fn();
    const listeners = new Map<string, Set<EventListener>>();

    const fakeWin = {
      innerWidth: 768,
      innerHeight: 1024,
      navigator: { userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel Tablet)" },
      document,
      localStorage: window.localStorage,
      history: { length: 1, back: vi.fn() },
      SPlayerAndroid: {
        invoke,
        send,
        exitApp,
        getSafeAreaInsets: () => JSON.stringify({ top: 32, bottom: 24, left: 0, right: 0 }),
      },
      addEventListener: (type: string, fn: EventListener) => {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: EventListener) => {
        listeners.get(type)?.delete(fn);
      },
      dispatchEvent: (ev: Event) => {
        listeners.get(ev.type)?.forEach((fn) => fn(ev));
        return true;
      },
    } as unknown as Window;

    const runtime = installAndroidRuntime(fakeWin);
    expect(runtime.active).toBe(true);
    expect(document.documentElement.dataset.platform).toBe("android");
    expect(document.documentElement.dataset.formFactor).toBe("tablet");
    expect(document.documentElement.dataset.orientation).toBe("portrait");
    expect(document.documentElement.style.getPropertyValue("--android-safe-top")).toBe("32px");
    expect(document.documentElement.style.getPropertyValue("--android-safe-bottom")).toBe("24px");
    expect(fakeWin.api).toBeDefined();
    expect(fakeWin.api.system.platform).toBe("android");
    expect(await fakeWin.api.window.isMaximized()).toBe(false);

    const tracks = await fakeWin.api.library.getTracks();
    expect(tracks).toEqual([{ id: "a1", title: "Track" }]);
    expect(invoke).toHaveBeenCalledWith("library:getTracks", "[]");

    fakeWin.api.system.setLocale("en-US");
    expect(send).toHaveBeenCalledWith("system:setLocale", '["en-US"]');

    const backEvent = new Event("splayer:android-back", { cancelable: true });
    fakeWin.dispatchEvent(backEvent);
    expect(exitApp).toHaveBeenCalledTimes(1);

    runtime.cleanup();
  });

  it("桌面已有 Electron window.api 时不会被覆盖", () => {
    const existingApi = { existing: true } as unknown as Window["api"];
    const fakeWin = {
      innerWidth: 1200,
      innerHeight: 800,
      navigator: { userAgent: "Android" },
      document,
      api: existingApi,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(() => true),
    } as unknown as Window;

    const runtime = installAndroidRuntime(fakeWin);
    expect(runtime.active).toBe(true);
    expect(fakeWin.api).toBe(existingApi);
    runtime.cleanup();
  });

  it("自动同步前置摄像头挖孔底缘与输入法抬升高度，并在原生未上报 IME 时回退至 VisualViewport", () => {
    const vvListeners = new Map<string, Set<EventListener>>();
    const visualViewport = {
      height: 540,
      offsetTop: 0,
      addEventListener: (type: string, fn: EventListener) => {
        if (!vvListeners.has(type)) vvListeners.set(type, new Set());
        vvListeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: EventListener) => {
        vvListeners.get(type)?.delete(fn);
      },
    };
    let imeBottom = 0;
    const fakeWin = {
      innerWidth: 412,
      innerHeight: 915,
      navigator: { userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 9)" },
      document,
      visualViewport,
      SPlayerAndroid: {
        getSafeAreaInsets: () =>
          JSON.stringify({
            top: 38,
            bottom: 24,
            left: 0,
            right: 0,
            cutoutTop: 38,
            cutoutBottom: 42,
            hasCutout: true,
            imeBottom,
          }),
      },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(() => true),
    } as unknown as Window;

    const runtime = installAndroidRuntime(fakeWin);
    expect(document.documentElement.dataset.hasCutout).toBe("true");
    expect(document.documentElement.style.getPropertyValue("--android-cutout-bottom")).toBe("42px");
    // 原生 imeBottom=0 时回退至 visualViewport 差值 915 - 540 = 375px
    expect(document.documentElement.style.getPropertyValue("--android-ime-height")).toBe("375px");

    // 原生上报真实 imeBottom 后优先采用原生值
    imeBottom = 312;
    vvListeners.get("resize")?.forEach((fn) => fn(new Event("resize")));
    expect(document.documentElement.style.getPropertyValue("--android-ime-height")).toBe("312px");

    runtime.cleanup();
  });
});
