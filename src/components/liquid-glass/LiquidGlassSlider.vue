<script setup lang="ts">
import { useSettingsStore } from "@/stores/settings";
import { useThemeStore } from "@/stores/theme";
import { LiquidGlassUI } from "@/vendor/liquid-glass-ui";
import lgClearIconUrl from "@/assets/liquid-glass/lg-icon-clear.png";
import lgTintedIconUrl from "@/assets/liquid-glass/lg-icon-tinted.png";

const props = withDefaults(
  defineProps<{
    /** 双向绑定的透明浓度值 [0, 1] */
    modelValue?: number;
    /** 紧凑模式（用于首次设置引导页） */
    compact?: boolean;
    /** 是否显示底部“透明/色调”说明文字 */
    showHint?: boolean;
  }>(),
  {
    modelValue: undefined,
    compact: false,
    showHint: true,
  },
);

const emit = defineEmits<{
  (e: "update:modelValue", value: number): void;
}>();

const { t } = useI18n();
const settings = useSettingsStore();
const theme = useThemeStore();

const sliderMountRef = ref<HTMLElement | null>(null);

const opacityValue = computed<number>({
  get: () => props.modelValue ?? settings.appearance.liquidGlassOpacity ?? 0.5,
  set: (val) => {
    const clamped = Math.min(1, Math.max(0, Number(val.toFixed(2))));
    settings.appearance.liquidGlassOpacity = clamped;
    emit("update:modelValue", clamped);
  },
});

const percent = computed(() => Math.round(opacityValue.value * 100));

let sliderView: ReturnType<typeof LiquidGlassUI.GlassSlider> | null = null;
let resizeObserver: ResizeObserver | null = null;
let updatingFromLib = false;

/** 挂载官方 liquid-glass-ui GlassSlider 控件 */
onMounted(() => {
  if (!sliderMountRef.value) return;
  LiquidGlassUI.init({
    theme: theme.isDark ? "dark" : "light",
    tint: opacityValue.value,
  });
  sliderView = LiquidGlassUI.GlassSlider({
    value: opacityValue.value,
    min: 0,
    max: 1,
    variant: "pill-horizontal",
    syncGlobalTint: true,
    onChange: (val) => {
      updatingFromLib = true;
      opacityValue.value = val;
      updatingFromLib = false;
    },
  });
  LiquidGlassUI.mount(sliderMountRef.value, sliderView);

  if (typeof ResizeObserver !== "undefined") {
    resizeObserver = new ResizeObserver(() => {
      sliderView?.setValue(opacityValue.value);
    });
    resizeObserver.observe(sliderMountRef.value);
  }
});

watch(opacityValue, (val) => {
  if (updatingFromLib || !sliderView) return;
  sliderView.setValue(val);
  LiquidGlassUI.setTint(val, { silent: true });
});

watch(
  () => theme.isDark,
  (dark) => {
    LiquidGlassUI.setTheme(dark ? "dark" : "light");
  },
);

onBeforeUnmount(() => {
  resizeObserver?.disconnect();
  resizeObserver = null;
  sliderView?.destroy?.();
  sliderView?.el.remove();
  sliderView = null;
});

/** 点击左右快捷图标切换极值（透明 0% / 色调 100%） */
const setPreset = (target: number): void => {
  opacityValue.value = target;
  sliderView?.setValue(target);
  LiquidGlassUI.setTint(target, { silent: true });
};
</script>

<template>
  <div class="w-full flex flex-col gap-2.5">
    <div v-if="!compact" class="flex items-center justify-between gap-2">
      <div class="flex flex-col min-w-0">
        <span class="text-sm font-medium text-on-surface">
          {{ t("settings.liquidGlassOpacity.label") }}
        </span>
        <span class="text-xs text-on-surface-variant/65 mt-0.5">
          {{ t("settings.liquidGlassOpacity.description") }}
        </span>
      </div>
      <span
        class="shrink-0 text-xs font-medium tabular-nums px-2 py-0.5 rounded-full bg-on-surface/8 text-on-surface-variant"
      >
        {{ percent }}%
      </span>
    </div>

    <!-- iOS 27 Liquid Glass 透明度调节胶囊（左右灰色图标 + 官方 GlassSlider） -->
    <div
      class="flex items-center gap-3 px-3.5 py-2.5 rounded-[22px] border border-solid border-on-surface/10 bg-surface-panel/85 shadow-sm"
    >
      <button
        type="button"
        class="size-7 shrink-0 rounded-full border-0 bg-transparent p-0 flex items-center justify-center text-[#7c7c82] hover:text-on-surface/85 transition-colors cursor-pointer"
        :title="t('settings.liquidGlassOpacity.clearLabel')"
        :aria-label="t('settings.liquidGlassOpacity.clearLabel')"
        @click="setPreset(0)"
      >
        <span
          aria-hidden="true"
          class="block size-5.5 bg-current"
          :style="{
            maskImage: `url(${lgClearIconUrl})`,
            WebkitMaskImage: `url(${lgClearIconUrl})`,
            maskSize: 'contain',
            WebkitMaskSize: 'contain',
            maskRepeat: 'no-repeat',
            WebkitMaskRepeat: 'no-repeat',
            maskPosition: 'center',
            WebkitMaskPosition: 'center',
          }"
        />
      </button>

      <div
        ref="sliderMountRef"
        class="lg-slider-host flex-1 min-w-[140px] flex items-center"
        :aria-label="t('settings.liquidGlassOpacity.label')"
      />

      <button
        type="button"
        class="size-7 shrink-0 rounded-full border-0 bg-transparent p-0 flex items-center justify-center text-[#7c7c82] hover:text-on-surface/85 transition-colors cursor-pointer"
        :title="t('settings.liquidGlassOpacity.tintedLabel')"
        :aria-label="t('settings.liquidGlassOpacity.tintedLabel')"
        @click="setPreset(1)"
      >
        <span
          aria-hidden="true"
          class="block size-5.5 bg-current"
          :style="{
            maskImage: `url(${lgTintedIconUrl})`,
            WebkitMaskImage: `url(${lgTintedIconUrl})`,
            maskSize: 'contain',
            WebkitMaskSize: 'contain',
            maskRepeat: 'no-repeat',
            WebkitMaskRepeat: 'no-repeat',
            maskPosition: 'center',
            WebkitMaskPosition: 'center',
          }"
        />
      </button>
    </div>

    <p v-if="showHint" class="m-0 px-1 text-xs leading-relaxed text-on-surface-variant/65">
      {{ t("settings.liquidGlassOpacity.hint") }}
    </p>
  </div>
</template>
