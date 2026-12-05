<script setup lang="ts">
import { useDataStore } from "@/stores/data";
import { useStatusStore } from "@/stores/status";
import { setPlayerExpanded } from "@/services/playerTransition";
import { parseMusicLink } from "@/utils/link";
import { dialog } from "@/composables/useDialog";
import { useSearchCommands, type SearchCommandSection } from "@/composables/useSearchCommands";
import { useSearchResults } from "@/composables/useSearchResults";
import type NavSearchInput from "./NavSearchInput.vue";
import IconLucideZap from "~icons/lucide/zap";
import IconLucideCommand from "~icons/lucide/command";
import IconLucideSearch from "~icons/lucide/search";

const BASE_WIDTH = 240;
const FOCUSED_MIN_WIDTH = 300;
const MAX_EXPANDED_WIDTH = 560;
const CHROME_PADDING = 92;
const COMPACT_THRESHOLD = 160;

const props = withDefaults(
  defineProps<{
    /** 顶栏分配给搜索输入框的最大可用宽度（px） */
    maxWidth?: number;
    /** 紧凑模式下隐藏内置放大镜按钮（交由外部搜索独立按钮触发） */
    hideCompactTrigger?: boolean;
    /** 强制启用紧凑浮层搜索模式（竖屏 iOS 顶栏） */
    forceCompact?: boolean;
  }>(),
  { maxWidth: 420, hideCompactTrigger: false, forceCompact: false },
);

const { t } = useI18n();
const router = useRouter();
const route = useRoute();
const data = useDataStore();
const status = useStatusStore();

const rootRef = ref<HTMLElement | null>(null);
const inputRef = ref<InstanceType<typeof NavSearchInput> | null>(null);
const measureRef = ref<HTMLElement | null>(null);
const measuredTextWidth = ref(0);

/** 下拉面板开关挂在 status store，便于快捷键打开 */
const panelOpen = computed({
  get: () => status.searchOpen,
  set: (value: boolean) => (status.searchOpen = value),
});

/** 标记本次打开是否由输入框直接点击触发，避免覆盖用户的光标位置 */
let openedByInputFocus = false;

/**
 * 收起搜索下拉面板并使输入框失焦（保留搜索内容便于继续修改）
 */
const close = (): void => {
  panelOpen.value = false;
  inputRef.value?.blur();
};

/**
 * 执行斜杠命令后收起下拉并清空临时命令词
 */
const closeCommand = (): void => {
  searchQuery.value = "";
  close();
};

const searchQuery = ref("");
const recognitionOpen = ref(false);

const trimmedQuery = computed(() => searchQuery.value.trim());
/** 仅下拉打开时激活联想与本地搜索请求，避免保留的搜索词在后台重复触发查询 */
const activeSuggestQuery = computed(() => (panelOpen.value ? trimmedQuery.value : ""));

/** 测量隐藏镜像文本宽度，用于自动加宽搜索框 */
const updateMeasuredWidth = (): void => {
  measuredTextWidth.value = measureRef.value?.getBoundingClientRect().width ?? 0;
};

watch(searchQuery, () => {
  void nextTick(updateMeasuredWidth);
});
onMounted(updateMeasuredWidth);
useResizeObserver(measureRef, updateMeasuredWidth);

const isCompact = computed(
  () => props.forceCompact || (props.maxWidth > 0 && props.maxWidth < COMPACT_THRESHOLD),
);

/** 随搜索内容长度自适应计算输入框宽度 */
const inputStyle = computed(() => {
  if (isCompact.value) return undefined;
  const availableMax = Math.min(
    MAX_EXPANDED_WIDTH,
    Math.max(120, props.maxWidth || MAX_EXPANDED_WIDTH),
  );
  const base = Math.min(BASE_WIDTH, availableMax);
  const minTarget = panelOpen.value ? Math.min(FOCUSED_MIN_WIDTH, availableMax) : base;
  const needed = Math.ceil(measuredTextWidth.value) + CHROME_PADDING;
  return { width: `${Math.min(availableMax, Math.max(minTarget, needed))}px` };
});

const { left: rootLeft } = useElementBounding(rootRef);
const { width: windowWidth } = useWindowSize();

/** 下拉面板宽度随视口右边界自适应限制 */
const dropdownStyle = computed(() => {
  if (isCompact.value) return undefined;
  const maxAvailable = Math.floor(windowWidth.value - rootLeft.value - 16);
  const clamped = Number.isFinite(maxAvailable)
    ? Math.max(280, Math.min(MAX_EXPANDED_WIDTH, maxAvailable))
    : MAX_EXPANDED_WIDTH;
  return { width: `${clamped}px` };
});

/** 以「/」开头进入命令模式 */
const isCommand = computed(() => trimmedQuery.value.startsWith("/"));
const commandKeyword = computed(() => trimmedQuery.value.slice(1).trim().toLowerCase());
const { sections: commandSections } = useSearchCommands(commandKeyword, isCommand, closeCommand);
const { resultSections, playedSections, loadPlayedTracks, openResource } = useSearchResults(
  activeSuggestQuery,
  close,
);

/** 音乐链接检测 */
const parsedLink = computed(() => parseMusicLink(trimmedQuery.value));

/**
 * 提交关键词并保留当前搜索来源（搜索后保留框内文字便于继续编辑）
 * @param raw - 输入的搜索关键词
 */
const submit = (raw: string): void => {
  const word = raw.trim();
  if (!word) return;
  searchQuery.value = word;
  data.addSearchHistory(word);
  router.push({
    name: "search",
    query: {
      q: word,
      ...(route.name === "search"
        ? {
            platform: route.query.platform,
            plugin: route.query.plugin,
            source: route.query.source,
          }
        : {}),
    },
  });
  close();
};

const onSubmit = (): void => submit(trimmedQuery.value);

/** 二次确认后清空搜索历史 */
const onClearHistory = async (): Promise<void> => {
  const ok = await dialog.confirm({
    title: t("nav.searchSection.history"),
    content: t("nav.searchHistoryClearConfirm"),
    type: "warning",
  });
  if (ok) data.clearSearchHistory();
};

/** 快捷跳转：识别到的音乐链接与搜索当前关键词 */
const quickSection = computed<SearchCommandSection>(() => {
  const link = parsedLink.value;
  return {
    kind: "quick",
    icon: IconLucideZap,
    label: t("nav.searchSection.quick"),
    items: [
      ...(link
        ? [
            {
              id: "parsed-link",
              label: t(`nav.link.${link.type}`, { id: link.id }),
              arrow: true,
              action: () => openResource(link.type, link.id, link.source),
            },
          ]
        : []),
      {
        id: "quick",
        label: t("nav.searchGoto", { keyword: trimmedQuery.value }),
        arrow: true,
        action: onSubmit,
      },
    ],
  };
});

/** 列表分组：命令模式为命令，有输入为快捷跳转与搜索结果，否则为播放记录 */
const listSections = computed<SearchCommandSection[]>(() => {
  if (isCommand.value) return commandSections.value;
  if (trimmedQuery.value) return [quickSection.value, ...resultSections.value];
  return playedSections.value;
});

/** 占位：命令模式无结果，或默认视图没有播放记录时展示 */
const placeholder = computed(() => {
  if (isCommand.value) {
    if (commandSections.value.length > 0) return null;
    return {
      icon: IconLucideCommand,
      text: commandKeyword.value ? t("common.noData") : t("nav.searchCommandTip"),
    };
  }
  if (trimmedQuery.value || playedSections.value.length > 0) return null;
  return { icon: IconLucideSearch, text: t("nav.searchCommandHint") };
});

/** 底部按键提示 */
const footerHints = computed(() => [
  { keys: "↑↓", label: t("nav.searchFooter.select") },
  { keys: "↵", label: t("nav.searchFooter.run") },
  ...(isCommand.value ? [] : [{ keys: "/", label: t("nav.searchFooter.command") }]),
  { keys: "Esc", label: isCommand.value ? t("common.back") : t("common.close") },
]);

const bodyRef = ref<HTMLElement | null>(null);
const bodyHeight = ref<number | null>(null);

useResizeObserver(bodyRef, (entries) => {
  if (bodyHeight.value === null) return;
  const next = entries[0]?.borderBoxSize?.[0]?.blockSize;
  if (next != null) bodyHeight.value = next;
});

const bodyStyle = computed(() =>
  bodyHeight.value !== null ? { height: `${bodyHeight.value}px` } : undefined,
);

const activeIndex = ref(-1);

/** 键盘上下导航：默认视图的搜索历史在前，其后为列表分组 */
const keyboardItems = computed(() => [
  ...(trimmedQuery.value
    ? []
    : data.searchHistory.map((word) => ({ id: `history-${word}`, action: () => submit(word) }))),
  ...listSections.value.flatMap((sec) => sec.items),
]);

watch(keyboardItems, () => {
  activeIndex.value = -1;
});

const isActive = (id: string) =>
  activeIndex.value >= 0 && keyboardItems.value[activeIndex.value]?.id === id;

const scrollToActive = async () => {
  await nextTick();
  const id = keyboardItems.value[activeIndex.value]?.id;
  if (!id) return;
  bodyRef.value
    ?.querySelector(`[data-search-id="${CSS.escape(id)}"]`)
    ?.scrollIntoView({ block: "nearest", behavior: "smooth" });
};

/**
 * 判断事件或焦点目标是否位于经 Teleport 挂载的菜单/弹窗内，避免误关搜索下拉
 * @param target - 待检查的节点
 * @returns 是否属于外部覆盖层
 */
const isExternalOverlayTarget = (target: EventTarget | Element | null): boolean =>
  target instanceof Element &&
  Boolean(target.closest('[role="menu"], [role="dialog"], [role="alertdialog"]'));

/** 输入框获得焦点时展开搜索下拉 */
const onInputFocus = (): void => {
  openedByInputFocus = true;
  panelOpen.value = true;
};

/** 输入框失焦后，仅当焦点真正离开搜索区与覆盖层时才收起下拉 */
const onInputBlur = (): void => {
  queueMicrotask(() => {
    const active = document.activeElement;
    if (active && rootRef.value?.contains(active)) return;
    if (isExternalOverlayTarget(active)) return;
    panelOpen.value = false;
  });
};

/** 窄窗口下点击紧凑搜索图标打开内联输入 */
const openFromCompact = (): void => {
  panelOpen.value = true;
};

onClickOutside(rootRef, (event) => {
  if (!panelOpen.value) return;
  if (isExternalOverlayTarget(event.target)) return;
  panelOpen.value = false;
});

const onKeydown = (e: KeyboardEvent) => {
  const count = keyboardItems.value.length;
  if (e.key === "Escape") {
    if (e.isComposing) return;
    if (isCommand.value) {
      // 退出命令模式后保持下拉展开并重新聚焦输入框
      e.preventDefault();
      searchQuery.value = "";
      (e.target as HTMLElement).focus();
    } else {
      e.preventDefault();
      close();
    }
  } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    if (count === 0) return;
    const step = e.key === "ArrowDown" ? 1 : -1;
    activeIndex.value = (activeIndex.value + step + count) % count;
    scrollToActive();
  } else if (e.key === "Enter") {
    if (e.isComposing) return;
    e.preventDefault();
    if (activeIndex.value >= 0 && activeIndex.value < count) {
      keyboardItems.value[activeIndex.value]?.action();
    } else if (isCommand.value) {
      // 命令模式未选中时执行第一项，无结果则不响应
      keyboardItems.value[0]?.action();
    } else {
      onSubmit();
    }
  }
};

watch(trimmedQuery, (kw, prev) => {
  if (!kw || prev) return;
  // 从默认视图进入输入时收起高度，内容高度不变时 ResizeObserver 不触发，下一帧主动测量一次
  bodyHeight.value = 0;
  requestAnimationFrame(() => {
    if (bodyHeight.value === 0 && bodyRef.value) {
      bodyHeight.value = bodyRef.value.offsetHeight;
    }
  });
});

watch(
  () => (route.name === "search" ? String(route.query.q ?? "") : null),
  (q) => {
    if (q !== null) searchQuery.value = q;
  },
  { immediate: true },
);

watch(panelOpen, async (open) => {
  if (open) {
    if (status.isPlayerExpanded) setPlayerExpanded(false);
    void loadPlayedTracks();
    const fromFocus = openedByInputFocus;
    openedByInputFocus = false;
    if (!fromFocus) {
      await nextTick();
      inputRef.value?.focus(true);
    }
  } else {
    openedByInputFocus = false;
    // 关闭复位：保留 searchQuery 便于继续修改，仅复位下拉高度和键盘高亮
    bodyHeight.value = null;
    activeIndex.value = -1;
  }
});
</script>

<template>
  <!-- 文本宽度的隐藏镜像元素，与输入框共享继承字体 -->
  <span
    ref="measureRef"
    aria-hidden="true"
    class="pointer-events-none fixed -top-[9999px] -left-[9999px] invisible whitespace-pre text-base"
  >
    {{ searchQuery }}
  </span>

  <!-- 顶栏内联搜索框、听歌识曲与浮动建议下拉 -->
  <div
    ref="rootRef"
    :class="
      isCompact && panelOpen
        ? 'absolute inset-x-0 top-1/2 -translate-y-1/2 z-50 flex items-center gap-1.5 bg-app rounded-full'
        : 'relative flex items-center gap-2 shrink-0'
    "
  >
    <SButton
      v-if="isCompact && !panelOpen && !hideCompactTrigger"
      class="app-no-drag shrink-0 lg-nav-glass-btn"
      :variant="trimmedQuery ? 'secondary' : 'tertiary'"
      :type="trimmedQuery ? 'primary' : 'default'"
      circle
      :size="40"
      :icon-size="18"
      :aria-label="t('nav.searchPlaceholder')"
      :title="trimmedQuery || t('nav.searchPlaceholder')"
      @click="openFromCompact"
    >
      <template #icon><IconLucideSearch /></template>
    </SButton>

    <div
      v-else-if="!(isCompact && !panelOpen)"
      class="app-no-drag transition-[width] duration-250 ease-out"
      :class="isCompact ? 'flex-1 min-w-0' : 'shrink-0'"
      :style="inputStyle"
    >
      <NavSearchInput
        ref="inputRef"
        v-model="searchQuery"
        :placeholder="panelOpen ? t('nav.searchCommandHint') : t('nav.searchPlaceholder')"
        round
        @focus="onInputFocus"
        @blur="onInputBlur"
        @keydown="onKeydown"
        @search="submit"
      />
    </div>

    <SButton
      v-if="isCompact && panelOpen"
      class="app-no-drag shrink-0 lg-nav-glass-btn"
      variant="tertiary"
      circle
      :size="34"
      :icon-size="16"
      :aria-label="t('common.close')"
      @mousedown.prevent
      @click="close"
    >
      <template #icon><IconLucideX /></template>
    </SButton>

    <SButton
      v-show="!(isCompact && panelOpen)"
      class="app-no-drag shrink-0 lg-nav-glass-btn"
      variant="tertiary"
      circle
      :size="40"
      :icon-size="20"
      @click="recognitionOpen = true"
    >
      <template #icon><IconLucideAudioWaveform /></template>
    </SButton>

    <!-- 浮动搜索下拉面板 -->
    <div
      v-if="panelOpen"
      class="lg-menu-content app-no-drag absolute left-0 top-[calc(100%+8px)] z-50 rounded-2xl border border-solid border-on-surface/10 bg-surface-bright text-on-surface shadow-xl overflow-hidden flex flex-col"
      :class="isCompact ? 'w-full' : ''"
      :style="dropdownStyle"
      @mousedown.prevent
    >
      <div class="overflow-hidden transition-[height] duration-300 ease-out" :style="bodyStyle">
        <div
          ref="bodyRef"
          class="max-h-[60vh] overflow-y-auto px-4 pt-3 pb-4 flex flex-col gap-4"
          @mousemove="activeIndex = -1"
        >
          <!-- 历史 -->
          <div v-if="!trimmedQuery && data.searchHistory.length > 0" class="flex flex-col gap-2">
            <div class="px-2 flex items-center justify-between">
              <div class="flex items-center gap-1.5 text-sm font-medium text-primary">
                <IconLucideHistory class="size-4" />
                <span>{{ t("nav.searchSection.history") }}</span>
              </div>
              <SButton variant="ghost" size="tiny" circle @click="onClearHistory">
                <template #icon><IconLucideTrash2 /></template>
              </SButton>
            </div>
            <div class="flex flex-wrap gap-1.5">
              <STag
                v-for="word in data.searchHistory"
                :key="word"
                type="default"
                round
                closable
                class="max-w-50 cursor-pointer hover:bg-on-surface/20 transition-colors duration-200"
                :class="{ 'bg-on-surface/20': isActive(`history-${word}`) }"
                :data-search-id="`history-${word}`"
                @click="submit(word)"
                @close="data.removeSearchHistory(word)"
              >
                <span class="truncate">{{ word }}</span>
              </STag>
            </div>
          </div>
          <!-- 快捷跳转与搜索结果 / 命令 / 播放记录 -->
          <div v-for="sec in listSections" :key="sec.kind" class="flex flex-col gap-1.5">
            <div class="px-2 flex items-center gap-1.5 text-sm font-medium text-primary">
              <component :is="sec.icon" class="size-4" />
              <span>{{ sec.label }}</span>
            </div>
            <div
              v-for="entry in sec.items"
              :key="entry.id"
              class="min-w-0 flex items-center gap-2.5 px-2 py-1.5 rounded-lg cursor-pointer hover:bg-on-surface/5 transition-colors duration-200"
              :class="{ 'bg-on-surface/5': isActive(entry.id) }"
              :data-search-id="entry.id"
              @click="entry.action"
            >
              <component
                :is="entry.icon"
                v-if="entry.icon"
                class="size-4 shrink-0 text-on-surface-variant"
              />
              <div class="flex-1 min-w-0 flex flex-col leading-tight">
                <div class="min-w-0 flex items-center gap-1.5">
                  <span class="truncate text-sm text-on-surface">{{ entry.label }}</span>
                  <STag v-if="entry.local" size="tiny" type="default" class="shrink-0">
                    {{ t("collection.scope.local") }}
                  </STag>
                </div>
                <span v-if="entry.subtitle" class="truncate text-xs text-on-surface-variant">
                  {{ entry.subtitle }}
                </span>
              </div>
              <STag v-if="entry.shortcut" size="small" type="default" class="shrink-0">
                {{ entry.shortcut }}
              </STag>
              <IconLucideArrowRight
                v-if="entry.arrow"
                class="size-4 shrink-0 text-on-surface-variant"
              />
            </div>
          </div>
          <div v-if="placeholder" class="py-10 text-center text-on-surface-variant/50">
            <component :is="placeholder.icon" class="size-10 mx-auto mb-2 opacity-30" />
            <div class="text-sm">{{ placeholder.text }}</div>
          </div>
        </div>
      </div>
      <!-- 底部按键提示 -->
      <SDivider />
      <div class="px-4 py-2.5 flex items-center gap-4 text-xs text-on-surface-variant">
        <div v-for="hint in footerHints" :key="hint.keys" class="flex items-center gap-1.5">
          <STag size="tiny" type="default">{{ hint.keys }}</STag>
          <span>{{ hint.label }}</span>
        </div>
      </div>
    </div>
  </div>

  <!-- 听歌识曲 -->
  <RecognitionDialog v-model:open="recognitionOpen" />
</template>
