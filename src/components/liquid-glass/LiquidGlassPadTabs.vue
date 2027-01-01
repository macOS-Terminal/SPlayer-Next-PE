<script setup lang="ts">
import { LiquidGlassUI } from "@/vendor/liquid-glass-ui";
import { useThemeStore } from "@/stores/theme";

export interface PadTabItem {
  key: string;
  label: string;
}

const props = defineProps<{
  /** 当前选中标识 */
  modelValue: string;
  /** 标签页列表 */
  tabs: PadTabItem[];
}>();

const emit = defineEmits<{
  "update:modelValue": [key: string];
}>();

const theme = useThemeStore();
const hostRef = ref<HTMLElement | null>(null);

let padView: ReturnType<typeof LiquidGlassUI.GlassPadTabBar> | null = null;
let bindingState: ReturnType<typeof LiquidGlassUI.State<number>> | null = null;
let syncingFromExternal = false;

const activeIndex = computed(() => {
  const idx = props.tabs.findIndex((t) => t.key === props.modelValue);
  return idx >= 0 ? idx : 0;
});

const unmountPadTabs = (): void => {
  padView?.destroy?.();
  padView?.el.remove();
  padView = null;
  bindingState = null;
  if (hostRef.value) hostRef.value.innerHTML = "";
};

const mountPadTabs = (): void => {
  unmountPadTabs();
  const host = hostRef.value;
  if (!host || props.tabs.length === 0) return;

  bindingState = LiquidGlassUI.State(activeIndex.value);
  padView = LiquidGlassUI.GlassPadTabBar({
    binding: bindingState,
    bare: true,
    showSidebarButton: false,
    showSearchButton: false,
    tabs: props.tabs.map((item) => ({ label: item.label })),
    onSelect: (idx) => {
      if (syncingFromExternal) return;
      const target = props.tabs[idx];
      if (target && target.key !== props.modelValue) {
        emit("update:modelValue", target.key);
      }
    },
  });
  LiquidGlassUI.mount(host, padView);
};

watch(
  [hostRef, () => props.tabs.map((t) => `${t.key}:${t.label}`).join("|")],
  ([host]) => {
    if (host && props.tabs.length > 0) {
      nextTick(() => mountPadTabs());
    } else {
      unmountPadTabs();
    }
  },
  { immediate: true, flush: "post" },
);

watch(activeIndex, (idx) => {
  if (!padView || !bindingState || bindingState.value === idx) return;
  syncingFromExternal = true;
  padView.setSelected?.(idx);
  syncingFromExternal = false;
});

watch(
  () => theme.isDark,
  () => {
    nextTick(() => padView?.resetThemeCache?.());
  },
);

onBeforeUnmount(unmountPadTabs);
</script>

<template>
  <div ref="hostRef" class="lg-pad-tabs-host inline-flex items-center max-w-full" />
</template>
