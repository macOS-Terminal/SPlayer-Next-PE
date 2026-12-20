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
    /** 在 controlsOnly 模式下按竖屏封面页的舒展纵向占比排布进度条、三键与音量条 */
    spread?: boolean;
  }>(),
  { portrait: false, headerOnly: false, controlsOnly: false, showQuality: false, spread: false },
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
          ? props.controlsOnly && !props.spread
            ? 'gap-[clamp(10px,1.6vh,18px)] text-[clamp(16px,4.2vw,20px)]'
            : 'h-full flex flex-col text-[clamp(16px,4.2vw,20px)]'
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
              ? 'apple-title-weight py-0.5 font-semibold leading-[1.28] text-[clamp(17px,4.5vw,21px)] text-white'
              : props.portrait
                ? 'apple-title-weight pt-0.5 pb-0 font-semibold leading-[1.22] text-[clamp(18.5px,4.8vw,20.5px)] text-white'
                : 'apple-title-weight pt-0.5 pb-0 font-semibold leading-[1.22] text-[clamp(21px,2.75vh,26px)] text-white'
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
              ? 'mt-[2px] font-normal leading-[1.3] text-[clamp(15px,3.9vw,18px)] text-white/70'
              : props.portrait
                ? 'mt-[2px] font-normal leading-[1.24] text-[clamp(16.5px,4.3vw,18.5px)] text-white/72'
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
      <div class="shrink-0 flex items-center" :class="props.portrait ? 'gap-1.5' : 'gap-1'">
        <SButton
          v-if="displayTrack?.source !== 'plugin'"
          type="cover"
          variant="text"
          size="auto"
          class="rounded-full p-1.5 !bg-transparent !shadow-none !border-0 !text-white/95 hover:!text-white transition-[transform,opacity,background-color] duration-150 active:scale-90"
          :class="props.portrait ? 'disabled:!opacity-95' : 'hover:!bg-white/12'"
          :disabled="!hasTrack || !fav.isSupported(displayTrack)"
          @click="fav.toggle(displayTrack)"
        >
          <SIconSwap
            :active="fav.isLiked(displayTrack)"
            :class="props.portrait ? 'size-[21px]' : 'size-[22px]'"
          >
            <template #on><IconSpAmStarFilled class="text-white" /></template>
            <template #off>
              <IconSpAmStar
                class="text-white"
                :class="props.portrait ? '[&_path]:stroke-current [&_path]:[stroke-width:0.65]' : ''"
              />
            </template>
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
              class="rounded-full p-1.5 !bg-transparent !shadow-none !border-0 !text-white/95 hover:!text-white transition-[transform,opacity,background-color] duration-150 active:scale-90"
              :class="props.portrait ? '' : 'hover:!bg-white/12'"
            >
              <IconLucideEllipsis :class="props.portrait ? 'size-[21px]' : 'size-[22px]'" />
            </SButton>
          </template>
        </SDropdownMenu>
      </div>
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
    <div
      v-if="!props.headerOnly"
      :class="props.portrait && !props.controlsOnly ? 'mt-[clamp(20px,3vh,26px)]' : ''"
    >
      <SSlider
        :model-value="position"
        :glow="status.transitioning"
        :min="0"
        :max="duration"
        :step="100"
        :track-height="props.portrait ? 6.5 : 8"
        :hover-track-height="props.portrait ? 12 : 20"
        :class="props.portrait ? 'apple-portrait-slider -my-[4px]' : ''"
        hide-thumb
        cover
        @drag-end="onSeekDragEnd"
      />
      <div
        class="grid grid-cols-[1fr_auto_1fr] items-center tabular-nums"
        :class="
          props.portrait
            ? 'mt-[8px] min-h-[1.2em] text-[11.5px] font-normal'
            : 'mt-1.5 min-h-[1.8em] text-[max(1.5vh,13px)] font-medium'
        "
      >
        <span
          class="cursor-pointer select-none"
          :class="props.portrait ? 'text-white/50' : 'text-cover/55'"
          @click="toggleTimeFormat"
        >
          {{ timeDisplay[0] }}
        </span>
        <span
          v-if="
            (showQualityBadge && (!props.controlsOnly || props.showQuality)) || status.transitioning
          "
          class="inline-grid place-items-center leading-none transition-colors duration-200 tracking-[0.01em]"
          :class="[
            props.portrait
              ? 'text-[11px] font-normal text-white/54'
              : 'text-[max(1.35vh,12px)] font-medium text-cover/85',
            status.transitioning
              ? 'overflow-hidden cursor-default px-2 py-1 rounded-[5px]'
              : isDolby
                ? 'cursor-pointer py-0.5'
                : 'overflow-hidden cursor-pointer px-2 py-[3px] rounded-[5px] bg-cover/12',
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
                  :class="
                    props.portrait
                      ? 'h-[1.02em] w-[7.0em] shrink-0 opacity-90'
                      : 'h-[1.15em] w-[7.88em] shrink-0 opacity-95'
                  "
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
        <span
          class="text-right cursor-pointer select-none"
          :class="props.portrait ? 'text-white/50' : 'text-cover/55'"
          @click="toggleTimeFormat"
        >
          {{ timeDisplay[1] }}
        </span>
      </div>
    </div>

    <!-- 竖屏播放控制（iPhone Apple Music：纯三键精巧收拢至 26% / 50% / 74%，收窄并压低暂停双竖条） -->
    <div
      v-if="!props.headerOnly && props.portrait"
      class="flex items-center justify-center text-white"
      :class="props.controlsOnly && !props.spread ? 'py-0.5' : 'flex-1'"
    >
      <div class="grid grid-cols-3 items-center justify-items-center w-[72vw] max-w-[340px]">
        <SButton
          type="cover"
          variant="text"
          size="auto"
          class="p-2 transition-transform duration-150 active:scale-90"
          :disabled="!hasTrack || fmMode"
          @click="player.prevTrack()"
        >
          <IconSpAmRewind class="size-[clamp(43px,11vw,54px)]" />
        </SButton>
        <SButton
          type="cover"
          variant="text"
          size="auto"
          class="p-2 transition-transform duration-150 active:scale-90"
          :disabled="!hasTrack && !isLoading"
          @click="player.togglePlay()"
        >
          <SLoading v-if="isLoading" class="size-[clamp(32px,8.2vw,40px)]" />
          <SIconSwap v-else :active="isPlaying" class="size-[clamp(32px,8.2vw,40px)]">
            <template #on>
              <span class="inline-flex items-center justify-center">
                <svg
                  viewBox="0 0 38 38"
                  class="w-[72%] h-[78%]"
                  fill="currentColor"
                  aria-hidden="true"
                >
                  <rect x="7.8" y="5" width="8.2" height="28" rx="3.2" />
                  <rect x="22" y="5" width="8.2" height="28" rx="3.2" />
                </svg>
              </span>
            </template>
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
          <IconSpAmForward class="size-[clamp(43px,11vw,54px)]" />
        </SButton>
      </div>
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
      class="flex items-center"
      :class="
        props.portrait
          ? [
              props.controlsOnly && !props.spread ? '' : 'mb-[clamp(14px,2.2vh,22px)]',
              'gap-2.5 text-white/65',
            ]
          : 'gap-2.5 text-cover/55'
      "
    >
      <IconSpAmSpeaker
        :class="props.portrait ? 'shrink-0 h-[13.5px] w-auto' : 'shrink-0 h-[13px] w-auto'"
      />
      <SSlider
        :model-value="volumePosition"
        :min="0"
        :max="1"
        :step="0.01"
        :track-height="props.portrait ? 6.5 : 8"
        :hover-track-height="props.portrait ? 12 : 20"
        :class="props.portrait ? 'apple-portrait-slider flex-1' : 'flex-1'"
        hide-thumb
        cover
        @change="player.setVolume(volumePositionToGain($event))"
      />
      <IconSpAmSpeakerMax
        :class="props.portrait ? 'shrink-0 h-[14px] w-auto' : 'shrink-0 h-[14px] w-auto'"
      />
    </div>
  </div>
  <PlaylistPickerDialog v-model:open="pickerOpen" :mode="pickerMode" :tracks="pickerTracks" />
</template>

<style>
/* 为歌名显式绑定真实 Medium/Semibold 中文字体（Windows 无 500/600 时直接命中微软雅黑 Bold，杜绝 DirectWrite 回退 400） */
@font-face {
  font-family: "SPlayerAppleTitleCJK";
  font-weight: 500 700;
  font-style: normal;
  src:
    local("PingFang SC Medium"),
    local("PingFang SC Semibold"),
    local("Hiragino Sans GB W6"),
    local("Noto Sans CJK SC Medium"),
    local("Noto Sans SC Medium"),
    local("Source Han Sans SC Medium"),
    local("Source Han Sans CN Medium"),
    local("HarmonyOS Sans SC Medium"),
    local("MiSans Demibold"),
    local("MiSans Medium"),
    local("Alibaba PuHuiTi 3.0 65 Medium"),
    local("Microsoft YaHei UI Bold"),
    local("Microsoft YaHei Bold"),
    local("DengXian Bold");
}
</style>

<style scoped>
/* 歌名优先使用真实 Semibold 拉丁字体与 Medium/Semibold 中文字体，确保笔画明显厚实于 Regular 歌手名 */
.apple-title-weight {
  font-family:
    "SF Pro Display",
    "Segoe UI Semibold",
    "Segoe UI Variable",
    "SPlayerAppleTitleCJK",
    "PingFang SC",
    "Noto Sans CJK SC",
    "Source Han Sans SC",
    "Source Han Sans CN",
    "HarmonyOS Sans SC",
    "MiSans",
    "Microsoft YaHei UI",
    "Microsoft YaHei",
    sans-serif;
  font-weight: 600;
  -webkit-font-smoothing: antialiased;
}

.apple-portrait-slider :deep(.s-slider-track) {
  background-color: rgba(255, 255, 255, 0.24) !important;
  mix-blend-mode: plus-lighter;
}

.apple-portrait-slider :deep(.s-slider-fill) {
  background-color: rgba(255, 255, 255, 0.85) !important;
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
