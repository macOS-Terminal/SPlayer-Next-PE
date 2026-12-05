<script setup lang="ts">
import { usePlaylistStore } from "@/stores/playlist";
import { useSettingsStore } from "@/stores/settings";
import { useLibraryStore } from "@/stores/library";
import { queue as queueRef } from "@/stores/queue";
import { toast } from "@/composables/useToast";
import { SIDEBAR_NAV_META, isNavFeatureOff } from "@/utils/sidebarNav";
import IconLucideSparkles from "~icons/lucide/sparkles";

const { t } = useI18n();
const router = useRouter();
const playlistStore = usePlaylistStore();
const libraryStore = useLibraryStore();
const { system: systemSettings } = useSettingsStore();

const createDialogOpen = ref(false);
const hasQueueTracks = computed(() => queueRef.value.length > 0);

/** 导入 ZIP 压缩包为新本地歌单 */
const handleImportZip = async (): Promise<void> => {
  try {
    const res = await playlistStore.importZip();
    if (res.canceled || !res.playlist) return;
    toast.success(t("collection.localPlaylistActions.importZipSuccess"));
    void router.push(`/collection/local/playlist/${res.playlist.id}`);
  } catch (err) {
    toast.error(err instanceof Error ? err.message : t("liked.toast.failed"));
  }
};

/** 一键导入当前待播列表到本地歌单 */
const handleImportQueue = async (): Promise<void> => {
  if (!hasQueueTracks.value) {
    toast.warning(t("playlist.empty"));
    return;
  }
  const res = await playlistStore.importQueue();
  if (!res) return;
  toast.success(t("collection.localPlaylistActions.importQueueSuccess", { count: res.added }));
  void router.push(`/collection/local/playlist/${res.playlist.id}`);
};

const CATEGORY_KEYS = [
  "/artists/local",
  "/albums/local",
  "/liked",
  "/download",
  "/folders",
  "/favorites",
  "/cloud",
  "/history",
  "/stats",
  "/streaming",
] as const;

const navRows = computed(() => [
  {
    key: "/daily",
    label: t("daily.title"),
    icon: IconLucideSparkles,
  },
  ...CATEGORY_KEYS.map((key) => SIDEBAR_NAV_META[key])
    .filter((entry) => entry && !isNavFeatureOff(entry, systemSettings))
    .map((entry) => ({
      key: entry.key,
      label: t(entry.labelKey),
      icon: entry.icon,
    })),
]);

onMounted(() => {
  if (!playlistStore.initialized) {
    void playlistStore.load();
  }
});

const playlists = computed(() => playlistStore.playlists.slice(0, 12));
</script>

<template>
  <div class="h-full overflow-y-auto px-4 pt-2 pb-42 flex flex-col gap-5">
    <!-- iOS 26/27 Apple Music 资料库顶部大标题 -->
    <div class="flex items-center justify-between">
      <h1 class="m-0 text-[32px] font-bold tracking-tight text-on-surface leading-tight">
        {{ t("nav.iosLibrary") }}
      </h1>
    </div>

    <!-- iOS 26/27 Apple Music 资料库分类行（替代移除的竖屏侧边栏，全部采用二级页面跳转） -->
    <div
      class="shrink-0 rounded-2xl bg-surface-panel/65 border border-solid border-on-surface/8 divide-y divide-on-surface/8 overflow-hidden"
    >
      <button
        v-for="row in navRows"
        :key="row.key"
        type="button"
        class="w-full h-11.5 px-4 flex items-center gap-3 bg-transparent hover:bg-on-surface/5 active:bg-on-surface/10 border-0 text-left cursor-pointer transition-colors"
        @click="router.push(row.key)"
      >
        <component :is="row.icon" class="size-5 text-primary shrink-0" />
        <span class="flex-1 text-[16px] font-medium text-on-surface truncate">{{ row.label }}</span>
        <IconLucideChevronRight class="size-4 text-on-surface-variant/45 shrink-0" />
      </button>

      <!-- 音乐库二级页面入口 -->
      <button
        type="button"
        class="w-full h-11.5 px-4 flex items-center gap-3 bg-transparent hover:bg-on-surface/5 active:bg-on-surface/10 border-0 text-left cursor-pointer transition-colors"
        @click="router.push({ path: '/library', query: { view: 'songs' } })"
      >
        <IconLucideMusic class="size-5 text-primary shrink-0" />
        <span class="flex-1 text-[16px] font-medium text-on-surface truncate">
          {{ t("library.title") }} ({{ libraryStore.tracks.length }})
        </span>
        <IconLucideChevronRight class="size-4 text-on-surface-variant/45 shrink-0" />
      </button>
    </div>

    <!-- 本地歌单网格 -->
    <section class="flex flex-col gap-2.5">
      <div class="flex items-center justify-between gap-2 px-0.5">
        <h2 class="m-0 text-[18px] font-bold text-on-surface tracking-tight truncate">
          {{ t("collection.localPlaylist") }}
        </h2>
        <div class="flex items-center gap-1 shrink-0">
          <SButton
            variant="secondary"
            size="small"
            round
            :disabled="!hasQueueTracks"
            :title="t('collection.localPlaylistActions.importQueue')"
            @click="handleImportQueue"
          >
            <template #icon><IconLucideListPlus class="size-3.5" /></template>
          </SButton>
          <SButton
            variant="secondary"
            size="small"
            round
            :title="t('collection.localPlaylistActions.importZip')"
            @click="handleImportZip"
          >
            <template #icon><IconLucideFolderInput class="size-3.5" /></template>
          </SButton>
          <SButton
            variant="secondary"
            size="small"
            round
            :title="t('collection.create', { type: t('collection.playlist') })"
            @click="createDialogOpen = true"
          >
            <template #icon><IconLucidePlus class="size-3.5" /></template>
          </SButton>
        </div>
      </div>
      <div v-if="playlists.length > 0" class="grid grid-cols-2 gap-3">
        <button
          v-for="pl in playlists"
          :key="pl.id"
          type="button"
          class="group text-left bg-transparent border-0 p-0 cursor-pointer flex flex-col gap-1.5"
          @click="router.push(`/collection/local/playlist/${pl.id}`)"
        >
          <div
            class="aspect-square w-full rounded-xl overflow-hidden bg-surface-panel border border-solid border-on-surface/8"
          >
            <img
              v-if="pl.cover"
              :src="pl.cover"
              :alt="pl.title"
              loading="lazy"
              decoding="async"
              class="size-full object-cover transition-transform duration-300 group-active:scale-96"
            />
            <div
              v-else
              class="size-full flex items-center justify-center text-on-surface-variant/35"
            >
              <IconLucideListMusic class="size-9" />
            </div>
          </div>
          <span class="text-[13.5px] font-medium text-on-surface truncate">{{ pl.title }}</span>
        </button>
      </div>
      <div
        v-else
        class="rounded-2xl bg-surface-panel/50 border border-solid border-on-surface/8 px-4 py-5 text-center text-sm text-on-surface-variant/60"
      >
        {{ t("common.empty") }}
      </div>
    </section>
    <PlaylistCreateDialog v-model:open="createDialogOpen" mode="local" />
  </div>
</template>
