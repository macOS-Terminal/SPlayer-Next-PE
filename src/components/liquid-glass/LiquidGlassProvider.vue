<script setup lang="ts">
import { useSettingsStore } from "@/stores/settings";
import { useThemeStore } from "@/stores/theme";
import { LiquidGlassUI } from "@/vendor/liquid-glass-ui";

const settings = useSettingsStore();
const theme = useThemeStore();

const enabled = computed(() => settings.appearance.uiStyle === "liquidGlass");
const isDark = computed(() => theme.isDark);
const tintValue = computed(() =>
  Math.min(1, Math.max(0, Number(settings.appearance.liquidGlassOpacity ?? 0.5))),
);
const followTheme = computed(() => settings.appearance.liquidGlassFollowThemeColor !== false);

/** 解析当前应应用到 Liquid Glass 控件的强调色（跟随全局取色或手动预设） */
const resolvedAccent = computed(() => {
  if (!followTheme.value) {
    return settings.appearance.liquidGlassAccentColor || "multicolor";
  }
  const rgbRaw = getComputedStyle(document.documentElement)
    .getPropertyValue("--lg-dock-accent")
    .trim();
  const parts = rgbRaw.split(/\s+/).map((n) => Number(n));
  if (parts.length === 3 && parts.every((n) => Number.isFinite(n))) {
    return (
      "#" +
      parts
        .map((n) =>
          Math.max(0, Math.min(255, Math.round(n)))
            .toString(16)
            .padStart(2, "0"),
        )
        .join("")
    );
  }
  return theme.source === "solid" ? "#007aff" : theme.effectiveColor;
});

let libraryInitialized = false;
let syncingFromLib = false;
let stopTintListener: (() => void) | null = null;

/** 同步全局材质标志、主题明暗、强调色与 liquid-glass-ui 运行时状态 */
const syncRuntimeState = (): void => {
  const root = document.documentElement;
  if (!enabled.value) {
    delete root.dataset.uiStyle;
    delete root.dataset.lgFollowTheme;
    document.body.classList.remove("light");
    return;
  }
  root.dataset.uiStyle = "liquidGlass";
  root.dataset.lgFollowTheme = followTheme.value ? "true" : "false";
  const glassTheme = isDark.value ? "dark" : "light";
  const accent = resolvedAccent.value;
  if (!libraryInitialized) {
    LiquidGlassUI.init({
      theme: glassTheme,
      tint: tintValue.value,
      accentColor: accent,
    });
    libraryInitialized = true;
    stopTintListener = LiquidGlassUI.onTintChange((tint) => {
      if (syncingFromLib || !enabled.value) return;
      const rounded = Number(tint.toFixed(2));
      if (Math.abs((settings.appearance.liquidGlassOpacity ?? 0.5) - rounded) >= 0.01) {
        settings.appearance.liquidGlassOpacity = rounded;
      }
    });
  } else {
    LiquidGlassUI.setTheme(glassTheme);
    LiquidGlassUI.setAccentColor(accent);
    syncingFromLib = true;
    LiquidGlassUI.setTint(tintValue.value);
    syncingFromLib = false;
  }
  document.body.classList.toggle("light", !isDark.value);
};

watch(
  [
    enabled,
    isDark,
    tintValue,
    followTheme,
    () => settings.appearance.liquidGlassAccentColor,
    () => theme.effectiveColor,
    () => theme.source,
  ],
  syncRuntimeState,
  { immediate: true, flush: "post" },
);

onBeforeUnmount(() => {
  stopTintListener?.();
  stopTintListener = null;
  delete document.documentElement.dataset.uiStyle;
  delete document.documentElement.dataset.lgFollowTheme;
  document.body.classList.remove("light");
});
</script>

<template>
  <slot />
</template>
