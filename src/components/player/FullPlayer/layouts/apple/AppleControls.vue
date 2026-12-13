<script setup lang="ts">
import { useStatusStore } from "@/stores/status";
import ExplicitTag from "@/components/list/ExplicitTag.vue";
import { useMediaStore } from "@/stores/media";
import { useFavorite } from "@/composables/useFavorite";
import { useTimeFormat } from "@/composables/useTimeFormat";
import { useProgressLyric } from "@/composables/useProgressLyric";
import * as player from "@/core/player";
import { volumeGainToPosition, volumePositionToGain } from "@/utils/volume";
import { getValidArtists } from "@shared/utils/track";
import {
  getPlayerQualityLabel,
  isDolbyAtmosQuality,
  isLosslessQuality,
  shouldShowPlayerQualityBadge,
} from "@/utils/quality";
import { usePlaylistPicker } from "@/composables/usePlaylistPicker";
import { useDownload } from "@/composables/useDownload";
import { useTrackMenu } from "@/composables/useTrackMenu";
import { useSettingsStore } from "@/stores/settings";
import { usePlayerResources } from "@/components/player/usePlayerResources";
import { canNavigateToResource, type ResourceNavigationTarget } from "@/utils/navigate";

const props = withDefaults(
  defineProps<{
    /** 竖屏布局：采用 Apple Music iPhone 三键播控与紧致间距 */
    portrait?: boolean;
    /** 仅渲染曲目头部信息与收藏/菜单按钮（用于竖屏歌词顶部栏） */
    headerOnly?: boolean;
    /** 仅渲染进度与播放控制（用于竖屏歌词底栏） */
    controlsOnly?: boolean;
    /** 在 controlsOnly 模式下仍显示无损/全景声音质徽标 */
    showQuality?: boolean;
  }>(),
  { portrait: false, headerOnly: false, controlsOnly: false, showQuality: false },
);

const { t } = useI18n();
const status = useStatusStore();
const media = useMediaStore();
const settings = useSettingsStore();
const fav = useFavorite();
const { isPlaying, isLoading, position, duration, repeatMode, shuffleMode, heartMode, fmMode } =
  storeToRefs(status);
const { timeDisplay, toggleTimeFormat } = useTimeFormat();
const { snapToNearestLyric } = useProgressLyric();

/** 加载中的歌曲使用队列当前项兜底 */
const displayTrack = computed(() => media.track ?? status.currentTrack);
const hasTrack = computed(() => Boolean(displayTrack.value));

/** 曲名与歌手跑马灯的统一启动时间戳，切歌后等字体与布局稳定再同时开始 */
const marqueeStartAt = ref(0);
const APPLE_MARQUEE_PAUSE_MS = 5500;
const MARQUEE_START_DELAY_MS = 1000;

watch(
  () => displayTrack.value?.id,
  async () => {
    marqueeStartAt.value = 0;
    await nextTick();
    await document.fonts?.ready.catch(() => {});
    marqueeStartAt.value = Date.now() + MARQUEE_START_DELAY_MS;
  },
  { immediate: true },
);

const artists = computed(() => getValidArtists(displayTrack.value?.artists));

const { artistTarget, isArtistLinkable, goToResource } = usePlayerResources(displayTrack, true);

const playbackSourceTarget = computed<ResourceNavigationTarget | null>(() => {
  const context = media.playbackContext;
  const name = context?.originName?.trim();
  if (!context || !name || context.originType === "track") return null;
  if (context.originType === "page") return { type: "page", id: context.originId, name };
  if (!context.provider) return null;
  return {
    type: context.originType,
    source: context.provider,
    serverId: displayTrack.value?.serverId,
    id: context.originId,
    name,
  };
});

const quality = computed(() => media.detail?.quality ?? displayTrack.value?.quality);
/** 当前是否为杜比全景声（以实际音源为准） */
const isDolby = computed(() => isDolbyAtmosQuality(quality.value));
/** 仅展示杜比全景声、无损与高解析度无损 */
const showQualityBadge = computed(() => shouldShowPlayerQualityBadge(quality.value));

const volumePosition = computed(() => volumeGainToPosition(status.volume));

const onSeekDragEnd = (value: number): void => {
  player.seek(snapToNearestLyric(value));
};

const {
  open: pickerOpen,
  tracks: pickerTracks,
  mode: pickerMode,
  openPicker,
} = usePlaylistPicker();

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
  <div
    class="w-full flex flex-col"
    :class="
      props.headerOnly
        ? 'gap-0 text-[15px]'
        : props.portrait
          ? props.controlsOnly
            ? 'gap-[clamp(12px,1.8vh,20px)] text-[clamp(16px,4.2vw,20px)]'
            : 'flex-1 flex flex-col justify-evenly gap-[clamp(10px,1.4vh,18px)] text-[clamp(17px,4.4vw,22px)]'
          : 'gap-[1.45vh] text-[max(2vh,14px)]'
    "
  >
    <!-- 标题与歌手 -->
    <div
      v-if="!props.controlsOnly"
      class="flex items-center leading-[1.38]"
      :class="props.headerOnly ? 'gap-3.5 min-w-0' : 'gap-3'"
    >
      <slot name="leading" />
      <div class="flex-1 min-w-0">
        <SMarquee
          fit
          :start-at="marqueeStartAt"
          :pause="APPLE_MARQUEE_PAUSE_MS"
          curve="apple"
          class="max-w-full tracking-[0.15px]"
          :class="
            props.headerOnly
              ? 'py-0.5 font-semibold leading-[1.32] text-[clamp(18px,4.8vw,24px)] text-cover/95'
              : props.portrait
                ? 'py-0.5 font-semibold leading-[1.32] text-[clamp(21px,5.4vw,28px)] text-cover/95'
                : 'apple-landscape-title pt-0.5 pb-0 leading-[1.22] text-[clamp(21px,2.75vh,26px)] text-white/95'
          "
        >
          {{ displayTrack?.title }}
          <ExplicitTag
            :explicit="
              Boolean(displayTrack?.explicit || displayTrack?.contentRating === 'explicit')
            "
            tinted
            class="ml-1 text-[0.85em]"
          />
        </SMarquee>
        <SMarquee
          fit
          :start-at="marqueeStartAt"
          :pause="APPLE_MARQUEE_PAUSE_MS"
          curve="apple"
          class="w-full min-w-0 tracking-[0.15px]"
          :class="
            props.headerOnly
              ? 'leading-[1.35] text-[clamp(15px,4vw,20px)] text-cover/60'
              : props.portrait
                ? 'leading-[1.35] text-[clamp(17px,4.4vw,23px)] text-cover/60'
                : 'mt-[2px] font-normal leading-[1.26] text-[clamp(19px,2.5vh,24px)] text-white/58'
          "
        >
          <template v-if="artists.length">
            <template v-for="(artist, index) in artists" :key="`${artist.id ?? ''}-${index}`">
              <span
                :class="
                  isArtistLinkable(artist)
                    ? 'cursor-pointer transition-colors hover:text-cover/85'
                    : ''
                "
                @click="goToResource(artistTarget(artist))"
              >
                {{ artist.name }}
              </span>
              <template v-if="index < artists.length - 1">{{ ", " }}</template>
            </template>
          </template>
          <template v-else>{{ t("playlist.unknownArtist") }}</template>
        </SMarquee>
      </div>
      <SButton
        v-if="displayTrack?.source !== 'plugin'"
        type="cover"
        variant="text"
        size="auto"
        class="p-1.5 rounded-full text-cover/90 hover:bg-white/10 transition-transform duration-150 active:scale-90"
        :disabled="!hasTrack || !fav.isSupported(displayTrack)"
        @click="fav.toggle(displayTrack)"
      >
        <SIconSwap
          :active="fav.isLiked(displayTrack)"
          :class="props.portrait ? 'size-[clamp(23px,5.8vw,30px)]' : 'size-[22px]'"
        >
          <template #on><IconSpAmStarFilled class="text-cover" /></template>
          <template #off><IconSpAmStar /></template>
        </SIconSwap>
      </SButton>
      <SDropdownMenu
        v-if="media.track"
        :items="menuItems"
        :quick-actions="menuQuickActions"
        cover
        :side="props.headerOnly ? 'bottom' : 'top'"
        align="end"
        @select="onMenuSelect"
      >
        <template #trigger>
          <SButton
            type="cover"
            variant="text"
            size="auto"
            class="p-1.5 rounded-full text-cover/90 hover:bg-white/10 transition-transform duration-150 active:scale-90"
          >
            <IconLucideEllipsis
              :class="props.portrait ? 'size-[clamp(23px,5.8vw,30px)]' : 'size-[22px]'"
            />
          </SButton>
        </template>
      </SDropdownMenu>
    </div>

    <div
      v-if="
        !props.headerOnly &&
        !props.controlsOnly &&
        displayTrack &&
        (displayTrack.contentRating === 'clean' ||
          (settings.player.showPlaybackSource && playbackSourceTarget))
      "
      class="flex flex-wrap items-center gap-1.5 text-[0.72em] text-cover/60"
    >
      <span
        v-if="displayTrack.contentRating === 'clean'"
        class="px-1.5 py-0.5 rounded border border-solid border-cover/30"
        title="Clean"
      >
        CLEAN
      </span>
      <span
        v-if="settings.player.showPlaybackSource && playbackSourceTarget"
        class="truncate max-w-full"
        :class="
          canNavigateToResource(playbackSourceTarget) ? 'cursor-pointer hover:text-cover' : ''
        "
        @click="goToResource(playbackSourceTarget)"
      >
        {{ playbackSourceTarget.name }}
      </span>
    </div>

    <!-- 进度与音质 -->
    <div v-if="!props.headerOnly">
      <SSlider
        :model-value="position"
        :glow="status.transitioning"
        :min="0"
        :max="duration"
        :step="100"
        :track-height="props.portrait ? 8 : 8"
        :hover-track-height="props.portrait ? 16 : 20"
        hide-thumb
        cover
        @drag-end="onSeekDragEnd"
      />
      <div
        class="min-h-[1.8em] grid grid-cols-[1fr_auto_1fr] items-center font-medium tabular-nums"
        :class="
          props.portrait ? 'mt-2 text-[clamp(12px,3.2vw,16px)]' : 'mt-1.5 text-[max(1.5vh,13px)]'
        "
      >
        <span class="text-cover/55 cursor-pointer select-none" @click="toggleTimeFormat">
          {{ timeDisplay[0] }}
        </span>
        <span
          v-if="
            (showQualityBadge && (!props.controlsOnly || props.showQuality)) || status.transitioning
          "
          class="inline-grid place-items-center leading-none text-cover/85 transition-colors duration-200 font-medium tracking-[0.01em]"
          :class="[
            props.portrait ? 'text-[clamp(12px,3vw,15px)]' : 'text-[max(1.35vh,12px)]',
            status.transitioning
              ? 'overflow-hidden cursor-default px-2 py-1 rounded-[5px]'
              : isDolby
                ? 'cursor-pointer py-0.5'
                : 'overflow-hidden cursor-pointer px-2 py-[3px] rounded-[5px] bg-cover/14',
          ]"
          @click="!status.transitioning && (status.audioInfoOpen = true)"
        >
          <span
            class="[grid-area:1/1] inline-flex items-center gap-[0.35em] transition-[opacity,transform] duration-200 ease-out motion-reduce:transition-none"
            :class="status.transitioning ? 'opacity-0 -translate-y-1' : 'opacity-100 translate-y-0'"
            :aria-hidden="status.transitioning"
          >
            <template v-if="showQualityBadge">
              <template v-if="isDolby">
                <IconSpDolbyAtmos
                  class="h-[1.15em] w-[7.88em] shrink-0 opacity-95"
                  aria-label="Dolby Atmos"
                />
              </template>
              <template v-else>
                <IconSpLossless
                  v-if="isLosslessQuality(quality)"
                  class="shrink-0 h-[0.92em] w-[1.66em]"
                />
                <span class="leading-none">{{ getPlayerQualityLabel(quality) }}</span>
              </template>
            </template>
          </span>
          <Transition
            enter-active-class="transition-[opacity,transform] duration-200 ease-out motion-reduce:transition-none"
            leave-active-class="transition-[opacity,transform] duration-200 ease-out motion-reduce:transition-none"
            enter-from-class="opacity-0 translate-y-1"
            leave-to-class="opacity-0 translate-y-1"
          >
            <span
              v-if="status.transitioning"
              class="apple-transition-shine [grid-area:1/1] whitespace-nowrap"
              role="status"
            >
              {{
                status.transitionMode === "automix"
                  ? t("player.automixing")
                  : t("player.transitioning")
              }}
            </span>
          </Transition>
        </span>
        <span v-else />
        <span class="text-right text-cover/55 cursor-pointer select-none" @click="toggleTimeFormat">
          {{ timeDisplay[1] }}
        </span>
      </div>
    </div>

    <!-- 竖屏播放控制（iPhone Apple Music：纯三键） -->
    <div
      v-if="!props.headerOnly && props.portrait"
      class="flex items-center justify-center gap-[clamp(36px,12vw,68px)] text-cover py-[clamp(4px,0.8vh,10px)]"
    >
      <SButton
        type="cover"
        variant="text"
        size="auto"
        class="p-2 transition-transform duration-150 active:scale-90"
        :disabled="!hasTrack || fmMode"
        @click="player.prevTrack()"
      >
        <IconSpAmRewind class="size-[clamp(44px,11.5vw,58px)]" />
      </SButton>
      <SButton
        type="cover"
        variant="text"
        size="auto"
        class="p-2 transition-transform duration-150 active:scale-90"
        :disabled="!hasTrack && !isLoading"
        @click="player.togglePlay()"
      >
        <SLoading v-if="isLoading" class="size-[clamp(44px,11.5vw,58px)]" />
        <SIconSwap v-else :active="isPlaying" class="size-[clamp(44px,11.5vw,58px)]">
          <template #on><IconSpAmPause /></template>
          <template #off><IconSpAmPlay /></template>
        </SIconSwap>
      </SButton>
      <SButton
        type="cover"
        variant="text"
        size="auto"
        class="p-2 transition-transform duration-150 active:scale-90"
        :disabled="!hasTrack"
        @click="player.nextTrack()"
      >
        <IconSpAmForward class="size-[clamp(44px,11.5vw,58px)]" />
      </SButton>
    </div>

    <!-- 横屏播放控制（iPadOS / 桌面） -->
    <div v-else-if="!props.headerOnly" class="flex items-center justify-between text-cover">
      <SButton
        type="cover"
        variant="ghost"
        circle
        size="auto"
        class="w-[18%] aspect-square transition-transform duration-150 active:scale-90"
        @click="
          fmMode
            ? player.dislikeFmTrack()
            : heartMode
              ? player.exitHeartMode()
              : player.toggleShuffleMode()
        "
      >
        <IconLucideHeartOff v-if="fmMode" class="size-[clamp(18px,2.4vh,30px)]" />
        <IconSpHeartMode v-else-if="heartMode" class="size-[clamp(18px,2.4vh,30px)]" />
        <IconSpAmShuffleActive
          v-else-if="shuffleMode === 'on'"
          class="size-[clamp(26px,4vh,48px)]"
        />
        <IconSpAmShuffle v-else class="size-[clamp(26px,4vh,48px)]" />
      </SButton>
      <SButton
        type="cover"
        variant="text"
        size="auto"
        class="w-[18%] aspect-square justify-center transition-transform duration-150 active:scale-90"
        :disabled="!hasTrack || fmMode"
        @click="player.prevTrack()"
      >
        <IconSpAmRewind class="size-[clamp(36px,5.8vh,74px)]" />
      </SButton>
      <SButton
        type="cover"
        variant="text"
        size="auto"
        class="w-[18%] aspect-square justify-center transition-transform duration-150 active:scale-90"
        :disabled="!hasTrack && !isLoading"
        @click="player.togglePlay()"
      >
        <SLoading v-if="isLoading" class="size-[clamp(28px,4.4vh,54px)]" />
        <SIconSwap v-else :active="isPlaying" class="size-[clamp(28px,4.4vh,54px)]">
          <template #on><IconSpAmPause /></template>
          <template #off><IconSpAmPlay /></template>
        </SIconSwap>
      </SButton>
      <SButton
        type="cover"
        variant="text"
        size="auto"
        class="w-[18%] aspect-square justify-center transition-transform duration-150 active:scale-90"
        :disabled="!hasTrack"
        @click="player.nextTrack()"
      >
        <IconSpAmForward class="size-[clamp(36px,5.8vh,74px)]" />
      </SButton>
      <SButton
        type="cover"
        variant="ghost"
        circle
        size="auto"
        class="w-[18%] aspect-square transition-transform duration-150 active:scale-90"
        :disabled="fmMode"
        @click="player.cycleRepeatMode()"
      >
        <IconLucideInfinity v-if="fmMode" class="size-[clamp(18px,2.4vh,30px)]" />
        <IconSpAmRepeatOne v-else-if="repeatMode === 'one'" class="size-[clamp(26px,4vh,48px)]" />
        <IconSpAmRepeatActive v-else class="size-[clamp(26px,4vh,48px)]" />
      </SButton>
    </div>

    <!-- 音量 -->
    <div
      v-if="!props.headerOnly"
      class="flex items-center text-cover/55"
      :class="props.portrait ? 'gap-3' : 'gap-2'"
    >
      <IconSpAmSpeaker
        :class="
          props.portrait
            ? 'shrink-0 w-[clamp(18px,4.6vw,24px)] h-[clamp(20px,5.2vw,26px)]'
            : 'shrink-0 w-6 h-7'
        "
      />
      <SSlider
        :model-value="volumePosition"
        :min="0"
        :max="1"
        :step="0.01"
        :track-height="props.portrait ? 8 : 8"
        :hover-track-height="props.portrait ? 16 : 20"
        hide-thumb
        cover
        class="flex-1"
        @change="player.setVolume(volumePositionToGain($event))"
      />
      <IconSpAmSpeakerMax
        :class="
          props.portrait
            ? 'shrink-0 w-[clamp(24px,6.2vw,32px)] h-[clamp(20px,5.2vw,26px)]'
            : 'shrink-0 w-8 h-7'
        "
      />
    </div>
  </div>
  <PlaylistPickerDialog v-model:open="pickerOpen" :mode="pickerMode" :tracks="pickerTracks" />
</template>

<style scoped>
/* 横屏歌名优先匹配具备真实 Medium/SemiBold 字重的中文字体，并以 580 字重规避微软雅黑 500 向下回退至 400 的问题 */
.apple-landscape-title {
  font-family: var(
    --user-font,
    -apple-system,
    BlinkMacSystemFont,
    "PingFang SC",
    "SF Pro Display",
    "Segoe UI Variable",
    "Noto Sans CJK SC",
    "Source Han Sans SC",
    "Source Han Sans CN",
    "HarmonyOS Sans SC",
    "MiSans",
    "Microsoft YaHei UI",
    "Microsoft YaHei",
    sans-serif
  );
  font-weight: 580;
  font-variation-settings: "wght" 580;
}

.apple-transition-shine {
  color: transparent;
  background: linear-gradient(
    100deg,
    rgb(var(--s-cover) / 0.6) 40%,
    rgb(var(--s-cover)) 50%,
    rgb(var(--s-cover) / 0.6) 60%
  );
  background-size: 200% 100%;
  background-clip: text;
  animation: apple-transition-shine 1.4s linear infinite;

  @media (prefers-reduced-motion: reduce) {
    animation: none;
    background: none;
    color: rgb(var(--s-cover));
  }
}

@keyframes apple-transition-shine {
  from {
    background-position: 100% center;
  }
  to {
    background-position: -100% center;
  }
}
</style>
