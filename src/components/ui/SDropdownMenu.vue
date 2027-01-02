<script setup lang="ts">
import type { Component } from "vue";
import { usePopupZIndex } from "@/composables/useZIndex";
import { useSettingsStore } from "@/stores/settings";
import { LiquidGlassUI, type MenuItem } from "@/vendor/liquid-glass-ui";
import {
  mountGlassPortalWidget,
  syncGlassTriggerGhost,
  type MountedGlassMenu,
} from "@/composables/useLiquidGlassWidget";

export interface DropdownMenuItem {
  /** 唯一标识 */
  key: string;
  /** 显示文本 */
  label: string;
  /** 图标组件 */
  icon?: Component;
  /** 缩略图地址（用于歌手头像 / 数字专辑封面预览） */
  image?: string;
  /** 缩略图圆角形态 */
  imageRounded?: "full" | "md";
  /** 是否禁用 */
  disabled?: boolean;
  /** 危险操作，在底部红字显示 */
  danger?: boolean;
  /** 是否显示 */
  show?: boolean;
  /** 分割线：在此项上方显示分割线 */
  separator?: boolean;
  /** 子菜单 */
  children?: DropdownMenuItem[];
}

const props = withDefaults(
  defineProps<{
    /** 菜单项列表 */
    items: DropdownMenuItem[];
    /** 顶部快捷操作（仅 Liquid Glass 模式生效，最多 3 项） */
    quickActions?: DropdownMenuItem[];
    /** 弹出位置 */
    side?: "top" | "right" | "bottom" | "left";
    /** 对齐方式 */
    align?: "start" | "center" | "end";
    /** 与触发元素的距离（px） */
    sideOffset?: number;
    /** 封面主题模式 */
    cover?: boolean;
    /** 启用 Liquid Glass 视觉效果 */
    glass?: boolean;
    /** 触发器自定义类名 */
    triggerClass?: string;
  }>(),
  {
    side: "bottom",
    align: "end",
    sideOffset: 4,
    cover: false,
    glass: true,
    triggerClass: "",
  },
);

const emit = defineEmits<{
  select: [key: string];
}>();

const settings = useSettingsStore();
const isLiquidGlass = computed(() => props.glass && settings.appearance.uiStyle === "liquidGlass");
const { zIndex, onOpenChange } = usePopupZIndex();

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

const handleSelect = (item: DropdownMenuItem): void => {
  if (item.disabled) return;
  emit("select", item.key);
};

/** 显示的快捷操作（最多 3 项） */
const visibleQuickActions = computed(() =>
  (props.quickActions ?? []).filter((item) => item.show !== false).slice(0, 3),
);

/** 扁平化的全部带图标条目，用于在隐藏容器中预渲染提取内联 SVG */
const iconEntries = computed(() => {
  const list: Array<{ key: string; icon: Component }> = [];
  for (const quick of visibleQuickActions.value) {
    if (quick.icon) list.push({ key: `quick::${quick.key}`, icon: quick.icon });
  }
  for (const item of visibleItems.value) {
    if (item.icon) list.push({ key: item.key, icon: item.icon });
    for (const child of item.children ?? []) {
      if (child.icon) list.push({ key: `${item.key}::${child.key}`, icon: child.icon });
    }
  }
  return list;
});

const glassMenuHostRef = ref<HTMLElement | null>(null);
const customTriggerRef = ref<HTMLElement | null>(null);
const iconSourceRef = ref<HTMLElement | null>(null);
let mountedMenu: MountedGlassMenu | null = null;
let ghostSyncCleanup: (() => void) | null = null;

const escapeAttr = (value: string): string =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** 构造缩略图/头像 HTML，供 Liquid Glass Portal 菜单直接呈现 */
const buildImageIconHtml = (url: string, rounded: "full" | "md" = "md"): string => {
  const radius = rounded === "full" ? "9999px" : "4px";
  return `<span class="inline-flex size-5 shrink-0 overflow-hidden" style="border-radius:${radius}"><img src="${escapeAttr(url)}" style="width:100%;height:100%;object-fit:cover;display:block" alt="" /></span>`;
};

/** 提取隐藏节点中预先渲染好的 Lucide/自定义图标 SVG */
const getRenderedIconSvg = (lookupKey: string): string => {
  const host = iconSourceRef.value;
  if (!host) return "";
  const node = host.querySelector<HTMLElement>(`[data-lg-icon-key="${CSS.escape(lookupKey)}"]`);
  return node
    ? `<span class="inline-flex size-4 shrink-0 [&>svg]:size-4">${node.innerHTML}</span>`
    : "";
};

/** 将触发槽位回收到隐藏缓存区后再销毁 Liquid Glass 菜单，避免重建时丢失 Vue slot DOM */
const teardownGlassMenu = (): void => {
  ghostSyncCleanup?.();
  ghostSyncCleanup = null;
  const customEl = customTriggerRef.value;
  const host = glassMenuHostRef.value;
  if (customEl && host && customEl.parentElement !== host) {
    host.appendChild(customEl);
  }
  if (mountedMenu) {
    mountedMenu.destroy();
    mountedMenu = null;
  }
  if (host) {
    for (const child of Array.from(host.children)) {
      if (child !== customEl) child.remove();
    }
  }
};

/** 挂载 Liquid Glass 液滴菜单：打开时隐藏触发按钮并形态展开，关闭后弹性归位 */
const mountGlassMenu = (): void => {
  teardownGlassMenu();
  const host = glassMenuHostRef.value;
  const customEl = customTriggerRef.value;
  if (!host || !isLiquidGlass.value || visibleItems.value.length === 0) return;

  const toMenuItem = (item: DropdownMenuItem, parentKey?: string): MenuItem => {
    const iconKey = parentKey ? `${parentKey}::${item.key}` : item.key;
    const mapped: MenuItem = {
      value: item.key,
      label: item.label,
      icon: item.image
        ? buildImageIconHtml(item.image, item.imageRounded)
        : getRenderedIconSvg(iconKey),
      disabled: Boolean(item.disabled),
      danger: Boolean(item.danger),
      dividerBefore: Boolean(item.separator),
    };
    if (item.children?.length) {
      mapped.children = item.children.map((c) => toMenuItem(c, item.key));
    }
    return mapped;
  };

  const quickList = visibleQuickActions.value;
  const promotedKeys = new Set(quickList.length >= 2 ? quickList.map((q) => q.key) : []);
  const menuBodyItems = visibleItems.value.filter((it) => !promotedKeys.has(it.key));
  const libItems = menuBodyItems.map((it) => toMenuItem(it));
  const libQuickActions =
    quickList.length >= 2
      ? quickList.map((q) => ({ label: q.label, icon: getRenderedIconSvg(`quick::${q.key}`) }))
      : undefined;
  const maxLabel = menuBodyItems.reduce((m, it) => Math.max(m, it.label.length), 6);
  const width = Math.max(212, Math.min(268, maxLabel * 14 + 78));

  // 默认优先向左弹出，仅左侧空间不足时由 GlassMenu 自动翻转向右
  const mappedAlign = props.align === "center" ? "center" : undefined;
  mountedMenu = mountGlassPortalWidget(host, () =>
    LiquidGlassUI.GlassMenu({
      label: "•••",
      align: mappedAlign,
      preferUp: props.side === "top",
      width,
      immediateSelect: true,
      quickActions: libQuickActions,
      items: libItems,
      onQuick: (idx) => {
        const target = quickList[idx];
        if (target && !target.disabled) emit("select", target.key);
      },
      onSelect: (_idx, item) => {
        const flat = visibleItems.value.flatMap((x) => [x, ...(x.children ?? [])]);
        const target = flat.find((x) => x.key === item.value);
        if (target && !target.disabled) emit("select", target.key);
      },
      onSubSelect: (_idx, item) => {
        const flat = visibleItems.value.flatMap((x) => x.children ?? []);
        const target = flat.find((x) => x.key === item.value);
        if (target && !target.disabled) emit("select", target.key);
      },
    }),
  );

  // 将 Vue 的触发按钮节点直接托管进 GlassMenu 触发器，保留原透明按钮样式与打开隐藏动画
  const triggerEl = mountedMenu.view.el.querySelector<HTMLElement>(".lg-yzrt-mini");
  if (triggerEl && customEl) {
    LiquidGlassUI.unapplyGlass?.(triggerEl);
    triggerEl.innerHTML = "";
    triggerEl.classList.remove(
      "lg-yzrt-mini",
      "lg-yzrt-mini-circle",
      "lg-glasmio-btn",
      "is-regular",
      "is-icon",
    );
    triggerEl.dataset.lgCustomTrigger = "1";
    triggerEl.style.display = "inline-flex";
    triggerEl.style.alignItems = "center";
    triggerEl.style.justifyContent = "center";
    triggerEl.style.width = "auto";
    triggerEl.style.height = "auto";
    triggerEl.style.background = "transparent";
    triggerEl.style.border = "0";
    triggerEl.style.boxShadow = "none";
    triggerEl.style.backdropFilter = "none";
    triggerEl.style.setProperty("-webkit-backdrop-filter", "none");
    triggerEl.appendChild(customEl);
    const ghostEl = mountedMenu.platterEl?.querySelector<HTMLElement>(".lg-bulb-ghost") ?? null;
    const refreshGhost = () => syncGlassTriggerGhost(customEl, ghostEl);
    refreshGhost();
    triggerEl.addEventListener("pointerdown", refreshGhost, { capture: true });
    ghostSyncCleanup = () =>
      triggerEl.removeEventListener("pointerdown", refreshGhost, { capture: true });
  }
};

watch(
  [
    glassMenuHostRef,
    isLiquidGlass,
    () =>
      visibleItems.value
        .map(
          (i) =>
            `${i.key}:${i.label}:${Boolean(i.icon)}:${i.image ?? ""}:${Boolean(i.disabled)}:${Boolean(i.danger)}:[${(
              i.children ?? []
            )
              .map(
                (c) =>
                  `${c.key}:${c.label}:${Boolean(c.icon)}:${c.image ?? ""}:${Boolean(c.disabled)}:${Boolean(c.danger)}`,
              )
              .join(",")}]`,
        )
        .join("|") +
      "::Q=" +
      visibleQuickActions.value.map((q) => `${q.key}:${q.label}:${Boolean(q.disabled)}`).join("|"),
  ],
  ([host, lg]) => {
    if (lg && host && visibleItems.value.length > 0) {
      nextTick(() => mountGlassMenu());
    } else {
      teardownGlassMenu();
    }
  },
  { immediate: true, flush: "post" },
);

onBeforeUnmount(teardownGlassMenu);

/** 内容区域样式 */
const contentClass = computed(() =>
  [
    "lg-menu-content min-w-32 rounded-lg shadow-lg p-1 text-sm data-[state=open]:animate-popover-in data-[state=closed]:animate-popover-out",
    props.cover
      ? "bg-black/55 backdrop-blur-xl backdrop-saturate-160 border border-solid border-white/10"
      : "bg-surface-bright",
  ].join(" "),
);

/** 菜单项基础样式 */
const menuItemClass = computed(() =>
  [
    "flex items-center gap-2 px-2 py-1.5 rounded-md outline-none select-none cursor-pointer data-[disabled]:opacity-40 data-[disabled]:pointer-events-none",
    props.cover
      ? "text-white data-[highlighted]:bg-white/15"
      : "text-on-surface data-[highlighted]:bg-on-surface/12",
  ].join(" "),
);

/** 根据危险标记返回普通或红字高亮样式 */
const getMenuItemClass = (danger?: boolean): string =>
  danger
    ? "flex items-center gap-2 px-2 py-1.5 rounded-md outline-none select-none cursor-pointer data-[disabled]:opacity-40 data-[disabled]:pointer-events-none text-error data-[highlighted]:bg-error/12"
    : menuItemClass.value;
</script>

<template>
  <template v-if="isLiquidGlass && visibleItems.length > 0">
    <div ref="glassMenuHostRef" class="lg-widget-host inline-flex items-center">
      <div ref="customTriggerRef" class="inline-flex items-center">
        <slot name="trigger" />
      </div>
    </div>
    <div ref="iconSourceRef" class="hidden" aria-hidden="true">
      <span v-for="entry in iconEntries" :key="entry.key" :data-lg-icon-key="entry.key">
        <component :is="entry.icon" />
      </span>
    </div>
  </template>
  <DropdownMenuRoot v-else @update:open="onOpenChange">
    <DropdownMenuTrigger as="div" class="inline-flex">
      <slot name="trigger" />
    </DropdownMenuTrigger>

    <DropdownMenuPortal>
      <DropdownMenuContent
        :side="side"
        :align="align"
        :side-offset="sideOffset"
        :avoid-collisions="true"
        :collision-padding="12"
        :style="{ zIndex }"
        :class="contentClass"
      >
        <template v-for="(item, index) in visibleItems" :key="item.key">
          <SDivider v-if="item.separator && index > 0" class="mx-1.5 my-0.5" :cover="cover" />
          <!-- 子菜单 -->
          <DropdownMenuSub v-if="item.children">
            <DropdownMenuSubTrigger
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
            </DropdownMenuSubTrigger>
            <DropdownMenuPortal>
              <DropdownMenuSubContent
                :side-offset="4"
                :avoid-collisions="true"
                :collision-padding="12"
                :style="{ zIndex }"
                :class="[contentClass, 'max-h-60 overflow-y-auto']"
              >
                <template v-for="(child, childIndex) in item.children" :key="child.key">
                  <SDivider
                    v-if="child.separator && childIndex > 0"
                    class="mx-1.5 my-0.5"
                    :cover="cover"
                  />
                  <DropdownMenuItem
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
                  </DropdownMenuItem>
                </template>
              </DropdownMenuSubContent>
            </DropdownMenuPortal>
          </DropdownMenuSub>
          <!-- 普通菜单项 -->
          <DropdownMenuItem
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
          </DropdownMenuItem>
        </template>
      </DropdownMenuContent>
    </DropdownMenuPortal>
  </DropdownMenuRoot>
</template>
