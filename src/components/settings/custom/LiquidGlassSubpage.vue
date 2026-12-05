<script setup lang="ts">
import previewBgUrl from "@/assets/liquid-glass/ios27-preview-bg.webp";
import eggBgUrl from "@/assets/liquid-glass/ios27-egg.webp";
import { useSettingsStore } from "@/stores/settings";
import { useThemeStore } from "@/stores/theme";
import { LiquidGlassUI } from "@/vendor/liquid-glass-ui";
import { clearExactGlass } from "@/composables/useLiquidGlassWidget";

const emit = defineEmits<{
  back: [];
}>();

const { t } = useI18n();
const settings = useSettingsStore();
const theme = useThemeStore();

const scrollBoxRef = ref<HTMLElement | null>(null);
const floatMenuRef = ref<HTMLElement | null>(null);
const searchPillRef = ref<HTMLElement | null>(null);
const eggActive = ref(false);
const searchText = ref("");
const searchTextMode = ref<"idle" | "solid" | "rainbow">("idle");

let stopTintListen: (() => void) | null = null;
let overscrollAccum = 0;
let touchStartY = 0;
let eggTimers: Array<ReturnType<typeof setTimeout>> = [];

const clearEggTimers = (): void => {
  for (const timer of eggTimers) clearTimeout(timer);
  eggTimers = [];
};

const opacityVal = computed<number>({
  get: () => settings.appearance.liquidGlassOpacity ?? 0.5,
  set: (v) => {
    settings.appearance.liquidGlassOpacity = Math.min(1, Math.max(0, Number(v.toFixed(2))));
  },
});

const percent = computed(() => Math.round(opacityVal.value * 100));

const modeLabel = computed(() => {
  const p = percent.value;
  if (p <= 8) return t("settings.liquidGlassOpacity.clearLabel");
  if (p >= 92) return t("settings.liquidGlassOpacity.tintedLabel");
  if (p >= 44 && p <= 56) return t("settings.liquidGlassOpacity.defaultLabel");
  return `${p}%`;
});

const presets = computed(() => [
  { value: 0, label: `0% ${t("settings.liquidGlassOpacity.clearLabel")}` },
  { value: 0.5, label: `50% ${t("settings.liquidGlassOpacity.defaultLabel")}` },
  { value: 1, label: `100% ${t("settings.liquidGlassOpacity.tintedLabel")}` },
]);

const followThemeColor = computed<boolean>({
  get: () => settings.appearance.liquidGlassFollowThemeColor !== false,
  set: (v) => {
    settings.appearance.liquidGlassFollowThemeColor = v;
  },
});

const accentOptions = computed(() => [
  {
    key: "multicolor",
    label: t("settings.liquidGlassAccent.multicolor"),
    swatch: "linear-gradient(135deg, #007aff 0%, #34c759 52%, #af52de 100%)",
  },
  { key: "blue", label: t("settings.liquidGlassAccent.blue"), swatch: "#007aff" },
  { key: "purple", label: t("settings.liquidGlassAccent.purple"), swatch: "#af52de" },
  { key: "pink", label: t("settings.liquidGlassAccent.pink"), swatch: "#ff2d55" },
  { key: "red", label: t("settings.liquidGlassAccent.red"), swatch: "#ff3b30" },
  { key: "orange", label: t("settings.liquidGlassAccent.orange"), swatch: "#ff9500" },
  { key: "yellow", label: t("settings.liquidGlassAccent.yellow"), swatch: "#ffcc00" },
  { key: "green", label: t("settings.liquidGlassAccent.green"), swatch: "#34c759" },
  { key: "graphite", label: t("settings.liquidGlassAccent.graphite"), swatch: "#8e8e93" },
]);

const selectAccentPreset = (key: string): void => {
  settings.appearance.liquidGlassFollowThemeColor = false;
  settings.appearance.liquidGlassAccentColor = key;
};

/** 更新预览栏玻璃底色透明度（同步实时调节效果） */
const syncPreviewTint = (_tVal: number, eased: number): void => {
  const bg = `rgba(var(--lg-glass-rgb), ${(0.14 + eased * 0.62).toFixed(3)})`;
  if (searchPillRef.value) searchPillRef.value.style.backgroundColor = bg;
  if (floatMenuRef.value) floatMenuRef.value.style.backgroundColor = bg;
};

/** 触发 Clarus 奶牛彩蛋与搜索框 Moof! 动画 */
const triggerMoofEgg = (): void => {
  if (eggActive.value) return;
  eggActive.value = true;
  overscrollAccum = 0;
  clearEggTimers();
  (["M", "Mo", "Moo", "Moof!"] as const).forEach((txt, idx) => {
    eggTimers.push(
      setTimeout(() => {
        searchText.value = txt;
        searchTextMode.value = idx === 3 ? "rainbow" : "solid";
        if (idx === 3) {
          eggTimers.push(
            setTimeout(() => {
              if (eggActive.value) searchTextMode.value = "solid";
            }, 850),
          );
        }
      }, idx * 110),
    );
  });
};

/** 退出 Clarus 彩蛋并恢复搜索框默认文案 */
const exitMoofEgg = (): void => {
  clearEggTimers();
  overscrollAccum = 0;
  if (!eggActive.value) {
    searchText.value = "";
    searchTextMode.value = "idle";
    scrollBoxRef.value?.scrollTo({ top: 0, behavior: "smooth" });
    return;
  }
  eggActive.value = false;
  searchText.value = "";
  searchTextMode.value = "idle";
};

/** 滚动至底部继续下拉触发 Clarus 彩蛋层 */
const onPreviewScroll = (): void => {
  const el = scrollBoxRef.value;
  if (!el) return;
  const nearBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 4;
  if (!nearBottom) overscrollAccum = 0;
};

const onPreviewWheel = (e: WheelEvent): void => {
  const el = scrollBoxRef.value;
  if (!el) return;
  const nearBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 4;
  if (e.deltaY > 0 && nearBottom && !eggActive.value) {
    e.preventDefault();
    overscrollAccum += e.deltaY;
    if (overscrollAccum >= 90) triggerMoofEgg();
  } else if (e.deltaY < 0) {
    overscrollAccum = 0;
  }
};

const onEggWheel = (e: WheelEvent): void => {
  if (eggActive.value && e.deltaY < -20) {
    e.preventDefault();
    exitMoofEgg();
  }
};

const onPreviewTouchStart = (e: TouchEvent): void => {
  touchStartY = e.touches[0]?.clientY ?? 0;
};

const onPreviewTouchMove = (e: TouchEvent): void => {
  const el = scrollBoxRef.value;
  if (!el) return;
  const curY = e.touches[0]?.clientY ?? touchStartY;
  const dy = touchStartY - curY;
  const nearBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 4;
  if (!eggActive.value && nearBottom && dy > 45) {
    triggerMoofEgg();
  } else if (eggActive.value && dy < -45) {
    exitMoofEgg();
  }
};

const toggleMoofEgg = (): void => {
  if (eggActive.value) exitMoofEgg();
  else triggerMoofEgg();
};

onMounted(() => {
  LiquidGlassUI.init({
    theme: theme.isDark ? "dark" : "light",
    tint: opacityVal.value,
  });
  if (floatMenuRef.value) {
    LiquidGlassUI.applyGlass(floatMenuRef.value, "lgIos27Circle", { fixed: true });
    LiquidGlassUI.setGlassActive(floatMenuRef.value, true);
  }
  if (searchPillRef.value) {
    LiquidGlassUI.applyGlass(searchPillRef.value, "lgIos27Search", { fixed: true });
    LiquidGlassUI.setGlassActive(searchPillRef.value, true);
  }
  stopTintListen = LiquidGlassUI.onTintChange(syncPreviewTint);
});

onBeforeUnmount(() => {
  clearEggTimers();
  stopTintListen?.();
  stopTintListen = null;
  clearExactGlass(floatMenuRef.value);
  clearExactGlass(searchPillRef.value);
});
</script>

<template>
  <div class="flex flex-col gap-5 pb-4">
    <!-- 二级页面顶部栏：返回外观 + 预设快捷切换 -->
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div class="flex items-center gap-2 min-w-0">
        <button
          type="button"
          class="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-full bg-on-surface/6 hover:bg-on-surface/10 border-0 text-sm font-medium text-primary cursor-pointer transition-colors"
          @click="emit('back')"
        >
          <IconLucideChevronLeft class="size-4" />
          <span>{{ t("settings.group.appearance") }}</span>
        </button>
        <h3 class="m-0 text-lg font-semibold text-on-surface truncate">Liquid Glass</h3>
      </div>

      <div class="flex items-center gap-1.5 flex-wrap">
        <button
          v-for="p in presets"
          :key="p.value"
          type="button"
          class="px-2.5 py-1 rounded-full text-xs font-medium border border-solid cursor-pointer transition-colors"
          :class="
            Math.abs(opacityVal - p.value) < 0.04
              ? 'bg-primary text-on-primary border-primary'
              : 'bg-on-surface/6 text-on-surface-variant border-outline-variant/20 hover:bg-on-surface/10'
          "
          @click="opacityVal = p.value"
        >
          {{ p.label }}
        </button>
      </div>
    </div>

    <!-- iOS 27 / Demo HTML 1:1 实时光学折射效果预览舞台 + 内置交互菜单 -->
    <div
      class="ios27-stage rounded-2xl border border-solid border-outline-variant/18 bg-surface-panel/70 p-4 flex flex-col items-center gap-4"
    >
      <div class="w-full max-w-[390px] flex flex-col gap-3.5">
        <div
          class="ios27-preview-box"
          :class="{ 'egg-active': eggActive }"
          @touchstart.passive="onPreviewTouchStart"
          @touchmove.passive="onPreviewTouchMove"
        >
          <div
            ref="scrollBoxRef"
            class="ios27-scroll"
            @scroll="onPreviewScroll"
            @wheel="onPreviewWheel"
          >
            <img :src="previewBgUrl" alt="Apple Park Preview" decoding="async" />
            <div class="ios27-scroll-footer">
              {{ t("settings.liquidGlassSubpage.scrollHint") }}
            </div>
          </div>

          <div class="ios27-egg-layer" @click="exitMoofEgg" @wheel="onEggWheel">
            <img :src="eggBgUrl" alt="Clarus the Dogcow — Moof!" decoding="async" />
          </div>

          <div class="ios27-float-bar">
            <div
              ref="floatMenuRef"
              class="ios27-float-circle"
              :title="t('settings.liquidGlassSubpage.showScene')"
              @click="toggleMoofEgg"
            >
              <svg
                width="18"
                height="18"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2.2"
                stroke-linecap="round"
              >
                <path d="M4 7h16M6 12h12M9 17h6" />
              </svg>
            </div>
            <div ref="searchPillRef" class="ios27-float-search" @click="exitMoofEgg">
              <svg
                width="17"
                height="17"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2.2"
                stroke-linecap="round"
                style="opacity: 0.78"
              >
                <circle cx="11" cy="11" r="7" />
                <path d="M20 20l-3.8-3.8" />
              </svg>
              <span
                class="ios27-search-text"
                :class="searchTextMode !== 'idle' ? `moof-${searchTextMode}` : ''"
              >
                {{ searchText || t("common.search") }}
              </span>
            </div>
          </div>
        </div>

        <LiquidGlassSlider v-model="opacityVal" compact :show-hint="false" />

        <p class="m-0 px-1 text-xs leading-relaxed text-on-surface-variant/75">
          {{ t("settings.liquidGlassOpacity.hint") }}（{{ percent }}% · {{ modeLabel }}）
        </p>

        <!-- 跟随全局主题取色 + 强调色预设选择 -->
        <div
          class="rounded-2xl bg-surface-panel/70 border border-solid border-outline-variant/18 px-3.5 py-3 flex flex-col gap-3"
        >
          <div class="flex items-center justify-between gap-3">
            <div class="min-w-0">
              <div class="text-sm font-medium text-on-surface">
                {{ t("settings.liquidGlassAccent.followThemeLabel") }}
              </div>
              <div class="text-xs text-on-surface-variant/75 mt-0.5">
                {{ t("settings.liquidGlassAccent.followThemeDesc") }}
              </div>
            </div>
            <SSwitch v-model="followThemeColor" />
          </div>

          <div
            class="flex flex-col gap-2 pt-2 border-t border-t-solid border-t-outline-variant/16"
            :class="followThemeColor ? 'opacity-65' : ''"
          >
            <div class="text-xs font-medium text-on-surface-variant">
              {{ t("settings.liquidGlassAccent.presetLabel") }}
            </div>
            <div class="flex flex-wrap items-center gap-2">
              <button
                v-for="opt in accentOptions"
                :key="opt.key"
                type="button"
                class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border border-solid text-xs font-medium cursor-pointer transition-all"
                :class="
                  !followThemeColor && settings.appearance.liquidGlassAccentColor === opt.key
                    ? 'bg-primary text-on-primary border-primary'
                    : 'bg-on-surface/6 text-on-surface-variant border-outline-variant/20 hover:bg-on-surface/10'
                "
                @click="selectAccentPreset(opt.key)"
              >
                <span
                  class="size-3 rounded-full shrink-0 border border-solid border-white/40"
                  :style="{ background: opt.swatch }"
                />
                <span>{{ opt.label }}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.ios27-preview-box {
  position: relative;
  width: 100%;
  height: 372px;
  border-radius: 28px;
  overflow: hidden;
  background: #f5f4ef;
  box-shadow: 0 12px 30px rgba(0, 0, 0, 0.18);
  border: 1px solid rgba(255, 255, 255, 0.14);
}
:global(:root:not(.dark)) .ios27-preview-box {
  box-shadow: 0 12px 30px rgba(0, 0, 0, 0.12);
  border: 1px solid rgba(0, 0, 0, 0.08);
}
.ios27-scroll {
  position: absolute;
  inset: 0;
  overflow-y: auto;
  overflow-x: hidden;
  scroll-behavior: smooth;
  overscroll-behavior: contain;
  background: #f5f4ef;
  transition:
    transform 0.42s cubic-bezier(0.22, 1, 0.36, 1),
    opacity 0.32s ease;
}
.ios27-scroll::-webkit-scrollbar {
  width: 4px;
}
.ios27-scroll::-webkit-scrollbar-thumb {
  background: rgba(0, 0, 0, 0.22);
  border-radius: 4px;
}
.ios27-scroll img {
  display: block;
  width: 100%;
  height: auto;
  pointer-events: none;
  user-select: none;
}
.ios27-scroll-footer {
  padding: 8px 18px 82px;
  font-size: 11.5px;
  color: #8e8e93;
  text-align: center;
}
.ios27-egg-layer {
  position: absolute;
  inset: 0;
  z-index: 4;
  transform: translateY(100%);
  opacity: 0;
  pointer-events: none;
  cursor: pointer;
  transition:
    transform 0.52s cubic-bezier(0.22, 1.06, 0.36, 1),
    opacity 0.38s ease;
}
.ios27-preview-box.egg-active .ios27-egg-layer {
  transform: translateY(0);
  opacity: 1;
  pointer-events: auto;
}
.ios27-preview-box.egg-active .ios27-scroll {
  transform: translateY(-28px) scale(0.97);
  opacity: 0;
}
.ios27-egg-layer img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
  pointer-events: none;
}
.ios27-float-bar {
  position: absolute;
  left: 16px;
  right: 16px;
  bottom: 16px;
  z-index: 8;
  display: flex;
  align-items: center;
  gap: 10px;
  pointer-events: none;
}
.ios27-float-circle {
  width: 44px;
  height: 44px;
  border-radius: 22px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  color: #f5f5f7;
  pointer-events: auto;
  cursor: pointer;
  background: rgba(var(--lg-glass-rgb), var(--lg-glass-tint-alpha));
  box-shadow:
    0 6px 20px var(--lg-glass-shadow),
    inset 0 1px 1.2px var(--lg-glass-rim);
  border: 1px solid rgba(255, 255, 255, 0.22);
  transition:
    color 0.22s ease,
    border-color 0.22s ease;
}
:global(:root:not(.dark)) .ios27-float-circle {
  color: #1c1c1e;
  border-color: rgba(255, 255, 255, 0.58);
}
.ios27-float-search {
  flex: 1;
  height: 44px;
  border-radius: 22px;
  padding: 0 16px;
  display: flex;
  align-items: center;
  gap: 9px;
  color: #f5f5f7;
  font-size: 16px;
  pointer-events: auto;
  cursor: pointer;
  background: rgba(var(--lg-glass-rgb), var(--lg-glass-tint-alpha));
  box-shadow:
    0 6px 20px var(--lg-glass-shadow),
    inset 0 1px 1.2px var(--lg-glass-rim);
  border: 1px solid rgba(255, 255, 255, 0.22);
  transition:
    color 0.22s ease,
    border-color 0.22s ease;
}
:global(:root:not(.dark)) .ios27-float-search {
  color: #1c1c1e;
  border-color: rgba(255, 255, 255, 0.58);
}
.ios27-search-text {
  font-family: var(--lg-sf-text, inherit);
  font-size: 16px;
  color: rgba(245, 245, 247, 0.78);
  transition: color 0.25s ease;
}
:global(:root:not(.dark)) .ios27-search-text {
  color: rgba(28, 28, 30, 0.72);
}
.ios27-search-text.moof-rainbow {
  font-weight: 600;
  background: linear-gradient(90deg, #ff3b30, #ff9500, #ffcc00, #34c759, #007aff, #af52de);
  -webkit-background-clip: text;
  background-clip: text;
  color: transparent;
}
.ios27-search-text.moof-solid {
  font-weight: 500;
  color: rgba(245, 245, 247, 0.94);
}
:global(:root:not(.dark)) .ios27-search-text.moof-solid {
  color: rgba(28, 28, 30, 0.9);
}
</style>
