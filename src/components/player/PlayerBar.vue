<script setup lang="ts">
import { useStatusStore } from "@/stores/status";
import { useSettingsStore } from "@/stores/settings";
import { useMediaStore } from "@/stores/media";
import { useFavorite } from "@/composables/useFavorite";
import { usePlaylistPicker } from "@/composables/usePlaylistPicker";
import { useTrackMenu } from "@/composables/useTrackMenu";
import { useDownload } from "@/composables/useDownload";
import { useProgressLyric } from "@/composables/useProgressLyric";
import { useResponsiveLayout } from "@/composables/useResponsiveLayout";
import { usePortraitMode } from "@/composables/usePortraitMode";
import { setPlayerExpanded } from "@/services/playerTransition";
import * as player from "@/core/player";

const status = useStatusStore();
const settings = useSettingsStore();
const media = useMediaStore();
const fav = useFavorite();
const { position, duration } = storeToRefs(status);
const { formatTooltip, snapToNearestLyric } = useProgressLyric();

/** 全屏播放器覆盖期间暂停响应高频进度，防止隐藏底栏在后台持续重绘 */
let cachedBarPosition = position.value;
const barPosition = computed(() => {
  if (status.isPlayerExpanded) return cachedBarPosition;
  cachedBarPosition = position.value;
  return cachedBarPosition;
});

const { isCompact } = useResponsiveLayout();
const { isPortrait } = usePortraitMode();
/** 竖屏迷你胶囊进度百分比 */
const portraitProgressPercent = computed(() => {
  if (!duration.value || duration.value <= 0) return "0%";
  return `${Math.min(100, Math.max(0, (barPosition.value / duration.value) * 100))}%`;
});
/** 浮动模式或窄窗口统一使用紧凑布局 */
const useCompactLayout = computed(
  () => settings.appearance.layoutMode === "floating" || isCompact.value,
);
/** 是否显示进度条提示 */
const showTooltip = computed(() => settings.player.showProgressTooltip);

const onSeekDragEnd = (value: number): void => {
  const snappedValue = snapToNearestLyric(value);
  player.seek(snappedValue);
};

/** 添加到歌单 */
const {
  open: pickerOpen,
  tracks: pickerTracks,
  mode: pickerMode,
  openPicker,
} = usePlaylistPicker();

/** 歌曲菜单 */
const { enqueue: enqueueDownload } = useDownload();
const {
  items: menuItems,
  quickActions: menuQuickActions,
  handleSelect: onMenuSelect,
} = useTrackMenu(toRef(media, "track"), {
  hidePlayActions: true,
  onAddToPlaylist: (track) => openPicker([track]),
  onDownload: (track, quality) => void enqueueDownload(track, { quality }),
});
</script>

<template>
  <!-- 竖屏模式：Apple Music 风格悬浮迷你播放器胶囊 -->
  <div
    v-if="isPortrait && media.track"
    class="relative flex items-center gap-3 px-3 overflow-hidden cursor-pointer select-none active:scale-[0.99] transition-transform duration-150"
    :class="settings.appearance.uiStyle === 'liquidGlass' ? 'h-[54px] px-2.5' : 'h-14'"
    @click="setPlayerExpanded(true)"
  >
    <div class="size-10 overflow-hidden shrink-0 shadow-sm bg-on-surface/8 rounded-[10px]">
      <SImg :src="media.track.cover" :alt="media.track.title" class="size-full object-cover" />
    </div>
    <div class="flex-1 min-w-0">
      <div class="text-sm font-semibold text-on-surface truncate leading-tight">
        {{ media.track.title }}
      </div>
      <div class="text-xs text-on-surface-variant/70 truncate mt-0.5 leading-tight">
        {{ media.track.artists?.map((a) => a.name).join(" / ") || "" }}
      </div>
    </div>
    <div class="flex items-center gap-1 shrink-0" @click.stop>
      <SButton variant="text" circle :size="38" :icon-size="22" @click="player.togglePlay()">
        <template #icon>
          <IconMaterialSymbolsPauseRounded v-if="status.isPlaying" />
          <IconMaterialSymbolsPlayArrowRounded v-else />
        </template>
      </SButton>
      <SButton variant="text" circle :size="38" :icon-size="22" @click="player.nextTrack()">
        <template #icon><IconMaterialSymbolsSkipNextRounded /></template>
      </SButton>
    </div>
    <div
      class="pointer-events-none absolute bottom-0 h-[2px] rounded-full bg-on-surface/10 overflow-hidden"
      :class="settings.appearance.uiStyle === 'liquidGlass' ? 'inset-x-6' : 'inset-x-3'"
    >
      <div
        class="h-full transition-[width] duration-200"
        :class="settings.appearance.uiStyle === 'liquidGlass' ? 'bg-on-surface/75' : 'bg-primary'"
        :style="{ width: portraitProgressPercent }"
      />
    </div>
  </div>
  <!-- 浮动模式与窄窗口紧凑布局 -->
  <div v-else-if="useCompactLayout" class="relative flex items-center h-full px-4 gap-4 min-w-0">
    <PlayerControls compact />
    <div class="flex flex-col flex-1 min-w-0 gap-1 pt-2 pb-1">
      <div class="flex items-center gap-2 min-w-0">
        <TrackInfo compact class="flex-1">
          <template #title-trailing>
            <div class="flex items-center shrink-0">
              <SButton
                v-if="media.track?.source !== 'plugin'"
                class="-my-1"
                type="primary"
                variant="text"
                circle
                :size="24"
                :icon-size="16"
                :disabled="!fav.isSupported(media.track)"
                @click="fav.toggle(media.track)"
              >
                <template #icon>
                  <SIconSwap :active="fav.isLiked(media.track)">
                    <template #on><IconMaterialSymbolsFavoriteRounded /></template>
                    <template #off><IconMaterialSymbolsFavoriteOutlineRounded /></template>
                  </SIconSwap>
                </template>
              </SButton>
              <SDropdownMenu
                v-if="media.track"
                :items="menuItems"
                :quick-actions="menuQuickActions"
                side="top"
                align="start"
                @select="onMenuSelect"
              >
                <template #trigger>
                  <SButton
                    class="-my-1"
                    type="primary"
                    variant="text"
                    circle
                    :size="24"
                    :icon-size="16"
                  >
                    <template #icon><IconLucideMoreHorizontal /></template>
                  </SButton>
                </template>
              </SDropdownMenu>
            </div>
          </template>
        </TrackInfo>
        <div class="contents lt-md:hidden">
          <PlayerTimeInfo compact />
        </div>
      </div>
      <SSlider
        :model-value="barPosition"
        :glow="status.transitioning"
        :min="0"
        :max="duration"
        :step="100"
        :track-height="settings.appearance.uiStyle === 'liquidGlass' ? 4 : 3"
        :hover-track-height="settings.appearance.uiStyle === 'liquidGlass' ? 7 : undefined"
        :thumb-size="10"
        :hide-thumb="settings.appearance.uiStyle === 'liquidGlass'"
        :always-show-thumb="false"
        :show-popover="showTooltip"
        @drag-end="onSeekDragEnd"
      >
        <template #popover="{ value }">{{ formatTooltip(value) }}</template>
      </SSlider>
    </div>
    <div class="shrink-0">
      <Toolbar />
    </div>
  </div>
  <!-- 默认模式 -->
  <div v-else class="relative h-full">
    <div class="absolute left-0 right-0 top-0 -translate-y-1/2 z-10">
      <SSlider
        :model-value="barPosition"
        :glow="status.transitioning"
        :min="0"
        :max="duration"
        :step="100"
        :track-height="settings.appearance.uiStyle === 'liquidGlass' ? 4 : 3"
        :hover-track-height="settings.appearance.uiStyle === 'liquidGlass' ? 7 : undefined"
        :thumb-size="12"
        :hide-thumb="settings.appearance.uiStyle === 'liquidGlass'"
        :always-show-thumb="false"
        :show-popover="showTooltip"
        @drag-end="onSeekDragEnd"
      >
        <template #popover="{ value }">{{ formatTooltip(value) }}</template>
      </SSlider>
    </div>
    <div class="grid grid-cols-[1fr_auto_1fr] items-center h-full px-3 gap-3">
      <TrackInfo>
        <template #title-trailing>
          <div class="flex items-center shrink-0">
            <SButton
              v-if="media.track?.source !== 'plugin'"
              class="-my-1"
              type="primary"
              variant="text"
              circle
              :size="28"
              :icon-size="18"
              :disabled="!fav.isSupported(media.track)"
              @click="fav.toggle(media.track)"
            >
              <template #icon>
                <SIconSwap :active="fav.isLiked(media.track)">
                  <template #on><IconMaterialSymbolsFavoriteRounded /></template>
                  <template #off><IconMaterialSymbolsFavoriteOutlineRounded /></template>
                </SIconSwap>
              </template>
            </SButton>
            <SDropdownMenu
              v-if="media.track"
              :items="menuItems"
              :quick-actions="menuQuickActions"
              side="top"
              align="start"
              @select="onMenuSelect"
            >
              <template #trigger>
                <SButton
                  class="-my-1"
                  type="primary"
                  variant="text"
                  circle
                  :size="28"
                  :icon-size="18"
                >
                  <template #icon><IconLucideMoreHorizontal /></template>
                </SButton>
              </template>
            </SDropdownMenu>
          </div>
        </template>
      </TrackInfo>
      <PlayerControls class="mx-15" />
      <div class="flex items-center justify-end gap-2 min-w-0">
        <PlayerTimeInfo />
        <Toolbar />
      </div>
    </div>
  </div>
  <PlaylistPickerDialog v-model:open="pickerOpen" :mode="pickerMode" :tracks="pickerTracks" />
</template>
