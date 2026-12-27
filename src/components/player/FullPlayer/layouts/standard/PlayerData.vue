<script setup lang="ts">
import type { SSelectOption } from "@/components/ui/SSelect.vue";
import { useMediaStore } from "@/stores/media";
import ExplicitTag from "@/components/list/ExplicitTag.vue";
import { useStatusStore } from "@/stores/status";
import { useSettingsStore } from "@/stores/settings";
import { ALL_PLATFORMS } from "@shared/types/platform";
import {
  getPlayerQualityLabel,
  getQualityLevel,
  isDolbyAtmosQuality,
  shouldShowPlayerQualityBadge,
} from "@/utils/quality";
import losslessBadgeUrl from "@/assets/icons/lossless-badge.svg?url";
import hiresLosslessBadgeUrl from "@/assets/icons/hires-lossless-badge.svg?url";
import { canNavigateToResource, type ResourceNavigationTarget } from "@/utils/navigate";
import { getValidArtists } from "@shared/utils/track";
import { usePlayerResources } from "@/components/player/usePlayerResources";

const { t } = useI18n();

const props = withDefaults(
  defineProps<{
    /** 对齐方式 */
    align?: "center" | "left" | "right";
    /** 简单模式 */
    simple?: boolean;
  }>(),
  {
    align: "center",
    simple: false,
  },
);

const media = useMediaStore();
const status = useStatusStore();
const settings = useSettingsStore();

/** 加载中的歌曲 */
const displayTrack = computed(() => media.track ?? status.currentTrack);
const artists = computed(() => getValidArtists(displayTrack.value?.artists));

/** 歌词来源偏好下拉选项，与设置页共用同一份选项列表，避免两处选项不一致 */
const lyricSourceOptions = computed<SSelectOption[]>(() => [
  { value: "auto", label: t("settings.lyricSourcePreference.auto") },
  ...ALL_PLATFORMS.map((platform) => ({
    value: platform,
    label: t(`settings.lyricSourcePreference.${platform}`),
  })),
  { value: "self", label: t("settings.lyricSourcePreference.self") },
]);

/** 当前歌曲是否手动选择过歌词，此时来源偏好不生效 */
const manualPicked = ref(false);

// 歌词每次重新加载（切歌、应用或恢复手动选择）都会变，借此刷新
watch(
  () => media.activeLyric,
  async () => {
    const track = media.track;
    const picked = track ? Boolean(await window.api.lyrics.getManualMatch(toRaw(track))) : false;
    if (track === media.track) manualPicked.value = picked;
  },
  { immediate: true },
);

const { artistTarget, albumTarget, isArtistLinkable, isAlbumLinkable, goToResource } =
  usePlayerResources(displayTrack, true);

/** 来源标签 */
const sourceLabel = computed(() => {
  if (displayTrack.value?.cloud) return "CLOUD";
  const source = displayTrack.value?.source;
  if (!source) return "LOCAL";
  if (source === "local") return "LOCAL";
  if (source === "streaming") return "STREAMING";
  return source.toUpperCase();
});

/** 音质等级标签 */
const quality = computed(() => media.detail?.quality ?? displayTrack.value?.quality);
const qualityLevel = computed(() => getQualityLevel(quality.value));
const qualityLabel = computed(() => getPlayerQualityLabel(quality.value));
/** 是否为杜比全景声（显示 Dolby Logo） */
const isDolby = computed(() => isDolbyAtmosQuality(quality.value));
/** 无损与高解析度无损对应的完整徽章图资源 */
const losslessBadgeSrc = computed(() => {
  if (qualityLevel.value === "hi-res") return hiresLosslessBadgeUrl;
  if (qualityLevel.value === "lossless") return losslessBadgeUrl;
  return null;
});
/** 仅展示杜比全景声、无损与高解析度无损 */
const showQualityBadge = computed(() => shouldShowPlayerQualityBadge(quality.value));

/** 歌词格式标签 */
const lyricLabel = computed(() => media.activeLyric?.format.toUpperCase() ?? "NO-LRC");

/** 专辑文本 */
const albumText = computed(() => displayTrack.value?.album?.name ?? "");

/** 当前实际加载歌曲的播放来源 */
const playbackSource = computed(() => media.playbackContext);
const playbackSourceTarget = computed<ResourceNavigationTarget | null>(() => {
  const context = playbackSource.value;
  const name = context?.originName?.trim();
  if (!context || !name || context.originType === "track") return null;
  if (context.originType === "page") {
    return { type: "page", id: context.originId, name };
  }
  if (!context.provider) return null;
  return {
    type: context.originType,
    source: context.provider,
    serverId: displayTrack.value?.serverId,
    id: context.originId,
    name,
  };
});
const playbackSourceText = computed(() => playbackSourceTarget.value?.name ?? "");
const isPlaybackSourceLinkable = computed(() =>
  playbackSourceTarget.value ? canNavigateToResource(playbackSourceTarget.value) : false,
);

const alignItems = computed(() => {
  if (props.align === "left") return "items-start";
  if (props.align === "right") return "items-end";
  return "items-center";
});
</script>

<template>
  <div
    v-if="displayTrack"
    class="w-full flex flex-col gap-[0.5em] overflow-x-clip overflow-y-visible px-2"
    style="font-size: clamp(12px, calc(14 / 1080 * 100vh), 16px)"
    :class="alignItems"
  >
    <!-- 标题 -->
    <SMarquee fit class="max-w-full text-[2em] font-semibold leading-tight">
      {{ displayTrack.title }}
      <ExplicitTag
        :explicit="displayTrack.explicit"
        :content-rating="displayTrack.contentRating"
        tinted
        class="ml-1 text-[0.6em]"
      />
    </SMarquee>
    <!-- 副标题/注释 -->
    <div
      v-if="!simple && displayTrack.comment"
      class="max-w-full text-[1.4em] text-cover/40 truncate"
    >
      {{ displayTrack.comment }}
    </div>
    <!-- 元信息标签行 -->
    <div class="flex items-center gap-1.5 text-[1em] my-1 text-cover/60">
      <span
        class="inline-flex items-center justify-center leading-none px-1.5 py-1.2 rounded-md border border-solid border-cover/30"
      >
        {{ sourceLabel }}
      </span>
      <span
        v-if="displayTrack.contentRating === 'clean'"
        class="inline-flex items-center justify-center leading-none px-1.5 py-1.2 rounded-md border border-solid border-cover/30"
        title="Clean"
      >
        CLEAN
      </span>
      <span
        v-if="showQualityBadge"
        class="inline-flex items-center leading-none cursor-pointer transition-opacity hover:opacity-95"
        @click="status.audioInfoOpen = true"
      >
        <template v-if="isDolby">
          <IconSpDolbyAtmos
            class="h-[0.94em] w-[6.66em] translate-y-[0.04em] shrink-0 text-white/[0.58]"
            aria-label="Dolby Atmos"
          />
        </template>
        <img
          v-else-if="losslessBadgeSrc"
          :src="losslessBadgeSrc"
          :alt="qualityLabel"
          decoding="async"
          draggable="false"
          class="block h-[1.42em] w-auto shrink-0 select-none"
        />
      </span>
      <STooltip
        v-if="manualPicked"
        :content="t('player.lyricMatch.preferenceIgnored')"
        :side-offset="8"
        side="top"
        cover
      >
        <span
          class="inline-flex items-center justify-center leading-none px-1.5 py-1.2 rounded-md border border-solid border-cover/30"
        >
          {{ lyricLabel }}
        </span>
      </STooltip>
      <SPopselect
        v-else
        v-model="settings.lyric.lyricSourcePreference"
        :options="lyricSourceOptions"
        side="top"
        :side-offset="8"
        cover
      >
        <template #trigger>
          <span
            class="inline-flex items-center justify-center leading-none px-1.5 py-1.2 rounded-md border border-solid border-cover/30 cursor-pointer transition-colors hover:border-cover/60"
          >
            {{ lyricLabel }}
          </span>
        </template>
      </SPopselect>
    </div>
    <!-- 歌手 -->
    <div class="max-w-full flex items-center gap-1.5 text-[1.2em] text-cover/60">
      <IconLucideMic class="shrink-0 translate-y-px text-cover/40" />
      <span class="truncate">
        <template v-if="artists.length">
          <template v-for="(artist, index) in artists" :key="`${artist.id ?? ''}-${index}`">
            <span
              :class="
                isArtistLinkable(artist) ? 'cursor-pointer transition-colors hover:text-cover' : ''
              "
              @click="goToResource(artistTarget(artist))"
            >
              {{ artist.name }}
            </span>
            <span v-if="index < artists.length - 1" class="mx-0.5 opacity-50">/</span>
          </template>
        </template>
        <span v-else class="opacity-50">{{ t("playlist.unknownArtist") }}</span>
      </span>
    </div>
    <!-- 专辑 -->
    <div v-if="albumText" class="max-w-full flex items-center gap-1.5 text-[1.2em] text-cover/60">
      <IconLucideDisc3 class="shrink-0 translate-y-px text-cover/40" />
      <span
        class="truncate"
        :class="isAlbumLinkable ? 'cursor-pointer transition-colors hover:text-cover' : ''"
        @click="goToResource(albumTarget)"
      >
        {{ albumText }}
      </span>
    </div>
    <!-- 播放来源 -->
    <div
      v-if="!simple && settings.player.showPlaybackSource && playbackSourceText"
      class="max-w-full flex items-center gap-1.5 text-[1.2em] text-cover/60"
    >
      <IconLucideLink2 class="shrink-0 translate-y-px text-cover/40" />
      <span
        class="truncate"
        :class="isPlaybackSourceLinkable ? 'cursor-pointer transition-colors hover:text-cover' : ''"
        @click="goToResource(playbackSourceTarget)"
      >
        {{ playbackSourceText }}
      </span>
    </div>
  </div>
</template>
