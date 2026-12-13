<script setup lang="ts">
defineOptions({ name: "Playlists" });

import type { CoverItem } from "@/types/artist";
import { usePlaylistStore } from "@/stores/playlist";
import { useUserStore } from "@/stores/user";
import { queue as queueRef } from "@/stores/queue";
import { toast } from "@/composables/useToast";
import type { DropdownMenuItem } from "@/components/ui/SDropdownMenu.vue";
import { playlistToCoverItem } from "@/utils/format/coverItem";
import { navigateToPlaylist } from "@/utils/navigate";
import IconLucideArchive from "~icons/lucide/archive";
import IconLucideTrash2 from "~icons/lucide/trash-2";

const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const playlistStore = usePlaylistStore();
const user = useUserStore();

const createDialogOpen = ref(false);
const deleteDialogOpen = ref(false);
const deleting = ref(false);
const targetLocalPlaylist = ref<{ id: string; title: string } | null>(null);
const hasQueueTracks = computed(() => queueRef.value.length > 0);

const createdOnlineItems = computed<CoverItem[]>(() =>
  user.createdPlaylists.map((pl) => ({
    ...playlistToCoverItem(pl),
    subtitle: pl.trackCount ? t("common.totalSongs", { count: pl.trackCount }) : "",
  })),
);

const subscribedOnlineItems = computed<CoverItem[]>(() =>
  user.subscribedPlaylists.map((pl) => ({
    ...playlistToCoverItem(pl),
    subtitle: pl.trackCount ? t("common.totalSongs", { count: pl.trackCount }) : "",
  })),
);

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

const localContextMenuItems = computed<DropdownMenuItem[]>(() => [
  {
    key: "exportZip",
    label: t("collection.localPlaylistActions.exportZip"),
    icon: markRaw(IconLucideArchive),
  },
  {
    key: "delete",
    label: t("collection.delete", { type: t("collection.playlist") }),
    icon: markRaw(IconLucideTrash2),
    separator: true,
    danger: true,
  },
]);

/** 导出指定本地歌单为 ZIP 压缩包 */
const handleExportLocal = async (id: string): Promise<void> => {
  try {
    const res = await playlistStore.exportZip(id);
    if (!res.canceled) {
      toast.success(t("collection.localPlaylistActions.exportZipSuccess"));
    }
  } catch (err) {
    toast.error(err instanceof Error ? err.message : t("liked.toast.failed"));
  }
};

/** 触发本地歌单删除确认弹窗 */
const openDeleteLocal = (id: string, title: string): void => {
  targetLocalPlaylist.value = { id, title };
  deleteDialogOpen.value = true;
};

/** 确认删除目标本地歌单 */
const confirmDeleteLocal = async (): Promise<void> => {
  const target = targetLocalPlaylist.value;
  if (!target || deleting.value) return;
  deleting.value = true;
  try {
    await playlistStore.remove(target.id);
    deleteDialogOpen.value = false;
    if (route.path === `/collection/local/playlist/${target.id}`) {
      void router.push("/playlists");
    }
  } catch (err) {
    toast.error(err instanceof Error ? err.message : t("liked.toast.failed"));
  } finally {
    deleting.value = false;
  }
};

/** 响应本地歌单卡片操作菜单选择 */
const onLocalMenuSelect = (id: string, title: string, key: string): void => {
  if (key === "exportZip") {
    void handleExportLocal(id);
  } else if (key === "delete") {
    openDeleteLocal(id, title);
  }
};

onMounted(() => {
  if (!playlistStore.initialized) {
    void playlistStore.load();
  }
});
</script>

<template>
  <div class="h-full overflow-y-auto px-4 pt-2 pb-42 flex flex-col gap-6">
    <!-- 本地歌单 -->
    <section class="flex flex-col gap-3">
      <div class="flex items-center justify-between gap-2">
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
      <div v-if="playlistStore.playlists.length > 0" class="grid grid-cols-2 sm:grid-cols-3 gap-3">
        <SContextMenu
          v-for="pl in playlistStore.playlists"
          :key="pl.id"
          :items="localContextMenuItems"
          @select="(key) => onLocalMenuSelect(pl.id, pl.title, key)"
        >
          <div class="group relative flex flex-col gap-1.5">
            <button
              type="button"
              class="text-left bg-transparent border-0 p-0 cursor-pointer flex flex-col gap-1.5 w-full"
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
            <div class="absolute top-1.5 right-1.5 z-2" @click.stop>
              <SDropdownMenu
                :items="localContextMenuItems"
                align="end"
                @select="(key) => onLocalMenuSelect(pl.id, pl.title, key)"
              >
                <template #trigger>
                  <SButton
                    variant="secondary"
                    size="small"
                    circle
                    class="bg-black/45 text-white border-white/15 backdrop-blur-md"
                    :aria-label="t('common.more')"
                  >
                    <template #icon><IconLucideEllipsis class="size-3.5" /></template>
                  </SButton>
                </template>
              </SDropdownMenu>
            </div>
          </div>
        </SContextMenu>
      </div>
      <div
        v-else
        class="rounded-2xl bg-surface-panel/50 border border-solid border-on-surface/8 px-4 py-5 text-center text-sm text-on-surface-variant/60"
      >
        {{ t("common.empty") }}
      </div>
    </section>

    <!-- 我创建的在线歌单 -->
    <section v-if="createdOnlineItems.length > 0" class="flex flex-col gap-3">
      <h2 class="m-0 text-[18px] font-bold text-on-surface tracking-tight truncate">
        {{ t("collection.my", { type: t("collection.playlist") }) }}
      </h2>
      <div class="grid grid-cols-2 sm:grid-cols-3 gap-3">
        <button
          v-for="pl in createdOnlineItems"
          :key="pl.id"
          type="button"
          class="group text-left bg-transparent border-0 p-0 cursor-pointer flex flex-col gap-1.5"
          @click="navigateToPlaylist(pl.id, { source: pl.source ?? 'netease', name: pl.title })"
        >
          <div
            class="aspect-square w-full rounded-xl overflow-hidden bg-surface-panel border border-solid border-on-surface/8"
          >
            <SImg :src="pl.cover" :alt="pl.title" class="size-full object-cover" />
          </div>
          <span class="text-[13.5px] font-medium text-on-surface truncate">{{ pl.title }}</span>
        </button>
      </div>
    </section>

    <!-- 收藏的歌单 -->
    <section v-if="subscribedOnlineItems.length > 0" class="flex flex-col gap-3">
      <h2 class="m-0 text-[18px] font-bold text-on-surface tracking-tight truncate">
        {{ t("collection.subscribed", { type: t("collection.playlist") }) }}
      </h2>
      <div class="grid grid-cols-2 sm:grid-cols-3 gap-3">
        <button
          v-for="pl in subscribedOnlineItems"
          :key="pl.id"
          type="button"
          class="group text-left bg-transparent border-0 p-0 cursor-pointer flex flex-col gap-1.5"
          @click="navigateToPlaylist(pl.id, { source: pl.source ?? 'netease', name: pl.title })"
        >
          <div
            class="aspect-square w-full rounded-xl overflow-hidden bg-surface-panel border border-solid border-on-surface/8"
          >
            <SImg :src="pl.cover" :alt="pl.title" class="size-full object-cover" />
          </div>
          <span class="text-[13.5px] font-medium text-on-surface truncate">{{ pl.title }}</span>
        </button>
      </div>
    </section>

    <PlaylistCreateDialog v-model:open="createDialogOpen" mode="local" />

    <SDialog
      v-model:open="deleteDialogOpen"
      :title="t('collection.delete', { type: t('collection.playlist') })"
    >
      <p class="text-sm text-on-surface-variant">
        {{
          t("collection.deleteConfirm", {
            type: t("collection.playlist"),
            title: targetLocalPlaylist?.title ?? "",
          })
        }}
      </p>
      <template #footer="{ close }">
        <SButton variant="secondary" :disabled="deleting" @click="close">
          {{ t("common.cancel") }}
        </SButton>
        <SButton type="error" :loading="deleting" @click="confirmDeleteLocal">
          {{ t("common.confirm") }}
        </SButton>
      </template>
    </SDialog>
  </div>
</template>
