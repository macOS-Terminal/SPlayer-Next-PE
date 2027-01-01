import type {
  PlayerSettings,
  GeneralSettings,
  LyricSettings,
  AppearanceSettings,
  ImmersiveCoverMode,
  SidebarNavGroup,
  SidebarPlaylistOrder,
  SpringPreset,
  PresetSettings,
} from "@/types/settings";
import {
  DEFAULT_LYRIC_FORMAT_ORDER,
  DEFAULT_LYRIC_SOURCE_ORDER,
  DEFAULT_SIDEBAR_NAV_GROUPS,
  SIDEBAR_GROUP_MY_PLAYLISTS,
  SIDEBAR_GROUP_SUBSCRIBED,
  SPRING_PRESETS,
} from "@/types/settings";
import type { SystemConfig, LocaleCode } from "@shared/types/settings";
import { ALL_PLATFORMS } from "@shared/types/platform";
import { defaultSystemConfig } from "@shared/defaults/settings";
import { setByPath } from "@shared/utils/path";
import { DEFAULT_SKIP_TRACK_KEYWORDS } from "@/utils/preset/skipKeywords";
import { toast } from "@/composables/useToast";
import i18n from "@/i18n";

/**
 * 对账有序集合：保留存档中仍有效的项（顺序不变），
 * 末尾补上完整集合里缺失的新项，剔除已失效的项
 * 用于平台/格式偏好——新增平台或格式时无需用户手动重置即可生效
 * @param stored - 存档顺序
 * @param all - 当前完整集合
 * @returns 对账后的顺序
 */
const reconcileOrder = <T>(stored: T[], all: readonly T[]): T[] => {
  const known = stored.filter((item) => all.includes(item));
  const missing = all.filter((item) => !known.includes(item));
  return [...known, ...missing];
};

/**
 * 对账侧边栏导航分组：仅保留已知导航项并去重（空组保留），
 * 新增的导航项补到末组，存档无效时回退默认分组
 * @param stored - 存档分组
 * @returns 对账后的分组
 */
const reconcileNavGroups = (stored: unknown): SidebarNavGroup[] => {
  const all = DEFAULT_SIDEBAR_NAV_GROUPS.flatMap((group) => group.keys);
  const seen = new Set<string>();
  const groups: SidebarNavGroup[] = [];
  for (const raw of Array.isArray(stored) ? stored : []) {
    const record = raw as Partial<SidebarNavGroup> | null;
    if (!Array.isArray(record?.keys)) continue;
    const keys: string[] = [];
    for (const key of record.keys) {
      if (!all.includes(key) || seen.has(key)) continue;
      seen.add(key);
      keys.push(key);
    }
    groups.push({
      name: typeof record.name === "string" ? record.name : "",
      showName: record.showName === true,
      keys,
    });
  }
  if (groups.length === 0)
    return DEFAULT_SIDEBAR_NAV_GROUPS.map((group) => ({ ...group, keys: [...group.keys] }));
  const missing = all.filter((key) => !seen.has(key));
  if (missing.length > 0) groups[groups.length - 1].keys.push(...missing);
  return groups;
};

/**
 * 对账侧边栏隐藏键：仅保留有效的导航项、歌单分组与歌单路由键，首页不可隐藏
 * @param stored - 存档隐藏键
 * @returns 对账后的隐藏键
 */
const reconcileHiddenKeys = (stored: string[]): string[] => {
  const valid = new Set([
    ...DEFAULT_SIDEBAR_NAV_GROUPS.flatMap((group) => group.keys),
    SIDEBAR_GROUP_MY_PLAYLISTS,
    SIDEBAR_GROUP_SUBSCRIBED,
  ]);
  return stored.filter((key) => key !== "/" && (valid.has(key) || key.startsWith("/collection/")));
};

/**
 * 对账侧边栏歌单顺序：剔除非法存档，保证各字段均为字符串数组
 * @param stored - 存档顺序
 * @returns 对账后的顺序
 */
const reconcilePlaylistOrder = (stored: unknown): SidebarPlaylistOrder => {
  const record = (stored ?? {}) as Partial<Record<keyof SidebarPlaylistOrder, unknown>>;
  const orderOf = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((key) => typeof key === "string") : [];
  return {
    myLocal: orderOf(record.myLocal),
    myOnline: orderOf(record.myOnline),
    subscribed: orderOf(record.subscribed),
  };
};

export const useSettingsStore = defineStore(
  "settings",
  () => {
    /** 界面语言 */
    const locale = ref<LocaleCode>("zh-CN");

    /** 常规 */
    const general = reactive<GeneralSettings>({
      cookieFreeRecommend: false,
      excludeLocalAudioOnPlaylistExport: false,
      excludeCloudAudioOnPlaylistExport: false,
    });

    /** 外观 */
    const appearance = reactive<AppearanceSettings>({
      uiStyle: "native",
      liquidGlassOpacity: 0.5,
      liquidGlassFollowThemeColor: true,
      liquidGlassAccentColor: "multicolor",
      layoutMode: "default",
      songListStyle: "comfortable",
      routeTransition: "fade",
      seamlessTransition: false,
      reduceMotion: false,
      marqueeScroll: true,
      sidebarCollapsed: false,
      sidebarPlaylistCover: false,
      sidebarNavGroups: DEFAULT_SIDEBAR_NAV_GROUPS.map((group) => ({
        ...group,
        keys: [...group.keys],
      })),
      sidebarHiddenKeys: [],
      sidebarKeepEmptyDivider: false,
      sidebarNameWithDivider: false,
      sidebarPlaylistOrder: { myLocal: [], myOnline: [], subscribed: [] },
      showQualitySwitch: false,
      hideSpatialScene: true,
      closeAction: "hide",
      rememberCloseChoice: false,
      fontFamily: "",
      showPerformanceMonitor: false,
    });

    const systemMotion = usePreferredReducedMotion();
    const reducedMotion = computed(
      () => appearance.reduceMotion || systemMotion.value === "reduce",
    );

    /** 播放器 */
    const player = reactive<PlayerSettings>({
      playerBgType: "blur",
      playerBgRenderer: "mesh",
      playerBgFps: 60,
      playerBgFlowSpeed: 2.5,
      playerBgRenderScale: 1.0,
      playerBgFreezeOnPause: false,
      playerBgBeat: true,
      playerBgBeatSensitivity: 1.0,
      playerBgBeatIntensity: 1.0,
      playerBgBeatSmoothing: 0.5,
      playerBgScrimStrength: 1.0,
      playerBgWarpStrength: 1.0,
      playerBgColorGrading: 1.0,
      playerBgDetailLevel: "native",
      playerBgStyle: "standard",
      playerBgTitaniumPaletteAlgorithm: "auto",
      playerBgTitaniumGrain: 0.7,
      playerBgTitaniumSparkle: 0.75,
      playerBgTitaniumSheen: 0.5,
      playerBgTitaniumMetalness: 0.35,
      playerBgTitaniumCrestShiftMs: 2000,
      playerBgTitaniumDithering: true,
      playerBgVibrationFrequency: 1.0,
      playerBgBlurStrength: 1.0,
      playerBgColorExtraction: 1.0,
      playerBgSaturationScale: 1.0,
      layout: "classic",
      portraitImmersiveCover: "always",
      landscapeImmersiveCover: "dynamic",
      portraitHideSpectrum: true,
      coverLyricRatio: 0.45,
      autoCenterCover: true,
      showPlaybackSource: false,
      followCoverColor: true,
      motionCoverSource: "off",
      autoImmersive: true,
      outputDevice: null,
      pauseOnDeviceSwitch: false,
      rememberDeviceVolume: false,
      enableSpectrum: false,
      spectrumBarWidth: 4,
      reverseSpectrum: false,
      songLevel: "hq",
      allowTrialPlay: false,
      preferPluginSource: false,
      timeFormat: "current-total",
      showProgressTooltip: true,
      showProgressLyric: false,
      snapToLyric: false,
      showLyricInBar: true,
      barLyricMode: "translation",
      preloadNextTrack: false,
      transitionMode: "none",
      automixProPreset: "ios27_pro",
      automixProUseModels: true,
      transitionPreference: "standard",
      automixCrossfadeFallback: true,
      searchPlayBehavior: "current",
      songListPlayBehavior: "current",
    });

    /** 强迫症设置 */
    const preset = reactive<PresetSettings>({
      skipKeywordsSongs: false,
      skipTrackKeywords: [...DEFAULT_SKIP_TRACK_KEYWORDS],
      hideVipTag: false,
      hideQualityTag: false,
      hideExplicitTag: false,
      showSubtitle: true,
      noPinyin: false,
    });

    /** 歌词 */
    const lyric = reactive<LyricSettings>({
      lyricSourcePreference: "auto",
      lyricSourceOrder: [...DEFAULT_LYRIC_SOURCE_ORDER],
      lyricFormatOrder: [...DEFAULT_LYRIC_FORMAT_ORDER],
      smartPreferOnline: true,
      preferPluginLyric: false,
      detectBackgroundLyrics: true,
      autoGenerateWordByWord: false,
      cjkTransform: "none",
      adaptiveFontSize: true,
      fontSize: 48,
      translationFontSizeFollowMain: true,
      translationFontSize: 24,
      mergePortraitFontSize: true,
      portraitFontSize: 32,
      portraitTranslationFontSize: 18,
      fontWeight: 700,
      lyricBlendMode: "normal",
      fontFamily: "",
      fontFamilyLatin: "",
      fontFamilyJapanese: "",
      fontFamilyKorean: "",
      fontFamilyChinese: "",
      showTranslation: true,
      showRuby: true,
      showRomanization: true,
      showWordRomanization: true,
      chineseRuby: false,
      enableScale: true,
      bgAlwaysBelow: false,
      enableBalancedWrap: true,
      enableWordHighlight: true,
      enableFloatAnimation: false,
      enableEmphasizeEffect: false,
      enableBlur: true,
      hidePassedLines: false,
      springPreset: "default",
      springMass: 0.9,
      springDamping: 15,
      springStiffness: 90,
      alignPosition: 0.35,
      alignment: "auto",
      wordFadeWidth: 0.5,
      inactiveAlpha: 0.2,
      enableExcludeLyrics: true,
      excludeLyricsUserKeywords: [],
      excludeLyricsUserRegexes: [],
      engine: "physics",
      amllTextAutospace: false,
      useAMSpring: true,
      amllVerticalSpringMass: 1,
      amllVerticalSpringDamping: 15,
      amllVerticalSpringStiffness: 100,
      amllVerticalSpringSoft: false,
      amllScaleSpringMass: 1,
      amllScaleSpringDamping: 20,
      amllScaleSpringStiffness: 100,
      amllScaleSpringSoft: false,
      amllCleanUnintentionalOverlaps: true,
      amllTryAdvanceStartTime: true,
      amllSyncMainAndBackgroundLines: true,
      amllNormalizeSpaces: true,
      amllResetLineTimestamps: true,
    });

    /** 系统配置 - 传递主进程 */
    const system = reactive<SystemConfig>(structuredClone(defaultSystemConfig));

    // 在持久化插件恢复存档前捕获默认值，重置时保留现有响应式对象引用。
    const localDefaults = structuredClone({
      general: toRaw(general),
      appearance: toRaw(appearance),
      player: toRaw(player),
      preset: toRaw(preset),
      lyric: toRaw(lyric),
    });

    /** 桌面歌词窗口是否打开；由主进程广播 */
    const isDesktopLyricOpen = ref(false);

    /** 灵动岛窗口是否打开；由主进程广播 */
    const isDynamicIslandOpen = ref(false);

    /** 任务栏歌词窗口是否打开；由主进程广播 */
    const isTaskbarLyricOpen = ref(false);

    /**
     * 对齐主进程快照，保留内容相同的响应式字段
     * @param target - 当前的配置镜像
     * @param source - 主进程返回的完整配置或分组
     */
    const deepAssign = (target: object, source: object): void => {
      const current = target as Record<string, unknown>;
      const incoming = source as Record<string, unknown>;
      for (const key of Object.keys(current)) {
        if (!Object.hasOwn(incoming, key)) delete current[key];
      }
      for (const key of Object.keys(incoming)) {
        const next = incoming[key];
        const cur = current[key];
        if (
          next &&
          typeof next === "object" &&
          !Array.isArray(next) &&
          cur &&
          typeof cur === "object" &&
          !Array.isArray(cur)
        ) {
          deepAssign(cur, next);
        } else if (
          Array.isArray(next) && Array.isArray(cur)
            ? JSON.stringify(cur) !== JSON.stringify(next)
            : cur !== next
        ) {
          current[key] = next;
        }
      }
    };

    let pendingWrites = Promise.resolve();
    let readSequence = 0;
    let latestApplied = 0;

    /**
     * 串行提交配置，保证快速修改和整盘操作按发起顺序生效
     * @param write - 写入并应用已确认配置的操作
     * @returns 本次操作的结果
     */
    const queueWrite = <T>(write: () => Promise<T>): Promise<T> => {
      const result = pendingWrites.then(write);
      pendingWrites = result.then(
        () => {},
        () => {},
      );
      return result;
    };

    /**
     * 应用已确认的完整配置或分组，丢弃早于已应用变更的快照
     * @param target - 当前配置镜像
     * @param snapshot - 主进程返回的同类型配置
     * @param revision - 主动读取时生成的序号，省略时为新变更
     */
    const applySystemConfig = <T extends object>(
      target: T,
      snapshot: NoInfer<T>,
      revision = ++readSequence,
    ): void => {
      if (revision < latestApplied) return;
      latestApplied = revision;
      deepAssign(target, snapshot);
    };

    /** 拉取主进程配置，等待已发起的写入提交 */
    const syncSystem = async (): Promise<void> => {
      await pendingWrites;
      const request = ++readSequence;
      try {
        applySystemConfig(system, await window.api.config.getAll(), request);
      } catch (error) {
        console.error("[settings] config.getAll failed", error);
      }
    };

    /** IPC 订阅取消回调集合 */
    const unsubscribers: Array<() => void> = [
      // 订阅桌面歌词配置变化：歌词窗口点锁定按钮等场景需要回流到主窗口设置页
      window.api.desktopLyric.onConfigChange((next) => {
        applySystemConfig(system.desktopLyric, next);
      }),
      // 订阅桌面歌词窗口开关状态
      window.api.window.onDesktopLyricVisibilityChange((open) => {
        isDesktopLyricOpen.value = open;
      }),
      // 订阅灵动岛配置变化
      window.api.dynamicIsland.onConfigChange((next) => {
        applySystemConfig(system.dynamicIsland, next);
      }),
      // 订阅灵动岛窗口开关状态
      window.api.window.onDynamicIslandVisibilityChange((open) => {
        isDynamicIslandOpen.value = open;
      }),
      // 订阅任务栏歌词窗口开关状态
      window.api.window.onTaskbarLyricVisibilityChange((open) => {
        isTaskbarLyricOpen.value = open;
      }),
    ];

    onScopeDispose(() => {
      for (const off of unsubscribers) off();
      unsubscribers.length = 0;
    });

    // 拉取窗口初始开关状态
    window.api.window
      .isDesktopLyricOpen()
      .then((open) => {
        isDesktopLyricOpen.value = open;
      })
      .catch(() => {});
    window.api.window
      .isDynamicIslandOpen()
      .then((open) => {
        isDynamicIslandOpen.value = open;
      })
      .catch(() => {});
    window.api.window
      .isTaskbarLyricOpen()
      .then((open) => {
        isTaskbarLyricOpen.value = open;
      })
      .catch(() => {});

    /**
     * 保存配置，主进程确认落盘后再更新界面
     * @param keyPath - 主进程配置路径
     * @param value - 待保存的值
     * @returns 配置是否已保存
     */
    const setSystem = async (keyPath: string, value: unknown): Promise<boolean> => {
      try {
        const next = structuredClone(toRaw(value));
        await queueWrite(async () => {
          await window.api.config.set(keyPath, next);
          latestApplied = ++readSequence;
          setByPath(system, keyPath, next);
        });
        return true;
      } catch (error) {
        console.error("[settings] config.set failed", keyPath, error);
        toast.error(i18n.global.t("settings.saveFailed"));
        return false;
      }
    };

    /** 重置主进程配置并应用落盘后的快照 */
    const resetSystem = (): Promise<void> =>
      queueWrite(async () => applySystemConfig(system, await window.api.config.reset()));

    /**
     * 恢复主进程配置并应用迁移后的快照
     * @param config - 备份中的主进程配置
     */
    const restoreSystem = (config: unknown): Promise<void> =>
      queueWrite(async () => applySystemConfig(system, await window.api.config.replaceAll(config)));

    /** 本地配置写入后处理 */
    const afterLocalChange = (path: string, value: unknown): void => {
      if (path === "lyric.springPreset" && value !== "custom") {
        const params = SPRING_PRESETS[value as Exclude<SpringPreset, "custom">];
        lyric.springMass = params.mass;
        lyric.springDamping = params.damping;
        lyric.springStiffness = params.stiffness;
      }
    };

    /** setup store 需要显式提供重置动作，开发与生产环境保持一致。 */
    const $reset = (): void => {
      locale.value = "zh-CN";
      const defaults = structuredClone(localDefaults);
      for (const [target, source] of [
        [general, defaults.general],
        [appearance, defaults.appearance],
        [player, defaults.player],
        [preset, defaults.preset],
        [lyric, defaults.lyric],
      ]) {
        deepAssign(
          target as unknown as Record<string, unknown>,
          source as unknown as Record<string, unknown>,
        );
      }
      deepAssign(
        system as unknown as Record<string, unknown>,
        structuredClone(defaultSystemConfig) as unknown as Record<string, unknown>,
      );
    };

    return {
      locale,
      general,
      appearance,
      reducedMotion,
      player,
      preset,
      lyric,
      system,
      isDesktopLyricOpen,
      isDynamicIslandOpen,
      isTaskbarLyricOpen,
      syncSystem,
      setSystem,
      resetSystem,
      restoreSystem,
      afterLocalChange,
      $reset,
    };
  },
  {
    persist: {
      storage: localStorage,
      omit: ["system", "isDesktopLyricOpen", "isDynamicIslandOpen", "isTaskbarLyricOpen"],
      serializer: {
        serialize: JSON.stringify,
        deserialize: (value) => {
          const saved = JSON.parse(value) as {
            player?: Partial<Omit<PlayerSettings, "portraitImmersiveCover">> & {
              dynamicCover?: boolean;
              portraitImmersiveCover?: ImmersiveCoverMode | boolean;
            };
          };
          // 先于默认值合并迁移，避免默认 off 掩盖旧开关；显式的新来源设置优先。
          if (saved.player) {
            if (saved.player.motionCoverSource === undefined && saved.player.dynamicCover) {
              saved.player.motionCoverSource = "ncm";
            }
            delete saved.player.dynamicCover;
            // 旧版布尔竖屏沉浸封面迁移为三档枚举
            if (typeof saved.player.portraitImmersiveCover === "boolean") {
              saved.player.portraitImmersiveCover = saved.player.portraitImmersiveCover
                ? "always"
                : "off";
            }
          }
          return saved;
        },
      },
      afterHydrate: ({ store }) => {
        const { player, preset, lyric, appearance, general } = store as unknown as {
          player: PlayerSettings;
          preset: PresetSettings;
          lyric: LyricSettings;
          appearance: AppearanceSettings;
          general: GeneralSettings;
        };
        if (typeof general.cookieFreeRecommend !== "boolean") {
          general.cookieFreeRecommend = false;
        }
        if (
          typeof appearance.liquidGlassOpacity !== "number" ||
          !Number.isFinite(appearance.liquidGlassOpacity)
        ) {
          appearance.liquidGlassOpacity = 0.5;
        } else {
          appearance.liquidGlassOpacity = Math.min(1, Math.max(0, appearance.liquidGlassOpacity));
        }
        if (typeof appearance.liquidGlassFollowThemeColor !== "boolean") {
          appearance.liquidGlassFollowThemeColor = true;
        }
        if (
          typeof appearance.liquidGlassAccentColor !== "string" ||
          !appearance.liquidGlassAccentColor.trim()
        ) {
          appearance.liquidGlassAccentColor = "multicolor";
        }
        if ((player.playerBgRenderer as string) === "fambl") {
          player.playerBgType = "apple-music-modern";
          player.playerBgRenderer = "mesh";
        }
        if (!["mesh", "isolation", "titanium", "pixi"].includes(player.playerBgRenderer)) {
          player.playerBgRenderer = "mesh";
        }
        if (
          (player.playerBgType as string) === "apple-music" ||
          (player.playerBgType as string) === "apple-music-reverse" ||
          (player.playerBgType as string) === "apple-music-web"
        ) {
          player.playerBgType = "apple-music-modern";
        }
        if (
          typeof player.playerBgVibrationFrequency !== "number" ||
          !Number.isFinite(player.playerBgVibrationFrequency)
        ) {
          player.playerBgVibrationFrequency = 1.0;
        }
        if (
          typeof player.playerBgBlurStrength !== "number" ||
          !Number.isFinite(player.playerBgBlurStrength)
        ) {
          player.playerBgBlurStrength = 1.0;
        }
        if (
          typeof player.playerBgColorExtraction !== "number" ||
          !Number.isFinite(player.playerBgColorExtraction)
        ) {
          player.playerBgColorExtraction = 1.0;
        }
        if (
          typeof player.playerBgSaturationScale !== "number" ||
          !Number.isFinite(player.playerBgSaturationScale)
        ) {
          player.playerBgSaturationScale = 1.0;
        }
        if (
          typeof player.playerBgBeatSensitivity !== "number" ||
          !Number.isFinite(player.playerBgBeatSensitivity)
        ) {
          player.playerBgBeatSensitivity = 1.0;
        }
        if (
          typeof player.playerBgBeatIntensity !== "number" ||
          !Number.isFinite(player.playerBgBeatIntensity)
        ) {
          player.playerBgBeatIntensity = 1.0;
        }
        if (
          typeof player.playerBgBeatSmoothing !== "number" ||
          !Number.isFinite(player.playerBgBeatSmoothing)
        ) {
          player.playerBgBeatSmoothing = 0.5;
        }
        if (
          typeof player.playerBgScrimStrength !== "number" ||
          !Number.isFinite(player.playerBgScrimStrength)
        ) {
          player.playerBgScrimStrength = 1.0;
        }
        if (
          typeof player.playerBgWarpStrength !== "number" ||
          !Number.isFinite(player.playerBgWarpStrength)
        ) {
          player.playerBgWarpStrength = 1.0;
        }
        if (
          typeof player.playerBgColorGrading !== "number" ||
          !Number.isFinite(player.playerBgColorGrading)
        ) {
          player.playerBgColorGrading =
            typeof player.playerBgColorExtraction === "number" &&
            Number.isFinite(player.playerBgColorExtraction)
              ? player.playerBgColorExtraction
              : 1.0;
        }
        // 仅保留与原生 Apple Music 一致的单一细节预设与标准风格
        player.playerBgDetailLevel = "native";
        player.playerBgStyle = "standard";
        // 旧默认 0.5 缩放会导致分界线锯齿，迁移到 1.0 原生缩放
        if (player.playerBgRenderScale === 0.5) {
          player.playerBgRenderScale = 1.0;
        }
        const isImmersiveMode = (val: unknown): val is ImmersiveCoverMode =>
          val === "always" || val === "dynamic" || val === "off";
        if (!isImmersiveMode(player.portraitImmersiveCover)) {
          player.portraitImmersiveCover = "always";
        }
        if (!isImmersiveMode(player.landscapeImmersiveCover)) {
          player.landscapeImmersiveCover = "dynamic";
        }
        if (
          player.transitionMode !== "crossfade" &&
          player.transitionMode !== "automix" &&
          player.transitionMode !== "automix-pro"
        ) {
          player.transitionMode = "none";
        }
        if (
          player.automixProPreset !== "ios27_pro" &&
          player.automixProPreset !== "ios27" &&
          player.automixProPreset !== "ios26"
        ) {
          player.automixProPreset = "ios27_pro";
        }
        if (typeof player.automixProUseModels !== "boolean") {
          player.automixProUseModels = true;
        }
        if (
          player.transitionPreference !== "conservative" &&
          player.transitionPreference !== "eager"
        ) {
          player.transitionPreference = "standard";
        }
        if (typeof lyric.detectBackgroundLyrics !== "boolean") {
          lyric.detectBackgroundLyrics = true;
        }
        if (typeof lyric.mergePortraitFontSize !== "boolean") {
          lyric.mergePortraitFontSize = true;
        }
        if (
          typeof lyric.portraitFontSize !== "number" ||
          !Number.isFinite(lyric.portraitFontSize)
        ) {
          lyric.portraitFontSize = 32;
        }
        if (
          typeof lyric.portraitTranslationFontSize !== "number" ||
          !Number.isFinite(lyric.portraitTranslationFontSize)
        ) {
          lyric.portraitTranslationFontSize = 18;
        }
        if (typeof preset?.noPinyin !== "boolean") {
          preset.noPinyin = false;
        }
        if (!Array.isArray(preset.skipTrackKeywords)) {
          preset.skipTrackKeywords = [...DEFAULT_SKIP_TRACK_KEYWORDS];
        }
        if (typeof appearance.hideSpatialScene !== "boolean") {
          appearance.hideSpatialScene = true;
        }
        if (typeof appearance.marqueeScroll !== "boolean") {
          appearance.marqueeScroll = true;
        }
        lyric.lyricSourceOrder = reconcileOrder(lyric.lyricSourceOrder, ALL_PLATFORMS);
        lyric.lyricFormatOrder = reconcileOrder(lyric.lyricFormatOrder, DEFAULT_LYRIC_FORMAT_ORDER);
        appearance.sidebarNavGroups = reconcileNavGroups(appearance.sidebarNavGroups ?? []);
        appearance.sidebarHiddenKeys = reconcileHiddenKeys(appearance.sidebarHiddenKeys ?? []);
        appearance.sidebarPlaylistOrder = reconcilePlaylistOrder(appearance.sidebarPlaylistOrder);
      },
    },
  },
);
