<script setup lang="ts">
import { useStatusStore } from "@/stores/status";
import { useMediaStore } from "@/stores/media";
import { useSettingsStore } from "@/stores/settings";
import { useOrpheusProtocol } from "@/composables/useOrpheusProtocol";
import { useExternalFileHandler } from "@/composables/useExternalFileHandler";
import { useResponsiveLayout } from "@/composables/useResponsiveLayout";
import { usePortraitMode } from "@/composables/usePortraitMode";
import { applyExactGlass, clearExactGlass } from "@/composables/useLiquidGlassWidget";
import { useRouteScrollMemory } from "@/composables/useRouteScrollMemory";
import { coverTransitionActive, installCoverTransitions } from "@/services/coverTransition";
import {
  fullPlayerReady,
  fullPlayerTransitioning,
  playerTransitionActive,
  cancelPlayerTransition,
} from "@/services/playerTransition";

const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const status = useStatusStore();
const settings = useSettingsStore();
const { sidebarCollapsed } = useResponsiveLayout();
const { isPortrait } = usePortraitMode();

/** 竖屏抽屉式侧栏开关 */
const portraitDrawerOpen = ref(false);
watch(
  () => route.fullPath,
  () => {
    portraitDrawerOpen.value = false;
  },
);
watch(isPortrait, (portrait) => {
  if (!portrait) portraitDrawerOpen.value = false;
});

/** 竖屏底部核心导航页签 */
const portraitTabs = computed(() => [
  { key: "/", path: "/", label: t("nav.discover") },
  { key: "/library", path: "/library", label: t("nav.library") },
  { key: "/streaming", path: "/streaming", label: t("nav.streaming") },
  { key: "/search", path: "/search", label: t("nav.search") },
]);

const isPortraitTabActive = (path: string): boolean => {
  if (path === "/") {
    return (
      route.path === "/" ||
      route.path.startsWith("/daily") ||
      route.path.startsWith("/history") ||
      route.path.startsWith("/stats")
    );
  }
  if (path === "/playlists") {
    return (
      route.path === "/playlists" ||
      route.path.startsWith("/favorites") ||
      route.path.startsWith("/collection/local/playlist/") ||
      route.path.startsWith("/collection/netease/playlist/")
    );
  }
  if (path === "/liked") return route.path === "/liked" || route.path.startsWith("/liked/");
  if (path === "/library") {
    return (
      route.path === "/library" ||
      route.path.startsWith("/library/") ||
      route.path.startsWith("/artists/") ||
      route.path.startsWith("/albums/") ||
      route.path.startsWith("/download") ||
      route.path.startsWith("/folders") ||
      route.path.startsWith("/cloud") ||
      route.path.startsWith("/streaming") ||
      route.path.startsWith("/collection/local/album/") ||
      route.path.startsWith("/collection/local/artist/")
    );
  }
  return route.path === path || route.path.startsWith(path + "/");
};

// 接入 orpheus 协议唤起与外部音频文件播放
useOrpheusProtocol();
useExternalFileHandler();

/** 有歌曲信息时显示播放栏 */
const showPlayerBar = computed(() => !!useMediaStore().track);
const { isPlayerExpanded } = storeToRefs(status);
/** 全屏播放器完全覆盖且进出场过渡结束后隐藏主壳层，避免入场首帧闪黑或底栏提前消失 */
const shellHidden = computed(
  () =>
    isPlayerExpanded.value &&
    fullPlayerReady.value &&
    !playerTransitionActive.value &&
    !fullPlayerTransitioning.value,
);

/** 播放页展开状态同步与懒加载 */
const FullPlayer = defineAsyncComponent(() => import("@/components/player/FullPlayer/index.vue"));
const fullPlayerLoaded = ref(isPlayerExpanded.value);
watch(
  isPlayerExpanded,
  (expanded) => {
    if (expanded) fullPlayerLoaded.value = true;
    window.api.window.setPlayerExpanded(expanded);
  },
  { immediate: true },
);

const { appearance } = settings;
const isLiquidGlass = computed(() => appearance.uiStyle === "liquidGlass");

/** iOS 26/27 Liquid Glass 竖屏核心页签（搜索分离为右侧独立环形玻璃入口，第 4 项为歌单） */
const iosPortraitTabs = computed(() => [
  { key: "/", path: "/", label: t("nav.iosHome") },
  { key: "/library", path: "/library", label: t("nav.iosLibrary") },
  { key: "/liked", path: "/liked", label: t("nav.iosLiked") },
  { key: "/playlists", path: "/playlists", label: t("collection.playlist") },
]);

const activeIosTabIndex = computed(() => {
  const idx = iosPortraitTabs.value.findIndex((tab) => isPortraitTabActive(tab.path));
  return idx >= 0 ? idx : 0;
});

/** 响应悬浮底栏搜索框输入或回车 */
const onDockSearch = (keyword: string): void => {
  if (!keyword) {
    if (route.path === "/search") {
      void router.replace("/search");
    }
    return;
  }
  void router.push({ path: "/search", query: { q: keyword } });
};

/** 路由切换动效 */
const routeTransitionName = computed(() => {
  const transition = appearance.routeTransition;
  return transition === "none" ? "" : `route-${transition}`;
});

/** 详情按路径和服务器隔离实例，列表沿用父路由缓存 */
const routeKey = computed(() => {
  const hasParam = route.matched.some((m) => m.path.includes(":"));
  return hasParam
    ? `${route.path}:${route.query.serverId ?? ""}`
    : (route.matched[1]?.path ?? route.path);
});

/** 需要受控缓存的页面组件白名单 */
const cachedViews = [
  "Home",
  "Library",
  "Liked",
  "History",
  "Download",
  "Daily",
  "Favorites",
  "Cloud",
  "LocalList",
  "Folders",
  "SearchPage",
  "Playlists",
  "Artist",
  "Stats",
  "StreamingIndex",
];

const mainContainerRef = shallowRef<HTMLElement | null>(null);
const playerBarFooterRef = ref<HTMLElement | null>(null);
let dockGlassObserver: ResizeObserver | null = null;
let dockGlassTimer: ReturnType<typeof setTimeout> | null = null;

/** 清理悬浮播放栏玻璃折射防抖定时器 */
const clearDockGlassTimer = (): void => {
  if (!dockGlassTimer) return;
  clearTimeout(dockGlassTimer);
  dockGlassTimer = null;
};

/**
 * 为悬浮胶囊播放栏同步精确 SVG 折射滤镜，普通满宽模式直接卸载滤镜
 * @param el - 播放栏容器元素
 * @param enabled - 是否启用悬浮胶囊液态玻璃折射
 */
const syncDockGlass = (el: HTMLElement | null, enabled: boolean): void => {
  if (!el) return;
  if (enabled) applyExactGlass(el, "dockBar", { maxRadius: 32, fixed: true });
  else clearExactGlass(el);
};

watch(
  [
    playerBarFooterRef,
    () =>
      isLiquidGlass.value &&
      !isPortrait.value &&
      appearance.layoutMode === "floating" &&
      showPlayerBar.value &&
      !isPlayerExpanded.value,
  ],
  ([el, enabled], [prevEl], onCleanup) => {
    clearDockGlassTimer();
    dockGlassObserver?.disconnect();
    dockGlassObserver = null;
    if (prevEl && prevEl !== el) clearExactGlass(prevEl);
    onCleanup(() => {
      clearDockGlassTimer();
      dockGlassObserver?.disconnect();
      dockGlassObserver = null;
    });
    if (!el) return;
    syncDockGlass(el, enabled);
    if (enabled && typeof ResizeObserver !== "undefined") {
      dockGlassObserver = new ResizeObserver(() => {
        clearDockGlassTimer();
        dockGlassTimer = setTimeout(() => {
          dockGlassTimer = null;
          syncDockGlass(el, true);
        }, 120);
      });
      dockGlassObserver.observe(el);
    }
  },
  { immediate: true, flush: "post" },
);
const { getSavedScrollTop, saveScrollTop } = useRouteScrollMemory("layout");

// 路由离开前记录滚动位置
watch(
  () => route.fullPath,
  (_newPath, oldPath) => {
    if (oldPath && mainContainerRef.value) {
      saveScrollTop(oldPath, mainContainerRef.value.scrollTop);
    }
  },
);

/** 在页面入场前恢复主内容区滚动位置 */
const restoreMainScroll = (): void => {
  if (!mainContainerRef.value) return;
  mainContainerRef.value.scrollTop = getSavedScrollTop(route.fullPath);
};

let disposeCoverTransitions: (() => void) | undefined;
watch(
  () => appearance.seamlessTransition && !settings.reducedMotion,
  (enabled) => {
    if (!enabled) cancelPlayerTransition();
    disposeCoverTransitions?.();
    disposeCoverTransitions = enabled
      ? installCoverTransitions(router, () => mainContainerRef.value, restoreMainScroll)
      : undefined;
  },
  { immediate: true },
);
onBeforeUnmount(() => {
  clearDockGlassTimer();
  dockGlassObserver?.disconnect();
  dockGlassObserver = null;
  clearExactGlass(playerBarFooterRef.value);
  window.api.window.setPlayerExpanded(false);
  disposeCoverTransitions?.();
  cancelPlayerTransition();
  fullPlayerReady.value = false;
});

/** 侧边栏样式 */
const sidebarClass = computed(() => {
  const classes: string[] = [];
  if (isLiquidGlass.value && !isPortrait.value) {
    classes.push(
      "ml-3 mt-3 rounded-[20px] border border-solid border-primary/12 lg-landscape-sidebar",
    );
    classes.push(showPlayerBar.value && appearance.layoutMode === "default" ? "mb-22" : "mb-3");
    return classes.join(" ");
  }
  if (appearance.layoutMode === "floating") {
    classes.push("ml-3 mt-3 mb-3 rounded-xl border border-solid border-primary/10");
  } else {
    classes.push("border-r border-r-solid border-r-primary/10");
    if (showPlayerBar.value && appearance.layoutMode === "default") classes.push("mb-20");
  }
  return classes.join(" ");
});

/** 主界面底部边距（Liquid Glass 竖屏让内容铺满至屏幕底缘并在悬浮底栏下方通透滚动） */
const mainMarginClass = computed(() => {
  if (isPortrait.value) {
    if (isLiquidGlass.value) return "";
    return showPlayerBar.value ? "pb-34" : "pb-18";
  }
  return showPlayerBar.value && appearance.layoutMode !== "floating" ? "mb-20" : "";
});

/** 外层播放条样式 */
const playerBarWrapperClass = computed(() => {
  if (isPortrait.value) {
    return "fixed bottom-[4.25rem] left-3 right-3 z-45 transition-[transform,opacity] duration-300 pointer-events-none";
  }
  const base = "fixed bottom-0 z-50 transition-[left] duration-300 pointer-events-none";
  const collapsed = sidebarCollapsed.value;
  switch (appearance.layoutMode) {
    case "sidebar-full":
      return `${base} ${collapsed ? "left-16" : "left-60"} right-0`;
    case "floating":
      return `${base} ${collapsed ? "left-[76px]" : "left-[252px]"} right-0 px-4 pb-6`;
    default:
      return `${base} left-0 right-0`;
  }
});

/** 内层播放条样式 */
const playerBarInnerClass = computed(() => {
  // 禁用底部播放栏交互
  const base = isPlayerExpanded.value ? "pointer-events-none" : "pointer-events-auto";
  if (isPortrait.value) {
    return `${base} s-player-bar-glass rounded-2xl bg-surface-panel/92 backdrop-blur-xl shadow-lg border border-solid border-on-surface/10`;
  }
  switch (appearance.layoutMode) {
    case "floating":
      return `${base} s-player-bar-glass ${isLiquidGlass.value ? "lg-floating-player-bar" : ""} mx-auto max-w-4xl glass-panel rounded-full shadow-xl border border-solid border-primary/10`;
    default:
      return `${base} s-player-bar-glass ${isLiquidGlass.value ? "lg-floating-player-bar" : ""} h-20 bg-surface-panel border-t border-t-solid border-t-primary/10`;
  }
});
</script>

<template>
  <!-- 主界面 -->
  <div
    class="player-shell h-screen flex overflow-hidden bg-app text-on-surface transition-[transform,opacity] duration-360 ease-[cubic-bezier(0.25,1,0.35,1)] origin-center"
    :style="playerTransitionActive ? { transition: 'none' } : undefined"
    :class="[
      isPlayerExpanded && fullPlayerReady ? 'scale-95 opacity-0 pointer-events-none' : '',
      shellHidden ? 'invisible' : '',
    ]"
  >
    <!-- 竖屏侧栏遮罩（仅原生界面启用；iOS 26/27 Liquid Glass 竖屏彻底移除侧边栏） -->
    <Transition name="fade">
      <div
        v-if="isPortrait && !isLiquidGlass && portraitDrawerOpen"
        class="fixed inset-0 z-48 bg-black/45"
        @click="portraitDrawerOpen = false"
      />
    </Transition>

    <!-- 侧边栏：桌面常驻可折叠；原生竖屏转为左侧抽屉；Liquid Glass 竖屏改为 iOS 26/27 悬浮底栏 -->
    <aside
      v-if="!(isPortrait && isLiquidGlass)"
      class="bg-surface-panel overflow-y-auto [contain:layout_style] transition-[width,margin,transform] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]"
      :class="
        isPortrait
          ? [
              'fixed inset-y-0 left-0 z-50 w-68 shadow-2xl border-r border-solid border-primary/10 lg-glass-surface',
              portraitDrawerOpen ? 'translate-x-0' : '-translate-x-full pointer-events-none',
            ]
          : ['shrink-0 z-10', sidebarCollapsed ? 'w-16' : 'w-60', sidebarClass]
      "
    >
      <SideBar :portrait-drawer="isPortrait" @close="portraitDrawerOpen = false" />
    </aside>

    <!-- 右侧主区域 -->
    <div class="flex-1 flex flex-col min-w-0 min-h-0" :class="mainMarginClass">
      <!-- 顶部导航（Android 端按状态栏与前置摄像头挖孔安全区自动下移，避免内容被顶栏遮挡同时保留全屏播放器边缘穿透） -->
      <header
        class="app-safe-header relative z-40 shrink-0 flex items-center px-3"
        :class="isPortrait ? 'min-h-14 lg-glass-bar' : 'min-h-16'"
      >
        <NavHeader @toggle-drawer="portraitDrawerOpen = !portraitDrawerOpen" />
      </header>

      <!-- 主内容区 -->
      <main
        ref="mainContainerRef"
        class="flex-1 overflow-y-auto overflow-x-hidden [contain:layout_style]"
        :class="{ '[scrollbar-gutter:stable]': route.name === 'home' || route.name === 'stats' }"
      >
        <RouterView v-slot="{ Component }">
          <Transition
            :name="routeTransitionName"
            :css="!coverTransitionActive"
            :mode="coverTransitionActive ? undefined : 'out-in'"
            @enter="restoreMainScroll"
          >
            <KeepAlive :max="10" :include="cachedViews">
              <component :is="Component" :key="routeKey" />
            </KeepAlive>
          </Transition>
        </RouterView>
      </main>
    </div>
  </div>

  <!-- 原生 UI 竖屏底部导航栏（保持原版布局并自动兼容底部手势安全区） -->
  <nav
    v-if="isPortrait && !isLiquidGlass"
    class="app-safe-bottom-nav fixed bottom-0 inset-x-0 z-45 min-h-15 px-2 bg-surface-panel/92 backdrop-blur-xl border-t border-t-solid border-t-on-surface/10 lg-glass-surface grid grid-cols-4 items-center"
    :class="isPlayerExpanded ? 'pointer-events-none opacity-0' : 'pointer-events-auto opacity-100'"
  >
    <button
      v-for="tab in portraitTabs"
      :key="tab.key"
      type="button"
      class="flex flex-col items-center justify-center gap-0.5 py-1.5 rounded-xl border-0 bg-transparent cursor-pointer transition-colors"
      :class="
        isPortraitTabActive(tab.path)
          ? 'text-primary'
          : 'text-on-surface-variant/65 hover:text-on-surface'
      "
      @click="router.push(tab.path)"
    >
      <IconLucideCompass v-if="tab.key === '/'" class="size-5" />
      <IconLucideLibrary v-else-if="tab.key === '/library'" class="size-5" />
      <IconLucideServer v-else-if="tab.key === '/streaming'" class="size-5" />
      <IconLucideSearch v-else class="size-5" />
      <span class="text-[11px] font-medium leading-none truncate max-w-full">{{ tab.label }}</span>
    </button>
  </nav>

  <!-- iOS 26/27 Liquid Glass 竖屏悬浮底座：物理融合变形底栏 -->
  <LiquidGlassTabBar
    v-else-if="isPortrait"
    :tabs="iosPortraitTabs"
    :active-index="activeIosTabIndex"
    :show-mini-player="showPlayerBar"
    :player-expanded="isPlayerExpanded"
    :scroll-target="mainContainerRef"
    @select="router.push($event)"
    @search="onDockSearch"
  />

  <!-- 底部播放栏（桌面/横屏与原生竖屏模式） -->
  <Transition
    enter-active-class="transition-transform duration-300 ease-out"
    leave-active-class="transition-transform duration-300 ease-in"
    enter-from-class="translate-y-full"
    leave-to-class="translate-y-full"
  >
    <div
      v-if="showPlayerBar && !(isPortrait && isLiquidGlass)"
      :class="[playerBarWrapperClass, shellHidden ? 'invisible' : '']"
    >
      <footer ref="playerBarFooterRef" class="[contain:layout_style]" :class="playerBarInnerClass">
        <PlayerBar />
      </footer>
    </div>
  </Transition>

  <!-- Toast -->
  <SToast :max="1" />
  <!-- 性能监视器 -->
  <SPerformanceMonitor v-if="appearance.showPerformanceMonitor" />
  <!-- 全屏播放器 -->
  <FullPlayer v-if="fullPlayerLoaded" @vue:mounted="fullPlayerReady = true" />
  <!-- 全局设置 -->
  <SettingsDialog />
  <!-- 更新弹窗 -->
  <UpdateDialog />
  <!-- 评论弹窗 -->
  <MusicCommentsDialog />
  <!-- 输出信息弹窗 -->
  <AudioInfoDialog />
  <!-- 人声分离弹窗 -->
  <VocalBalanceDialog />
</template>
