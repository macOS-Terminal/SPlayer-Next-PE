<script setup lang="ts">
import { useSettingsStore } from "@/stores/settings";
import { useThemeStore } from "@/stores/theme";
import { computeLiquidGlassDockAccent } from "@/utils/color";
import { LiquidGlassUI } from "@/vendor/liquid-glass-ui";

const settings = useSettingsStore();
const theme = useThemeStore();

const enabled = computed(() => settings.appearance.uiStyle === "liquidGlass");
const isDark = computed(() => theme.isDark);
const tintValue = computed(() =>
  Math.min(1, Math.max(0, Number(settings.appearance.liquidGlassOpacity ?? 0.5))),
);
const followTheme = computed(() => settings.appearance.liquidGlassFollowThemeColor !== false);
const useSolidTheme = computed(
  () =>
    theme.source === "solid" ||
    (theme.source === "cover" &&
      !(theme.effectiveStyle === "image" ? theme.imageBackgroundColor : theme.coverColor)),
);

/** 解析当前应应用到 Liquid Glass 控件的强调色（直接由响应式主题状态派生，避免读取 DOM 造成更新滞后） */
const resolvedAccent = computed(() => {
  if (!followTheme.value) {
    return settings.appearance.liquidGlassAccentColor || "multicolor";
  }
  const rgbRaw = computeLiquidGlassDockAccent(
    theme.effectiveColor,
    isDark.value,
    useSolidTheme.value,
  );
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
    // 设置页滑块是唯一数据源；不注册 vendor 的 tint 回调避免异步回写覆盖用户拖动
  } else {
    LiquidGlassUI.setTheme(glassTheme);
    LiquidGlassUI.setAccentColor(accent);
    LiquidGlassUI.setTint(tintValue.value, { silent: true });
  }
  document.body.classList.toggle("light", !isDark.value);
};

watch([enabled, isDark, tintValue, followTheme, resolvedAccent], syncRuntimeState, {
  immediate: true,
  flush: "post",
});

onBeforeUnmount(() => {
  delete document.documentElement.dataset.uiStyle;
  delete document.documentElement.dataset.lgFollowTheme;
  document.body.classList.remove("light");
});
</script>

<template>
  <slot />
</template>
