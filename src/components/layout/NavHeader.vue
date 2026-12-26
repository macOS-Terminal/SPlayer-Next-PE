<script setup lang="ts">
import { useSettingsDialog } from "@/settings/useSettingsDialog";
import { useWindowControls } from "@/composables/useWindowControls";
import { isAndroidEnvironment } from "@/platform/android/detect";
import { usePortraitMode } from "@/composables/usePortraitMode";
import { useLiquidGlassEl } from "@/composables/useLiquidGlassEl";
import { useSettingsStore } from "@/stores/settings";
import { useStatusStore } from "@/stores/status";
import { useThemeStore } from "@/stores/theme";
import { useUpdateStore } from "@/stores/update";
import type { DropdownMenuItem } from "@/components/ui/SDropdownMenu.vue";
import IconSun from "~icons/lucide/sun";
import IconMoon from "~icons/lucide/moon";
import IconMonitor from "~icons/lucide/monitor";
import IconRefreshCw from "~icons/lucide/refresh-cw";
import IconTerminal from "~icons/lucide/terminal";
import IconSettings from "~icons/lucide/settings";
import IconScaling from "~icons/lucide/scaling";

defineEmits<{
  toggleDrawer: [];
}>();

const route = useRoute();
const router = useRouter();
const { t } = useI18n();
const { show: showSettings } = useSettingsDialog();
const status = useStatusStore();
const theme = useThemeStore();
const update = useUpdateStore();
const { isBorderless } = useWindowControls();
const isAndroid = computed(() => isAndroidEnvironment());
const { isPortrait } = usePortraitMode();
const settings = useSettingsStore();
const isLiquidGlass = computed(() => settings.appearance.uiStyle === "liquidGlass");
const navSettingsBtnRef = ref<HTMLElement | null>(null);
useLiquidGlassEl(navSettingsBtnRef, { filterId: "lgIos27Circle", force: isLiquidGlass });
const PORTRAIT_ROOT_TABS = new Set(["/", "/library", "/liked", "/playlists", "/streaming"]);
const showPortraitBack = computed(
  () => isPortrait.value && isLiquidGlass.value && !PORTRAIT_ROOT_TABS.has(route.path),
);
const hidePortraitHomeAvatar = computed(
  () => isPortrait.value && isLiquidGlass.value && route.path === "/",
);
const portraitRootTitle = computed(() => {
  if (!isPortrait.value || !isLiquidGlass.value) return "";
  if (route.path === "/") return t("nav.iosHome");
  if (route.path === "/library") return t("nav.iosLibrary");
  if (route.path === "/liked") return t("nav.iosLiked");
  if (route.path === "/playlists") return t("collection.playlist");
  if (route.path === "/streaming") return t("nav.iosStreaming");
  return "";
});

/** 界面缩放弹窗开关 */
const uiZoomOpen = ref(false);
/** 左侧导航区容器引用 */
const leftGroupRef = ref<HTMLElement | null>(null);
const { width: leftGroupWidth } = useElementSize(leftGroupRef);

/** 左侧区域扣除导航、识曲与可选更新按钮后留给搜索框的最大宽度 */
const searchMaxWidth = computed(() => {
  if (leftGroupWidth.value <= 0) return 420;
  const reserved = update.hasUpdate ? 244 : 192;
  return Math.max(0, Math.floor(leftGroupWidth.value - reserved));
});

const themeIcon = computed(() => {
  if (theme.mode === "light") return IconMoon;
  if (theme.mode === "dark") return IconMonitor;
  return IconSun;
});

const themeLabel = computed(() => {
  if (theme.mode === "light") return t("settings.themeMode.dark");
  if (theme.mode === "dark") return t("settings.themeMode.system");
  return t("settings.themeMode.light");
});

const menuItems = computed<DropdownMenuItem[]>(() => [
  {
    key: "theme",
    label: themeLabel.value,
    icon: themeIcon.value,
    disabled: theme.appearanceStyle === "image",
  },
  { key: "uiZoom", label: t("uiZoom.title"), icon: IconScaling },
  { key: "reload", label: t("nav.reload"), icon: IconRefreshCw, separator: true },
  { key: "devtools", label: t("nav.devtools"), icon: IconTerminal },
  { key: "settings", label: t("nav.globalSettings"), icon: IconSettings },
]);

const onMenuSelect = (key: string): void => {
  if (key === "theme") theme.cycleMode();
  else if (key === "reload") location.reload();
  else if (key === "devtools") window.api.system.toggleDevTools();
  else if (key === "uiZoom") uiZoomOpen.value = true;
  else if (key === "settings") showSettings();
};
</script>

<template>
  <div class="relative flex items-center justify-between flex-1 h-full min-w-0 app-drag-region">
    <!-- 左侧 -->
    <div ref="leftGroupRef" class="flex items-center gap-2 sm:gap-3 flex-1 min-w-0 h-full">
      <SButton
        v-if="isPortrait && !isLiquidGlass && !showPortraitBack"
        class="app-no-drag shrink-0 lg-nav-glass-btn"
        variant="tertiary"
        circle
        :size="36"
        :title="t('nav.expandSidebar')"
        :aria-label="t('nav.expandSidebar')"
        @click="$emit('toggleDrawer')"
      >
        <template #icon><IconSpSidebarCollapse class="size-4.5 -scale-x-100" /></template>
      </SButton>
      <SButton
        v-else-if="showPortraitBack"
        class="app-no-drag shrink-0 lg-nav-glass-btn"
        variant="tertiary"
        circle
        :size="34"
        :icon-size="18"
        @click="router.back()"
      >
        <template #icon><IconLucideChevronLeft /></template>
      </SButton>
      <span
        v-else-if="isPortrait && isLiquidGlass && portraitRootTitle && !status.searchOpen"
        class="app-no-drag pl-1 text-[17px] font-bold tracking-tight text-on-surface truncate"
      >
        {{ portraitRootTitle }}
      </span>
      <template v-if="!isPortrait">
        <SButton
          class="app-no-drag shrink-0 lg-nav-glass-btn"
          variant="tertiary"
          circle
          :size="40"
          :icon-size="20"
          @click="router.back()"
        >
          <template #icon><IconLucideChevronLeft /></template>
        </SButton>
        <SButton
          class="app-no-drag shrink-0 lg-nav-glass-btn"
          variant="tertiary"
          circle
          :size="40"
          :icon-size="20"
          @click="router.forward()"
        >
          <template #icon><IconLucideChevronRight /></template>
        </SButton>
      </template>
      <NavSearch
        :max-width="searchMaxWidth"
        :hide-compact-trigger="isPortrait && isLiquidGlass"
        :force-compact="isPortrait && isLiquidGlass"
      />
      <SButton
        v-if="update.hasUpdate && !isPortrait"
        class="app-no-drag shrink-0 lt-md:hidden lg-nav-glass-btn"
        variant="tertiary"
        circle
        :size="40"
        :icon-size="20"
        :title="t('update.dialogTitle')"
        @click="update.openDialog()"
      >
        <template #icon><IconLucideCircleArrowUp /></template>
      </SButton>
      <div v-if="!isPortrait" class="flex-1 h-full min-w-2" />
    </div>
    <!-- 右侧 -->
    <div
      v-show="!(isPortrait && isLiquidGlass && status.searchOpen)"
      class="flex items-center shrink-0"
      :class="isPortrait ? 'gap-1.5' : 'gap-2 sm:gap-3'"
    >
      <NavUser v-if="!hidePortraitHomeAvatar" :compact="isPortrait" />
      <SDropdownMenu :items="menuItems" @select="onMenuSelect">
        <template #trigger>
          <span ref="navSettingsBtnRef" class="inline-flex rounded-full">
            <SButton
              class="app-no-drag shrink-0 lg-nav-glass-btn"
              variant="tertiary"
              circle
              :size="isPortrait ? 34 : 40"
            >
              <template #icon><IconLucideSettings /></template>
            </SButton>
          </span>
        </template>
      </SDropdownMenu>
      <SDivider v-if="isBorderless && !isPortrait && !isAndroid" vertical />
      <WindowControls :compact="isPortrait" />
    </div>
    <UiZoomDialog v-model:open="uiZoomOpen" />
  </div>
</template>
