<script setup lang="ts">
import { usePortraitMode } from "@/composables/usePortraitMode";
import { settingsSchema } from "@/settings/schema";
import { useSettingsDialog } from "@/settings/useSettingsDialog";
import { useSettingsStore } from "@/stores/settings";
import LiquidGlassSubpage from "@/components/settings/custom/LiquidGlassSubpage.vue";
import { openExternal } from "@/utils/url";
import { REPO_URL, REPO_NAME, APP_VERSION, IS_APPX } from "@/utils/config";

const { initialCategory, initialHighlight, initialParentKeys, rememberCategory } =
  useSettingsDialog();

const settingsStore = useSettingsStore();
// 同步后端配置
settingsStore.syncSystem();
const { t } = useI18n();
const { isPortrait } = usePortraitMode();
const { width: windowWidth } = useWindowSize();
/** 竖屏或窄屏模式：设置项控件改为响应式排版；侧栏仅在竖屏模式下提供折叠抽屉 */
const isCompact = computed(() => isPortrait.value || windowWidth.value < 680);
const isLiquidGlass = computed(() => settingsStore.appearance.uiStyle === "liquidGlass");
provide("settings-compact", isCompact);

const activeId = ref(initialCategory.value);
const activeSubpage = ref<string | null>(null);
provide("settings-subpage", activeSubpage);
const highlightKey = ref(initialHighlight.value);
const scrollRef = ref<HTMLElement>();
const isSearchActive = ref(false);
const portraitDrawerOpen = ref(false);
const portraitLevel = ref<"root" | "detail">(initialHighlight.value ? "detail" : "root");

watch(isPortrait, (portrait) => {
  if (portrait && !highlightKey.value) {
    portraitLevel.value = "root";
  }
});

watch(isLiquidGlass, (enabled) => {
  if (!enabled) activeSubpage.value = null;
});

const activeCategory = computed(() => settingsSchema.find((c) => c.id === activeId.value));

/** 计算每个 section 的全局起始索引 */
const sectionStartIndices = computed(() => {
  const indices: number[] = [];
  let idx = 0;
  for (const sec of activeCategory.value?.sections ?? []) {
    indices.push(idx);
    idx += 1 + sec.items.length;
  }
  return indices;
});

const onCategorySelect = (id: string) => {
  activeId.value = id;
  activeSubpage.value = null;
  highlightKey.value = undefined;
  rememberCategory(id);
  portraitDrawerOpen.value = false;
  if (isPortrait.value && isLiquidGlass.value) {
    portraitLevel.value = "detail";
  }
  nextTick(() => scrollRef.value?.scrollTo({ top: 0 }));
};

const onSearchSelectAndClose = (categoryId: string, itemKey: string, parentKeys: string[] = []) => {
  portraitDrawerOpen.value = false;
  onSearchSelect(categoryId, itemKey, parentKeys);
};

/**
 * 定位设置项，子项收起时定位最近的父项
 * @param categoryId - 设置分类
 * @param itemKey - 设置项键名
 * @param parentKeys - 从外到内的父项键名
 */
const onSearchSelect = (categoryId: string, itemKey: string, parentKeys: string[] = []) => {
  highlightKey.value = itemKey;
  if (activeId.value !== categoryId) {
    activeId.value = categoryId;
  }
  if (isPortrait.value && isLiquidGlass.value) {
    portraitLevel.value = "detail";
  }
  nextTick(() => {
    setTimeout(() => {
      const el = [itemKey, ...parentKeys.toReversed()]
        .map((key) => document.getElementById(`setting-${key}`))
        .find((element) => element !== null);
      if (el) highlightKey.value = el.id.slice("setting-".length);
      el?.scrollIntoView({ block: "center", behavior: "smooth" });
      setTimeout(() => {
        highlightKey.value = undefined;
      }, 2500);
    }, 100);
  });
};

onMounted(() => {
  if (initialHighlight.value) {
    onSearchSelect(initialCategory.value, initialHighlight.value, initialParentKeys.value);
  }
});
</script>

<template>
  <!-- 竖屏 Liquid Glass 模式：保留二级设置导航，整体沿用 SPlayer-Next 原生设置风格 -->
  <div
    v-if="isLiquidGlass && isPortrait"
    class="relative flex flex-col h-full overflow-hidden bg-surface"
  >
    <Transition
      mode="out-in"
      enter-active-class="transition-[opacity,transform] duration-240 ease-[cubic-bezier(0.32,0.72,0,1)]"
      leave-active-class="transition-[opacity,transform] duration-180 ease-in"
      enter-from-class="opacity-0 translate-x-4"
      leave-to-class="opacity-0 -translate-x-3"
    >
      <!-- 第一级：SPlayer-Next 分类设置列表 -->
      <div
        v-if="portraitLevel === 'root'"
        key="root"
        class="flex-1 min-h-0 overflow-y-auto px-4 pt-5 pb-8 [contain:layout_style_paint]"
      >
        <div class="flex items-start justify-between gap-2 mb-4 px-1">
          <div class="min-w-0">
            <h2 class="text-2xl font-bold text-on-surface leading-tight">
              {{ t("settings.title") }}
            </h2>
            <p class="text-sm text-on-surface-variant/80 mt-0.5">{{ t("settings.subtitle") }}</p>
          </div>
          <STag size="tiny" class="shrink-0 mt-1">v{{ APP_VERSION }}</STag>
        </div>

        <SettingsSearch
          class="mb-4"
          @select="onSearchSelectAndClose"
          @active-change="isSearchActive = $event"
        />

        <div v-show="!isSearchActive" class="flex flex-col gap-2">
          <button
            v-for="cat in settingsSchema"
            :key="cat.id"
            type="button"
            class="appearance-none rounded-xl bg-surface-panel border border-solid border-outline-variant/15 flex items-center gap-3 px-3.5 py-3 text-left text-on-surface cursor-pointer transition-colors hover:bg-on-surface/5 active:bg-on-surface/8"
            @click="onCategorySelect(cat.id)"
          >
            <span
              class="size-8 rounded-lg shrink-0 flex items-center justify-center bg-primary/10 text-primary"
            >
              <component :is="cat.icon" class="size-4.5" />
            </span>
            <span class="flex-1 min-w-0 text-[15px] font-medium truncate">
              {{ t(`settings.group.${cat.id}`) }}
            </span>
            <IconLucideChevronRight class="size-4 text-on-surface-variant/45 shrink-0" />
          </button>
        </div>
      </div>

      <!-- 第二级：分类设置详情页 -->
      <div v-else key="detail" class="flex-1 min-h-0 flex flex-col overflow-hidden">
        <div
          class="shrink-0 px-3.5 py-2.5 flex items-center justify-between gap-2 border-b border-b-solid border-b-outline-variant/15 bg-surface-panel/90 z-20"
        >
          <button
            type="button"
            class="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-on-surface/6 hover:bg-on-surface/10 text-sm font-medium text-on-surface cursor-pointer border-0 transition-colors"
            @click="portraitLevel = 'root'"
          >
            <IconLucideChevronLeft class="size-4" />
            <span>{{ t("common.back") }}</span>
          </button>
          <h3 class="m-0 text-base font-semibold text-on-surface truncate max-w-[50vw]">
            {{ t(`settings.group.${activeId}`) }}
          </h3>
          <div class="w-12" />
        </div>

        <div
          ref="scrollRef"
          class="flex-1 min-h-0 overflow-y-auto py-3.5 px-3.5 [contain:layout_style_paint]"
        >
          <LiquidGlassSubpage
            v-if="activeId === 'appearance' && activeSubpage === 'liquidGlass'"
            @back="activeSubpage = null"
          />
          <div v-else-if="activeCategory" :key="activeCategory.id">
            <component
              :is="activeCategory.component"
              v-if="activeCategory.component"
              :highlight-key="highlightKey"
            />
            <template v-else>
              <SettingsSection
                v-for="(sec, si) in activeCategory.sections"
                :key="sec.id"
                :section="sec"
                :highlight-key="highlightKey"
                :start-index="sectionStartIndices[si] ?? 0"
              />
            </template>
          </div>
        </div>
      </div>
    </Transition>
  </div>

  <!-- 原生 SPlayer-Next 设置界面（所有横屏模式及非 Liquid Glass 竖屏） -->
  <div v-else class="relative flex h-full overflow-hidden">
    <!-- 竖屏模式抽屉遮罩（仅竖屏生效） -->
    <Transition name="fade">
      <div
        v-if="isPortrait && portraitDrawerOpen"
        class="fixed inset-0 z-20 bg-black/45"
        @click="portraitDrawerOpen = false"
      />
    </Transition>

    <!-- 左侧菜单栏：桌面/横屏始终常驻；竖屏改为可折叠侧滑抽屉 -->
    <div
      class="flex flex-col bg-surface-panel transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]"
      :class="
        isPortrait
          ? [
              'fixed inset-y-0 left-0 z-30 w-68 p-5 shadow-2xl border-r border-solid border-outline-variant/15 lg-glass-surface',
              portraitDrawerOpen ? 'translate-x-0' : '-translate-x-full pointer-events-none',
            ]
          : 'shrink-0 w-64 lg:w-70 p-5 border-r border-solid border-outline-variant/12'
      "
    >
      <div class="flex items-start justify-between gap-2 mb-1 px-1">
        <div class="min-w-0">
          <h2 class="text-2xl font-bold">{{ t("settings.title") }}</h2>
          <p class="text-sm text-on-surface-variant/80 mt-0.5 mb-4">{{ t("settings.subtitle") }}</p>
        </div>
        <button
          v-if="isPortrait"
          type="button"
          class="size-8 rounded-lg flex items-center justify-center text-on-surface-variant/80 hover:text-on-surface hover:bg-on-surface/8 border-0 bg-transparent cursor-pointer shrink-0"
          :aria-label="t('nav.collapseSidebar')"
          @click="portraitDrawerOpen = false"
        >
          <IconSpSidebarCollapse class="size-4.5" />
        </button>
      </div>

      <!-- 搜索 -->
      <SettingsSearch
        class="mb-4"
        @select="onSearchSelectAndClose"
        @active-change="isSearchActive = $event"
      />

      <!-- 菜单 -->
      <Transition name="fade">
        <div
          v-show="!isSearchActive"
          class="flex-1 min-h-0 overflow-y-auto [scrollbar-gutter:stable] -mr-5 pr-5"
        >
          <SettingsMenu
            :categories="settingsSchema"
            :active-id="activeId"
            :collapsed="false"
            @select="onCategorySelect"
          />
        </div>
      </Transition>

      <!-- 底部 -->
      <div class="shrink-0 mt-auto pt-4 px-1 flex items-center gap-1">
        <SButton variant="text" size="tiny" @click="openExternal(REPO_URL)">
          <template #icon><IconLucideGithub /></template>
          {{ REPO_NAME }}
        </SButton>
        <STag size="tiny">v{{ APP_VERSION }}</STag>
        <STag v-if="IS_APPX" size="tiny">{{ t("settings.storeVersion") }}</STag>
      </div>
    </div>

    <!-- 右侧 -->
    <div
      ref="scrollRef"
      class="flex-1 min-w-0 overflow-y-auto [scrollbar-gutter:stable] bg-surface [contain:layout_style_paint]"
      :class="isPortrait || isCompact ? 'py-3.5 px-3.5' : 'py-6 px-8'"
    >
      <div v-if="isPortrait" class="mb-4 space-y-2.5">
        <div class="flex items-center gap-2.5 pr-10 min-w-0">
          <button
            type="button"
            class="size-8.5 rounded-xl flex items-center justify-center bg-on-surface/6 hover:bg-on-surface/10 active:scale-95 text-on-surface border-0 cursor-pointer shrink-0 transition-transform"
            :aria-label="t('nav.expandSidebar')"
            @click="portraitDrawerOpen = !portraitDrawerOpen"
          >
            <IconSpSidebarCollapse class="size-4.5 -scale-x-100" />
          </button>
          <h2 class="text-lg font-bold text-on-surface truncate">
            {{ t(`settings.group.${activeId}`) }}
          </h2>
          <STag size="tiny" class="shrink-0">v{{ APP_VERSION }}</STag>
        </div>
        <SettingsSearch @select="onSearchSelectAndClose" @active-change="isSearchActive = $event" />
      </div>
      <LiquidGlassSubpage
        v-if="activeId === 'appearance' && activeSubpage === 'liquidGlass'"
        @back="activeSubpage = null"
      />
      <div v-else-if="activeCategory" :key="activeCategory.id" class="animate-fade-in">
        <component
          :is="activeCategory.component"
          v-if="activeCategory.component"
          :highlight-key="highlightKey"
        />
        <template v-else>
          <SettingsSection
            v-for="(sec, si) in activeCategory.sections"
            :key="sec.id"
            :section="sec"
            :highlight-key="highlightKey"
            :start-index="sectionStartIndices[si] ?? 0"
          />
        </template>
      </div>
    </div>
  </div>
</template>
