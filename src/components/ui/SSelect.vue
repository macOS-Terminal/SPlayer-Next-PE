<script setup lang="ts">
import type { StyleValue } from "vue";
import { usePopupZIndex } from "@/composables/useZIndex";
import { useSettingsStore } from "@/stores/settings";
import { LiquidGlassUI } from "@/vendor/liquid-glass-ui";
import {
  applyExactGlass,
  mountGlassPortalWidget,
  type MountedGlassMenu,
} from "@/composables/useLiquidGlassWidget";

export interface SSelectOption {
  value: string | number | boolean;
  label: string;
  /** 单条选项的内联样式 */
  style?: StyleValue;
}

export interface SSelectProps {
  modelValue?: string | number | boolean;
  options?: SSelectOption[];
  disabled?: boolean;
  placeholder?: string;
  /** 全圆角胶囊形 */
  round?: boolean;
}

const props = withDefaults(defineProps<SSelectProps>(), {
  options: () => [],
  disabled: false,
  placeholder: "",
  round: false,
});

const emit = defineEmits<{
  "update:modelValue": [value: string | number | boolean];
}>();

const settings = useSettingsStore();
const isLiquidGlass = computed(() => settings.appearance.uiStyle === "liquidGlass");
const { zIndex, onOpenChange } = usePopupZIndex();

const selectedLabel = computed(
  () => props.options.find((o) => o.value === props.modelValue)?.label ?? props.placeholder,
);

const handleChange = (val: string) => {
  const opt = props.options.find((o) => String(o.value) === val);
  emit("update:modelValue", opt?.value ?? val);
};

const pickerHostRef = ref<HTMLElement | null>(null);
let mountedPicker: MountedGlassMenu | null = null;

/** 销毁 Liquid Glass 液滴选择器及其 Portal 浮层 */
const teardownGlassPicker = (): void => {
  if (mountedPicker) {
    mountedPicker.destroy();
    mountedPicker = null;
  }
  if (pickerHostRef.value) pickerHostRef.value.innerHTML = "";
};

/** 挂载 Liquid Glass 液滴选择器（展开时隐藏触发框，选中后弹性恢复） */
const mountGlassPicker = (): void => {
  teardownGlassPicker();
  const host = pickerHostRef.value;
  if (!host || !isLiquidGlass.value) return;

  const list = props.options;
  const maxLabelLen = list.reduce((m, o) => Math.max(m, o.label.length), 4);
  const panelWidth = Math.max(196, Math.min(288, maxLabelLen * 13 + 76));

  mountedPicker = mountGlassPortalWidget(host, () =>
    LiquidGlassUI.GlassPicker({
      label: selectedLabel.value || props.placeholder || " ",
      selectedValue: selectedLabel.value,
      width: panelWidth,
      items: list.map((opt) => ({
        value: String(opt.value),
        label: opt.label,
      })),
      onSelect: (_idx, item) => {
        if (props.disabled) return;
        const matched = props.options.find((o) => String(o.value) === item.value);
        emit("update:modelValue", matched?.value ?? item.value ?? "");
        // 若宿主通过二次确认弹窗拒绝了变更，下一帧回正触发器显示文本
        nextTick(() => {
          if (mountedPicker && "setSelected" in mountedPicker.view) {
            mountedPicker.view.setSelected(selectedLabel.value || props.placeholder || " ");
          }
        });
      },
    }),
  );

  const triggerEl = mountedPicker.view.el.querySelector<HTMLElement>(".lg-yzrt-mini");
  if (triggerEl) {
    requestAnimationFrame(() => applyExactGlass(triggerEl, "sSelectDrop", { maxRadius: 18 }));
  }
};

watch(
  [pickerHostRef, isLiquidGlass, () => props.options.map((o) => `${o.value}:${o.label}`).join("|")],
  ([host, lg]) => {
    if (lg && host) mountGlassPicker();
    else teardownGlassPicker();
  },
  { immediate: true, flush: "post" },
);

watch(selectedLabel, (label) => {
  if (!mountedPicker || !("setSelected" in mountedPicker.view)) return;
  mountedPicker.view.setSelected(label || props.placeholder || " ");
  const triggerEl = mountedPicker.view.el.querySelector<HTMLElement>(".lg-yzrt-mini");
  if (triggerEl) {
    requestAnimationFrame(() => applyExactGlass(triggerEl, "sSelectDrop", { maxRadius: 18 }));
  }
});

onBeforeUnmount(teardownGlassPicker);
</script>

<template>
  <div
    v-if="isLiquidGlass"
    ref="pickerHostRef"
    class="lg-widget-host lg-select-host inline-flex w-full justify-end"
    :class="disabled ? 'opacity-45 pointer-events-none cursor-not-allowed' : ''"
  />
  <SelectRoot
    v-else
    :model-value="String(modelValue)"
    :disabled="disabled"
    @update:model-value="handleChange"
    @update:open="onOpenChange"
  >
    <SelectTrigger
      class="group flex w-full items-center justify-between gap-2 h-8.5 px-3 text-sm text-on-surface bg-field border border-solid border-on-surface/20 cursor-pointer outline-none focus-visible:outline-none transition-[border-color,box-shadow,opacity] duration-250 hover:border-on-surface/50 data-[state=open]:border-primary data-[state=open]:ring-2 data-[state=open]:ring-primary/25 disabled:opacity-50 disabled:cursor-not-allowed overflow-hidden"
      :class="round ? 'rounded-full' : 'rounded-lg'"
    >
      <SelectValue class="min-w-0 truncate">
        <span class="truncate">{{ selectedLabel }}</span>
      </SelectValue>
      <SelectIcon as-child>
        <IconLucideChevronDown
          class="size-3.5 text-on-surface-variant/50 shrink-0 transition-transform duration-200 group-data-[state=open]:rotate-180"
        />
      </SelectIcon>
    </SelectTrigger>

    <SelectPortal>
      <SelectContent
        position="popper"
        :side-offset="4"
        :collision-padding="12"
        :style="{ zIndex }"
        class="lg-menu-content max-h-60 w-[var(--reka-select-trigger-width)] overflow-hidden rounded-xl bg-surface-bright shadow-lg data-[state=open]:animate-select-in data-[state=closed]:animate-select-out"
      >
        <SelectViewport class="p-1">
          <SelectItem
            v-for="opt in options"
            :key="String(opt.value)"
            :value="String(opt.value)"
            :title="opt.label"
            :style="opt.style"
            class="relative flex items-center h-8.5 px-3 pr-8 text-sm rounded-md cursor-pointer outline-none focus-visible:outline-none transition-[background-color,color] duration-200 data-[highlighted]:bg-on-surface/8"
            :class="opt.value === modelValue ? 'text-primary' : 'text-on-surface'"
          >
            <SelectItemText class="truncate">{{ opt.label }}</SelectItemText>
            <SelectItemIndicator class="absolute right-2">
              <IconLucideCheck class="size-3.5 text-primary" />
            </SelectItemIndicator>
          </SelectItem>
        </SelectViewport>
      </SelectContent>
    </SelectPortal>
  </SelectRoot>
</template>

<style scoped>
.lg-select-host :deep(.lg-menu-anchor) {
  display: inline-flex;
  justify-content: flex-end;
  max-width: 100%;
}

.lg-select-host :deep(.lg-yzrt-mini-drop) {
  max-width: 100%;
}

.lg-select-host :deep(.lg-drop-label) {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
