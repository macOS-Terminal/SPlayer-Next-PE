<script setup lang="ts">
import type { Track } from "@shared/types/player";
import type { SVirtualListExposed } from "@/components/ui/SVirtualList.vue";
import { useQueuePanel } from "@/composables/useQueuePanel";
import { useDragSort } from "@/composables/useDragSort";
import { useHeartMode } from "@/composables/useHeartMode";
import { useSettingsStore } from "@/stores/settings";
import { usePlaylistStore } from "@/stores/playlist";
import { toast } from "@/composables/useToast";
import { dialog } from "@/composables/useDialog";
import * as player from "@/core/player";
import ExplicitTag from "@/components/list/ExplicitTag.vue";

const props = withDefaults(
  defineProps<{
    /** 竖屏紧凑模式，减少右侧留白 */
    compact?: boolean;
    /** 外层容器已统一预留右侧工具栏安全区，内部不再额外叠加固定 pr-18 */
    managedRightInset?: boolean;
  }>(),
  { compact: false, managedRightInset: false },
);

defineEmits<{ close: [] }>();

const { t } = useI18n();
const settings = useSettingsStore();
const playlistStore = usePlaylistStore();
const importingQueue = ref(false);

/** 一键将当前待播列表按相同顺序导入新本地歌单 */
const handleImportQueue = async (): Promise<void> => {
  if (queueLength.value === 0 || importingQueue.value) return;
  importingQueue.value = true;
  try {
    const res = await playlistStore.importQueue();
    if (res) {
      toast.success(t("collection.localPlaylistActions.importQueueSuccess", { count: res.added }));
    }
  } finally {
    importingQueue.value = false;
  }
};
const listRef = shallowRef<SVirtualListExposed | null>(null);
const {
  statusStore,
  queue,
  queueLength,
  formatArtists,
  playAt,
  removeAt,
  clearConfirmOpen,
  clearAll,
  scrollToCurrent,
} = useQueuePanel({ listRef });

const {
  isDragging,
  draggedIndex,
  dropIndicator,
  dragLabelData,
  dragLabelPosition,
  justDragged,
  handlePointerDown,
} = useDragSort({
  virtualListRef: listRef,
  itemCount: queueLength,
  onReorder: (from, to) => player.moveInQueue(from, to),
  paddingTop: 18,
  triggerMode: "longpress",
});

const { shuffleMode, repeatMode, heartMode, playIndex } = storeToRefs(statusStore);

/** 确认清空全屏待播列表（液态玻璃模式下呈现原生 GlassAlert） */
const openClearConfirm = async (): Promise<void> => {
  const confirmed = await dialog.confirm({
    title: t("playlist.clearConfirmTitle"),
    content: t("playlist.clearConfirmContent"),
    type: "error",
  });
  if (confirmed) clearAll();
};
const { enterHeartMode } = useHeartMode();

/** 切换无线电台 / 网易云心动模式 */
const toggleAutoplayHeart = (): void => {
  if (heartMode.value) {
    player.exitHeartMode();
  } else {
    void enterHeartMode();
  }
};

const isAutoMix = computed(() => settings.player.transitionMode === "automix");

/** 切换队列头部 AutoMix 智能混音模式 */
const toggleAutoMix = (): void => {
  settings.player.transitionMode = isAutoMix.value ? "none" : "automix";
};

const repeatLabel = computed(() =>
  repeatMode.value === "one" ? t("player.repeatMode.one") : t("player.repeatMode.list"),
);
</script>

<template>
  <div class="flex flex-col h-full text-cover">
    <!-- 顶部 iOS/iPadOS 26 风格队列栏：模式图标胶囊、继续播放与操作 -->
    <div
      class="shrink-0 flex flex-col"
      :class="
        props.compact
          ? 'px-0 pt-[clamp(6px,1.2vh,14px)] pb-[clamp(4px,0.8vh,10px)] gap-[clamp(12px,2.2vh,20px)]'
          : props.managedRightInset
            ? 'gap-3 pb-2 pl-2 pr-0'
            : 'gap-3 pb-2 pl-2 pr-18'
      "
    >
      <div v-if="!props.compact" class="flex items-center justify-between gap-3">
        <div class="min-w-0">
          <h2 class="m-0 text-xl sm:text-2xl font-bold tracking-tight leading-tight truncate">
            {{ t("playlist.playingNext") }}
          </h2>
        </div>
        <div class="shrink-0 flex items-center gap-2">
          <SButton type="cover" variant="secondary" circle :size="34" @click="$emit('close')">
            <template #icon><IconLucideX class="size-4" /></template>
          </SButton>
        </div>
      </div>

      <!-- Apple Music 随机 / 循环 / 无限自动播（心动模式） / AutoMix 四枚光学玻璃胶囊 -->
      <div
        class="grid grid-cols-4"
        :class="props.compact ? 'gap-[clamp(8px,2.8vw,14px)]' : 'gap-2'"
      >
        <button
          type="button"
          class="appearance-none flex items-center justify-center rounded-full border border-solid cursor-pointer transition-all duration-200 active:scale-94"
          :class="[
            props.compact ? 'h-[clamp(36px,4.8vh,48px)]' : 'h-9.5',
            shuffleMode === 'on'
              ? 'bg-white/88 text-[#565351] border-white/75 shadow-[0_2px_14px_rgba(255,255,255,0.22)]'
              : 'bg-white/10 border-white/18 text-white/92 hover:bg-white/18',
          ]"
          :title="t(shuffleMode === 'on' ? 'player.shuffleMode.on' : 'player.shuffleMode.off')"
          :aria-label="t(shuffleMode === 'on' ? 'player.shuffleMode.on' : 'player.shuffleMode.off')"
          :aria-pressed="shuffleMode === 'on'"
          @click="player.toggleShuffleMode()"
        >
          <IconSpAmShuffleActive v-if="shuffleMode === 'on'" class="size-4.5" />
          <IconSpAmShuffle v-else class="size-4.5" />
        </button>

        <button
          type="button"
          class="appearance-none flex items-center justify-center rounded-full border border-solid cursor-pointer transition-all duration-200 active:scale-94"
          :class="[
            props.compact ? 'h-[clamp(36px,4.8vh,48px)]' : 'h-9.5',
            repeatMode === 'one' || repeatMode === 'list'
              ? 'bg-white/88 text-[#565351] border-white/75 shadow-[0_2px_14px_rgba(255,255,255,0.22)]'
              : 'bg-white/10 border-white/18 text-white/92 hover:bg-white/18',
          ]"
          :title="repeatLabel"
          :aria-label="repeatLabel"
          :aria-pressed="repeatMode === 'one' || repeatMode === 'list'"
          @click="player.cycleRepeatMode()"
        >
          <IconSpAmRepeatOne v-if="repeatMode === 'one'" class="size-4.5" />
          <IconSpAmRepeatActive v-else class="size-4.5" />
        </button>

        <button
          type="button"
          class="appearance-none flex items-center justify-center rounded-full border border-solid cursor-pointer transition-all duration-200 active:scale-94"
          :class="[
            props.compact ? 'h-[clamp(36px,4.8vh,48px)]' : 'h-9.5',
            heartMode
              ? 'bg-white/88 text-[#565351] border-white/75 shadow-[0_2px_14px_rgba(255,255,255,0.22)]'
              : 'bg-white/10 border-white/18 text-white/92 hover:bg-white/18',
          ]"
          :title="t('home.quick.heartMode.title')"
          :aria-label="t('home.quick.heartMode.title')"
          :aria-pressed="heartMode"
          @click="toggleAutoplayHeart"
        >
          <IconSpAmAutoplay class="size-5" />
        </button>

        <button
          type="button"
          class="appearance-none flex items-center justify-center rounded-full border border-solid cursor-pointer transition-all duration-200 active:scale-94"
          :class="[
            props.compact ? 'h-[clamp(36px,4.8vh,48px)]' : 'h-9.5',
            isAutoMix
              ? 'bg-white/88 text-[#565351] border-white/75 shadow-[0_2px_14px_rgba(255,255,255,0.22)]'
              : 'bg-white/10 border-white/18 text-white/92 hover:bg-white/18',
          ]"
          :title="t('player.automix')"
          :aria-label="t('player.automix')"
          :aria-pressed="isAutoMix"
          @click="toggleAutoMix"
        >
          <IconSpAmAutomix class="size-4.5" />
        </button>
      </div>

      <!-- 继续播放标题与定位/清空控制 -->
      <div class="flex items-center justify-between pt-0.5">
        <div class="min-w-0">
          <div class="text-sm font-semibold text-cover leading-tight">
            {{ t("playlist.playingNext") }}
          </div>
          <div class="text-[11px] text-cover/55 tabular-nums mt-0.5">
            {{ t("common.totalSongs", { count: queueLength }) }}
          </div>
        </div>
        <div class="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            class="appearance-none border-0 bg-transparent px-2.5 py-1 rounded-full text-xs font-medium text-cover/75 hover:text-cover hover:bg-white/10 transition-colors cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed"
            :disabled="queueLength === 0 || importingQueue"
            @click="handleImportQueue"
          >
            {{ t("collection.localPlaylistActions.importToLocal") }}
          </button>
          <button
            type="button"
            class="appearance-none border-0 bg-transparent px-2.5 py-1 rounded-full text-xs font-medium text-cover/75 hover:text-cover hover:bg-white/10 transition-colors cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed"
            :disabled="queueLength === 0"
            @click="scrollToCurrent"
          >
            {{ t("playlist.locateCurrent") }}
          </button>
          <button
            type="button"
            class="appearance-none border-0 bg-transparent px-2.5 py-1 rounded-full text-xs font-medium text-cover/75 hover:text-cover hover:bg-white/10 transition-colors cursor-pointer disabled:opacity-35 disabled:cursor-not-allowed"
            :disabled="queueLength === 0"
            @click="openClearConfirm"
          >
            {{ t("playlist.clear") }}
          </button>
        </div>
      </div>
    </div>

    <!-- 列表 -->
    <div
      v-if="queueLength > 0"
      class="flex-1 min-h-0"
      :class="{ 'cursor-grabbing select-none': isDragging }"
      :style="{
        maskImage:
          'linear-gradient(180deg, transparent 0px, #000 20px, #000 calc(100% - 28px), transparent 100%)',
      }"
    >
      <SVirtualList
        ref="listRef"
        :items="queue"
        :item-height="64"
        :padding-top="18"
        :padding-bottom="28"
        item-fixed
        cover
        height="100%"
        :default-scroll-index="Math.max(0, playIndex)"
        :get-item-key="(item: Track) => item.id"
      >
        <template #default="{ item, index }: { item: Track; index: number }">
          <div
            class="relative py-0.5"
            :class="props.compact ? 'px-0' : props.managedRightInset ? 'pl-1 pr-0' : 'pl-1 pr-18'"
          >
            <div
              v-if="isDragging && dropIndicator.index === index"
              :class="[
                'absolute h-0.5 rounded-full z-10 pointer-events-none bg-white/90 shadow-[0_0_8px_rgba(255,255,255,0.6)]',
                props.compact
                  ? 'left-0 right-0'
                  : props.managedRightInset
                    ? 'left-2 right-1'
                    : 'left-2 right-19',
                dropIndicator.position === 'top' ? 'top-0' : 'bottom-0',
              ]"
            />
            <div
              class="group relative flex items-center gap-3 h-15 rounded-xl cursor-pointer transition-[background-color,transform,opacity] duration-150 active:scale-[0.99]"
              :class="[
                props.compact ? 'px-1' : 'px-2.5',
                index === playIndex
                  ? 'bg-cover/16 text-cover shadow-[inset_0_1px_0_rgba(255,255,255,0.16)]'
                  : 'hover:bg-cover/8 active:bg-cover/12',
                isDragging && draggedIndex === index ? 'opacity-30' : 'opacity-100',
              ]"
              @click="!justDragged && playAt(index)"
              @mousedown="handlePointerDown($event, index, item.title)"
              @touchstart.passive="handlePointerDown($event, index, item.title)"
            >
              <div class="relative size-11 rounded-[9px] overflow-hidden shrink-0 shadow-sm">
                <SImg :src="item.cover" class="size-full object-cover" />
                <div
                  v-if="index === playIndex"
                  class="absolute inset-0 flex items-center justify-center bg-black/35"
                >
                  <span class="size-2.5 rounded-full bg-white shadow-sm animate-pulse" />
                </div>
              </div>
              <div class="flex-1 min-w-0">
                <div class="flex items-center gap-1 min-w-0 text-[15px] font-medium leading-snug">
                  <span class="truncate">{{ item.title }}</span>
                  <ExplicitTag
                    :explicit="item.explicit"
                    :content-rating="item.contentRating"
                    tinted
                    class="ml-0.5"
                  />
                  <span
                    v-if="item.contentRating === 'clean'"
                    class="shrink-0 px-1 rounded text-[9px] leading-[14px] font-bold border border-solid text-cover/60 border-cover/25 select-none"
                    title="Clean"
                  >
                    Clean
                  </span>
                </div>
                <div
                  class="text-[13px] truncate leading-snug mt-0.5"
                  :class="index === playIndex ? 'text-cover/75' : 'text-cover/55'"
                >
                  {{ formatArtists(item.artists) }}
                </div>
              </div>
              <SButton
                type="cover"
                variant="ghost"
                circle
                size="tiny"
                class="opacity-0 group-hover:opacity-100 lt-sm:opacity-70 transition-opacity"
                @mousedown.stop
                @touchstart.stop
                @click.stop="removeAt(index)"
              >
                <template #icon><IconLucideX /></template>
              </SButton>
            </div>
          </div>
        </template>
      </SVirtualList>
    </div>
    <!-- 空 -->
    <div v-else class="flex-1 flex items-center justify-center text-cover/40">
      <div class="text-center">
        <IconLucideListMusic class="size-10 mx-auto mb-2 opacity-45" />
        <div class="text-sm">{{ t("playlist.empty") }}</div>
      </div>
    </div>

    <!-- 拖拽排序浮动提示标签 -->
    <Teleport to="body">
      <div
        v-if="isDragging && dragLabelData"
        class="pointer-events-none fixed z-9999 max-w-60 truncate rounded-full bg-black/75 px-3 py-1.5 text-xs font-medium text-white shadow-lg backdrop-blur-md border border-solid border-white/15"
        :style="{
          left: `${dragLabelPosition.left + 12}px`,
          top: `${dragLabelPosition.top - 16}px`,
        }"
      >
        {{ dragLabelData.name }}
      </div>
    </Teleport>
  </div>
</template>
