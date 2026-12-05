<script setup lang="ts">
import { useResponsiveLayout } from "@/composables/useResponsiveLayout";

const props = withDefaults(
  defineProps<{
    collapsed: boolean;
    /** 是否处于竖屏抽屉模式（关闭抽屉） */
    portraitDrawer?: boolean;
  }>(),
  {
    portraitDrawer: false,
  },
);

const emit = defineEmits<{
  toggle: [];
}>();

const { t } = useI18n();
const { isNarrow, toggleSidebarCollapsed } = useResponsiveLayout();
const router = useRouter();
const isHoveringLogo = ref(false);

const goHome = (): void => {
  router.push("/");
  if (props.portraitDrawer) {
    emit("toggle");
  }
};

/** 触发折叠或抽屉关闭动画切换 */
const onToggle = (): void => {
  if (props.portraitDrawer) {
    emit("toggle");
    return;
  }
  toggleSidebarCollapsed();
};
</script>

<template>
  <div
    class="flex items-center h-16 shrink-0 transition-[padding] duration-300"
    :class="collapsed && !portraitDrawer ? 'justify-center px-2' : 'justify-between px-4'"
  >
    <div
      class="relative inline-flex items-center min-w-0 cursor-pointer select-none"
      @mouseenter="isHoveringLogo = true"
      @mouseleave="isHoveringLogo = false"
    >
      <!-- 折叠态在原 Logo 位置平滑切换为展开按钮 -->
      <button
        v-if="collapsed && !portraitDrawer && !isNarrow"
        type="button"
        class="relative size-9 rounded-xl flex items-center justify-center text-on-surface hover:bg-on-surface/8 active:scale-95 transition-[background-color,transform] duration-200 cursor-pointer border-0 bg-transparent"
        :title="t('nav.expandSidebar')"
        :aria-label="t('nav.expandSidebar')"
        @click="onToggle"
      >
        <SLogo
          :size="28"
          class="transition-all duration-250 ease-out"
          :class="
            isHoveringLogo ? 'opacity-0 scale-75 -rotate-12' : 'opacity-100 scale-100 rotate-0'
          "
        />
        <IconSpSidebarCollapse
          class="size-5 text-primary absolute transition-all duration-250 ease-out -scale-x-100"
          :class="
            isHoveringLogo ? 'opacity-100 scale-100 rotate-0' : 'opacity-0 scale-75 rotate-12'
          "
        />
      </button>

      <!-- 展开态/窄窗口 Logo 点击回首页 -->
      <div
        v-else
        role="link"
        tabindex="0"
        class="inline-flex items-center cursor-pointer transform-gpu transition-transform duration-300 hover:scale-103 active:scale-98"
        @click="goHome"
        @keydown.enter.space.prevent="goHome"
      >
        <SLogo :size="30" class="shrink-0" />
        <span
          class="text-[21px] text-primary mt-0.5 leading-10 overflow-hidden whitespace-nowrap font-logo transition-[width,opacity,margin] duration-300"
          :class="collapsed ? 'w-0 opacity-0 ml-0' : 'w-[96px] ml-2'"
        >
          SPlayer
        </span>
      </div>
    </div>

    <!-- 展开态或竖屏抽屉右侧的专属折叠按钮 -->
    <button
      v-if="(!collapsed && !isNarrow) || portraitDrawer"
      type="button"
      class="size-8 rounded-lg flex items-center justify-center text-on-surface-variant/75 hover:text-on-surface hover:bg-on-surface/8 active:scale-92 transition-all duration-200 cursor-pointer border-0 bg-transparent shrink-0"
      :title="t('nav.collapseSidebar')"
      :aria-label="t('nav.collapseSidebar')"
      @click="onToggle"
    >
      <IconSpSidebarCollapse class="size-4.5 transition-transform duration-300" />
    </button>
  </div>
</template>
