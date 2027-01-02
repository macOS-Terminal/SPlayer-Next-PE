<script setup lang="ts">
import { useStatusStore } from "@/stores/status";
import ExplicitTag from "@/components/list/ExplicitTag.vue";
import { useMediaStore } from "@/stores/media";
import { useFavorite } from "@/composables/useFavorite";
import { useTimeFormat } from "@/composables/useTimeFormat";
import { useProgressLyric } from "@/composables/useProgressLyric";
import { useCoverBottomLuminance } from "@/composables/useCoverBottomLuminance";
import * as player from "@/core/player";
import { volumeGainToPosition, volumePositionToGain } from "@/utils/volume";
import { getValidArtists } from "@shared/utils/track";
import {
  getPlayerQualityLabel,
  getQualityLevel,
  isDolbyAtmosQuality,
  shouldShowPlayerQualityBadge,
} from "@/utils/quality";
import losslessBadgeUrl from "@/assets/icons/lossless-badge.svg?url";
import hiresLosslessBadgeUrl from "@/assets/icons/hires-lossless-badge.svg?url";
import { usePlaylistPicker } from "@/composables/usePlaylistPicker";
import { useDownload } from "@/composables/useDownload";
import { useTrackMenu } from "@/composables/useTrackMenu";
import { useSettingsStore } from "@/stores/settings";
import { usePlayerResources } from "@/components/player/usePlayerResources";
import { canNavigateToResource, type ResourceNavigationTarget } from "@/utils/navigate";
import "./amllMediaButton.css";

const props = withDefaults(
  defineProps<{
    /** 竖屏布局：采用 Apple Music iPhone 三键播控与紧致间距 */
    portrait?: boolean;
    /** 横屏沉浸式封面布局 */
    immersive?: boolean;
    /** 仅渲染曲目头部信息与收藏/菜单按钮（用于竖屏封面头部与歌词顶部栏） */
    headerOnly?: boolean;
    /** 紧凑迷你头部模式（用于竖屏歌词与播放队列顶部迷你信息栏） */
    mini?: boolean;
    /** 仅渲染进度与播放控制（用于竖屏封面与歌词统一底栏） */
    controlsOnly?: boolean;
    /** 在 controlsOnly 模式下仍显示无损/全景声音质徽标 */
    showQuality?: boolean;
    /** 在 controlsOnly 模式下按竖屏统一纵向坐标排布进度条、三键与音量条 */
    spread?: boolean;
  }>(),
  {
    portrait: false,
    immersive: false,
    headerOnly: false,
    mini: false,
    controlsOnly: false,
    showQuality: false,
    spread: false,
  },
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

/**
 * 拆分时间文本的前导负号与数字主体，统一使用光学居中的等宽负号排版
 * @param text - 原始格式化时间字符串（如 "0:01" 或 "-3:43"）
 * @returns 是否为负值及纯数字文本
 */
const splitTimeText = (text: string): { negative: boolean; digits: string } => {
  if (text.startsWith("-")) {
    return { negative: true, digits: text.slice(1) };
  }
  return { negative: false, digits: text };
};

const leadingTime = computed(() => splitTimeText(timeDisplay[0].value));
const trailingTime = computed(() => splitTimeText(timeDisplay[1].value));

/** 加载中的歌曲使用队列当前项兜底 */
const displayTrack = computed(() => media.track ?? status.currentTrack);
const hasTrack = computed(() => Boolean(displayTrack.value));

/** 按封面底区感知亮度平滑调节滑条与辅助图标的 plus-lighter 叠加量，进度条与音量条共用完全一致的柔和亮度 */
const { brightCoverFactor } = useCoverBottomLuminance(() => displayTrack.value?.cover ?? "");
const sliderVibrancyVars = computed(() => {
  const b = brightCoverFactor.value;
  return {
    "--apple-slider-track-alpha": (0.16 - 0.03 * b).toFixed(3),
    "--apple-slider-fill-alpha": (0.3 - 0.08 * b).toFixed(3),
    "--apple-slider-fill-active-alpha": (0.39 - 0.09 * b).toFixed(3),
    "--apple-slider-aux-alpha": (0.44 - 0.06 * b).toFixed(3),
    "--apple-slider-glow-base": (0.44 - 0.1 * b).toFixed(3),
    "--apple-slider-glow-peak": (0.68 - 0.14 * b).toFixed(3),
  };
});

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
const qualityLevel = computed(() => getQualityLevel(quality.value));
/** 当前是否为杜比全景声（以实际音源为准） */
const isDolby = computed(() => isDolbyAtmosQuality(quality.value));
/** 无损与高解析度无损对应的完整徽章图资源 */
const losslessBadgeSrc = computed(() => {
  if (qualityLevel.value === "hi-res") return hiresLosslessBadgeUrl;
  if (qualityLevel.value === "lossless") return losslessBadgeUrl;
  return null;
});
/** 仅展示杜比全景声、无损与高解析度无损 */
const showQualityBadge = computed(() => shouldShowPlayerQualityBadge(quality.value));

/** 杜比全景声仅在智能混音/歌曲过渡完成后立即衔接发光并柔和回落（正常进入或手动切歌不触发） */
const ATMOS_GLOW_DURATION_MS = 2600;
const ATMOS_TRANSITION_GRACE_MS = 800;
const atmosGlowActive = ref(false);
let lastTransitionEndAt = 0;
let atmosGlowEndTimer: ReturnType<typeof setTimeout> | null = null;

/** 清理杜比高光动画定时器 */
const clearAtmosGlowTimer = (): void => {
  if (atmosGlowEndTimer) {
    clearTimeout(atmosGlowEndTimer);
    atmosGlowEndTimer = null;
  }
};

/** 立即衔接过渡发光态启动一次杜比全景声高光回落动画（零延迟避免闪烁断层） */
const startAtmosPostTransitionGlow = (): void => {
  if (!isDolby.value || status.transitioning || settings.reducedMotion) return;
  clearAtmosGlowTimer();
  atmosGlowActive.value = true;
  atmosGlowEndTimer = setTimeout(() => {
    atmosGlowEndTimer = null;
    atmosGlowActive.value = false;
  }, ATMOS_GLOW_DURATION_MS);
};

watch(
  () => status.transitioning,
  (transitioning, prev) => {
    if (transitioning) {
      clearAtmosGlowTimer();
      atmosGlowActive.value = false;
      return;
    }
    if (prev) {
      lastTransitionEndAt = performance.now();
      if (isDolby.value) {
        startAtmosPostTransitionGlow();
      }
    }
  },
);

watch(isDolby, (dolby, prevDolby) => {
  if (!dolby) {
    clearAtmosGlowTimer();
    atmosGlowActive.value = false;
    return;
  }
  // 过渡刚结束且音质详情在极短窗口内补齐为 Dolby Atmos 时无缝接续高光；正常进歌不触发
  if (
    !prevDolby &&
    !status.transitioning &&
    performance.now() - lastTransitionEndAt < ATMOS_TRANSITION_GRACE_MS
  ) {
    startAtmosPostTransitionGlow();
  }
});

onBeforeUnmount(() => {
  clearAtmosGlowTimer();
});

const volumePosition = computed(() => volumeGainToPosition(status.volume));

const onSeekDragEnd = (value: number): void => {
  player.seek(snapToNearestLyric(value));
};

/** 随机播放按压缩放标记，点击后触发 0.7s 回弹并在 animationend 后清除 */
const shufflePressed = ref(false);
/** 循环播放按压缩放标记（同 shufflePressed） */
const repeatPressed = ref(false);

/** 按压缩放并切换随机模式 */
const onShuffleClick = (): void => {
  shufflePressed.value = true;
  if (fmMode.value) player.dislikeFmTrack();
  else if (heartMode.value) player.exitHeartMode();
  else player.toggleShuffleMode();
};

/** 按压缩放并切换循环模式 */
const onRepeatClick = (): void => {
  repeatPressed.value = true;
  player.cycleRepeatMode();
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
    :style="sliderVibrancyVars"
    :class="
      props.headerOnly
        ? 'gap-0 text-[15px]'
        : props.portrait
          ? props.controlsOnly && !props.spread
            ? 'gap-[clamp(10px,1.6vh,18px)] text-[clamp(16px,4.2vw,20px)]'
            : 'h-full flex flex-col text-[clamp(16px,4.2vw,20px)]'
          : 'gap-0 text-[max(2vh,14px)]'
    "
  >
    <!-- 标题与歌手 -->
    <div
      v-if="!props.controlsOnly"
      class="flex items-center leading-[1.38]"
      :class="
        props.mini
          ? 'gap-[clamp(12px,3.6vw,18px)] min-w-0'
          : props.headerOnly
            ? 'gap-3 min-w-0'
            : 'gap-3'
      "
    >
      <slot name="leading" />
      <div class="flex-1 min-w-0">
        <SMarquee
          fit
          :start-at="marqueeStartAt"
          :pause="APPLE_MARQUEE_PAUSE_MS"
          curve="apple"
          class="max-w-full tracking-[0.1px]"
          :class="
            props.mini
              ? 'apple-title-weight py-0 leading-[1.2] text-[clamp(15.5px,min(4.0vw,1.85vh),19.5px)] text-white/[0.96]'
              : props.portrait
                ? 'apple-title-weight pt-0.5 pb-0 leading-[1.2] text-[clamp(19.5px,min(5.0vw,2.28vh),24px)] text-white/[0.96]'
                : props.immersive
                  ? 'apple-title-weight pt-0.5 pb-0 leading-[1.22] text-[clamp(14px,calc(var(--apple-u,1vh)*2.98),44px)] text-white/[0.96]'
                  : 'apple-title-weight pt-0.5 pb-0 leading-[1.22] text-[clamp(12px,calc(var(--apple-u,1vh)*2.55),44px)] text-white/[0.96]'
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
          class="apple-artist-label w-full min-w-0 tracking-[0.1px]"
          :class="
            props.mini
              ? 'apple-artist-label--mini mt-[1.5px] font-normal leading-[1.2] text-[clamp(13.5px,min(3.5vw,1.6vh),17px)]'
              : props.portrait
                ? 'apple-artist-label--portrait mt-[2px] font-normal leading-[1.22] text-[clamp(16.5px,min(4.3vw,1.95vh),21px)]'
                : props.immersive
                  ? 'apple-artist-label--landscape-imm mt-[1px] font-medium leading-[1.22] text-[clamp(13px,calc(var(--apple-u,1vh)*2.92),42px)]'
                  : 'mt-[2px] font-normal leading-[1.24] text-[clamp(10.5px,calc(var(--apple-u,1vh)*2.22),36px)]'
          "
        >
          <template v-if="artists.length">
            <template v-for="(artist, index) in artists" :key="`${artist.id ?? ''}-${index}`">
              <span
                :class="
                  isArtistLinkable(artist)
                    ? 'cursor-pointer transition-colors hover:text-white/[0.72]'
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
      <div
        class="shrink-0 flex items-center"
        :class="
          props.portrait
            ? 'gap-[clamp(14px,4.6vw,22px)] -mr-[4px]'
            : 'gap-[clamp(8px,1.7vw,34px)] -mr-[4px]'
        "
      >
        <SButton
          v-if="displayTrack?.source !== 'plugin'"
          type="cover"
          variant="text"
          size="auto"
          class="rounded-full !bg-transparent !shadow-none !border-0 !text-white/95 hover:!text-white disabled:!opacity-100 disabled:!text-white/36 disabled:hover:!text-white/36 transition-[transform,opacity,color] duration-150 active:scale-90"
          :class="props.portrait ? 'p-1' : 'p-1'"
          :disabled="!hasTrack || !fav.isSupported(displayTrack)"
          @click="fav.toggle(displayTrack)"
        >
          <SIconSwap
            :active="fav.isLiked(displayTrack)"
            :class="
              props.portrait
                ? 'size-[clamp(22px,min(5.8vw,2.65vh),28px)]'
                : 'size-[clamp(14px,calc(var(--apple-u,1vh)*3.05),48px)]'
            "
          >
            <template #on><IconSpAmStarFilled class="text-current" /></template>
            <template #off>
              <IconSpAmStar
                class="text-current"
                :class="
                  props.portrait
                    ? '[&_path]:stroke-current [&_path]:[stroke-width:0.95] [&_path]:[stroke-linejoin:round]'
                    : '[&_path]:stroke-current [&_path]:[stroke-width:1.0] [&_path]:[stroke-linejoin:round]'
                "
              />
            </template>
          </SIconSwap>
        </SButton>
        <SDropdownMenu
          v-if="media.track"
          :items="menuItems"
          :quick-actions="menuQuickActions"
          cover
          :side="props.mini ? 'bottom' : 'top'"
          align="end"
          @select="onMenuSelect"
        >
          <template #trigger>
            <SButton
              type="cover"
              variant="text"
              size="auto"
              class="rounded-full !bg-transparent !shadow-none !border-0 !text-white/95 hover:!text-white transition-[transform,opacity] duration-150 active:scale-90"
              :class="props.portrait ? 'p-1' : 'p-1'"
            >
              <svg
                viewBox="0 0 24 24"
                :class="
                  props.portrait
                    ? 'size-[clamp(22px,min(5.8vw,2.65vh),28px)]'
                    : 'size-[clamp(14px,calc(var(--apple-u,1vh)*3.05),48px)]'
                "
                fill="currentColor"
                aria-hidden="true"
              >
                <circle cx="4.5" cy="12" :r="props.portrait ? 2.0 : 2.0" />
                <circle cx="12" cy="12" :r="props.portrait ? 2.0 : 2.0" />
                <circle cx="19.5" cy="12" :r="props.portrait ? 2.0 : 2.0" />
              </svg>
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

    <!-- 进度与音质（纵向间距按 vh 锁定与正版 iPadOS 一致，横向与字号按 --apple-u 自适应） -->
    <div
      v-if="!props.headerOnly"
      :class="
        props.portrait
          ? !props.controlsOnly
            ? 'mt-[clamp(22px,3.3vh,36px)]'
            : ''
          : 'mt-[clamp(10px,2.3vh,40px)]'
      "
    >
      <SSlider
        :model-value="position"
        :glow="status.transitioning"
        :min="0"
        :max="duration"
        :step="100"
        :track-height="props.portrait ? 7.5 : 8"
        :hover-track-height="props.portrait ? 10 : 10.5"
        class="apple-cover-slider apple-cover-slider--progress -my-[4px]"
        :class="props.portrait ? '' : 'apple-cover-slider--landscape'"
        hide-thumb
        cover
        @drag-end="onSeekDragEnd"
      />
      <div
        class="grid grid-cols-[1fr_auto_1fr] items-center"
        :class="
          props.portrait
            ? 'min-h-[17px] mt-[clamp(4px,0.68vh,7px)]'
            : 'min-h-[clamp(14px,calc(var(--apple-u,1vh)*2.06),32px)] mt-[clamp(5px,1.02vh,18px)]'
        "
      >
        <span
          class="apple-time-label justify-self-start text-left cursor-pointer select-none"
          :class="
            props.portrait
              ? 'apple-time-label--portrait text-[clamp(11.5px,min(2.9vw,1.32vh),14px)]'
              : props.immersive
                ? 'apple-time-label--landscape-imm text-[clamp(10px,calc(var(--apple-u,1vh)*1.78),26px)]'
                : 'text-[clamp(9px,calc(var(--apple-u,1vh)*1.48),24px)]'
          "
          @click="toggleTimeFormat"
        >
          <span v-if="leadingTime.negative" class="apple-time-minus">−</span>
          {{ leadingTime.digits }}
        </span>
        <span
          v-if="
            (showQualityBadge && (!props.controlsOnly || props.showQuality)) || status.transitioning
          "
          class="inline-grid place-items-center leading-none transition-colors duration-200 tracking-[0.01em] bg-transparent p-0"
          :class="[
            props.portrait
              ? 'text-[clamp(11.5px,min(2.9vw,1.32vh),14px)] font-medium'
              : 'text-[clamp(9px,calc(var(--apple-u,1vh)*1.48),24px)] font-medium',
            status.transitioning ? 'cursor-default overflow-visible' : 'cursor-pointer',
          ]"
          @click="!status.transitioning && (status.audioInfoOpen = true)"
        >
          <span
            class="[grid-area:1/1] inline-flex items-center shrink-0 transition-[opacity,transform] duration-200 ease-out motion-reduce:transition-none"
            :class="status.transitioning ? 'opacity-0 -translate-y-1' : 'opacity-100 translate-y-0'"
            :aria-hidden="status.transitioning"
          >
            <template v-if="showQualityBadge">
              <template v-if="isDolby">
                <span
                  class="apple-atmos-wrap inline-flex items-center shrink-0"
                  :class="atmosGlowActive ? 'is-glowing' : ''"
                >
                  <IconSpDolbyAtmos
                    class="apple-vibrant-badge apple-atmos-svg block shrink-0 text-white/[0.56]"
                    :class="
                      props.portrait ? 'apple-atmos-svg--portrait' : 'apple-atmos-svg--landscape'
                    "
                    aria-label="Dolby Atmos"
                  />
                </span>
              </template>
              <img
                v-else-if="losslessBadgeSrc"
                :src="losslessBadgeSrc"
                :alt="getPlayerQualityLabel(quality)"
                decoding="async"
                draggable="false"
                class="apple-vibrant-badge block w-auto shrink-0 select-none pointer-events-none"
                :class="
                  props.portrait
                    ? 'h-[clamp(14.5px,min(4.0vw,1.8vh),18.5px)]'
                    : 'h-[clamp(14px,calc(var(--apple-u,1vh)*2.02),31px)]'
                "
              />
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
          class="apple-time-label justify-self-end text-right cursor-pointer select-none"
          :class="
            props.portrait
              ? 'apple-time-label--portrait text-[clamp(11.5px,min(2.9vw,1.32vh),14px)]'
              : props.immersive
                ? 'apple-time-label--landscape-imm text-[clamp(10px,calc(var(--apple-u,1vh)*1.78),26px)]'
                : 'text-[clamp(9px,calc(var(--apple-u,1vh)*1.48),24px)]'
          "
          @click="toggleTimeFormat"
        >
          <span v-if="trailingTime.negative" class="apple-time-minus">−</span>
          {{ trailingTime.digits }}
        </span>
      </div>
    </div>

    <!-- 竖屏播放控制（对齐正版 iOS 27 iPhone 饱满体量与上下对称留白：暂停键 ~4.85vh、切歌键 ~6.9vh） -->
    <div
      v-if="!props.headerOnly && props.portrait"
      class="flex items-center justify-center text-white"
      :class="props.controlsOnly && !props.spread ? 'py-0.5' : 'flex-1 -mt-[clamp(6px,1.0vh,12px)]'"
    >
      <div
        class="grid grid-cols-3 items-center justify-items-center w-[78vw] max-w-[430px] mx-auto"
      >
        <SButton
          type="cover"
          variant="text"
          size="auto"
          class="p-1 transition-transform duration-150 active:scale-90"
          :disabled="!hasTrack || fmMode"
          @click="player.prevTrack()"
        >
          <IconSpAmRewind class="size-[clamp(54px,min(15.5vw,6.9vh),74px)]" />
        </SButton>
        <SButton
          type="cover"
          variant="text"
          size="auto"
          class="p-1 transition-transform duration-150 active:scale-90"
          :disabled="!hasTrack && !isLoading"
          @click="player.togglePlay()"
        >
          <SLoading v-if="isLoading" class="size-[clamp(40px,min(10.8vw,4.85vh),52px)]" />
          <SIconSwap v-else :active="isPlaying" class="size-[clamp(40px,min(10.8vw,4.85vh),52px)]">
            <template #on>
              <svg viewBox="0 0 38 38" class="w-full h-full" fill="currentColor" aria-hidden="true">
                <rect x="5.4" y="0.6" width="10.8" height="36.8" rx="4.2" />
                <rect x="21.8" y="0.6" width="10.8" height="36.8" rx="4.2" />
              </svg>
            </template>
            <template #off><IconSpAmPlay /></template>
          </SIconSwap>
        </SButton>
        <SButton
          type="cover"
          variant="text"
          size="auto"
          class="p-1 transition-transform duration-150 active:scale-90"
          :disabled="!hasTrack"
          @click="player.nextTrack()"
        >
          <IconSpAmForward class="size-[clamp(54px,min(15.5vw,6.9vh),74px)]" />
        </SButton>
      </div>
    </div>

    <!-- 横屏播放控制（按 --apple-u 等比缩放，纵向间距按 vh 锁定对齐 iPadOS） -->
    <div
      v-else-if="!props.headerOnly"
      :class="[
        'flex items-center justify-between text-white',
        props.immersive
          ? 'mt-[clamp(4px,0.95vh,12px)] px-[2px]'
          : 'mt-[clamp(4px,1.18vh,20px)] px-[clamp(3px,0.45vw,12px)]',
      ]"
    >
      <SButton
        type="cover"
        variant="ghost"
        circle
        size="auto"
        :class="[
          props.immersive
            ? 'size-[clamp(20px,calc(var(--apple-u,1vh)*4.2),60px)] shrink-0 amll-media-btn transition-opacity duration-150'
            : 'size-[clamp(18px,calc(var(--apple-u,1vh)*3.9),60px)] shrink-0 amll-media-btn transition-opacity duration-150',
          shuffleMode === 'on' || heartMode || fmMode
            ? 'apple-mode-btn apple-mode-btn--active text-white opacity-100 hover:opacity-100'
            : props.immersive
              ? 'apple-vibrant-icon opacity-[0.15] hover:opacity-75'
              : 'apple-vibrant-icon opacity-40 hover:opacity-75',
          shufflePressed ? 'amll-pressed' : '',
        ]"
        @click="onShuffleClick"
        @animationend="shufflePressed = false"
      >
        <IconLucideHeartOff
          v-if="fmMode"
          class="size-[clamp(11px,calc(var(--apple-u,1vh)*2.1),32px)]"
        />
        <IconSpHeartMode
          v-else-if="heartMode"
          class="size-[clamp(11px,calc(var(--apple-u,1vh)*2.1),32px)]"
        />
        <IconSpAmShuffle
          v-else
          :class="
            props.immersive
              ? 'size-[clamp(16px,calc(var(--apple-u,1vh)*3.55),50px)]'
              : 'size-[clamp(15px,calc(var(--apple-u,1vh)*3.4),52px)]'
          "
        />
      </SButton>
      <SButton
        type="cover"
        variant="text"
        size="auto"
        class="shrink-0 p-0 h-[clamp(20px,calc(var(--apple-u,1vh)*5.6),86px)] w-[clamp(30px,calc(var(--apple-u,1vh)*8.3),128px)] overflow-visible inline-flex items-center justify-center text-white transition-transform duration-150 active:scale-90"
        :disabled="!hasTrack || fmMode"
        @click="player.prevTrack()"
      >
        <IconSpAmRewind class="size-[clamp(30px,calc(var(--apple-u,1vh)*8.3),128px)] shrink-0" />
      </SButton>
      <SButton
        type="cover"
        variant="text"
        size="auto"
        class="shrink-0 p-0 inline-flex items-center justify-center text-white transition-transform duration-150 active:scale-90"
        :disabled="!hasTrack && !isLoading"
        @click="player.togglePlay()"
      >
        <SLoading v-if="isLoading" class="size-[clamp(20px,calc(var(--apple-u,1vh)*5.6),86px)]" />
        <SIconSwap
          v-else
          :active="isPlaying"
          class="size-[clamp(20px,calc(var(--apple-u,1vh)*5.6),86px)]"
        >
          <template #on>
            <svg viewBox="0 0 38 38" class="w-full h-full" fill="currentColor" aria-hidden="true">
              <rect x="5.4" y="0.8" width="10.6" height="36.4" rx="4" />
              <rect x="22" y="0.8" width="10.6" height="36.4" rx="4" />
            </svg>
          </template>
          <template #off><IconSpAmPlay /></template>
        </SIconSwap>
      </SButton>
      <SButton
        type="cover"
        variant="text"
        size="auto"
        class="shrink-0 p-0 h-[clamp(20px,calc(var(--apple-u,1vh)*5.6),86px)] w-[clamp(30px,calc(var(--apple-u,1vh)*8.3),128px)] overflow-visible inline-flex items-center justify-center text-white transition-transform duration-150 active:scale-90"
        :disabled="!hasTrack"
        @click="player.nextTrack()"
      >
        <IconSpAmForward class="size-[clamp(30px,calc(var(--apple-u,1vh)*8.3),128px)] shrink-0" />
      </SButton>
      <SButton
        type="cover"
        variant="ghost"
        circle
        size="auto"
        :class="[
          props.immersive
            ? 'size-[clamp(20px,calc(var(--apple-u,1vh)*4.2),60px)] shrink-0 amll-media-btn transition-opacity duration-150'
            : 'size-[clamp(18px,calc(var(--apple-u,1vh)*3.9),60px)] shrink-0 amll-media-btn transition-opacity duration-150',
          repeatMode === 'one' || repeatMode === 'list' || fmMode
            ? 'apple-mode-btn apple-mode-btn--active text-white opacity-100 hover:opacity-100'
            : props.immersive
              ? 'apple-vibrant-icon opacity-[0.15] hover:opacity-75'
              : 'apple-vibrant-icon opacity-40 hover:opacity-75',
          repeatPressed ? 'amll-pressed' : '',
        ]"
        :disabled="fmMode"
        @click="onRepeatClick"
        @animationend="repeatPressed = false"
      >
        <IconLucideInfinity
          v-if="fmMode"
          class="size-[clamp(11px,calc(var(--apple-u,1vh)*2.1),32px)]"
        />
        <IconSpAmRepeatOneGlyph
          v-else-if="repeatMode === 'one'"
          :class="
            props.immersive
              ? 'size-[clamp(16px,calc(var(--apple-u,1vh)*3.55),50px)]'
              : 'size-[clamp(15px,calc(var(--apple-u,1vh)*3.4),52px)]'
          "
        />
        <IconSpAmRepeat
          v-else
          :class="
            props.immersive
              ? 'size-[clamp(16px,calc(var(--apple-u,1vh)*3.55),50px)]'
              : 'size-[clamp(15px,calc(var(--apple-u,1vh)*3.4),52px)]'
          "
        />
      </SButton>
    </div>

    <!-- 音量（外框与上方进度条 100% 等宽齐平，纵向间距按 vh 保持与暂停键及隔空投送间隙匀称） -->
    <div
      v-if="!props.headerOnly"
      class="w-full flex items-center"
      :class="
        props.portrait
          ? [
              props.controlsOnly && !props.spread ? '' : 'mb-[clamp(2px,0.4vh,5px)]',
              'gap-[clamp(9px,2.4vw,13px)]',
            ]
          : 'mt-[clamp(16px,4.5vh,74px)] gap-[clamp(8px,1.5vw,28px)]'
      "
    >
      <IconSpAmSpeaker
        class="apple-vibrant-icon apple-speaker-low shrink-0"
        :class="props.portrait ? 'apple-speaker--portrait' : 'apple-speaker--landscape'"
      />
      <SSlider
        :model-value="volumePosition"
        :min="0"
        :max="1"
        :step="0.01"
        :track-height="props.portrait ? 6.8 : 7.2"
        :hover-track-height="props.portrait ? 9.5 : 9.5"
        class="apple-cover-slider apple-cover-slider--volume flex-1 min-w-0"
        :class="props.portrait ? '' : 'apple-cover-slider--landscape -my-[4px]'"
        hide-thumb
        cover
        @change="player.setVolume(volumePositionToGain($event))"
      />
      <IconSpAmSpeakerMax
        class="apple-vibrant-icon apple-speaker-high shrink-0"
        :class="props.portrait ? 'apple-speaker--portrait' : 'apple-speaker--landscape'"
      />
    </div>
  </div>
  <PlaylistPickerDialog v-model:open="pickerOpen" :mode="pickerMode" :tracks="pickerTracks" />
</template>

<style>
/* 为歌名按语种显式绑定真实 Medium/Semibold 字体（600 级视觉厚度：明显厚于歌手名、轻于右侧粗体歌词） */
@font-face {
  font-family: "SPlayerAppleTitle";
  font-weight: 600;
  font-style: normal;
  unicode-range: U+0000-024F, U+2000-206F;
  src:
    local("SF Pro Display Semibold"), local("SFProDisplay-Semibold"), local("SF Pro Text Semibold"),
    local("SFProText-Semibold"), local("SF Pro Display Medium"), local("SFProDisplay-Medium"),
    local("Segoe UI Semibold"), local("SegoeUI-Semibold"), local("Inter SemiBold"),
    local("Inter Medium"), local("Helvetica Neue Medium");
}

@font-face {
  font-family: "SPlayerAppleTitle";
  font-weight: 600;
  font-style: normal;
  unicode-range: U+2E80-9FFF, U+3000-303F, U+F900-FAFF, U+FF00-FFEF;
  src:
    local("PingFang SC Medium"), local("PingFangSC-Medium"), local("PingFang SC Semibold"),
    local("PingFangSC-Semibold"), local("Hiragino Sans GB W6"), local("Noto Sans CJK SC Medium"),
    local("NotoSansCJKsc-Medium"), local("Noto Sans SC Medium"), local("Source Han Sans SC Medium"),
    local("SourceHanSansSC-Medium"), local("Source Han Sans CN Medium"),
    local("HarmonyOS Sans SC Medium"), local("HarmonyOS_Sans_SC_Medium"), local("MiSans Medium"),
    local("MiSans-Medium"), local("Alibaba PuHuiTi 3.0 65 Medium"),
    local("Microsoft YaHei UI Semibold"), local("DengXian Semibold"),
    local("Microsoft YaHei UI Bold"), local("Microsoft YaHei Bold");
}

/* 复刻原生 Apple Music UIVibrancyEffect（plus-lighter 线性叠加）：进度条与音量条完全共享同色同透明同粗细，并随封面亮度动态调节 */
.apple-cover-slider.s-slider .s-slider-track {
  background-color: rgba(255, 255, 255, var(--apple-slider-track-alpha, 0.16)) !important;
  mix-blend-mode: plus-lighter;
  transition:
    height 280ms ease-out,
    background-color 380ms ease;
}

.apple-cover-slider.s-slider .s-slider-fill {
  background-color: rgba(255, 255, 255, var(--apple-slider-fill-alpha, 0.3)) !important;
  mix-blend-mode: plus-lighter;
  transition:
    height 280ms ease-out,
    background-color 220ms ease;
}

.apple-cover-slider.s-slider:hover .s-slider-fill,
.apple-cover-slider.s-slider:active .s-slider-fill {
  background-color: rgba(255, 255, 255, var(--apple-slider-fill-active-alpha, 0.39)) !important;
}

/* 对标正版 iOS 26 / iPadOS 26 AM 智能混音激活态：保留 plus-lighter 随封面背景自适应融色，轻度提亮已播放段并附柔和扫光与克制微晕 */
.apple-cover-slider--progress.s-slider.s-slider--glow .s-slider-fill {
  background-color: transparent !important;
  background-image: linear-gradient(
    90deg,
    rgba(255, 255, 255, var(--apple-slider-glow-base, 0.44)) 0%,
    rgba(255, 255, 255, var(--apple-slider-glow-base, 0.44)) 28%,
    rgba(255, 255, 255, var(--apple-slider-glow-peak, 0.68)) 50%,
    rgba(255, 255, 255, var(--apple-slider-glow-base, 0.44)) 72%,
    rgba(255, 255, 255, var(--apple-slider-glow-base, 0.44)) 100%
  );
  background-size: 260% 100%;
  mix-blend-mode: plus-lighter;
  animation: apple-automix-bar-sweep 2.8s ease-in-out infinite;
}

.apple-cover-slider--progress.s-slider.s-slider--glow .s-slider-fill-glow {
  filter: drop-shadow(0 0 3px rgba(255, 255, 255, 0.34))
    drop-shadow(0 0 8px rgba(255, 255, 255, 0.16));
  animation: apple-automix-bar-bloom 2.2s ease-in-out infinite alternate;
}

@keyframes apple-automix-bar-sweep {
  0% {
    background-position: 125% center;
  }
  100% {
    background-position: -125% center;
  }
}

@keyframes apple-automix-bar-bloom {
  from {
    filter: drop-shadow(0 0 2.5px rgba(255, 255, 255, 0.28))
      drop-shadow(0 0 7px rgba(255, 255, 255, 0.12));
  }
  to {
    filter: drop-shadow(0 0 4.5px rgba(255, 255, 255, 0.48))
      drop-shadow(0 0 11px rgba(255, 255, 255, 0.22));
  }
}

@media (prefers-reduced-motion: reduce) {
  .apple-cover-slider--progress.s-slider.s-slider--glow .s-slider-fill,
  .apple-cover-slider--progress.s-slider.s-slider--glow .s-slider-fill-glow {
    animation: none;
  }
}

/* 横屏轨道厚度随 vh 自适应，对齐正版 iPadOS（进度条 ~0.92vh，音量条 ~0.78vh，放宽 2K/4K 上限） */
.apple-cover-slider--landscape.apple-cover-slider--progress.s-slider .s-slider-track {
  height: clamp(6px, 0.92vh, 14px) !important;
}

.apple-cover-slider--landscape.apple-cover-slider--progress.s-slider:hover .s-slider-track,
.apple-cover-slider--landscape.apple-cover-slider--progress.s-slider:active .s-slider-track {
  height: clamp(8px, 1.18vh, 18px) !important;
}

.apple-cover-slider--landscape.apple-cover-slider--volume.s-slider .s-slider-track {
  height: clamp(5px, 0.78vh, 12px) !important;
}

.apple-cover-slider--landscape.apple-cover-slider--volume.s-slider:hover .s-slider-track,
.apple-cover-slider--landscape.apple-cover-slider--volume.s-slider:active .s-slider-track {
  height: clamp(7px, 1.02vh, 15px) !important;
}

.apple-vibrant-badge,
.apple-vibrant-icon {
  mix-blend-mode: plus-lighter;
}
</style>

<style scoped>
/* 歌名采用克制 Semibold/Medium 字重（600），呈现正版 Apple Music 纤细精致的层级区分 */
.apple-title-weight {
  font-family:
    "SPlayerAppleTitle", "SF Pro Display", "PingFang SC", "Noto Sans CJK SC", "Source Han Sans SC",
    "Source Han Sans CN", "HarmonyOS Sans SC", "MiSans", "Microsoft YaHei UI", "Microsoft YaHei",
    sans-serif;
  font-weight: 600 !important;
  font-synthesis: weight;
  -webkit-font-smoothing: antialiased;
}

/* 歌手名使用 plus-lighter 自适应透色，跟随背景明暗与色调柔和融合而非死灰 */
.apple-artist-label {
  color: rgba(255, 255, 255, 0.44);
  mix-blend-mode: plus-lighter;
  -webkit-font-smoothing: antialiased;
}

.apple-artist-label--portrait {
  color: rgba(255, 255, 255, 0.48);
}

.apple-artist-label--mini {
  color: rgba(255, 255, 255, 0.42);
}

.apple-artist-label--landscape-imm {
  font-weight: 500;
  color: rgba(255, 255, 255, 0.44);
}

.apple-time-label--landscape-imm {
  font-weight: 600;
  color: rgba(255, 255, 255, var(--apple-time-imm-alpha, 0.24));
}

.apple-mode-btn--active {
  border-radius: 7px !important;
  background: rgba(255, 255, 255, 0.22) !important;
  color: #ffffff !important;
  opacity: 1 !important;
  mix-blend-mode: normal !important;
}

/* 杜比全景声 SVG 锁定 191.2:26.2（7.2977:1）原生比例并补偿 y 降部垂直偏移，对齐正版 Apple Music 字高与字重 */
.apple-atmos-svg--landscape {
  --atmos-h: clamp(11.5px, calc(var(--apple-u, 1vh) * 1.78), 30px);
  height: var(--atmos-h);
  width: calc(var(--atmos-h) * 7.2977);
  transform: translateY(calc(var(--atmos-h) * 0.1));
}

.apple-atmos-svg--portrait {
  --atmos-h: clamp(13px, min(3.45vw, 1.56vh), 17.5px);
  height: var(--atmos-h);
  width: calc(var(--atmos-h) * 7.2977);
  transform: translateY(calc(var(--atmos-h) * 0.1));
}

/* 过渡完成后直接承接过渡/智能混音的高亮发光态，带柔和扫光保持后优雅回落为常规透色 */
.apple-atmos-wrap.is-glowing .apple-atmos-svg {
  animation: apple-atmos-glow 2.6s cubic-bezier(0.22, 1, 0.36, 1) forwards;
}

@keyframes apple-atmos-glow {
  0% {
    color: rgba(255, 255, 255, 0.98);
    filter: drop-shadow(0 0 8px rgba(255, 255, 255, 0.72))
      drop-shadow(0 0 18px rgba(255, 255, 255, 0.34));
  }
  38% {
    color: rgba(255, 255, 255, 0.94);
    filter: drop-shadow(0 0 6px rgba(255, 255, 255, 0.56))
      drop-shadow(0 0 14px rgba(255, 255, 255, 0.24));
  }
  100% {
    color: rgba(255, 255, 255, 0.5);
    filter: drop-shadow(0 0 0 rgba(255, 255, 255, 0));
  }
}

@media (prefers-reduced-motion: reduce) {
  .apple-atmos-wrap.is-glowing .apple-atmos-svg {
    animation: none;
  }
}

/* 左右喇叭锁定新版饱满 SVG 原生宽高比（13:16 = 0.8125 / 24:16 = 1.5），清晰呈现 3 道声波并共享辅助透色 */
.apple-speaker--landscape {
  --spk-h: clamp(10px, calc(var(--apple-u, 1vh) * 1.82), 30px);
}

.apple-speaker--portrait {
  --spk-h: clamp(13.5px, min(3.5vw, 1.6vh), 17px);
}

.apple-speaker-low {
  height: var(--spk-h);
  width: calc(var(--spk-h) * 0.8125);
  color: rgba(255, 255, 255, var(--apple-slider-aux-alpha, 0.44));
  transition: color 380ms ease;
}

.apple-speaker-high {
  height: var(--spk-h);
  width: calc(var(--spk-h) * 1.5);
  color: rgba(255, 255, 255, var(--apple-slider-aux-alpha, 0.44));
  transition: color 380ms ease;
}

/* 进度条两侧时间数字：等宽 Medium 字重 + plus-lighter 自适应透色，与喇叭及音质徽章统一视觉层级 */
.apple-time-label {
  display: inline-flex;
  align-items: center;
  font-family:
    "SF Pro Text",
    "SF Pro Display",
    "Inter",
    "Segoe UI Variable",
    "Segoe UI",
    -apple-system,
    BlinkMacSystemFont,
    sans-serif;
  font-weight: 600;
  line-height: 1;
  font-variant-numeric: tabular-nums;
  font-feature-settings: "tnum" 1;
  letter-spacing: 0.02em;
  color: rgba(255, 255, 255, var(--apple-slider-aux-alpha, 0.44));
  mix-blend-mode: plus-lighter;
  transition: color 380ms ease;
  -webkit-font-smoothing: antialiased;
}

/* 竖屏时间数字沿用同一套亮度自适应透色变量 */
.apple-time-label--portrait {
  color: rgba(255, 255, 255, var(--apple-slider-aux-alpha, 0.44));
}

/* 剩余时间前导数学负号：与数字视觉中线齐平并留出清晰微距 */
.apple-time-minus {
  display: inline-block;
  margin-right: 0.06em;
  line-height: 1;
}

/* 对标正版 AM 智能混音文字：无底托纯字、plus-lighter 随背景自适应融色、柔和自左向右流扫并带平静间隔 */
.apple-transition-shine {
  display: inline-block;
  font-weight: 500;
  line-height: 1;
  letter-spacing: 0.015em;
  color: transparent;
  -webkit-text-fill-color: transparent;
  mix-blend-mode: plus-lighter;
  background-image: linear-gradient(
    105deg,
    rgba(255, 255, 255, 0.26) 0%,
    rgba(255, 255, 255, 0.26) 36%,
    rgba(255, 255, 255, 0.82) 50%,
    rgba(255, 255, 255, 0.26) 64%,
    rgba(255, 255, 255, 0.26) 100%
  );
  background-size: 340% 100%;
  -webkit-background-clip: text;
  background-clip: text;
  filter: drop-shadow(0 0 2.5px rgba(255, 255, 255, 0.14));
  animation: apple-transition-shine 2.8s ease-in-out infinite;
  -webkit-font-smoothing: antialiased;

  @media (prefers-reduced-motion: reduce) {
    animation: none;
    background: none;
    -webkit-text-fill-color: rgba(255, 255, 255, 0.56);
    color: rgba(255, 255, 255, 0.56);
  }
}

@keyframes apple-transition-shine {
  0% {
    background-position: 115% center;
  }
  72% {
    background-position: -15% center;
  }
  100% {
    background-position: -15% center;
  }
}
</style>
