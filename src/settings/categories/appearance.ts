import type { SettingCategory } from "@/types/settings-schema";
import { useSettingsStore } from "@/stores/settings";
import { useThemeStore } from "@/stores/theme";
import FontConfig from "@/components/settings/custom/FontConfig.vue";
import BackgroundImagePicker from "@/components/settings/custom/BackgroundImagePicker.vue";
import SidebarCustomizeConfig from "@/components/settings/custom/SidebarCustomizeConfig.vue";
import LiquidGlassEntryRow from "@/components/settings/custom/LiquidGlassEntryRow.vue";
import IconLucidePalette from "~icons/lucide/palette";

const appearanceCategory: SettingCategory = {
  id: "appearance",
  icon: IconLucidePalette,
  sections: [
    {
      id: "theme",
      items: [
        {
          key: "uiStyle",
          type: "select",
          binding: { store: "settings", path: "appearance.uiStyle" },
          options: [
            { value: "native", labelKey: "settings.uiStyle.native" },
            { value: "liquidGlass", labelKey: "settings.uiStyle.liquidGlass" },
          ],
          defaultValue: "native",
          confirm: {
            when: (next) => next === "liquidGlass",
            titleKey: "settings.confirm.highResourceTitle",
            contentKey: "settings.confirm.liquidGlassHighResourceContent",
            type: "warning",
          },
        },
        {
          key: "liquidGlassOpacity",
          type: "custom",
          fullWidth: true,
          component: LiquidGlassEntryRow,
          binding: { store: "settings", path: "appearance.liquidGlassOpacity" },
          defaultValue: 0.5,
          visible: () => useSettingsStore().appearance.uiStyle === "liquidGlass",
        },
        {
          key: "themeMode",
          type: "select",
          binding: { store: "theme", path: "mode" },
          options: [
            { value: "light", labelKey: "settings.themeMode.light" },
            { value: "dark", labelKey: "settings.themeMode.dark" },
            { value: "system", labelKey: "settings.themeMode.system" },
          ],
          defaultValue: "system",
          // 图片背景下强制暗色，禁用此开关
          disabled: () => useThemeStore().appearanceStyle === "image",
        },
        {
          key: "themeSource",
          type: "select",
          binding: { store: "theme", path: "source" },
          options: [
            { value: "default", labelKey: "settings.themeSource.default" },
            { value: "custom", labelKey: "settings.themeSource.custom" },
            { value: "cover", labelKey: "settings.themeSource.cover" },
            { value: "solid", labelKey: "settings.themeSource.solid" },
            { value: "matugen", labelKey: "settings.themeSource.matugen" },
          ],
          defaultValue: "default",
          childrenCondition: () => useThemeStore().source === "custom",
          hideChildren: true,
          children: [
            {
              key: "customColor",
              type: "color",
              binding: { store: "theme", path: "customColor" },
              defaultValue: "#fe7971",
              showAlpha: false,
              colorFormat: "hex",
            },
          ],
        },
        {
          key: "matugenPath",
          type: "text",
          binding: { store: "theme", path: "matugenPath" },
          defaultValue: "",
          placeholderKey: "settings.matugenPath.placeholder",
          visible: () => useThemeStore().source === "matugen",
        },
        {
          key: "globalTint",
          type: "switch",
          binding: { store: "theme", path: "globalTint" },
          defaultValue: false,
          // 图片背景下强制开启全局着色，禁用切换
          disabled: () => useThemeStore().appearanceStyle === "image",
        },
      ],
    },
    {
      id: "appearanceStyle",
      items: [
        {
          key: "appearanceStyle",
          type: "select",
          binding: { store: "theme", path: "appearanceStyle" },
          options: [
            { value: "solid", labelKey: "settings.appearanceStyle.solid" },
            { value: "image", labelKey: "settings.appearanceStyle.image" },
          ],
          defaultValue: "solid",
          childrenCondition: () => useThemeStore().appearanceStyle === "image",
          hideChildren: true,
          children: [
            {
              key: "backgroundImage",
              type: "custom",
              component: BackgroundImagePicker,
            },
            {
              key: "backgroundBlur",
              type: "slider",
              binding: { store: "theme", path: "imageBackground.blur" },
              min: 0,
              max: 80,
              step: 1,
              defaultValue: 0,
              marks: { 0: "0", 20: "20", 40: "40", 80: "80" },
            },
            {
              key: "backgroundDim",
              type: "slider",
              binding: { store: "theme", path: "imageBackground.dim" },
              min: 0.3,
              max: 0.9,
              step: 0.05,
              defaultValue: 0.4,
              marks: { 0.3: "0.3", 0.4: "0.4", 0.9: "0.9" },
            },
            {
              key: "backgroundScale",
              type: "slider",
              binding: { store: "theme", path: "imageBackground.scale" },
              min: 1,
              max: 2,
              step: 0.05,
              defaultValue: 1.2,
              marks: { 1: "1", 1.2: "1.2", 2: "2" },
            },
          ],
        },
      ],
    },
    {
      id: "font",
      items: [
        {
          key: "fontConfig",
          type: "custom",
          component: FontConfig,
        },
      ],
    },
    {
      id: "layout",
      items: [
        {
          key: "layoutMode",
          type: "select",
          binding: { store: "settings", path: "appearance.layoutMode" },
          options: [
            { value: "default", labelKey: "settings.layoutMode.default" },
            { value: "sidebar-full", labelKey: "settings.layoutMode.sidebarFull" },
            { value: "floating", labelKey: "settings.layoutMode.floating" },
          ],
          defaultValue: "default",
        },
        {
          key: "songListStyle",
          type: "select",
          binding: { store: "settings", path: "appearance.songListStyle" },
          options: [
            { value: "comfortable", labelKey: "settings.songListStyle.comfortable" },
            { value: "compact", labelKey: "settings.songListStyle.compact" },
          ],
          defaultValue: "comfortable",
        },
        {
          key: "sidebarPlaylistCover",
          type: "switch",
          binding: { store: "settings", path: "appearance.sidebarPlaylistCover" },
          defaultValue: false,
        },
        {
          key: "sidebarCustomize",
          type: "custom",
          component: SidebarCustomizeConfig,
        },
        {
          key: "showQualitySwitch",
          type: "switch",
          binding: { store: "settings", path: "appearance.showQualitySwitch" },
          defaultValue: false,
        },
      ],
    },
    {
      id: "softwareAnimations",
      items: [
        {
          key: "reduceMotion",
          type: "switch",
          binding: { store: "settings", path: "appearance.reduceMotion" },
          defaultValue: false,
        },
        {
          key: "marqueeScroll",
          type: "switch",
          binding: { store: "settings", path: "appearance.marqueeScroll" },
          defaultValue: true,
        },
        {
          key: "routeTransition",
          type: "select",
          binding: { store: "settings", path: "appearance.routeTransition" },
          options: [
            { value: "none", labelKey: "settings.routeTransition.none" },
            { value: "fade", labelKey: "settings.routeTransition.fade" },
            { value: "slide", labelKey: "settings.routeTransition.slide" },
            { value: "zoom", labelKey: "settings.routeTransition.zoom" },
          ],
          defaultValue: "fade",
        },
        {
          key: "seamlessTransition",
          type: "switch",
          binding: { store: "settings", path: "appearance.seamlessTransition" },
          defaultValue: false,
        },
      ],
    },
    {
      id: "playerBar",
      items: [
        {
          key: "showLyricInBar",
          type: "switch",
          binding: { store: "settings", path: "player.showLyricInBar" },
          defaultValue: true,
          children: [
            {
              key: "barLyricMode",
              type: "select",
              binding: { store: "settings", path: "player.barLyricMode" },
              options: [
                { value: "lyric", labelKey: "settings.barLyricMode.lyric" },
                { value: "translation", labelKey: "settings.barLyricMode.translation" },
                { value: "word", labelKey: "settings.barLyricMode.word" },
              ],
              defaultValue: "translation",
            },
          ],
        },
        {
          key: "showProgressTooltip",
          type: "switch",
          binding: { store: "settings", path: "player.showProgressTooltip" },
          defaultValue: true,
          children: [
            {
              key: "showProgressLyric",
              type: "switch",
              binding: { store: "settings", path: "player.showProgressLyric" },
              defaultValue: false,
            },
          ],
        },
        {
          key: "snapToLyric",
          type: "switch",
          binding: { store: "settings", path: "player.snapToLyric" },
          defaultValue: false,
        },
        {
          key: "timeFormat",
          type: "select",
          binding: { store: "settings", path: "player.timeFormat" },
          options: [
            { value: "current-total", labelKey: "settings.timeFormat.currentTotal" },
            { value: "remaining-total", labelKey: "settings.timeFormat.remainingTotal" },
            { value: "current-remaining", labelKey: "settings.timeFormat.currentRemaining" },
          ],
          defaultValue: "current-total",
          descriptionKey: "settings.timeFormat.description",
        },
      ],
    },
    {
      id: "fullPlayer",
      items: [
        {
          key: "playerLayout",
          type: "select",
          binding: { store: "settings", path: "player.layout" },
          options: [
            { value: "classic", labelKey: "settings.playerLayout.classic" },
            { value: "fullCover", labelKey: "settings.playerLayout.fullCover" },
            { value: "fullLyric", labelKey: "settings.playerLayout.fullLyric" },
            { value: "apple", labelKey: "settings.playerLayout.apple" },
          ],
          defaultValue: "classic",
          // 封面占比与自动居中只作用于经典布局
          childrenCondition: () => useSettingsStore().player.layout === "classic",
          hideChildren: true,
          children: [
            {
              key: "coverLyricRatio",
              type: "slider",
              binding: { store: "settings", path: "player.coverLyricRatio" },
              min: 0.3,
              max: 0.6,
              step: 0.05,
              defaultValue: 0.45,
              marks: { 0.3: "30%", 0.45: "45%", 0.6: "60%" },
            },
            {
              key: "autoCenterCover",
              type: "switch",
              binding: { store: "settings", path: "player.autoCenterCover" },
              defaultValue: true,
            },
          ],
        },
        {
          key: "showPlaybackSource",
          type: "switch",
          binding: { store: "settings", path: "player.showPlaybackSource" },
          defaultValue: false,
        },
        {
          key: "followCoverColor",
          type: "switch",
          binding: { store: "settings", path: "player.followCoverColor" },
          defaultValue: true,
        },
        {
          key: "motionCover",
          type: "select",
          binding: { store: "settings", path: "player.motionCoverSource" },
          options: [
            { value: "off", labelKey: "settings.motionCover.off" },
            { value: "ncm", labelKey: "settings.motionCover.ncm" },
            { value: "qm", labelKey: "settings.motionCover.qm" },
            { value: "am", labelKey: "settings.motionCover.am" },
            { value: "amFirst", labelKey: "settings.motionCover.amFirst" },
          ],
          defaultValue: "off",
          tag: { text: "Beta" },
        },
        {
          key: "autoImmersive",
          type: "switch",
          binding: { store: "settings", path: "player.autoImmersive" },
          defaultValue: false,
        },
        {
          key: "landscapeImmersiveCover",
          type: "select",
          binding: { store: "settings", path: "player.landscapeImmersiveCover" },
          options: [
            { value: "always", labelKey: "settings.immersiveCoverMode.always" },
            { value: "dynamic", labelKey: "settings.immersiveCoverMode.dynamic" },
            { value: "off", labelKey: "settings.immersiveCoverMode.off" },
          ],
          defaultValue: "dynamic",
        },
        {
          key: "portraitImmersiveCover",
          type: "select",
          binding: { store: "settings", path: "player.portraitImmersiveCover" },
          options: [
            { value: "always", labelKey: "settings.immersiveCoverMode.always" },
            { value: "dynamic", labelKey: "settings.immersiveCoverMode.dynamic" },
            { value: "off", labelKey: "settings.immersiveCoverMode.off" },
          ],
          defaultValue: "always",
        },
        {
          key: "keepScreenAwake",
          type: "switch",
          binding: { store: "settings", path: "system.player.keepScreenAwake" },
          defaultValue: false,
        },
      ],
    },
    {
      id: "playerBackground",
      items: [
        {
          key: "playerBgType",
          type: "select",
          binding: { store: "settings", path: "player.playerBgType" },
          options: [
            { value: "blur", labelKey: "settings.playerBgType.blur" },
            { value: "solid", labelKey: "settings.playerBgType.solid" },
            { value: "animation", labelKey: "settings.playerBgType.animation" },
            { value: "apple-music-classic", labelKey: "settings.playerBgType.appleMusicClassic" },
            { value: "apple-music-modern", labelKey: "settings.playerBgType.appleMusicModern" },
          ],
          defaultValue: "blur",
          confirm: {
            when: (next) =>
              next === "animation" ||
              next === "apple-music-classic" ||
              next === "apple-music-modern",
            titleKey: "settings.confirm.highResourceTitle",
            contentKey: "settings.confirm.highResourceContent",
            type: "warning",
          },
          childrenCondition: () =>
            ["animation", "apple-music-classic", "apple-music-modern"].includes(
              useSettingsStore().player.playerBgType,
            ),
          hideChildren: true,
          children: [
            {
              key: "playerBgRenderer",
              type: "select",
              binding: { store: "settings", path: "player.playerBgRenderer" },
              visible: () => useSettingsStore().player.playerBgType === "animation",
              options: [
                { value: "mesh", labelKey: "settings.playerBgRenderer.mesh" },
                { value: "titanium", labelKey: "settings.playerBgRenderer.titanium" },
                { value: "isolation", labelKey: "settings.playerBgRenderer.isolation" },
                { value: "pixi", labelKey: "settings.playerBgRenderer.pixi" },
              ],
              defaultValue: "mesh",
            },
            {
              key: "playerBgFlowSpeed",
              type: "slider",
              binding: { store: "settings", path: "player.playerBgFlowSpeed" },
              min: 0.05,
              max: 8,
              step: 0.05,
              defaultValue: 2.5,
              marks: { 0.5: "0.5", 2.5: "2.5", 8: "8" },
            },
            {
              key: "playerBgRenderScale",
              type: "slider",
              binding: { store: "settings", path: "player.playerBgRenderScale" },
              visible: () => useSettingsStore().player.playerBgType !== "apple-music-modern",
              min: 0.5,
              max: 2,
              step: 0.1,
              defaultValue: 0.5,
              marks: { 0.5: "0.5", 1: "1", 2: "2" },
            },
            {
              key: "playerBgStyle",
              type: "select",
              binding: { store: "settings", path: "player.playerBgStyle" },
              visible: () => useSettingsStore().player.playerBgType === "apple-music-modern",
              options: [
                { value: "standard", labelKey: "settings.playerBgStyle.standard" },
                { value: "expressive", labelKey: "settings.playerBgStyle.expressive" },
              ],
              defaultValue: "standard",
            },
            {
              key: "playerBgDetailLevel",
              type: "select",
              binding: { store: "settings", path: "player.playerBgDetailLevel" },
              visible: () => useSettingsStore().player.playerBgType === "apple-music-modern",
              options: [
                { value: "native", labelKey: "settings.playerBgDetailLevel.native" },
                { value: "high", labelKey: "settings.playerBgDetailLevel.high" },
                { value: "performance", labelKey: "settings.playerBgDetailLevel.performance" },
              ],
              defaultValue: "native",
            },
            {
              key: "playerBgFps",
              type: "slider",
              binding: { store: "settings", path: "player.playerBgFps" },
              min: 24,
              max: 120,
              step: 2,
              defaultValue: 30,
              marks: { 24: "24", 60: "60", 120: "120" },
            },
            {
              key: "playerBgFreezeOnPause",
              type: "switch",
              binding: { store: "settings", path: "player.playerBgFreezeOnPause" },
              defaultValue: false,
            },
            {
              key: "playerBgBeat",
              type: "switch",
              binding: { store: "settings", path: "player.playerBgBeat" },
              visible: () => {
                const p = useSettingsStore().player;
                return (
                  p.playerBgType === "apple-music-classic" ||
                  p.playerBgType === "apple-music-modern" ||
                  (p.playerBgType === "animation" && p.playerBgRenderer === "mesh")
                );
              },
              defaultValue: false,
            },
            {
              key: "playerBgTitaniumPaletteAlgorithm",
              type: "select",
              binding: { store: "settings", path: "player.playerBgTitaniumPaletteAlgorithm" },
              options: [
                {
                  value: "auto",
                  labelKey: "settings.playerBgTitaniumPaletteAlgorithm.auto",
                },
                {
                  value: "kmeans",
                  labelKey: "settings.playerBgTitaniumPaletteAlgorithm.kmeans",
                },
                {
                  value: "octtree",
                  labelKey: "settings.playerBgTitaniumPaletteAlgorithm.octtree",
                },
              ],
              visible: () => {
                const p = useSettingsStore().player;
                return p.playerBgType === "animation" && p.playerBgRenderer === "titanium";
              },
              defaultValue: "auto",
              hideDescription: true,
            },
            {
              key: "playerBgTitaniumGrain",
              type: "slider",
              binding: { store: "settings", path: "player.playerBgTitaniumGrain" },
              min: 0,
              max: 1,
              step: 0.01,
              visible: () => {
                const p = useSettingsStore().player;
                return p.playerBgType === "animation" && p.playerBgRenderer === "titanium";
              },
              defaultValue: 0.7,
              marks: { 0: "0", 0.5: "0.5", 1: "1" },
              hideDescription: true,
            },
            {
              key: "playerBgTitaniumSparkle",
              type: "slider",
              binding: { store: "settings", path: "player.playerBgTitaniumSparkle" },
              min: 0,
              max: 1,
              step: 0.01,
              visible: () => {
                const p = useSettingsStore().player;
                return p.playerBgType === "animation" && p.playerBgRenderer === "titanium";
              },
              defaultValue: 0.75,
              marks: { 0: "0", 0.5: "0.5", 1: "1" },
              hideDescription: true,
            },
            {
              key: "playerBgTitaniumSheen",
              type: "slider",
              binding: { store: "settings", path: "player.playerBgTitaniumSheen" },
              min: 0,
              max: 1,
              step: 0.01,
              visible: () => {
                const p = useSettingsStore().player;
                return p.playerBgType === "animation" && p.playerBgRenderer === "titanium";
              },
              defaultValue: 0.5,
              marks: { 0: "0", 0.5: "0.5", 1: "1" },
              hideDescription: true,
            },
            {
              key: "playerBgTitaniumMetalness",
              type: "slider",
              binding: { store: "settings", path: "player.playerBgTitaniumMetalness" },
              min: 0,
              max: 1,
              step: 0.01,
              visible: () => {
                const p = useSettingsStore().player;
                return p.playerBgType === "animation" && p.playerBgRenderer === "titanium";
              },
              defaultValue: 0.35,
              marks: { 0: "0", 0.5: "0.5", 1: "1" },
              hideDescription: true,
            },
            {
              key: "playerBgTitaniumCrestShiftMs",
              type: "slider",
              binding: { store: "settings", path: "player.playerBgTitaniumCrestShiftMs" },
              min: 300,
              max: 6000,
              step: 100,
              visible: () => {
                const p = useSettingsStore().player;
                return p.playerBgType === "animation" && p.playerBgRenderer === "titanium";
              },
              defaultValue: 2000,
              marks: { 300: "300", 2000: "2000", 6000: "6000" },
            },
            {
              key: "playerBgTitaniumDithering",
              type: "switch",
              binding: { store: "settings", path: "player.playerBgTitaniumDithering" },
              visible: () => {
                const p = useSettingsStore().player;
                return p.playerBgType === "animation" && p.playerBgRenderer === "titanium";
              },
              defaultValue: true,
            },
            {
              key: "playerBgBeatSensitivity",
              type: "slider",
              binding: { store: "settings", path: "player.playerBgBeatSensitivity" },
              visible: () => {
                const p = useSettingsStore().player;
                return p.playerBgType === "apple-music-modern" && p.playerBgBeat;
              },
              min: 0.2,
              max: 3,
              step: 0.05,
              defaultValue: 1,
              marks: { 0.2: "0.2", 1: "1.0", 3: "3.0" },
            },
            {
              key: "playerBgBeatIntensity",
              type: "slider",
              binding: { store: "settings", path: "player.playerBgBeatIntensity" },
              visible: () => {
                const p = useSettingsStore().player;
                return p.playerBgType === "apple-music-modern" && p.playerBgBeat;
              },
              min: 0.2,
              max: 3,
              step: 0.05,
              defaultValue: 1,
              marks: { 0.2: "0.2", 1: "1.0", 3: "3.0" },
            },
            {
              key: "playerBgBeatSmoothing",
              type: "slider",
              binding: { store: "settings", path: "player.playerBgBeatSmoothing" },
              visible: () => {
                const p = useSettingsStore().player;
                return p.playerBgType === "apple-music-modern" && p.playerBgBeat;
              },
              min: 0,
              max: 0.95,
              step: 0.05,
              defaultValue: 0.5,
              marks: { 0: "0", 0.5: "0.5", 0.95: "0.95" },
            },
            {
              key: "playerBgBlurStrength",
              type: "slider",
              binding: { store: "settings", path: "player.playerBgBlurStrength" },
              visible: () => useSettingsStore().player.playerBgType === "apple-music-modern",
              min: 0.25,
              max: 2.5,
              step: 0.05,
              defaultValue: 1,
              marks: { 0.25: "0.25", 1: "1.0", 2.5: "2.5" },
            },
            {
              key: "playerBgSaturationScale",
              type: "slider",
              binding: { store: "settings", path: "player.playerBgSaturationScale" },
              visible: () => useSettingsStore().player.playerBgType === "apple-music-modern",
              min: 0.2,
              max: 2,
              step: 0.05,
              defaultValue: 1,
              marks: { 0.2: "0.2", 1: "1.0", 2: "2.0" },
            },
            {
              key: "playerBgScrimStrength",
              type: "slider",
              binding: { store: "settings", path: "player.playerBgScrimStrength" },
              visible: () => useSettingsStore().player.playerBgType === "apple-music-modern",
              min: 0,
              max: 2,
              step: 0.05,
              defaultValue: 1,
              marks: { 0: "0", 1: "1.0", 2: "2.0" },
            },
            {
              key: "playerBgWarpStrength",
              type: "slider",
              binding: { store: "settings", path: "player.playerBgWarpStrength" },
              visible: () => useSettingsStore().player.playerBgType === "apple-music-modern",
              min: 0,
              max: 2,
              step: 0.05,
              defaultValue: 1,
              marks: { 0: "0", 1: "1.0", 2: "2.0" },
            },
            {
              key: "playerBgColorGrading",
              type: "slider",
              binding: { store: "settings", path: "player.playerBgColorGrading" },
              visible: () => useSettingsStore().player.playerBgType === "apple-music-modern",
              min: 0,
              max: 1,
              step: 0.05,
              defaultValue: 1,
              marks: { 0: "0", 0.5: "0.5", 1: "1.0" },
            },
          ],
        },
      ],
    },
  ],
};

export default appearanceCategory;
