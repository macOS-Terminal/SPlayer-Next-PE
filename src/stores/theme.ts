import { useSettingsStore } from "@/stores/settings";
import type { ThemeMode, ThemeSource, AppearanceStyle, ImageBackgroundConfig } from "@/types/theme";
import {
  generatePalette,
  applyThemeToDOM,
  extractColorFromImageUrl,
  computeLiquidGlassDockAccent,
  DEFAULT_PRIMARY,
  SOLID_PALETTE_LIGHT,
  SOLID_PALETTE_DARK,
} from "@/utils/color";

/** 主题模式循环顺序 */
const MODE_CYCLE: ThemeMode[] = ["light", "dark", "system"];

const defaultImageBackground: ImageBackgroundConfig = { src: "", blur: 0, dim: 0.4, scale: 1.2 };

export const useThemeStore = defineStore(
  "theme",
  () => {
    /** 主题模式 */
    const mode = ref<ThemeMode>("system");
    /** 颜色来源 */
    const source = ref<ThemeSource>("default");
    /** 自定义主色 HEX */
    const customColor = ref(DEFAULT_PRIMARY);
    /** 全局着色 */
    const globalTint = ref(false);
    /** 封面取色 HEX */
    const coverColor = ref<string | null>(null);
    /** 外观风格 */
    const appearanceStyle = ref<AppearanceStyle>("solid");
    /** 图片背景配置 */
    const imageBackground = reactive<ImageBackgroundConfig>({ ...defaultImageBackground });
    /** 从背景图提取的主色 */
    const imageBackgroundColor = ref<string | null>(null);
    /** Matugen 种子色（来源：Matugen 写出的颜色文件） */
    const matugenColor = ref<string | null>(null);
    /** Matugen 颜色文件路径，留空则用默认位置 */
    const matugenPath = ref("");

    /** 实际生效的风格 */
    const effectiveStyle = computed<AppearanceStyle>(() =>
      appearanceStyle.value === "image" && !imageBackground.src ? "solid" : appearanceStyle.value,
    );

    /** 系统暗色偏好 */
    const systemDark = usePreferredDark();

    /** 当前是否为暗色 */
    const isDark = computed(() => {
      if (effectiveStyle.value === "image") return true;
      if (mode.value === "dark") return true;
      if (mode.value === "light") return false;
      return systemDark.value;
    });

    /** 当前使用的主色 HEX */
    const activeColor = computed(() => {
      if (source.value === "cover" && coverColor.value) return coverColor.value;
      if (source.value === "custom") return customColor.value;
      if (source.value === "matugen" && matugenColor.value) return matugenColor.value;
      return DEFAULT_PRIMARY;
    });

    /** 实际生效的全局着色 */
    const effectiveGlobalTint = computed(() =>
      effectiveStyle.value === "image" ? true : globalTint.value,
    );
    /** 实际生效的封面颜色 */
    const trackedColorForCover = computed(() =>
      effectiveStyle.value === "image" ? imageBackgroundColor.value : coverColor.value,
    );
    /** 实际生效的主色 HEX */
    const effectiveColor = computed(() => {
      if (source.value === "cover" && trackedColorForCover.value) return trackedColorForCover.value;
      if (source.value === "custom") return customColor.value;
      if (source.value === "matugen" && matugenColor.value) return matugenColor.value;
      return DEFAULT_PRIMARY;
    });

    /** 应用主题到 DOM（Liquid Glass 模式下保持表面中性光学玻璃色，不随全局主题色染色） */
    const apply = (): void => {
      const settings = useSettingsStore();
      const useSolid =
        source.value === "solid" || (source.value === "cover" && !trackedColorForCover.value);
      const allowGlobalTint =
        effectiveGlobalTint.value && settings.appearance.uiStyle !== "liquidGlass";
      const palette = useSolid
        ? isDark.value
          ? SOLID_PALETTE_DARK
          : SOLID_PALETTE_LIGHT
        : generatePalette(effectiveColor.value, isDark.value, allowGlobalTint);
      applyThemeToDOM(palette, coverColor.value, isDark.value);
      const lgDockAccent = computeLiquidGlassDockAccent(
        effectiveColor.value,
        isDark.value,
        useSolid,
      );
      document.documentElement.style.setProperty("--lg-dock-accent", lgDockAccent);
      document.documentElement.dataset.appearanceStyle = effectiveStyle.value;
    };

    /** 循环切换主题模式 */
    const cycleMode = (): void => {
      const idx = MODE_CYCLE.indexOf(mode.value);
      mode.value = MODE_CYCLE[(idx + 1) % MODE_CYCLE.length];
    };

    /** 设置自定义主色 HEX */
    const setCustomColor = (hex: string): void => {
      customColor.value = hex;
      source.value = "custom";
    };

    /** 设置颜色来源 */
    const setSource = (newSource: ThemeSource): void => {
      source.value = newSource;
    };

    /** 拉取 Matugen 当前种子色 */
    const syncMatugen = async (): Promise<void> => {
      try {
        const hit = await window.api.matugen.read(matugenPath.value || undefined);
        if (hit?.color) matugenColor.value = hit.color;
      } catch {
        /* 主进程不可用时忽略 */
      }
    };

    /** 恢复主题偏好和背景的默认状态 */
    const $reset = (): void => {
      mode.value = "system";
      source.value = "default";
      customColor.value = DEFAULT_PRIMARY;
      globalTint.value = false;
      appearanceStyle.value = "solid";
      Object.assign(imageBackground, defaultImageBackground);
      imageBackgroundColor.value = null;
    };

    /**
     * 重新提取背景图主色，忽略背景切换或重置前发起的请求
     * @param src - 当前背景图地址
     */
    const refreshImageColor = async (src: string): Promise<void> => {
      const color = src ? await extractColorFromImageUrl(src) : null;
      if (src === imageBackground.src) imageBackgroundColor.value = color;
    };

    /** 初始化 */
    const init = (): void => {
      // 迁移旧版 matugen-next.js 插件写入的扩展标志
      const legacyBg = imageBackground as ImageBackgroundConfig & { matugenActive?: boolean };
      if (legacyBg.matugenActive === true) {
        source.value = "matugen";
        delete legacyBg.matugenActive;
      } else if ("matugenActive" in legacyBg) {
        delete legacyBg.matugenActive;
      }

      if (typeof customColor.value !== "string" || !customColor.value.startsWith("#")) {
        customColor.value = DEFAULT_PRIMARY;
      }
      // 启动时若已有背景图
      if (imageBackground.src) void refreshImageColor(imageBackground.src);
      apply();
      // 监听背景图变化
      watch(
        () => imageBackground.src,
        (src) => {
          void refreshImageColor(src);
        },
      );
      // 影响渲染的值变化（含 Liquid Glass UI 模式切换）
      const settings = useSettingsStore();
      watch(
        [
          isDark,
          effectiveColor,
          source,
          effectiveGlobalTint,
          coverColor,
          effectiveStyle,
          () => settings.appearance.uiStyle,
          () => settings.appearance.liquidGlassFollowThemeColor,
          () => settings.appearance.liquidGlassAccentColor,
        ],
        () => apply(),
      );
      // 先注册主进程推送监听，避免 start 立即广播丢失
      window.api.matugen.onChanged((color) => {
        if (source.value === "matugen" && color) matugenColor.value = color;
      });
      // Matugen：选中该配色来源时读取并持续监听颜色文件
      watch(
        [source, matugenPath],
        ([current, path]) => {
          if (current !== "matugen") {
            void window.api.matugen.stop();
            return;
          }
          void syncMatugen();
          void window.api.matugen.start(path || undefined);
        },
        { immediate: true },
      );
    };

    return {
      mode,
      source,
      customColor,
      matugenColor,
      matugenPath,
      globalTint,
      coverColor,
      appearanceStyle,
      imageBackground,
      imageBackgroundColor,
      isDark,
      activeColor,
      effectiveColor,
      effectiveStyle,
      cycleMode,
      setCustomColor,
      setSource,
      init,
      $reset,
    };
  },
  {
    persist: {
      storage: localStorage,
      pick: [
        "mode",
        "source",
        "customColor",
        "matugenPath",
        "globalTint",
        "appearanceStyle",
        "imageBackground",
        "imageBackgroundColor",
      ],
    },
  },
);
