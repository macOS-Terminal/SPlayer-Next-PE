<script setup lang="ts">
import type { SSelectOption } from "./SSelect.vue";
import { usePopupZIndex } from "@/composables/useZIndex";
import { useSettingsStore } from "@/stores/settings";
import { LiquidGlassUI } from "@/vendor/liquid-glass-ui";
import {
  mountGlassPortalWidget,
  syncGlassTriggerGhost,
  type MountedGlassMenu,
} from "@/composables/useLiquidGlassWidget";

export interface SPopselectProps {
  modelValue?: string | number | boolean;
  options?: SSelectOption[];
  disabled?: boolean;
  /** 弹出位置 */
  side?: "top" | "right" | "bottom" | "left";
  /** 对齐方式 */
  align?: "start" | "center" | "end";
  /** 与触发元素的距离（px） */
  sideOffset?: number;
  /** 封面主题模式 */
  cover?: boolean;
  /** 面板最小宽度（px），默认 120 */
  minWidth?: number;
}

const props = withDefaults(defineProps<SPopselectProps>(), {
  options: () => [],
  disabled: false,
  side: "bottom",
  align: "end",
  sideOffset: 6,
  cover: false,
  minWidth: 120,
});

const emit = defineEmits<{
  "update:modelValue": [value: string | number | boolean];
  "update:open": [value: boolean];
}>();

const settings = useSettingsStore();
const isLiquidGlass = computed(() => settings.appearance.uiStyle === "liquidGlass");
const { zIndex, onOpenChange } = usePopupZIndex();

const handleOpenChange = (open: boolean): void => {
  onOpenChange(open);
  emit("update:open", open);
};

const selectedOption = computed(() => props.options.find((o) => o.value === props.modelValue));

const handleChange = (val: string): void => {
  const opt = props.options.find((o) => String(o.value) === val);
  emit("update:modelValue", opt?.value ?? val);
};

const popHostRef = ref<HTMLElement | null>(null);
const customTriggerRef = ref<HTMLElement | null>(null);
let mountedPicker: MountedGlassMenu | null = null;
let ghostSyncCleanup: (() => void) | null = null;

/** 回收触发器节点并销毁 Liquid Glass 浮层 */
const teardownGlassPopselect = (): void => {
  ghostSyncCleanup?.();
  ghostSyncCleanup = null;
  const customEl = customTriggerRef.value;
  const host = popHostRef.value;
  if (customEl && host && customEl.parentElement !== host) {
    host.appendChild(customEl);
  }
  if (mountedPicker) {
    mountedPicker.destroy();
    mountedPicker = null;
  }
  if (host) {
    for (const child of Array.from(host.children)) {
      if (child !== customEl) child.remove();
    }
  }
};

/** 挂载 Liquid Glass 弹出选择器：打开时隐藏原触发控件并呈现液滴变形，选中后恢复 */
const mountGlassPopselect = (): void => {
  teardownGlassPopselect();
  const host = popHostRef.value;
  const customEl = customTriggerRef.value;
  if (!host || !isLiquidGlass.value || props.options.length === 0) return;

  const panelW = Math.max(props.minWidth + 44, 184);
  const currentLabel = selectedOption.value?.label ?? "";

  // 默认优先向左弹出，仅左侧空间不足时由 GlassMenu 自动翻转向右
  const mappedAlign = props.align === "center" ? "center" : undefined;
  mountedPicker = mountGlassPortalWidget(host, () =>
    LiquidGlassUI.GlassPicker({
      label: currentLabel,
      selectedValue: currentLabel,
      align: mappedAlign,
      preferUp: props.side === "top",
      width: panelW,
      items: props.options.map((opt) => ({
        value: String(opt.value),
        label: opt.label,
      })),
      onSelect: (_idx, item) => {
        if (props.disabled) return;
        const opt = props.options.find((o) => String(o.value) === item.value);
        emit("update:modelValue", opt?.value ?? item.value ?? "");
      },
    }),
  );

  const triggerEl = mountedPicker.view.el.querySelector<HTMLElement>(
    ".lg-picker-inline, .lg-yzrt-mini",
  );
  if (triggerEl && customEl) {
    LiquidGlassUI.unapplyGlass?.(triggerEl);
    triggerEl.innerHTML = "";
    triggerEl.classList.remove("lg-picker-inline", "lg-yzrt-mini", "lg-yzrt-mini-drop");
    triggerEl.dataset.lgCustomTrigger = "1";
    triggerEl.style.display = "inline-flex";
    triggerEl.style.alignItems = "center";
    triggerEl.style.width = "auto";
    triggerEl.style.height = "auto";
    triggerEl.style.padding = "0";
    triggerEl.style.background = "transparent";
    triggerEl.style.border = "0";
    triggerEl.style.boxShadow = "none";
    triggerEl.style.backdropFilter = "none";
    triggerEl.style.setProperty("-webkit-backdrop-filter", "none");
    triggerEl.appendChild(customEl);
    const ghostEl = mountedPicker.platterEl?.querySelector<HTMLElement>(".lg-bulb-ghost") ?? null;
    const refreshGhost = () => syncGlassTriggerGhost(customEl, ghostEl);
    refreshGhost();
    triggerEl.addEventListener("pointerdown", refreshGhost, { capture: true });
    ghostSyncCleanup = () =>
      triggerEl.removeEventListener("pointerdown", refreshGhost, { capture: true });
  }
};

watch(
  [popHostRef, isLiquidGlass, () => props.options.map((o) => `${o.value}:${o.label}`).join("|")],
  ([host, lg]) => {
    if (lg && host && props.options.length > 0) {
      nextTick(() => mountGlassPopselect());
    } else {
      teardownGlassPopselect();
    }
  },
  { immediate: true, flush: "post" },
);

watch(
  () => selectedOption.value?.label ?? "",
  (label) => {
    if (mountedPicker && "setSelected" in mountedPicker.view) {
      // 若使用自定义触发器则仅重绘菜单选中项，不覆盖触发插槽
      if (customTriggerRef.value) {
        mountGlassPopselect();
      } else {
        mountedPicker.view.setSelected(label);
      }
    }
  },
);

onBeforeUnmount(teardownGlassPopselect);
</script>

<template>
  <div
    v-if="isLiquidGlass && options.length > 0"
    ref="popHostRef"
    class="lg-widget-host inline-flex items-center"
    :class="disabled ? 'opacity-45 pointer-events-none cursor-not-allowed' : ''"
  >
    <div ref="customTriggerRef" class="inline-flex items-center">
      <slot name="trigger" :selected="selectedOption">
        <span class="inline-flex items-center text-sm text-on-surface-variant cursor-pointer">
          {{ selectedOption?.label ?? "" }}
        </span>
      </slot>
    </div>
  </div>
  <SelectRoot
    v-else
    :model-value="String(modelValue)"
    :disabled="disabled"
    @update:model-value="handleChange"
    @update:open="handleOpenChange"
  >
    <SelectTrigger as-child :disabled="disabled">
      <slot name="trigger" :selected="selectedOption">
        <span class="inline-flex items-center text-sm text-on-surface-variant cursor-pointer">
          {{ selectedOption?.label ?? "" }}
        </span>
      </slot>
    </SelectTrigger>

    <SelectPortal>
      <SelectContent
        position="popper"
        :side="side"
        :align="align"
        :side-offset="sideOffset"
        :collision-padding="12"
        :style="{ minWidth: `${minWidth}px`, zIndex }"
        :class="[
          'lg-menu-content rounded-lg shadow-lg text-sm data-[state=open]:animate-popover-in data-[state=closed]:animate-popover-out',
          cover
            ? 'bg-black/55 backdrop-blur-xl backdrop-saturate-160 border border-solid border-white/10'
            : 'bg-surface-bright',
        ]"
      >
        <slot name="header" />
        <SelectViewport class="p-1 max-h-60">
          <SelectItem
            v-for="opt in options"
            :key="String(opt.value)"
            :value="String(opt.value)"
            :title="opt.label"
            :class="[
              'relative flex items-center h-8 px-2.5 pr-7 rounded-md cursor-pointer outline-none focus-visible:outline-none transition-colors duration-200',
              cover ? 'data-[highlighted]:bg-white/10' : 'data-[highlighted]:bg-on-surface/8',
              opt.value === modelValue
                ? cover
                  ? 'text-white font-semibold'
                  : 'text-primary'
                : cover
                  ? 'text-white/80'
                  : 'text-on-surface',
            ]"
          >
            <SelectItemText class="flex-1 truncate">{{ opt.label }}</SelectItemText>
            <SelectItemIndicator class="absolute right-2">
              <IconLucideCheck class="size-3.5" :class="cover ? 'text-white' : 'text-primary'" />
            </SelectItemIndicator>
          </SelectItem>
        </SelectViewport>
      </SelectContent>
    </SelectPortal>
  </SelectRoot>
</template>
