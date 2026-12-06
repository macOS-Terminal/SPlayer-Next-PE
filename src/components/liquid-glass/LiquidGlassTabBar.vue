<script setup lang="ts">
import { LiquidGlassUI } from "@/vendor/liquid-glass-ui";
import { useMediaStore } from "@/stores/media";
import { useStatusStore } from "@/stores/status";
import { useThemeStore } from "@/stores/theme";
import * as player from "@/core/player";

export interface LiquidGlassTabItem {
  key: string;
  path: string;
  label: string;
}

const props = defineProps<{
  /** 底栏页签配置 */
  tabs: LiquidGlassTabItem[];
  /** 当前激活页签索引 */
  activeIndex: number;
  /** 是否显示悬浮迷你播放器 */
  showMiniPlayer: boolean;
  /** 全屏播放器是否已展开 */
  playerExpanded: boolean;
  /** 主内容区根节点（用于过滤捕获阶段滚动事件，驱动悬浮底座收缩/展开） */
  scrollTarget?: HTMLElement | null;
}>();

const emit = defineEmits<{
  (e: "select", path: string): void;
  (e: "search", keyword: string): void;
}>();

const { t } = useI18n();
const route = useRoute();
const media = useMediaStore();
const status = useStatusStore();
const theme = useThemeStore();

const hostRef = ref<HTMLElement | null>(null);

interface TabIconPair {
  outline: string;
  filled: string;
}

/** 竖屏悬浮底栏图标组：未选中为线框轮廓，选中与收起态为实心填充 */
const TAB_ICONS: Record<string, TabIconPair> = {
  "/": {
    outline:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V20a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9.5"/></svg>',
    filled:
      '<svg viewBox="0 0 24 24" fill="currentColor"><path fill-rule="evenodd" clip-rule="evenodd" d="M12.64 2.49a1 1 0 0 0-1.28 0l-9 7.5A1 1 0 0 0 3 11.75h1V20a2 2 0 0 0 2 2h3.5a.75.75 0 0 0 .75-.75v-5.5a1.75 1.75 0 1 1 3.5 0v5.5c0 .41.34.75.75.75H18a2 2 0 0 0 2-2v-8.25h1a1 1 0 0 0 .64-1.76l-9-7.5Z"/></svg>',
  },
  "/library": {
    outline:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="3.5" width="7" height="7" rx="1.8"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.8"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.8"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.8"/></svg>',
    filled:
      '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="3.2" y="3.2" width="7.6" height="7.6" rx="2.1"/><rect x="13.2" y="3.2" width="7.6" height="7.6" rx="2.1"/><rect x="3.2" y="13.2" width="7.6" height="7.6" rx="2.1"/><rect x="13.2" y="13.2" width="7.6" height="7.6" rx="2.1"/></svg>',
  },
  "/liked": {
    outline:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 21s-7-4.35-9.2-8.4A5.5 5.5 0 0 1 12 6.8a5.5 5.5 0 0 1 9.2 5.8C19 16.65 12 21 12 21Z"/></svg>',
    filled:
      '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35Z"/></svg>',
  },
  "/playlists": {
    outline:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6h12M4 11h12M4 16h7"/><circle cx="17.5" cy="16.5" r="2.5"/><path d="M20 16.5V7l3-1"/></svg>',
    filled:
      '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M4 5.25a1 1 0 0 0 0 2h11a1 1 0 1 0 0-2H4Zm0 5a1 1 0 0 0 0 2h11a1 1 0 1 0 0-2H4Zm0 5a1 1 0 0 0 0 2h6a1 1 0 1 0 0-2H4Zm16-9.5a.75.75 0 0 1 .95.72v9.03a3.5 3.5 0 1 1-1.5-2.87V8.42l2.75-.78a.75.75 0 1 1 .4 1.44L20 9.81V5.75Z"/></svg>',
  },
};

const PLAY_SVG =
  '<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"/></svg>';
const PAUSE_SVG =
  '<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><rect x="5" y="4" width="5" height="16" rx="1.2"/><rect x="14" y="4" width="5" height="16" rx="1.2"/></svg>';

type ExtendedTabBarView = ReturnType<typeof LiquidGlassUI.GlassTabBar> & {
  isMinimized?: () => boolean;
  resetThemeCache?: () => void;
};

let dockView: ExtendedTabBarView | null = null;
let bindingState: ReturnType<typeof LiquidGlassUI.State<number>> | null = null;

/** 仅记录已松手落定的页签索引，拖动经过中间页签时不提前高亮或切换页面 */
let committedIndex = 0;
let pendingDragIndex = 0;
let isDraggingDock = false;
let cleanupDockListeners: (() => void) | null = null;

const lastScrollTopByEl = new WeakMap<HTMLElement, number>();
let activeScrollEl: HTMLElement | null = null;

/** 同步悬浮迷你播放条封面、标题与播放按钮图标 */
const syncMiniPlayerDom = (): void => {
  const barEl = dockView?.el;
  if (!barEl) return;
  const visible = props.showMiniPlayer && Boolean(media.track);
  barEl.classList.toggle("has-mini", visible);

  const miniEl = barEl.querySelector<HTMLElement>(".lg-mini-player");
  if (!miniEl) return;
  miniEl.style.display = visible ? "" : "none";
  if (!visible || !media.track) return;

  const titleEl = miniEl.querySelector<HTMLElement>(".lg-mini-title");
  const subEl = miniEl.querySelector<HTMLElement>(".lg-mini-sub");
  const artEl = miniEl.querySelector<HTMLElement>(".lg-mini-art");
  const playBtn = miniEl.querySelector<HTMLElement>(".lg-mini-play");

  if (titleEl) titleEl.textContent = media.track.title || t("common.unknownTrack");
  if (subEl) {
    subEl.textContent =
      media.track.artists?.map((a) => a.name).join(" / ") || t("common.unknownArtist");
  }
  if (artEl) {
    const coverSrc = media.track.cover || "";
    const existingImg = artEl.querySelector("img");
    if (coverSrc) {
      if (existingImg) {
        if (existingImg.getAttribute("src") !== coverSrc) existingImg.setAttribute("src", coverSrc);
      } else {
        artEl.innerHTML = "";
        const img = document.createElement("img");
        img.src = coverSrc;
        img.alt = "";
        img.className = "w-full h-full object-cover rounded-[8px] block";
        artEl.appendChild(img);
      }
    } else if (existingImg || artEl.textContent !== "♫") {
      artEl.textContent = "♫";
    }
  }
  if (playBtn) {
    playBtn.innerHTML = status.isPlaying ? PAUSE_SVG : PLAY_SVG;
  }
};

/** 更新页签实心/空心图标与主题高亮，拖动中途仅更新透镜位置而不改变当前激活页签高亮 */
const applyTabVisuals = (idx: number, moveLens = true): void => {
  const barEl = dockView?.el;
  if (!barEl || idx < 0 || idx >= props.tabs.length) return;
  const tabEls = barEl.querySelectorAll<HTMLElement>(".lg-dock-tab");
  tabEls.forEach((el, i) => {
    const isActive = i === idx;
    el.classList.toggle("active", isActive);
    const tabPath = props.tabs[i]?.path ?? "/";
    const pair = TAB_ICONS[tabPath] ?? TAB_ICONS["/"];
    const nextSvgHtml = isActive ? pair.filled : pair.outline;
    const oldSvg = el.querySelector("svg");
    if (oldSvg) oldSvg.outerHTML = nextSvgHtml;
  });

  const activePair = TAB_ICONS[props.tabs[idx]?.path ?? "/"] ?? TAB_ICONS["/"];
  const collapsedEl = barEl.querySelector<HTMLElement>(".lg-dock-collapsed");
  if (collapsedEl) collapsedEl.innerHTML = activePair.filled;

  if (moveLens) {
    const lensEl = barEl.querySelector<HTMLElement>(".lg-dock-lens");
    const gridEl = barEl.querySelector<HTMLElement>(".lg-dock-grid");
    if (lensEl && gridEl && gridEl.clientWidth > 8) {
      const cellW = (gridEl.clientWidth - 8) / props.tabs.length;
      lensEl.style.transform = `translate3d(${(idx * cellW).toFixed(2)}px, 0, 0) scale(1, 1)`;
    }
  }
};

/** 从外部路由同步当前页签高亮与透镜位置 */
const syncActiveTab = (idx: number): void => {
  if (idx < 0 || idx >= props.tabs.length) return;
  committedIndex = idx;
  pendingDragIndex = idx;
  isDraggingDock = false;
  if (bindingState) bindingState.value = idx;
  (
    dockView as (ExtendedTabBarView & { setSelected?: (index: number) => void }) | null
  )?.setSelected?.(idx);
  applyTabVisuals(idx, true);
};

/** 捕获阶段全局监听主内容区任意子容器滚动，确保首页/资料库/歌单/搜索均能触发底栏收缩与展开 */
const onDocumentScroll = (event: Event): void => {
  if (!dockView || props.playerExpanded) return;
  const barEl = dockView.el;
  if (barEl.classList.contains("search-mode")) return;

  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  if (props.scrollTarget && !props.scrollTarget.contains(target) && target !== props.scrollTarget) {
    return;
  }
  if (target.closest(".lg-dock-host, .lg-menu-portal, [role='dialog']")) return;

  activeScrollEl = target;
  const top = target.scrollTop;
  const prevTop = lastScrollTopByEl.get(target) ?? top;
  const delta = top - prevTop;
  lastScrollTopByEl.set(target, top);

  if (top <= 24) dockView.setMinimized(false);
  else if (top > 48 && delta > 6) dockView.setMinimized(true);
  else if (delta < -10) dockView.setMinimized(false);
};

/** 根据水平指针坐标换算命中的页签索引 */
const resolveTabIndexAtX = (clientX: number): number => {
  const gridEl = dockView?.el.querySelector<HTMLElement>(".lg-dock-grid");
  if (!gridEl || gridEl.clientWidth <= 8) return pendingDragIndex;
  const rect = gridEl.getBoundingClientRect();
  const cellW = (rect.width - 8) / props.tabs.length;
  return Math.max(
    0,
    Math.min(props.tabs.length - 1, Math.floor((clientX - rect.left - 4) / cellW)),
  );
};

/** 挂载官方 liquid-glass-ui GlassTabBar 并接管松手落定选页与播放控制 */
const mountTabBar = (): void => {
  cleanupDockListeners?.();
  cleanupDockListeners = null;
  if (!hostRef.value) return;
  hostRef.value.innerHTML = "";
  LiquidGlassUI.init({ theme: theme.isDark ? "dark" : "light" });

  committedIndex = Math.max(0, props.activeIndex);
  pendingDragIndex = committedIndex;
  bindingState = LiquidGlassUI.State(committedIndex);

  const router = useRouter();
  const libTabs = props.tabs.map((tab, idx) => {
    const pair = TAB_ICONS[tab.path] ?? TAB_ICONS["/"];
    // 仅为真实具备二级功能入口的页面挂载长按快捷菜单，无对应动作时留空避免空壳弹窗
    let longPressActions: Array<{ value: string; label: string; icon: string }> | undefined;
    if (tab.path === "/") {
      longPressActions = [
        {
          value: "/daily",
          label: t("nav.daily"),
          icon: `<svg width="18" height="18" style="width:18px;height:18px;flex-shrink:0;display:block" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>`,
        },
        {
          value: "/history",
          label: t("nav.history"),
          icon: `<svg width="18" height="18" style="width:18px;height:18px;flex-shrink:0;display:block" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15 14"/></svg>`,
        },
        {
          value: "/stats",
          label: t("nav.stats"),
          icon: `<svg width="18" height="18" style="width:18px;height:18px;flex-shrink:0;display:block" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg>`,
        },
      ];
    } else if (tab.path === "/library") {
      longPressActions = [
        {
          value: "/folders",
          label: t("nav.folders"),
          icon: `<svg width="18" height="18" style="width:18px;height:18px;flex-shrink:0;display:block" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>`,
        },
        {
          value: "/download",
          label: t("nav.download"),
          icon: `<svg width="18" height="18" style="width:18px;height:18px;flex-shrink:0;display:block" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`,
        },
        {
          value: "/cloud",
          label: t("nav.cloud"),
          icon: `<svg width="18" height="18" style="width:18px;height:18px;flex-shrink:0;display:block" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 10h-1.26A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z"/></svg>`,
        },
        {
          value: "/streaming",
          label: t("nav.streaming"),
          icon: `<svg width="18" height="18" style="width:18px;height:18px;flex-shrink:0;display:block" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="7" rx="1"/><rect x="2" y="14" width="20" height="7" rx="1"/><circle cx="6" cy="6.5" r="1"/><circle cx="6" cy="17.5" r="1"/></svg>`,
        },
      ];
    } else if (tab.path === "/playlists") {
      longPressActions = [
        {
          value: "/favorites",
          label: t("nav.favorites"),
          icon: `<svg width="18" height="18" style="width:18px;height:18px;flex-shrink:0;display:block" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>`,
        },
      ];
    }
    return {
      label: tab.label,
      icon: idx === committedIndex ? pair.filled : pair.outline,
      ...(longPressActions ? { longPressActions } : {}),
    };
  });

  let searchCommitTimer: ReturnType<typeof setTimeout> | undefined;
  dockView = LiquidGlassUI.GlassTabBar({
    binding: bindingState,
    tabs: libTabs,
    scrollMinimize: false,
    searchPlaceholder: t("nav.searchPlaceholder"),
    miniPlayer: {
      title: media.track?.title || "",
      subtitle: media.track?.artists?.map((a) => a.name).join(" / ") || "",
      onPlayToggle: () => {
        player.togglePlay();
      },
      onNext: () => {
        void player.nextTrack();
      },
    },
    onSelect: (idx) => {
      pendingDragIndex = idx;
      if (isDraggingDock) {
        // 拖动期间保持已提交页签的高亮与实心图标，不随手指滑动实时跳转页面
        requestAnimationFrame(() => {
          if (isDraggingDock) applyTabVisuals(committedIndex, false);
        });
        return;
      }
      const target = props.tabs[idx];
      if (target) {
        committedIndex = idx;
        applyTabVisuals(idx, true);
        emit("select", target.path);
      }
    },
    onSearch: (q) => {
      clearTimeout(searchCommitTimer);
      searchCommitTimer = setTimeout(() => {
        emit("search", q.trim());
      }, 220);
    },
    onSearchSubmit: (q) => {
      clearTimeout(searchCommitTimer);
      emit("search", q.trim());
    },
    onTabAction: (_idx, action) => {
      isDraggingDock = false;
      pendingDragIndex = committedIndex;
      if (action?.value) void router.push(action.value);
    },
  }) as ExtendedTabBarView;

  LiquidGlassUI.mount(hostRef.value, dockView);

  const barEl = dockView.el;
  const leftShell = barEl.querySelector<HTMLElement>(".lg-dock-left");
  const disposers: Array<() => void> = [];

  if (leftShell) {
    const onPointerDownCapture = (e: PointerEvent): void => {
      if (barEl.classList.contains("search-mode") || barEl.classList.contains("minimized")) return;
      if (e.pointerType === "mouse" && e.button !== 0) return;
      isDraggingDock = true;
      pendingDragIndex = resolveTabIndexAtX(e.clientX);
    };
    const onPointerUpCapture = (e: PointerEvent): void => {
      if (!isDraggingDock) return;
      isDraggingDock = false;
      // 长按菜单已弹出时由菜单项接管跳转，禁止抬指误触发原页签选中
      if (document.querySelector(".lg-dock-ctx.open")) {
        pendingDragIndex = committedIndex;
        applyTabVisuals(committedIndex, true);
        return;
      }
      const finalIdx = resolveTabIndexAtX(e.clientX);
      const target = props.tabs[finalIdx];
      committedIndex = finalIdx;
      pendingDragIndex = finalIdx;
      applyTabVisuals(finalIdx, true);
      if (target) emit("select", target.path);
    };
    const onPointerCancelCapture = (): void => {
      if (!isDraggingDock) return;
      isDraggingDock = false;
      pendingDragIndex = committedIndex;
      applyTabVisuals(committedIndex, true);
    };

    leftShell.addEventListener("pointerdown", onPointerDownCapture, { capture: true });
    leftShell.addEventListener("pointerup", onPointerUpCapture, { capture: true });
    leftShell.addEventListener("pointercancel", onPointerCancelCapture, { capture: true });
    disposers.push(() => {
      leftShell.removeEventListener("pointerdown", onPointerDownCapture, { capture: true });
      leftShell.removeEventListener("pointerup", onPointerUpCapture, { capture: true });
      leftShell.removeEventListener("pointercancel", onPointerCancelCapture, { capture: true });
    });
  }

  const miniEl = barEl.querySelector<HTMLElement>(".lg-mini-player");
  if (miniEl) {
    miniEl.addEventListener("click", (e) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest(".lg-mini-btn")) return;
      status.isPlayerExpanded = true;
    });
  }

  const searchInput = barEl.querySelector<HTMLInputElement>(".lg-dock-right input");
  if (searchInput) {
    searchInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        clearTimeout(searchCommitTimer);
        emit("search", searchInput.value.trim());
      }
    });
  }

  cleanupDockListeners = () => {
    for (const dispose of disposers) dispose();
  };

  syncActiveTab(props.activeIndex);
  syncMiniPlayerDom();
};

onMounted(() => {
  mountTabBar();
  document.addEventListener("scroll", onDocumentScroll, { capture: true, passive: true });
});

watch(
  () => props.activeIndex,
  (idx) => {
    if (!isDraggingDock) syncActiveTab(idx);
  },
);

watch(
  () => [props.showMiniPlayer, media.track?.id, media.track?.cover, status.isPlaying],
  syncMiniPlayerDom,
);

watch(
  () => theme.isDark,
  () => {
    dockView?.resetThemeCache?.();
  },
);

watch(
  () => route.fullPath,
  () => {
    dockView?.setMinimized(false);
    if (activeScrollEl) lastScrollTopByEl.set(activeScrollEl, 0);
  },
);

watch(
  () => props.tabs.map((item) => item.label).join("|"),
  () => {
    mountTabBar();
  },
);

/** 允许外部通过 ref 打开底栏内置搜索框 */
const openSearchMode = (): void => {
  dockView?.setSearchMode(true);
};

defineExpose({ openSearchMode });

onBeforeUnmount(() => {
  document.removeEventListener("scroll", onDocumentScroll, { capture: true });
  cleanupDockListeners?.();
  cleanupDockListeners = null;
  dockView?.el.remove();
  dockView = null;
});
</script>

<template>
  <div
    ref="hostRef"
    class="lg-dock-host transition-opacity duration-240"
    :class="playerExpanded ? 'pointer-events-none opacity-0' : 'pointer-events-auto'"
  />
</template>
