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
  '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><polygon points="6 4 20 12 6 20 6 4"/></svg>';
const PAUSE_SVG =
  '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><rect x="5" y="4" width="5" height="16" rx="1.2"/><rect x="14" y="4" width="5" height="16" rx="1.2"/></svg>';

type ExtendedTabBarView = ReturnType<typeof LiquidGlassUI.GlassTabBar> & {
  isMinimized?: () => boolean;
  setSelected?: (idx: number) => void;
  setMiniPlayerVisible?: (vis: boolean) => void;
  resetThemeCache?: () => void;
};

let dockView: ExtendedTabBarView | null = null;
let bindingState: ReturnType<typeof LiquidGlassUI.State<number>> | null = null;
let syncingExternalTab = false;
let cleanupDockListeners: (() => void) | null = null;

const lastScrollTopByEl = new WeakMap<HTMLElement, number>();
let activeScrollEl: HTMLElement | null = null;

/** 同步悬浮迷你播放条封面、标题与播放按钮图标 */
const syncMiniPlayerDom = (): void => {
  const barEl = dockView?.el;
  if (!barEl) return;
  const visible = props.showMiniPlayer && Boolean(media.track);
  if (dockView?.setMiniPlayerVisible) {
    dockView.setMiniPlayerVisible(visible);
  } else {
    barEl.classList.toggle("has-mini", visible);
    const miniFallback = barEl.querySelector<HTMLElement>(".lg-mini-player");
    if (miniFallback) miniFallback.style.display = visible ? "" : "none";
  }

  const miniEl = barEl.querySelector<HTMLElement>(".lg-mini-player");
  if (!miniEl || !visible || !media.track) return;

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

/**
 * 从外部路由同步当前页签高亮与透镜位置
 * @param idx - 目标页签索引
 */
const syncActiveTab = (idx: number): void => {
  if (idx < 0 || idx >= props.tabs.length) return;
  syncingExternalTab = true;
  if (bindingState) bindingState.value = idx;
  dockView?.setSelected?.(idx);
  syncingExternalTab = false;
};

/** 卸载当前挂载的 GlassTabBar 实例及其长按浮层 */
const unmountTabBar = (): void => {
  cleanupDockListeners?.();
  cleanupDockListeners = null;
  dockView?.destroy?.();
  dockView?.el.remove();
  dockView = null;
  bindingState = null;
  if (hostRef.value) hostRef.value.innerHTML = "";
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

/**
 * 根据指针横坐标命中底栏基层的页签索引
 * @param barEl - GlassTabBar 根节点
 * @param clientX - 指针视口横坐标
 * @returns 命中的页签索引，未命中返回 -1
 */
const resolveBaseTabIndexAtX = (barEl: HTMLElement, clientX: number): number => {
  const baseTabs = Array.from(
    barEl.querySelectorAll<HTMLElement>(".lg-dock-tabs-base .lg-dock-tab"),
  );
  let best = -1;
  let bestDist = Infinity;
  baseTabs.forEach((el, idx) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0) return;
    const dist = Math.abs(clientX - (r.left + r.width * 0.5));
    if (dist < bestDist) {
      bestDist = dist;
      best = idx;
    }
  });
  return best;
};

/** 挂载官方 liquid-glass-ui v3.2.0 GlassTabBar（双层透镜选页、空心/实心自动切换与液态融合搜索球） */
const mountTabBar = (): void => {
  unmountTabBar();
  if (!hostRef.value) return;
  LiquidGlassUI.init({ theme: theme.isDark ? "dark" : "light" });

  const initialIndex = Math.max(0, Math.min(props.tabs.length - 1, props.activeIndex));
  bindingState = LiquidGlassUI.State(initialIndex);

  const router = useRouter();
  const libTabs = props.tabs.map((tab) => {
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
      icon: pair.outline,
      activeIcon: pair.filled,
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
      if (syncingExternalTab) return;
      const target = props.tabs[idx];
      if (target) emit("select", target.path);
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
      if (action?.value) void router.push(action.value);
    },
  }) as ExtendedTabBarView;

  LiquidGlassUI.mount(hostRef.value, dockView);

  const barEl = dockView.el;
  const leftShell = barEl.querySelector<HTMLElement>(".lg-dock-left");
  const disposers: Array<() => void> = [];

  if (leftShell) {
    let tapStartX = 0;
    let tapStartY = 0;
    let trackingTap = false;
    const onPointerDown = (e: PointerEvent): void => {
      if (barEl.classList.contains("search-mode") || barEl.classList.contains("minimized")) return;
      if (e.pointerType === "mouse" && e.button !== 0) return;
      trackingTap = true;
      tapStartX = e.clientX;
      tapStartY = e.clientY;
    };
    const onPointerUp = (e: PointerEvent): void => {
      if (!trackingTap) return;
      trackingTap = false;
      if (document.querySelector(".lg-dock-ctx.open")) return;
      if (Math.hypot(e.clientX - tapStartX, e.clientY - tapStartY) >= 10) return;
      // 已停留在二级子路由（如 /daily）时轻点同一主标签可返回该标签根路径
      const hitIdx = resolveBaseTabIndexAtX(barEl, e.clientX);
      if (hitIdx !== props.activeIndex) return;
      const target = props.tabs[hitIdx];
      if (target && route.path !== target.path) emit("select", target.path);
    };
    const onPointerCancel = (): void => {
      trackingTap = false;
    };

    leftShell.addEventListener("pointerdown", onPointerDown);
    leftShell.addEventListener("pointerup", onPointerUp);
    leftShell.addEventListener("pointercancel", onPointerCancel);
    disposers.push(() => {
      leftShell.removeEventListener("pointerdown", onPointerDown);
      leftShell.removeEventListener("pointerup", onPointerUp);
      leftShell.removeEventListener("pointercancel", onPointerCancel);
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
    searchInput.setAttribute("enterkeyhint", "search");
    const initialQ = typeof route.query.q === "string" ? route.query.q : "";
    if (route.path === "/search" && initialQ) {
      searchInput.value = initialQ;
    }
    searchInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        clearTimeout(searchCommitTimer);
        emit("search", searchInput.value.trim());
      }
    });
  }

  cleanupDockListeners = () => {
    clearTimeout(searchCommitTimer);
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
    syncActiveTab(idx);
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
    const searchInput = dockView?.el.querySelector<HTMLInputElement>(".lg-dock-right input");
    if (searchInput && route.path === "/search") {
      const nextQ = typeof route.query.q === "string" ? route.query.q : "";
      if (document.activeElement !== searchInput && searchInput.value !== nextQ) {
        searchInput.value = nextQ;
      }
    }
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
  unmountTabBar();
});
</script>

<template>
  <div
    ref="hostRef"
    class="lg-dock-host transition-opacity duration-240"
    :class="playerExpanded ? 'pointer-events-none opacity-0' : 'pointer-events-auto'"
  />
</template>
