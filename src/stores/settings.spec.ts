import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, nextTick, watch } from "vue";
import { createPinia, disposePinia, setActivePinia, type Pinia } from "pinia";
import persistedState from "pinia-plugin-persistedstate";
import { defaultSystemConfig } from "@shared/defaults/settings";
import type { SystemConfig } from "@shared/types/settings";
import { useSettingsStore } from "./settings";

let pinia: Pinia;
let originalApi: PropertyDescriptor | undefined;
const mocks = vi.hoisted(() => ({
  getAll: vi.fn(),
  set: vi.fn(),
  reset: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("@/composables/useToast", () => ({ toast: { error: mocks.toastError } }));

beforeEach(() => {
  localStorage.clear();
  mocks.set.mockReset();
  mocks.getAll.mockReset().mockResolvedValue(structuredClone(defaultSystemConfig));
  mocks.reset.mockReset();
  originalApi = Object.getOwnPropertyDescriptor(window, "api");
  const subscribe = () => () => {};
  Object.defineProperty(window, "api", {
    configurable: true,
    value: {
      config: { getAll: mocks.getAll, set: mocks.set, reset: mocks.reset },
      desktopLyric: { onConfigChange: subscribe },
      dynamicIsland: { onConfigChange: subscribe },
      window: {
        onDesktopLyricVisibilityChange: subscribe,
        onDynamicIslandVisibilityChange: subscribe,
        onTaskbarLyricVisibilityChange: subscribe,
        isDesktopLyricOpen: async () => false,
        isDynamicIslandOpen: async () => false,
        isTaskbarLyricOpen: async () => false,
      },
    },
  });
  pinia = createPinia().use(persistedState);
  createApp({}).use(pinia);
  setActivePinia(pinia);
});

afterEach(() => {
  disposePinia(pinia);
  localStorage.clear();
  if (originalApi) Object.defineProperty(window, "api", originalApi);
  else Reflect.deleteProperty(window, "api");
});

describe("旧设置存档迁移", () => {
  it.each([
    { enabled: true, expected: "ncm" },
    { enabled: false, expected: "off" },
  ])("旧动态封面开关 $enabled 迁入新来源并移除旧字段", ({ enabled, expected }) => {
    localStorage.setItem(
      "settings",
      JSON.stringify({
        player: { dynamicCover: enabled, preferPluginSource: true, transitionMode: "automix" },
        preset: { noPinyin: true },
        lyric: { autoGenerateWordByWord: true },
      }),
    );
    const settings = useSettingsStore(pinia);
    expect(settings.player.motionCoverSource).toBe(expected);
    expect(settings.player.preferPluginSource).toBe(true);
    expect(settings.player.transitionMode).toBe("automix");
    expect(settings.preset.noPinyin).toBe(true);
    expect(settings.lyric.autoGenerateWordByWord).toBe(true);
    settings.$persist();
    const saved = JSON.parse(localStorage.getItem("settings")!);
    expect(saved.player.motionCoverSource).toBe(expected);
    expect(saved.player).not.toHaveProperty("dynamicCover");
  });

  it.each(["off", "ncm", "qm", "am", "amFirst"])(
    "旧开关不能覆盖用户显式保存的来源 %s",
    (motionCoverSource) => {
      localStorage.setItem(
        "settings",
        JSON.stringify({ player: { dynamicCover: true, motionCoverSource } }),
      );
      const settings = useSettingsStore(pinia);
      expect(settings.player.motionCoverSource).toBe(motionCoverSource);
      settings.$persist();
      expect(JSON.parse(localStorage.getItem("settings")!).player.motionCoverSource).toBe(
        motionCoverSource,
      );
    },
  );

  it.each([
    { legacy: true, expected: "always" },
    { legacy: false, expected: "off" },
  ])("旧竖屏沉浸封面布尔值 $legacy 迁移为三档模式且横屏默认为 dynamic", ({ legacy, expected }) => {
    localStorage.setItem(
      "settings",
      JSON.stringify({ player: { portraitImmersiveCover: legacy } }),
    );
    const settings = useSettingsStore(pinia);
    expect(settings.player.portraitImmersiveCover).toBe(expected);
    expect(settings.player.landscapeImmersiveCover).toBe("dynamic");
    settings.$persist();
    const saved = JSON.parse(localStorage.getItem("settings")!);
    expect(saved.player.portraitImmersiveCover).toBe(expected);
    expect(saved.player.landscapeImmersiveCover).toBe("dynamic");
  });

  it("废弃过渡模式迁至关闭，但保留交叉淡化与 AutoMix", () => {
    localStorage.setItem("settings", JSON.stringify({ player: { transitionMode: "gapless" } }));
    const settings = useSettingsStore(pinia);
    expect(settings.player.transitionMode).toBe("none");
    settings.player.transitionMode = "crossfade";
    settings.$persist();
    settings.$hydrate();
    expect(settings.player.transitionMode).toBe("crossfade");
    settings.player.transitionMode = "automix";
    settings.$persist();
    settings.$hydrate();
    expect(settings.player.transitionMode).toBe("automix");
  });
});

describe("设置原位重置", () => {
  it("恢复存档后重置默认值，保留响应式引用并持久化到下一次启动", async () => {
    const baselinePinia = createPinia().use(persistedState);
    createApp({}).use(baselinePinia);
    const baseline = useSettingsStore(baselinePinia);
    await nextTick();
    const defaults = JSON.parse(JSON.stringify(baseline.$state)) as typeof baseline.$state;
    disposePinia(baselinePinia);
    localStorage.setItem(
      "settings",
      JSON.stringify({
        locale: "en-US",
        appearance: { reduceMotion: true, sidebarHiddenKeys: ["search"] },
        player: { motionCoverSource: "am", transitionMode: "automix" },
        preset: { noPinyin: true, skipTrackKeywords: ["旧关键词"] },
        lyric: { fontSize: 90, lyricSourceOrder: ["qqmusic"] },
      }),
    );
    const settings = useSettingsStore(pinia);
    // 初始窗口快照先完成，随后模拟窗口已打开，避免快照覆盖测试安排。
    await nextTick();
    const appearance = settings.appearance;
    const player = settings.player;
    const lyric = settings.lyric;
    const equalizer = settings.system.player.equalizer;
    settings.system.player.equalizer.enabled = true;
    settings.system.player.lyricOffsets["netease:123"] = 800;
    settings.isDesktopLyricOpen = true;

    settings.$reset();
    await nextTick();

    expect(settings.appearance).toBe(appearance);
    expect(settings.player).toBe(player);
    expect(settings.lyric).toBe(lyric);
    expect(settings.system.player.equalizer).toBe(equalizer);
    expect(settings.locale).toBe(defaults.locale);
    expect(settings.appearance.reduceMotion).toBe(defaults.appearance.reduceMotion);
    expect(settings.appearance.sidebarHiddenKeys).toEqual(defaults.appearance.sidebarHiddenKeys);
    expect(settings.player.motionCoverSource).toBe(defaults.player.motionCoverSource);
    expect(settings.player.transitionMode).toBe(defaults.player.transitionMode);
    expect(settings.preset.noPinyin).toBe(defaults.preset.noPinyin);
    expect(settings.preset.skipTrackKeywords).toEqual(defaults.preset.skipTrackKeywords);
    expect(settings.lyric.fontSize).toBe(defaults.lyric.fontSize);
    expect(settings.lyric.lyricSourceOrder).toEqual(defaults.lyric.lyricSourceOrder);
    expect(settings.system.player.equalizer.enabled).toBe(defaults.system.player.equalizer.enabled);
    expect(settings.system.player.lyricOffsets).toEqual(defaults.system.player.lyricOffsets);
    // 窗口并未关闭，实际可见状态不能被设置重置伪造成关闭。
    expect(settings.isDesktopLyricOpen).toBe(true);

    const saved = JSON.parse(localStorage.getItem("settings")!);
    expect(saved.player.motionCoverSource).toBe(defaults.player.motionCoverSource);
    expect(saved.lyric.fontSize).toBe(defaults.lyric.fontSize);
    expect(saved).not.toHaveProperty("system");
    disposePinia(pinia);
    pinia = createPinia().use(persistedState);
    createApp({}).use(pinia);
    const restarted = useSettingsStore(pinia);
    expect(restarted.locale).toBe(defaults.locale);
    expect(restarted.player.transitionMode).toBe(defaults.player.transitionMode);
    expect(restarted.lyric.fontSize).toBe(defaults.lyric.fontSize);
  });

  it("再次重置不会复用已被用户修改的默认数组", () => {
    const settings = useSettingsStore(pinia);
    settings.$reset();
    const lyricOrder = [...settings.lyric.lyricSourceOrder];
    const sidebarKeys = [...settings.appearance.sidebarNavGroups[0]!.keys];
    settings.lyric.lyricSourceOrder.splice(0);
    settings.appearance.sidebarNavGroups[0]!.keys.splice(0);
    settings.$reset();
    expect(settings.lyric.lyricSourceOrder).toEqual(lyricOrder);
    expect(settings.appearance.sidebarNavGroups[0]!.keys).toEqual(sidebarKeys);
  });
});

/** 模拟主进程返回的配置，数组使用非空真实值 */
const populatedConfig = (): SystemConfig => {
  const config = structuredClone(defaultSystemConfig);
  config.localLyric.repoDirs = ["D:/lyrics"];
  config.library.scanDirs = ["D:/Music"];
  config.player.equalizer.bands = [1, 0, 0, 0, 0, 0, 0, 0, 0, 2];
  return config;
};

describe("系统配置同步", () => {
  it("内容未变的重新同步不产生任何响应式写入", async () => {
    const config = populatedConfig();
    mocks.getAll.mockImplementation(async () => structuredClone(config));
    const settings = useSettingsStore(pinia);
    await settings.syncSystem();

    const onChange = vi.fn();
    watch(() => settings.system, onChange, { deep: true, flush: "sync" });
    await settings.syncSystem();

    expect(onChange).not.toHaveBeenCalled();
  });

  it("只写入真实变化的字段，未变化的数组保持原引用", async () => {
    const config = populatedConfig();
    mocks.getAll.mockImplementation(async () => structuredClone(config));
    const settings = useSettingsStore(pinia);
    await settings.syncSystem();
    const scanDirs = settings.system.library.scanDirs;
    const bands = settings.system.player.equalizer.bands;

    const onChange = vi.fn();
    watch(() => settings.system, onChange, { deep: true, flush: "sync" });
    config.localLyric.repoDirs = ["D:/lyrics", "E:/lyrics"];
    await settings.syncSystem();

    expect(onChange).toHaveBeenCalled();
    expect(settings.system.localLyric.repoDirs).toEqual(["D:/lyrics", "E:/lyrics"]);
    expect(settings.system.library.scanDirs).toBe(scanDirs);
    expect(settings.system.player.equalizer.bands).toBe(bands);
  });

  it("较早读取的快照不能覆盖已确认保存的配置", async () => {
    const settings = useSettingsStore(pinia);
    const stale = Promise.withResolvers<SystemConfig>();
    mocks.getAll.mockReturnValue(stale.promise);
    const read = settings.syncSystem();
    await Promise.resolve();
    expect(mocks.getAll).toHaveBeenCalledOnce();

    expect(await settings.setSystem("localLyric.repoDirs", ["E:/lyrics"])).toBe(true);
    stale.resolve(populatedConfig());
    await read;
    expect(settings.system.localLyric.repoDirs).toEqual(["E:/lyrics"]);
  });

  it("失败的写入从未更新界面，也不会阻塞后续修改", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const settings = useSettingsStore(pinia);
    const deferred = Promise.withResolvers<void>();
    mocks.set.mockReturnValueOnce(deferred.promise);
    const first = settings.setSystem("update.channel", "beta");
    const second = settings.setSystem("update.channel", "nightly");
    await Promise.resolve();
    expect(settings.system.update.channel).toBe("stable");
    expect(mocks.set).toHaveBeenCalledExactlyOnceWith("update.channel", "beta");

    deferred.reject(new Error("写盘失败"));
    expect(await first).toBe(false);
    expect(await second).toBe(true);
    expect(settings.system.update.channel).toBe("nightly");
    expect(mocks.toastError).toHaveBeenCalledOnce();
  });

  it("重置使用确认后的系统快照，并持久化全新的界面默认值", async () => {
    const settings = useSettingsStore(pinia);
    const config = populatedConfig();
    config.player.lyricOffsets["song"] = 350;
    mocks.getAll.mockResolvedValue(config);
    await settings.syncSystem();
    settings.appearance.closeAction = "quit";
    settings.player.outputDevice = "external";
    settings.isDesktopLyricOpen = true;
    mocks.reset.mockResolvedValue(structuredClone(defaultSystemConfig));

    await settings.resetSystem();
    settings.$reset();
    settings.$persist();
    const saved = JSON.parse(localStorage.getItem("settings")!);
    expect(saved.appearance.closeAction).toBe("hide");
    expect(saved.player.outputDevice).toBeNull();
    expect(saved.system).toBeUndefined();
    expect(saved.isDesktopLyricOpen).toBeUndefined();
    expect(settings.system.player.lyricOffsets).toEqual({});
    expect(settings.system.localLyric.repoDirs).toEqual([]);
  });
});
