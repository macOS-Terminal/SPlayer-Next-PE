<script setup lang="ts">
defineOptions({ name: "SearchPage" });

import type { PlaybackContext, Track } from "@shared/types/player";
import { ALL_PLATFORMS, PLATFORM_SHORT_NAME, type Platform } from "@shared/types/platform";
import { isPlayablePluginSource } from "@shared/utils/pluginSource";
import type { CoverItem } from "@/types/artist";
import { searchSongs, searchAlbums, searchArtists, searchPlaylists } from "@/apis/search";
import { useStatusStore } from "@/stores/status";
import { usePluginsStore } from "@/stores/plugins";
import { useDataStore } from "@/stores/data";
import { useSettingsStore } from "@/stores/settings";
import { usePortraitMode } from "@/composables/usePortraitMode";
import { useLiquidGlassEl } from "@/composables/useLiquidGlassEl";
import * as player from "@/core/player";
import { navigateToAlbum, navigateToArtist, navigateToPlaylist } from "@/utils/navigate";

const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const status = useStatusStore();
const plugins = usePluginsStore();
const data = useDataStore();
const settings = useSettingsStore();
const { isPortrait } = usePortraitMode();
const isIosGlassSearch = computed(
  () => isPortrait.value && settings.appearance.uiStyle === "liquidGlass",
);

const portraitProfileOrbRef = ref<HTMLElement | null>(null);
const topResultPlayBtnRef = ref<HTMLElement | null>(null);
const standardPortraitSearchInput = ref("");
const standardPortraitInputRef = ref<HTMLInputElement | null>(null);

useLiquidGlassEl(portraitProfileOrbRef, { filterId: "lgIos27Circle", force: isIosGlassSearch });
useLiquidGlassEl(topResultPlayBtnRef, { filterId: "lgIos27Circle", force: isIosGlassSearch });

/** 触发竖屏搜索跳转并记录历史 */
const runPortraitSearch = (term: string): void => {
  const clean = term.trim();
  if (!clean) {
    standardPortraitSearchInput.value = "";
    void router.replace("/search");
    return;
  }
  data.addSearchHistory(clean);
  standardPortraitSearchInput.value = clean;
  const nextQuery: typeof route.query = { ...route.query, q: clean };
  delete nextQuery.keyword;
  void router.push({ path: "/search", query: nextQuery });
};

/** 清空原生竖屏底部搜索输入 */
const clearStandardPortraitKeyword = (): void => {
  standardPortraitSearchInput.value = "";
  const nextQuery = { ...route.query };
  delete nextQuery.q;
  delete nextQuery.keyword;
  void router.replace({ path: "/search", query: nextQuery });
};

/** 最佳结果曲目（歌曲 Tab 首条匹配） */
const topSongResult = computed<Track | null>(() => {
  if (activeTab.value !== "songs") return null;
  return states.songs.items[0] ?? null;
});

/** 获取曲目艺人拼接文本 */
const formatTrackArtists = (track: Track): string =>
  track.artists?.map((artist) => artist.name).join(" / ") || t("common.unknownArtist");

type TabKey = "songs" | "albums" | "artists" | "playlists";

const TAB_KEYS: readonly TabKey[] = ["songs", "albums", "artists", "playlists"];

const PAGE_SIZE = 50;
const MAX_FIRST_PAGE_CACHE = 12;

interface CachedTabPage {
  items: (Track | CoverItem)[];
  total: number;
  hasMore: boolean;
}

const firstPageCache = new Map<string, CachedTabPage>();

onBeforeUnmount(() => {
  firstPageCache.clear();
});

/** 当前生效的 tab */
const activeTab = ref<TabKey>("songs");

/** 当前生效的关键词 */
const keyword = ref("");

const isIosGlassSearchActiveKeyword = computed(() => keyword.value);

watch(
  isIosGlassSearchActiveKeyword,
  (val) => {
    standardPortraitSearchInput.value = val;
  },
  { immediate: true },
);

const tabs = computed(() => [
  { key: "songs", label: t("search.tabs.songs") },
  { key: "albums", label: t("search.tabs.albums") },
  { key: "artists", label: t("search.tabs.artists") },
  { key: "playlists", label: t("search.tabs.playlists") },
]);

const platformTabs = computed(() => [
  ...ALL_PLATFORMS.map((key) => ({ key, label: PLATFORM_SHORT_NAME[key] })),
  ...(pluginSources.value.length ? [{ key: "plugin", label: t("search.plugins") }] : []),
]);
const pluginSources = computed(() => {
  const sources = plugins.list.flatMap((info) => {
    if (!info.enabled || info.status.state !== "ready") return [];
    return Object.entries(info.status.sources)
      .filter(([, capability]) => isPlayablePluginSource(capability))
      .map(([source, capability]) => ({
        value: JSON.stringify([info.manifest.id, source]),
        label: capability.name,
        pluginId: info.manifest.id,
        source,
      }));
  });
  const labelCounts = new Map<string, number>();
  for (const source of sources) {
    labelCounts.set(source.label, (labelCounts.get(source.label) ?? 0) + 1);
  }
  return sources.map((source) => ({
    ...source,
    label:
      labelCounts.get(source.label)! > 1
        ? `${source.label} (${source.pluginId}/${source.source})`
        : source.label,
  }));
});
const pluginSelection = computed(() =>
  typeof route.query.plugin === "string" && typeof route.query.source === "string"
    ? { pluginId: route.query.plugin, source: route.query.source }
    : null,
);
const selectedSource = computed(() =>
  pluginSelection.value
    ? JSON.stringify([pluginSelection.value.pluginId, pluginSelection.value.source])
    : "",
);
const isPluginTab = computed(
  () =>
    pluginSources.value.length > 0 &&
    (route.query.platform === "plugin" || !!pluginSelection.value),
);
const selectedPlatform = computed(() => (isPluginTab.value ? "plugin" : status.searchPlatform));
const searchSource = computed(() =>
  isPluginTab.value ? selectedSource.value || "plugin" : status.searchPlatform,
);
const pluginAvailable = computed(
  () =>
    !isPluginTab.value ||
    !pluginSelection.value ||
    pluginSources.value.some((source) => source.value === selectedSource.value),
);
const sourceOptions = computed(() => {
  const options: { value: string; label: string }[] = [...pluginSources.value];
  if (pluginSelection.value && !pluginAvailable.value) {
    options.push({ value: selectedSource.value, label: pluginSelection.value.source });
  }
  return options;
});

interface TabState<T> {
  items: T[];
  total: number;
  page: number;
  hasMore: boolean;
  loaded: boolean;
  loading: boolean;
  loadingMore: boolean;
}

/**
 * 创建搜索分类的分页状态
 * @returns 空的搜索状态
 */
const createState = <T,>(): TabState<T> => ({
  items: [],
  total: 0,
  page: 0,
  hasMore: false,
  loaded: false,
  loading: false,
  loadingMore: false,
});

const states = {
  songs: shallowReactive(createState<Track>()),
  albums: shallowReactive(createState<CoverItem>()),
  artists: shallowReactive(createState<CoverItem>()),
  playlists: shallowReactive(createState<CoverItem>()),
};
let searchGeneration = 0;

const error = ref("");

/** 派发到 apis 层的统一调用 */
const fetchers = {
  songs: searchSongs,
  albums: searchAlbums,
  artists: searchArtists,
  playlists: searchPlaylists,
} as const;

/**
 * 生成首屏结果缓存键
 * @param tab - 搜索分类
 * @returns 当前来源、关键词与分类对应的缓存键
 */
const cacheKeyFor = (tab: TabKey): string => `${searchSource.value}::${keyword.value}::${tab}`;

/**
 * 读取指定搜索分类并忽略已过期的请求结果
 * @param tab - 搜索分类
 * @param append - 是否追加下一页
 */
const fetchTab = async (tab: TabKey, append: boolean): Promise<void> => {
  if (!keyword.value) return;
  const state = states[tab];
  if (isPluginTab.value && (!pluginSelection.value || tab !== "songs")) {
    state.loaded = true;
    error.value = "";
    return;
  }
  if (!pluginAvailable.value) {
    error.value = t("errors.NO_PLUGIN_AVAILABLE");
    return;
  }
  const cacheKey = !append ? cacheKeyFor(tab) : "";
  if (!append) {
    const cached = firstPageCache.get(cacheKey);
    if (cached) {
      state.items = cached.items as Track[];
      state.page = 1;
      state.total = cached.total;
      state.hasMore = cached.hasMore;
      state.loaded = true;
      state.loading = false;
      state.loadingMore = false;
      error.value = "";
      return;
    }
  }
  const generation = searchGeneration;
  if (append) {
    if (!state.loaded || state.loadingMore || !state.hasMore) return;
    state.loadingMore = true;
  } else {
    if (state.loading) return;
    state.loading = true;
  }
  error.value = "";
  try {
    const offset = append ? state.items.length : 0;
    const page = append ? state.page + 1 : 1;
    const selection = isPluginTab.value ? pluginSelection.value : null;
    const result = selection
      ? await window.api.plugins.search({
          ...selection,
          keyword: keyword.value,
          page,
          limit: PAGE_SIZE,
        })
      : await (fetchers[tab] as typeof searchSongs)(
          status.searchPlatform,
          keyword.value,
          offset,
          PAGE_SIZE,
        );
    if (generation !== searchGeneration) return;
    const items = result.items.map((item) => markRaw(item));
    state.items = append ? ([...state.items, ...items] as Track[]) : (items as Track[]);
    state.page = page;
    state.total = result.total;
    state.hasMore = result.hasMore;
    state.loaded = true;
    if (!append && cacheKey) {
      firstPageCache.set(cacheKey, {
        items: state.items,
        total: result.total,
        hasMore: result.hasMore,
      });
      if (firstPageCache.size > MAX_FIRST_PAGE_CACHE) {
        const oldest = firstPageCache.keys().next().value;
        if (oldest !== undefined) firstPageCache.delete(oldest);
      }
    }
  } catch (err) {
    if (generation !== searchGeneration) return;
    if (activeTab.value === tab) {
      error.value = err instanceof Error ? err.message : String(err);
    }
  } finally {
    if (generation === searchGeneration) {
      state.loading = false;
      state.loadingMore = false;
    }
  }
};

/**
 * 清空各分类结果并使旧搜索请求失效
 */
const resetStates = (): void => {
  searchGeneration++;
  (Object.keys(states) as TabKey[]).forEach((tab) => {
    states[tab].items = [];
    states[tab].total = 0;
    states[tab].page = 0;
    states[tab].hasMore = false;
    states[tab].loaded = false;
    states[tab].loading = false;
    states[tab].loadingMore = false;
  });
  error.value = "";
};

let lastLoadedKeyword = "";
let lastLoadedSource = "";
let lastAvailable = true;

/** 仅在当前处于搜索路由时同步路由参数，避免离开到其他页面时因 query 为空而误清空状态 */
const syncFromRoute = (): void => {
  if (route.name !== "search") return;
  const q = typeof route.query.q === "string" ? route.query.q.trim() : "";
  const tab =
    typeof route.query.tab === "string" && (TAB_KEYS as readonly string[]).includes(route.query.tab)
      ? (route.query.tab as TabKey)
      : "songs";

  if (activeTab.value !== tab) error.value = "";
  activeTab.value = tab;
  keyword.value = q;

  const keywordChanged = q !== lastLoadedKeyword;
  const sourceChanged =
    searchSource.value !== lastLoadedSource || pluginAvailable.value !== lastAvailable;

  if (keywordChanged || sourceChanged) {
    lastLoadedKeyword = q;
    lastLoadedSource = searchSource.value;
    lastAvailable = pluginAvailable.value;
    resetStates();
    if (q) fetchTab(tab, false);
  } else if (q && !states[tab].loaded) {
    fetchTab(tab, false);
  }
};

watch(
  () => [route.name, route.query.q, route.query.tab, searchSource.value, pluginAvailable.value],
  syncFromRoute,
  {
    immediate: true,
  },
);

const onTabSwitch = (key: string): void => {
  router.replace({ query: { ...route.query, tab: key } });
};

/**
 * 切换内置平台或插件搜索入口
 * @param key - 平台标识或插件入口
 */
const onPlatformSwitch = (key: string): void => {
  const source =
    key === "plugin"
      ? (pluginSources.value.find((item) => item.value === selectedSource.value) ??
        pluginSources.value[0])
      : undefined;
  if (key !== "plugin") status.searchPlatform = key as Platform;
  router.replace({
    query: {
      ...route.query,
      platform: key === "plugin" ? "plugin" : undefined,
      plugin: source?.pluginId,
      source: source?.source,
    },
  });
};

/**
 * 切换插件提供的搜索来源
 * @param key - 来源选项的唯一标识
 */
const onPluginSourceSwitch = (key: string | number | boolean): void => {
  const source = pluginSources.value.find((item) => item.value === key);
  if (!source) return;
  router.replace({
    query: {
      ...route.query,
      platform: "plugin",
      plugin: source.pluginId,
      source: source.source,
    },
  });
};

/** 失败后重试加载当前 tab */
const onRetry = (): void => {
  firstPageCache.delete(cacheKeyFor(activeTab.value));
  error.value = "";
  fetchTab(activeTab.value, false);
};

/** 滚动触底加载下一页 */
const onReachBottom = (tab: TabKey): void => {
  fetchTab(tab, true);
};

/** 当前 tab 首屏加载中 */
const isInitialLoading = computed(() => {
  const state = states[activeTab.value];
  return state.loading && !state.loaded;
});

/** 当前 tab 已加载且为空 */
const isEmptyResult = computed(() => {
  const state = states[activeTab.value];
  return state.loaded && state.items.length === 0;
});

/** 搜索页播放来源上下文 */
const playbackContext = computed<PlaybackContext>(() => ({
  provider: isPluginTab.value ? "plugin" : status.searchPlatform,
  originId: `search:${searchSource.value}:${keyword.value}`,
  originType: "page",
  originName: keyword.value ? `${t("search.title")}: ${keyword.value}` : t("search.title"),
}));
</script>

<template>
  <!-- iOS 26/27 Liquid Glass 竖屏 Apple Music 搜索体验（搜索前分类浏览 + 搜索后焦点结果） -->
  <div v-if="isIosGlassSearch" class="flex flex-col h-full">
    <!-- 顶部大标题 / 紧凑搜索栏 -->
    <div class="shrink-0 px-4 pt-2 pb-2 flex flex-col gap-3">
      <div v-if="!keyword" class="flex items-center justify-between">
        <h1 class="m-0 text-[32px] font-bold tracking-tight text-on-surface leading-tight">
          {{ t("search.title") }}
        </h1>
        <div
          ref="portraitProfileOrbRef"
          class="inline-flex items-center justify-center rounded-full p-0.5 shrink-0"
          :class="isIosGlassSearch ? 'lg-glass-btn' : ''"
        >
          <NavUser compact />
        </div>
      </div>

      <!-- 搜索后：音源切换 + 插件源选择同一行紧凑排列（竖屏仅保留底栏唯一搜索框，禁用横向 overflow 裁剪避免遮挡 SVG 滤镜） -->
      <template v-if="keyword">
        <div class="portrait-search-source flex flex-wrap items-center gap-1.5 min-w-0">
          <div class="portrait-search-tabs shrink-0 overflow-visible">
            <LiquidGlassPadTabs
              :model-value="selectedPlatform"
              :tabs="platformTabs"
              @update:model-value="onPlatformSwitch"
            />
          </div>
          <SSelect
            v-if="isPluginTab"
            :model-value="selectedSource"
            :options="sourceOptions"
            :placeholder="t('search.pluginSource')"
            round
            class="flex-1 min-w-[84px] max-w-[126px] shrink-0"
            @update:model-value="onPluginSourceSwitch"
          />
        </div>

        <div class="flex items-center gap-1.5 overflow-x-auto scrollbar-none">
          <button
            v-for="tabItem in tabs"
            :key="tabItem.key"
            type="button"
            class="shrink-0 px-3.5 py-1.5 rounded-full text-[13px] font-medium border-0 cursor-pointer transition-colors"
            :class="
              activeTab === tabItem.key
                ? 'bg-on-surface text-surface'
                : 'bg-on-surface/7 text-on-surface-variant/85 hover:bg-on-surface/12'
            "
            @click="onTabSwitch(tabItem.key)"
          >
            {{ tabItem.label }}
          </button>
        </div>
      </template>
    </div>

    <!-- 搜索前态：原生 SPlayer-Next 风格（最近搜索 + 空关键词引导） -->
    <div v-if="!keyword" class="flex-1 min-h-0 overflow-y-auto px-4 pt-2 pb-42 flex flex-col gap-6">
      <section v-if="data.searchHistory.length > 0" class="space-y-2.5">
        <div class="flex items-center justify-between">
          <h2 class="m-0 text-[18px] font-bold tracking-tight text-on-surface">
            {{ t("search.recentSearches") }}
          </h2>
          <button
            type="button"
            class="border-0 bg-transparent text-xs font-semibold text-primary cursor-pointer px-1 py-0.5"
            @click="data.clearSearchHistory()"
          >
            {{ t("search.clearHistory") }}
          </button>
        </div>
        <div class="flex flex-wrap gap-2">
          <button
            v-for="item in data.searchHistory.slice(0, 12)"
            :key="item"
            type="button"
            class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-on-surface/7 hover:bg-on-surface/12 border border-solid border-on-surface/8 text-[13px] text-on-surface cursor-pointer transition-colors"
            @click="runPortraitSearch(item)"
          >
            <IconLucideHistory class="size-3.5 text-on-surface-variant/65 shrink-0" />
            <span class="truncate max-w-[160px]">{{ item }}</span>
          </button>
        </div>
      </section>

      <div class="flex-1 flex items-center justify-center py-8">
        <div class="text-center text-on-surface-variant/60 flex flex-col items-center">
          <IconLucideSearch class="size-12 mx-auto mb-3 opacity-30" />
          <div class="text-sm">{{ t("search.emptyKeyword") }}</div>
        </div>
      </div>
    </div>

    <!-- 错误态 -->
    <div v-else-if="error" class="flex-1 flex items-center justify-center px-6 pb-28">
      <div class="text-center flex flex-col items-center">
        <div class="text-red-500/85 mb-4">
          <IconLucideTriangleAlert class="size-12 mx-auto mb-2.5 opacity-60" />
          <div class="text-sm font-medium mb-1">{{ t("search.errorTitle") }}</div>
          <div class="text-xs opacity-80 break-all max-w-xs">{{ error }}</div>
        </div>
        <SButton
          variant="secondary"
          size="small"
          :loading="states[activeTab].loading"
          @click="onRetry"
        >
          <template #icon><IconLucideRotateCw class="size-3.5" /></template>
          {{ t("common.retry") }}
        </SButton>
      </div>
    </div>

    <!-- 首次加载 -->
    <div v-else-if="isInitialLoading" class="flex-1 flex items-center justify-center pb-28">
      <SLoading class="text-4xl text-[#ff375f]" />
    </div>

    <!-- 无结果 -->
    <div v-else-if="isEmptyResult" class="flex-1 flex items-center justify-center px-6 pb-28">
      <div class="text-center text-on-surface-variant/65">
        <IconLucideSearchX class="size-12 mx-auto mb-3 opacity-35" />
        <div class="text-sm font-medium mb-1">{{ t("search.noResults") }}</div>
        <div class="text-xs opacity-75">{{ t("search.noResultsHint") }}</div>
      </div>
    </div>

    <!-- 搜索后结果列表 -->
    <div v-else class="flex-1 min-h-0 flex flex-col">
      <!-- 最佳结果焦点卡（单曲标签且有结果时展示） -->
      <div v-if="topSongResult" class="shrink-0 px-4 pb-2.5">
        <div
          class="text-xs font-semibold uppercase tracking-wider text-on-surface-variant/65 mb-1.5"
        >
          {{ t("search.topResult") }}
        </div>
        <div
          class="flex items-center gap-3 p-2.5 rounded-[18px] bg-surface-panel/75 border border-solid border-on-surface/10 shadow-sm cursor-pointer active:scale-[0.99] transition-transform"
          @click="player.playNow(topSongResult)"
        >
          <SImg
            :src="topSongResult.cover"
            :alt="topSongResult.title"
            class="size-14 rounded-[12px] shrink-0 shadow-sm"
          />
          <div class="flex-1 min-w-0">
            <div class="text-[15px] font-bold text-on-surface truncate">
              {{ topSongResult.title }}
            </div>
            <div class="text-xs text-on-surface-variant/75 truncate mt-0.5">
              {{ formatTrackArtists(topSongResult) }}
              <template v-if="topSongResult.album?.name">· {{ topSongResult.album.name }}</template>
            </div>
          </div>
          <button
            ref="topResultPlayBtnRef"
            type="button"
            class="size-9 rounded-full shrink-0 bg-[#ff375f] text-white border-0 flex items-center justify-center cursor-pointer shadow-sm"
            :aria-label="t('songList.context.play')"
            @click.stop="player.playNow(topSongResult)"
          >
            <IconLucidePlay class="size-4 fill-current translate-x-[1px]" />
          </button>
        </div>
      </div>

      <div class="flex-1 min-h-0">
        <SongList
          v-if="activeTab === 'songs'"
          :items="states.songs.items"
          :source="isPluginTab ? 'plugin' : status.searchPlatform"
          :playback-context="playbackContext"
          :show-size="false"
          :hi-res-english="true"
          :has-more="states.songs.hasMore"
          :loading-more="states.songs.loadingMore"
          @reach-bottom="onReachBottom('songs')"
        />
        <CoverList
          v-else-if="activeTab === 'albums'"
          :items="states.albums.items"
          :padding-x="16"
          :padding-top="8"
          :padding-bottom="150"
          :has-more="states.albums.hasMore"
          :loading-more="states.albums.loadingMore"
          @click="
            (item) =>
              navigateToAlbum(item.title, { source: status.searchPlatform, albumId: item.id })
          "
          @reach-bottom="onReachBottom('albums')"
        />
        <CoverList
          v-else-if="activeTab === 'artists'"
          :items="states.artists.items"
          type="artist"
          :min-size="112"
          :padding-x="16"
          :padding-top="8"
          :padding-bottom="150"
          :has-more="states.artists.hasMore"
          :loading-more="states.artists.loadingMore"
          @click="
            (item) =>
              navigateToArtist(item.title, { source: status.searchPlatform, artistId: item.id })
          "
          @reach-bottom="onReachBottom('artists')"
        />
        <CoverList
          v-else
          :items="states.playlists.items"
          :padding-x="16"
          :padding-top="8"
          :padding-bottom="150"
          :has-more="states.playlists.hasMore"
          :loading-more="states.playlists.loadingMore"
          @click="
            (item) =>
              navigateToPlaylist(item.id, { source: status.searchPlatform, name: item.title })
          "
          @reach-bottom="onReachBottom('playlists')"
        />
      </div>
    </div>
  </div>

  <!-- 原生与横屏搜索页面（完整保留 SPlayer-Next 原版结构） -->
  <div v-else class="flex flex-col h-full">
    <!-- 顶栏 -->
    <div class="shrink-0" :class="isPortrait ? 'px-3.5 pb-1.5' : 'px-5 pb-2'">
      <div
        class="flex"
        :class="
          isPortrait
            ? 'mt-1 mb-2.5 flex-col items-stretch gap-2.5'
            : 'mt-2 mb-4 flex-wrap items-end justify-between gap-3'
        "
      >
        <h1 class="min-w-0 flex items-baseline pr-2">
          <span
            class="min-w-0 overflow-x-clip overflow-y-visible whitespace-nowrap text-ellipsis font-bold text-on-surface"
            :class="isPortrait ? 'text-2xl' : 'text-3xl'"
          >
            {{ keyword || t("search.title") }}
          </span>
          <span
            v-if="keyword"
            class="ml-2 shrink-0 whitespace-nowrap font-medium text-on-surface-variant/60"
            :class="isPortrait ? 'text-sm' : 'text-lg'"
          >
            {{ t("search.titleSuffix") }}
          </span>
        </h1>
        <!-- 平台切换 -->
        <div
          class="shrink-0 flex flex-wrap items-center gap-3 min-w-0 max-w-full"
          :class="isPortrait ? 'w-full' : 'w-full sm:w-auto'"
        >
          <div
            class="relative z-1 max-w-full transition-[width] duration-200 ease-out motion-reduce:transition-none"
            :class="
              settings.appearance.uiStyle === 'liquidGlass'
                ? 'w-auto overflow-visible shrink-0'
                : isPortrait
                  ? 'w-full overflow-x-auto'
                  : pluginSources.length
                    ? 'w-full sm:w-80 overflow-x-auto'
                    : 'w-full sm:w-64 overflow-x-auto'
            "
          >
            <LiquidGlassPadTabs
              v-if="settings.appearance.uiStyle === 'liquidGlass'"
              :model-value="selectedPlatform"
              :tabs="platformTabs"
              @update:model-value="onPlatformSwitch"
            />
            <STabs
              v-else
              :model-value="selectedPlatform"
              :tabs="platformTabs"
              type="segment"
              round
              @update:model-value="onPlatformSwitch"
            />
          </div>
          <Transition name="plugin-source">
            <div v-if="isPluginTab" class="w-full sm:w-44 shrink-0 relative z-2">
              <div class="w-full sm:w-44">
                <SSelect
                  :model-value="selectedSource"
                  :options="sourceOptions"
                  :placeholder="t('search.pluginSource')"
                  round
                  @update:model-value="onPluginSourceSwitch"
                />
              </div>
            </div>
          </Transition>
        </div>
      </div>
      <STabs :model-value="activeTab" :tabs="tabs" @update:model-value="onTabSwitch" />
    </div>
    <!-- 空关键词 -->
    <div v-if="!keyword" class="flex-1 flex items-center justify-center px-6">
      <div class="text-center text-on-surface-variant/60 flex flex-col items-center">
        <IconLucideSearch class="size-14 mx-auto mb-4 opacity-30" />
        <div class="text-sm">{{ t("search.emptyKeyword") }}</div>
        <SButton
          v-if="isPortrait"
          variant="secondary"
          size="small"
          class="mt-4 lg-glass-btn"
          @click="standardPortraitInputRef?.focus()"
        >
          <template #icon><IconLucideSearch class="size-3.5" /></template>
          <span>{{ t("nav.search") }}</span>
        </SButton>
      </div>
    </div>
    <!-- 错误态 -->
    <div v-else-if="error" class="flex-1 flex items-center justify-center px-6">
      <div class="text-center flex flex-col items-center">
        <div class="text-red-500/85 mb-4">
          <IconLucideTriangleAlert class="size-14 mx-auto mb-3 opacity-50" />
          <div class="text-sm font-medium mb-1">{{ t("search.errorTitle") }}</div>
          <div class="text-xs opacity-80 break-all max-w-xs">{{ error }}</div>
        </div>
        <SButton
          variant="secondary"
          size="small"
          :loading="states[activeTab].loading"
          @click="onRetry"
        >
          <template #icon>
            <IconLucideRotateCw class="size-3.5" />
          </template>
          {{ t("common.retry") }}
        </SButton>
      </div>
    </div>
    <!-- 首次加载 -->
    <div v-else-if="isInitialLoading" class="flex-1 flex items-center justify-center">
      <div class="text-center text-on-surface-variant/60">
        <SLoading class="text-4xl text-primary/70 mb-4 mx-auto block" />
        <div class="text-sm">{{ t("common.loading") }}</div>
      </div>
    </div>
    <!-- 无结果 -->
    <div v-else-if="isEmptyResult" class="flex-1 flex items-center justify-center">
      <div class="text-center text-on-surface-variant/60">
        <IconLucideSearchX class="size-14 mx-auto mb-4 opacity-30" />
        <div class="text-sm mb-1">{{ t("search.noResults") }}</div>
        <div class="text-xs opacity-70">{{ t("search.noResultsHint") }}</div>
      </div>
    </div>
    <!-- 各 tab 内容 -->
    <div v-else class="flex-1 min-h-0">
      <SongList
        v-if="activeTab === 'songs'"
        :items="states.songs.items"
        :source="isPluginTab ? 'plugin' : status.searchPlatform"
        :playback-context="playbackContext"
        :show-size="false"
        :hi-res-english="true"
        :has-more="states.songs.hasMore"
        :loading-more="states.songs.loadingMore"
        @reach-bottom="onReachBottom('songs')"
      />
      <CoverList
        v-else-if="activeTab === 'albums'"
        :items="states.albums.items"
        :padding-x="20"
        :padding-top="8"
        :padding-bottom="20"
        :has-more="states.albums.hasMore"
        :loading-more="states.albums.loadingMore"
        @click="
          (item) => navigateToAlbum(item.title, { source: status.searchPlatform, albumId: item.id })
        "
        @reach-bottom="onReachBottom('albums')"
      />
      <CoverList
        v-else-if="activeTab === 'artists'"
        :items="states.artists.items"
        type="artist"
        :min-size="120"
        :padding-x="20"
        :padding-top="8"
        :padding-bottom="20"
        :has-more="states.artists.hasMore"
        :loading-more="states.artists.loadingMore"
        @click="
          (item) =>
            navigateToArtist(item.title, { source: status.searchPlatform, artistId: item.id })
        "
        @reach-bottom="onReachBottom('artists')"
      />
      <CoverList
        v-else
        :items="states.playlists.items"
        :padding-x="20"
        :padding-top="8"
        :padding-bottom="20"
        :has-more="states.playlists.hasMore"
        :loading-more="states.playlists.loadingMore"
        @click="
          (item) => navigateToPlaylist(item.id, { source: status.searchPlatform, name: item.title })
        "
        @reach-bottom="onReachBottom('playlists')"
      />
    </div>

    <!-- 原生竖屏唯一底部搜索框（紧贴底部导航栏上方，Android 弹起软键盘时随 --app-ime-height 同步提起） -->
    <form
      v-if="isPortrait"
      class="portrait-bottom-search fixed inset-x-3 z-46 flex items-center gap-2.5 h-11 px-3.5 rounded-full bg-surface-panel/95 backdrop-blur-xl border border-solid border-on-surface/14 shadow-lg"
      @submit.prevent="runPortraitSearch(standardPortraitSearchInput)"
    >
      <IconLucideSearch class="size-4.5 shrink-0 text-on-surface-variant/75" />
      <input
        ref="standardPortraitInputRef"
        v-model="standardPortraitSearchInput"
        type="search"
        enterkeyhint="search"
        :placeholder="t('nav.searchPlaceholder')"
        class="flex-1 min-w-0 bg-transparent border-0 outline-none text-[15px] text-on-surface placeholder:text-on-surface-variant/55"
      />
      <button
        v-if="standardPortraitSearchInput"
        type="button"
        class="size-5.5 rounded-full bg-on-surface/15 text-on-surface border-0 flex items-center justify-center cursor-pointer"
        :aria-label="t('playlist.clear')"
        @click="clearStandardPortraitKeyword"
      >
        <IconLucideX class="size-3.5" />
      </button>
    </form>
  </div>
</template>

<style scoped>
.plugin-source-enter-active,
.plugin-source-leave-active {
  overflow: hidden;
  transition:
    width 200ms cubic-bezier(0.2, 0, 0, 1),
    margin-left 200ms cubic-bezier(0.2, 0, 0, 1),
    opacity 150ms ease-out,
    transform 200ms cubic-bezier(0.2, 0, 0, 1);
}

.plugin-source-enter-from,
.plugin-source-leave-to {
  width: 0;
  margin-left: 0;
  opacity: 0;
  transform: translateX(4px);
}

@media (prefers-reduced-motion: reduce) {
  .plugin-source-enter-active,
  .plugin-source-leave-active {
    transition: none;
  }
}

.portrait-search-tabs :deep(.lg-flseg-track) {
  height: 38px;
  padding: 3px;
  border-radius: 19px;
}

.portrait-search-tabs :deep(.lg-flseg-base),
.portrait-search-tabs :deep(.lg-flseg-lens-labels) {
  height: 32px;
}

.portrait-search-tabs :deep(.lg-flseg-thumb) {
  height: 32px;
  border-radius: 16px;
}

.portrait-search-tabs :deep(.lg-flseg-seg) {
  height: 32px;
  min-width: 46px;
  padding: 0 11px;
  font-size: 13px;
  font-weight: 500;
}

/* 原生竖屏唯一底部搜索框：常规位于底栏上方，Android 弹起输入法时紧贴软键盘上缘提起 */
.portrait-bottom-search {
  bottom: max(calc(4.35rem + var(--app-safe-bottom, 0px)), calc(10px + var(--app-ime-height, 0px)));
  transition: bottom 220ms cubic-bezier(0.22, 1, 0.36, 1);
}
</style>
