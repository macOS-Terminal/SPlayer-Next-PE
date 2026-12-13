<script setup lang="ts">
import type { Component } from "vue";
import type { DropdownMenuItem } from "./SDropdownMenu.vue";
import type { MenuItem } from "@/vendor/liquid-glass-ui/liquid-glass-ui";
import { usePopupZIndex } from "@/composables/useZIndex";
import { useSettingsStore } from "@/stores/settings";
import { openGlassContextMenuAt } from "@/composables/useLiquidGlassWidget";

const props = withDefaults(
  defineProps<{
    /** 菜单项列表 */
    items: DropdownMenuItem[];
    /** 对齐方式 */
    alignOffset?: number;
  }>(),
  {
    alignOffset: 0,
  },
);

/** 选择菜单项事件 */
const emit = defineEmits<{
  select: [key: string];
}>();

const { zIndex, onOpenChange } = usePopupZIndex();
const settings = useSettingsStore();
const isLiquidGlass = computed(() => settings.appearance.uiStyle === "liquidGlass");

const headerSourceRef = shallowRef<HTMLElement | null>(null);
const iconSourceRef = shallowRef<HTMLElement | null>(null);
let closeGlassMenu: (() => void) | null = null;

/** 将危险项统一下置至菜单底部并在首个危险项上方添加分割线 */
const partitionDangerLast = (list: DropdownMenuItem[]): DropdownMenuItem[] => {
  const normal = list.filter((it) => !it.danger);
  const danger = list
    .filter((it) => it.danger)
    .map((it, idx) => (idx === 0 && normal.length > 0 ? { ...it, separator: true } : it));
  return [...normal, ...danger];
};

/** 显示并重排后的菜单项（危险操作固定沉底并带分隔线） */
const visibleItems = computed(() =>
  partitionDangerLast(
    props.items
      .map((item) => {
        if (item.children) {
          return {
            ...item,
            children: partitionDangerLast(item.children.filter((child) => child.show !== false)),
          };
        }
        return item;
      })
      .filter((item) => item.show !== false && (item.children?.length ?? 1) > 0),
  ),
);

/** 收集用于渲染 SVG 图标的条目 */
const iconEntries = computed(() => {
  const result: Array<{ key: string; icon: Component }> = [];
  for (const item of visibleItems.value) {
    if (item.icon) result.push({ key: `item:${item.key}`, icon: item.icon });
    if (item.children) {
      for (const child of item.children) {
        if (child.icon) result.push({ key: `child:${item.key}:${child.key}`, icon: child.icon });
      }
    }
  }
  return result;
});

/** 选择菜单项 */
const handleSelect = (item: DropdownMenuItem): void => {
  if (item.disabled) return;
  emit("select", item.key);
};

/** 从隐藏容器中读取图标 SVG 源码 */
const extractSvg = (entryKey: string): string | undefined => {
  const host = iconSourceRef.value?.querySelector(`[data-lg-icon-key="${entryKey}"]`);
  const svg = host?.querySelector("svg");
  return svg ? svg.outerHTML : undefined;
};

const escapeAttr = (value: string): string =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const buildImageIconHtml = (url: string, rounded: "full" | "md" = "md"): string => {
  const radius = rounded === "full" ? "9999px" : "4px";
  return `<span class="inline-flex size-5 shrink-0 overflow-hidden" style="border-radius:${radius}"><img src="${escapeAttr(url)}" style="width:100%;height:100%;object-fit:cover;display:block" alt="" /></span>`;
};

/**
 * 在鼠标右键位置打开原生弹性动画 Liquid Glass 菜单
 * @param event - 鼠标右键事件
 */
const handleGlassContextMenu = async (event: MouseEvent): Promise<void> => {
  if (!isLiquidGlass.value || visibleItems.value.length === 0) return;
  await nextTick();
  const hasRealHeader = Boolean(
    headerSourceRef.value &&
    (headerSourceRef.value.textContent?.trim() || headerSourceRef.value.querySelector("*")),
  );
  const headerHtml = hasRealHeader ? headerSourceRef.value?.innerHTML : undefined;

  const glassItems: MenuItem[] = visibleItems.value.map((item, index) => ({
    label: item.label,
    value: item.key,
    icon: item.image
      ? buildImageIconHtml(item.image, item.imageRounded)
      : item.icon
        ? extractSvg(`item:${item.key}`)
        : undefined,
    disabled: item.disabled,
    danger: Boolean(item.danger),
    dividerBefore: Boolean(item.separator && index > 0),
    children: item.children?.map((child, childIndex) => ({
      label: child.label,
      value: child.key,
      icon: child.image
        ? buildImageIconHtml(child.image, child.imageRounded)
        : child.icon
          ? extractSvg(`child:${item.key}:${child.key}`)
          : undefined,
      disabled: child.disabled,
      danger: Boolean(child.danger),
      dividerBefore: Boolean(child.separator && childIndex > 0),
    })),
  }));

  closeGlassMenu = openGlassContextMenuAt(event.clientX, event.clientY, {
    headerHtml,
    width: 216,
    items: glassItems,
    onSelect: (chosen) => {
      if (chosen.value && !chosen.disabled) emit("select", chosen.value);
    },
  });
};

onBeforeUnmount(() => {
  closeGlassMenu?.();
  closeGlassMenu = null;
});

/** 内容区域样式 */
const contentClass =
  "lg-menu-content min-w-32 max-w-52 rounded-lg bg-surface-bright shadow-lg p-1 text-sm data-[state=open]:animate-popover-in data-[state=closed]:animate-popover-out";

/** 菜单项基础样式 */
const menuItemClass =
  "flex items-center gap-2 px-2 py-1.5 rounded-md outline-none select-none cursor-pointer data-[disabled]:opacity-40 data-[disabled]:pointer-events-none";

/** 根据危险标记返回普通或红字高亮样式 */
const getMenuItemClass = (danger?: boolean): string =>
  `${menuItemClass} ${
    danger
      ? "text-error data-[highlighted]:bg-error/12"
      : "text-on-surface data-[highlighted]:bg-on-surface/12"
  }`;
</script>

<template>
  <div v-if="isLiquidGlass" class="contents" @contextmenu.prevent="handleGlassContextMenu">
    <slot />
    <div ref="iconSourceRef" class="hidden" aria-hidden="true">
      <div ref="headerSourceRef">
        <slot name="header" />
      </div>
      <span v-for="entry in iconEntries" :key="entry.key" :data-lg-icon-key="entry.key">
        <component :is="entry.icon" class="size-4" />
      </span>
    </div>
  </div>

  <ContextMenuRoot v-else @update:open="onOpenChange">
    <ContextMenuTrigger as="div" class="contents">
      <slot />
    </ContextMenuTrigger>

    <ContextMenuPortal>
      <ContextMenuContent
        :align-offset="alignOffset"
        :avoid-collisions="true"
        :collision-padding="12"
        :style="{ zIndex }"
        :class="contentClass"
      >
        <slot name="header" />
        <SDivider v-if="$slots.header" class="mx-1.5 my-0.5" />
        <template v-for="(item, index) in visibleItems" :key="item.key">
          <SDivider v-if="item.separator && index > 0" class="mx-1.5 my-0.5" />
          <!-- 子菜单 -->
          <ContextMenuSub v-if="item.children">
            <ContextMenuSubTrigger
              :disabled="item.disabled"
              :class="getMenuItemClass(item.danger)"
              :style="{ '--lg-item-i': index }"
            >
              <img
                v-if="item.image"
                :src="item.image"
                class="size-4 shrink-0 object-cover"
                :class="item.imageRounded === 'full' ? 'rounded-full' : 'rounded'"
                alt=""
              />
              <component
                :is="item.icon"
                v-else-if="item.icon"
                class="size-3.5 opacity-60 shrink-0"
              />
              <span class="flex-1">{{ item.label }}</span>
              <IconLucideChevronRight class="size-3 opacity-40 shrink-0" />
            </ContextMenuSubTrigger>
            <ContextMenuPortal>
              <ContextMenuSubContent
                :side-offset="4"
                :avoid-collisions="true"
                :collision-padding="12"
                :style="{ zIndex }"
                :class="[contentClass, 'max-h-60 overflow-y-auto']"
              >
                <template v-for="(child, childIndex) in item.children" :key="child.key">
                  <SDivider v-if="child.separator && childIndex > 0" class="mx-1.5 my-0.5" />
                  <ContextMenuItem
                    :disabled="child.disabled"
                    :class="getMenuItemClass(child.danger)"
                    :style="{ '--lg-item-i': childIndex }"
                    @select="handleSelect(child)"
                  >
                    <img
                      v-if="child.image"
                      :src="child.image"
                      class="size-4 shrink-0 object-cover"
                      :class="child.imageRounded === 'full' ? 'rounded-full' : 'rounded'"
                      alt=""
                    />
                    <component
                      :is="child.icon"
                      v-else-if="child.icon"
                      class="size-3.5 opacity-60 shrink-0"
                    />
                    <span>{{ child.label }}</span>
                  </ContextMenuItem>
                </template>
              </ContextMenuSubContent>
            </ContextMenuPortal>
          </ContextMenuSub>
          <!-- 普通菜单项 -->
          <ContextMenuItem
            v-else
            :disabled="item.disabled"
            :class="getMenuItemClass(item.danger)"
            :style="{ '--lg-item-i': index }"
            @select="handleSelect(item)"
          >
            <img
              v-if="item.image"
              :src="item.image"
              class="size-4 shrink-0 object-cover"
              :class="item.imageRounded === 'full' ? 'rounded-full' : 'rounded'"
              alt=""
            />
            <component :is="item.icon" v-else-if="item.icon" class="size-3.5 opacity-60 shrink-0" />
            <span>{{ item.label }}</span>
          </ContextMenuItem>
        </template>
      </ContextMenuContent>
    </ContextMenuPortal>
  </ContextMenuRoot>
</template>
