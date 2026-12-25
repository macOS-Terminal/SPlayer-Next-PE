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
import "./amllMediaButton.css";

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
              ? 'apple-title-weight py-0.5 leading-[1.28] text-[clamp(17px,4.5vw,21px)] text-white'
              : props.portrait
                ? 'apple-title-weight pt-0.5 pb-0 leading-[1.22] text-[clamp(18.5px,4.8vw,20.5px)] text-white'
                : 'apple-title-weight pt-0.5 pb-0 leading-[1.22] text-[clamp(21px,2.75vh,26px)] text-white'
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
      <div class="shrink-0 flex items-center gap-[8px] -mr-[6px]">
        <SButton
          v-if="displayTrack?.source !== 'plugin'"
          type="cover"
          variant="text"
          size="auto"
          class="rounded-full p-1.5 !bg-transparent !shadow-none !border-0 !text-white/95 hover:!text-white disabled:!opacity-95 transition-[transform,opacity] duration-150 active:scale-90"
          :disabled="!hasTrack || !fav.isSupported(displayTrack)"
          @click="fav.toggle(displayTrack)"
        >
          <SIconSwap
            :active="fav.isLiked(displayTrack)"
            :class="props.portrait ? 'size-[22.5px]' : 'size-[26px]'"
          >
            <template #on><IconSpAmStarFilled class="text-white" /></template>
            <template #off>
              <IconSpAmStar
                class="text-white"
                :class="
                  props.portrait
                    ? ''
                    : '[&_path]:stroke-current [&_path]:[stroke-width:0.55] [&_path]:[stroke-linejoin:round]'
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
          :side="props.headerOnly ? 'bottom' : 'top'"
          align="end"
          @select="onMenuSelect"
        >
          <template #trigger>
            <SButton
              type="cover"
              variant="text"
              size="auto"
              class="rounded-full p-1.5 !bg-transparent !shadow-none !border-0 !text-white/95 hover:!text-white transition-[transform,opacity] duration-150 active:scale-90"
            >
              <svg
                viewBox="0 0 24 24"
                :class="props.portrait ? 'size-[23px]' : 'size-[26px]'"
                fill="currentColor"
                aria-hidden="true"
              >
                <circle cx="4.5" cy="12" :r="props.portrait ? 2.05 : 2.15" />
                <circle cx="12" cy="12" :r="props.portrait ? 2.05 : 2.15" />
                <circle cx="19.5" cy="12" :r="props.portrait ? 2.05 : 2.15" />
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

    <!-- 进度与音质 -->
    <div
      v-if="!props.headerOnly"
      :class="props.portrait && !props.controlsOnly ? 'mt-[clamp(22px,3.0vh,28px)]' : ''"
    >
      <SSlider
        :model-value="position"
        :glow="status.transitioning"
        :min="0"
        :max="duration"
        :step="100"
        :track-height="props.portrait ? 7.5 : 8"
        :hover-track-height="props.portrait ? 13 : 20"
        class="apple-cover-slider -my-[4px]"
        hide-thumb
        cover
        @drag-end="onSeekDragEnd"
      />
      <div class="grid grid-cols-[1fr_auto_1fr] items-center min-h-[20px] mt-[3px]">
        <span
          class="apple-time-label justify-self-start text-left cursor-pointer select-none"
          :class="
            props.portrait
              ? 'apple-time-label--portrait text-[11.5px]'
              : 'text-[clamp(12.5px,1.45vh,13px)]'
          "
          @click="toggleTimeFormat"
        >
          <span v-if="leadingTime.negative" class="apple-time-minus">−</span>{{ leadingTime.digits }}
        </span>
        <span
          v-if="
            (showQualityBadge && (!props.controlsOnly || props.showQuality)) || status.transitioning
          "
          class="inline-grid place-items-center leading-none transition-colors duration-200 tracking-[0.01em]"
          :class="[
            props.portrait
              ? 'text-[11px] font-medium text-white/[0.74]'
              : 'text-[clamp(11.5px,1.35vh,12.5px)] font-medium text-white/[0.80]',
            status.transitioning
              ? 'overflow-hidden cursor-default px-[6px] py-[2.5px] rounded-[4px]'
              : isDolby
                ? 'cursor-pointer bg-transparent px-0 py-0.5'
                : 'overflow-hidden cursor-pointer px-[6px] py-[2.5px] rounded-[4px] bg-white/[0.15]',
          ]"
          @click="!status.transitioning && (status.audioInfoOpen = true)"
        >
          <span
            class="[grid-area:1/1] inline-flex items-center gap-[0.35em] shrink-0 transition-[opacity,transform] duration-200 ease-out motion-reduce:transition-none"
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
                <span class="leading-none whitespace-nowrap">{{
                  getPlayerQualityLabel(quality)
                }}</span>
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
          class="apple-time-label justify-self-end text-right cursor-pointer select-none"
          :class="
            props.portrait
              ? 'apple-time-label--portrait text-[11.5px]'
              : 'text-[clamp(12.5px,1.45vh,13px)]'
          "
          @click="toggleTimeFormat"
        >
          <span v-if="trailingTime.negative" class="apple-time-minus">−</span
          >{{ trailingTime.digits }}
        </span>
      </div>
    </div>

    <!-- 竖屏播放控制（iPhone Apple Music：三列锚点 25% / 50% / 75% 对齐底栏，切歌键约占暂停键高度 60%–65%） -->
    <div
      v-if="!props.headerOnly && props.portrait"
      class="flex items-center justify-center text-white"
      :class="props.controlsOnly && !props.spread ? 'py-0.5' : 'flex-1'"
    >
      <div class="grid grid-cols-3 items-center justify-items-center w-[75vw] max-w-[460px] mx-auto">
        <SButton
          type="cover"
          variant="text"
          size="auto"
          class="p-1 transition-transform duration-150 active:scale-90"
          :disabled="!hasTrack || fmMode"
          @click="player.prevTrack()"
        >
          <IconSpAmRewind class="size-[clamp(65px,16.8vw,77px)]" />
        </SButton>
        <SButton
          type="cover"
          variant="text"
          size="auto"
          class="p-1.5 transition-transform duration-150 active:scale-90"
          :disabled="!hasTrack && !isLoading"
          @click="player.togglePlay()"
        >
          <SLoading v-if="isLoading" class="size-[clamp(38px,9.6vw,43px)]" />
          <SIconSwap v-else :active="isPlaying" class="size-[clamp(38px,9.6vw,43px)]">
            <template #on>
              <svg
                viewBox="0 0 38 38"
                class="w-full h-full"
                fill="currentColor"
                aria-hidden="true"
              >
                <rect x="6.5" y="1" width="9.8" height="36" rx="4.2" />
                <rect x="21.7" y="1" width="9.8" height="36" rx="4.2" />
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
          <IconSpAmForward class="size-[clamp(65px,16.8vw,77px)]" />
        </SButton>
      </div>
    </div>

    <!-- 横屏播放控制（iPadOS / 桌面：随机与循环按钮还原 PR #455 激活图标与按压回弹） -->
    <div v-else-if="!props.headerOnly" class="flex items-center justify-between text-white">
      <SButton
        type="cover"
        variant="ghost"
        circle
        size="auto"
        :class="[
          'w-[18%] max-w-[clamp(44px,9vh,88px)] aspect-square amll-media-btn',
          shufflePressed ? 'amll-pressed' : '',
        ]"
        @click="onShuffleClick"
        @animationend="shufflePressed = false"
      >
        <IconLucideHeartOff v-if="fmMode" class="size-[clamp(18px,2.4vh,30px)]" />
        <IconSpHeartMode v-else-if="heartMode" class="size-[clamp(18px,2.4vh,30px)]" />
        <IconSpAmShuffleActive
          v-else-if="shuffleMode === 'on'"
          class="size-[clamp(22px,2.9vh,40px)]"
        />
        <IconSpAmShuffle v-else class="size-[clamp(22px,2.9vh,40px)]" />
      </SButton>
      <SButton
        type="cover"
        variant="text"
        size="auto"
        class="shrink-0 p-1 inline-flex items-center justify-center text-white transition-transform duration-150 active:scale-90"
        :disabled="!hasTrack || fmMode"
        @click="player.prevTrack()"
      >
        <IconSpAmRewind class="size-[clamp(60px,8.6vh,86px)]" />
      </SButton>
      <SButton
        type="cover"
        variant="text"
        size="auto"
        class="shrink-0 p-1 inline-flex items-center justify-center text-white transition-transform duration-150 active:scale-90"
        :disabled="!hasTrack && !isLoading"
        @click="player.togglePlay()"
      >
        <SLoading v-if="isLoading" class="size-[clamp(38px,5.4vh,52px)]" />
        <SIconSwap v-else :active="isPlaying" class="size-[clamp(38px,5.4vh,52px)]">
          <template #on>
            <svg viewBox="0 0 38 38" class="w-full h-full" fill="currentColor" aria-hidden="true">
              <rect x="5.5" y="2" width="10.4" height="34" rx="4.2" />
              <rect x="22.1" y="2" width="10.4" height="34" rx="4.2" />
            </svg>
          </template>
          <template #off><IconSpAmPlay /></template>
        </SIconSwap>
      </SButton>
      <SButton
        type="cover"
        variant="text"
        size="auto"
        class="shrink-0 p-1 inline-flex items-center justify-center text-white transition-transform duration-150 active:scale-90"
        :disabled="!hasTrack"
        @click="player.nextTrack()"
      >
        <IconSpAmForward class="size-[clamp(60px,8.6vh,86px)]" />
      </SButton>
      <SButton
        type="cover"
        variant="ghost"
        circle
        size="auto"
        :class="[
          'w-[18%] max-w-[clamp(44px,9vh,88px)] aspect-square amll-media-btn',
          repeatPressed ? 'amll-pressed' : '',
        ]"
        :disabled="fmMode"
        @click="onRepeatClick"
        @animationend="repeatPressed = false"
      >
        <IconLucideInfinity v-if="fmMode" class="size-[clamp(18px,2.4vh,30px)]" />
        <IconSpAmRepeatOne v-else-if="repeatMode === 'one'" class="size-[clamp(22px,2.9vh,40px)]" />
        <IconSpAmRepeatActive v-else class="size-[clamp(22px,2.9vh,40px)]" />
      </SButton>
    </div>

    <!-- 音量 -->
    <div
      v-if="!props.headerOnly"
      class="flex items-center"
      :class="
        props.portrait
          ? [
              props.controlsOnly && !props.spread ? '' : 'mb-[clamp(6px,0.9vh,11px)]',
              'gap-2.5 text-white/65',
            ]
          : 'gap-2.5 text-white/55'
      "
    >
      <IconSpAmSpeaker
        :class="props.portrait ? 'shrink-0 w-[10.5px] h-[15.5px]' : 'shrink-0 w-[9.5px] h-[14px]'"
      />
      <SSlider
        :model-value="volumePosition"
        :min="0"
        :max="1"
        :step="0.01"
        :track-height="props.portrait ? 7.5 : 8"
        :hover-track-height="props.portrait ? 13 : 20"
        class="apple-cover-slider flex-1"
        hide-thumb
        cover
        @change="player.setVolume(volumePositionToGain($event))"
      />
      <IconSpAmSpeakerMax
        :class="props.portrait ? 'shrink-0 w-[22px] h-[16px]' : 'shrink-0 w-[20px] h-[14.5px]'"
      />
    </div>
  </div>
  <PlaylistPickerDialog v-model:open="pickerOpen" :mode="pickerMode" :tracks="pickerTracks" />
</template>

<style>
/* 为歌名按语种显式绑定真实 Medium/Semibold 字体；使用精确 700 字重兜底 Windows 微软雅黑，彻底杜绝 DirectWrite 回退 400 */
@font-face {
  font-family: "SPlayerAppleTitle";
  font-weight: 700;
  font-style: normal;
  unicode-range: U+0000-024F, U+2000-206F;
  src:
    local("SF Pro Display Medium"),
    local("SFProDisplay-Medium"),
    local("SF Pro Text Semibold"),
    local("SFProText-Semibold"),
    local("Segoe UI Semibold"),
    local("SegoeUI-Semibold"),
    local("Inter Medium"),
    local("Helvetica Neue Medium");
}

@font-face {
  font-family: "SPlayerAppleTitle";
  font-weight: 700;
  font-style: normal;
  unicode-range: U+2E80-9FFF, U+3000-303F, U+F900-FAFF, U+FF00-FFEF;
  src:
    local("PingFang SC Semibold"),
    local("PingFangSC-Semibold"),
    local("Hiragino Sans GB W6"),
    local("Noto Sans CJK SC Bold"),
    local("NotoSansCJKsc-Bold"),
    local("Noto Sans SC Bold"),
    local("Source Han Sans SC Bold"),
    local("SourceHanSansSC-Bold"),
    local("Source Han Sans CN Bold"),
    local("HarmonyOS Sans SC Bold"),
    local("HarmonyOS_Sans_SC_Bold"),
    local("MiSans Semibold"),
    local("MiSans-Semibold"),
    local("MiSans Demibold"),
    local("Alibaba PuHuiTi 3.0 75 SemiBold"),
    local("Microsoft YaHei UI Bold"),
    local("MicrosoftYaHeiUI-Bold"),
    local("Microsoft YaHei Bold"),
    local("MicrosoftYaHei-Bold"),
    local("微软雅黑 Bold"),
    local("DengXian Bold"),
    local("PingFang SC Medium"),
    local("PingFangSC-Medium");
}

/* 跨三端统一进度条与音量条半透明通透质感（0.68 叠加在 0.22 底槽之上，有效白度约 0.75，柔和不刺眼） */
.apple-cover-slider.s-slider .s-slider-track {
  background-color: rgba(255, 255, 255, 0.22) !important;
}

.apple-cover-slider.s-slider .s-slider-fill {
  background-color: rgba(255, 255, 255, 0.68) !important;
}
</style>

<style scoped>
/* 歌名优先命中真实 Semibold/Bold 中文字体，确保视觉笔画明显厚实于下方 Regular 歌手名 */
.apple-title-weight {
  font-family:
    "SPlayerAppleTitle",
    "SF Pro Display",
    "PingFang SC",
    "Noto Sans CJK SC",
    "Source Han Sans SC",
    "Source Han Sans CN",
    "HarmonyOS Sans SC",
    "MiSans",
    "Microsoft YaHei UI",
    "Microsoft YaHei",
    sans-serif;
  font-weight: 700 !important;
  font-synthesis: weight;
  -webkit-font-smoothing: antialiased;
}

/* 进度条两侧时间数字：等宽 Medium 字重 + 柔和清晰白度，确保与音质徽章严格垂直居中 */
.apple-time-label {
  display: inline-flex;
  align-items: center;
  font-family:
    "SF Pro Text",
    "SF Pro Display",
    "Segoe UI Variable",
    "Segoe UI",
    -apple-system,
    BlinkMacSystemFont,
    sans-serif;
  font-weight: 500;
  line-height: 1;
  font-variant-numeric: tabular-nums;
  font-feature-settings: "tnum" 1;
  letter-spacing: 0.01em;
  color: rgba(255, 255, 255, 0.66);
  -webkit-font-smoothing: antialiased;
}

/* 竖屏时间数字适当降低不透明度，保留次要信息克制感 */
.apple-time-label--portrait {
  color: rgba(255, 255, 255, 0.58);
}

/* 剩余时间前导数学负号：与数字视觉中线齐平并留出清晰微距 */
.apple-time-minus {
  display: inline-block;
  margin-right: 0.06em;
  line-height: 1;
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
