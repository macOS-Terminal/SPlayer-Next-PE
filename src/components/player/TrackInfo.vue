<script setup lang="ts">
import { useMediaStore } from "@/stores/media";
import { useAlbumCoversStore } from "@/stores/albumCovers";
import { useSettingsStore } from "@/stores/settings";
import ExplicitTag from "@/components/list/ExplicitTag.vue";
import { usePlayerResources } from "@/components/player/usePlayerResources";
import { openGlassContextMenuAt } from "@/composables/useLiquidGlassWidget";
import { getValidArtists } from "@shared/utils/track";
import { setPlayerExpanded } from "@/services/playerTransition";
import { toast } from "@/composables/useToast";
import IconCheck from "~icons/lucide/check";

withDefaults(
  defineProps<{
    /** 紧凑模式 */
    compact?: boolean;
  }>(),
  { compact: false },
);

const { t } = useI18n();
const media = useMediaStore();
const albumCovers = useAlbumCoversStore();
const settings = useSettingsStore();
const isLiquidGlass = computed(() => settings.appearance.uiStyle === "liquidGlass");

/** 当前歌曲中可展示的歌手 */
const artists = computed(() => getValidArtists(media.track?.artists));

const { artistTarget, isArtistLinkable, goToResource } = usePlayerResources(toRef(media, "track"));

/** 右键底部播放封面弹出多版本封面切换浮层 */
const coverMenuOpen = ref(false);
const coverOptions = computed(() => albumCovers.getCovers(media.track));
const activeCoverId = computed(() => albumCovers.getActiveCoverId(media.track));
let closeGlassCoverMenu: (() => void) | null = null;

watch(
  () => media.track?.id,
  () => {
    coverMenuOpen.value = false;
    closeGlassCoverMenu?.();
    closeGlassCoverMenu = null;
  },
);

onBeforeUnmount(() => {
  closeGlassCoverMenu?.();
  closeGlassCoverMenu = null;
});

/** 转义 HTML 文本与属性 */
const escapeHtml = (value: string): string =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** 格式化封面版本标题 */
const getCoverOptionLabel = (option: (typeof coverOptions.value)[number]): string =>
  option.kind === "motion" || option.id === "motion"
    ? t("songList.context.motionCover")
    : option.variantCode
      ? t("songList.context.altCover", { code: option.variantCode })
      : t("songList.context.mainCover");

/** 右键专辑封面触发多版本切换菜单 */
const handleCoverContextMenu = async (event: MouseEvent): Promise<void> => {
  const current = media.track;
  if (!current) return;
  const list = await albumCovers.ensureLoaded(current);
  if (list.length <= 1) return;

  if (isLiquidGlass.value) {
    const activeId = albumCovers.getActiveCoverId(current);
    const titleText = escapeHtml(t("songList.context.switchAlbumCover"));
    closeGlassCoverMenu = openGlassContextMenuAt(event.clientX, event.clientY, {
      preferUp: true,
      width: 232,
      headerHtml: `<div style="font-size:12px;font-weight:600;opacity:0.78;">${titleText}</div>`,
      items: list.map((opt) => {
        const label = getCoverOptionLabel(opt);
        const safeUrl = escapeHtml(opt.url);
        return {
          label: opt.id === activeId ? `${label}  ✓` : label,
          value: opt.id,
          icon: `<img src="${safeUrl}" style="width:20px;height:20px;border-radius:4px;object-fit:cover;display:block;" alt="" />`,
        };
      }),
      onSelect: (chosen) => {
        const target = list.find((opt) => opt.id === chosen.value);
        if (target) selectAlbumCover(target);
      },
    });
    return;
  }

  coverMenuOpen.value = true;
};

const selectAlbumCover = (option: (typeof coverOptions.value)[number]): void => {
  const current = media.track;
  if (!current) return;
  albumCovers.selectCover(current, option);
  coverMenuOpen.value = false;
  const label =
    option.kind === "motion" || option.id === "motion"
      ? t("songList.context.motionCover")
      : option.variantCode
        ? t("songList.context.altCover", { code: option.variantCode })
        : t("songList.context.mainCover");
  toast.success(t("songList.toast.coverSwitched", { label }));
};
</script>

<template>
  <div class="flex items-center min-w-0" :class="compact ? 'gap-2' : 'gap-3'">
    <!-- 封面（支持数字专辑右键多封面切换） -->
    <SPopover
      v-model:open="coverMenuOpen"
      trigger="manual"
      side="top"
      align="start"
      :side-offset="10"
      content-class="lg-menu-content !p-1.5 min-w-44 bg-surface-bright text-on-surface"
    >
      <template #trigger>
        <div
          class="relative shrink-0 rounded-lg overflow-hidden cursor-pointer group"
          :class="compact ? 'size-10 shadow-sm' : 'size-14'"
          @click="setPlayerExpanded(true)"
          @contextmenu.prevent="handleCoverContextMenu"
        >
          <SImg :src="media.track?.cover" class="size-full rounded-lg" data-player-cover="bar" />
          <div
            data-player-cover-overlay
            class="absolute inset-0 z-10 flex items-center justify-center bg-black/0 group-hover:bg-black/40 transition-colors duration-200"
          >
            <IconLucideChevronUp
              class="text-white opacity-0 group-hover:opacity-100 transition-opacity duration-200"
              :class="compact ? 'size-4.5' : 'size-6'"
            />
          </div>
        </div>
      </template>
      <div class="flex flex-col gap-0.5">
        <div class="px-2 py-1 text-xs font-medium text-on-surface-variant/70">
          {{ t("songList.context.switchAlbumCover") }}
        </div>
        <button
          v-for="opt in coverOptions"
          :key="opt.id"
          type="button"
          class="appearance-none border-0 outline-none flex items-center gap-2.5 w-full px-2 py-1.5 rounded-lg text-sm cursor-pointer transition-colors text-left"
          :class="
            opt.id === activeCoverId
              ? 'bg-primary/15 text-primary font-medium'
              : 'bg-transparent text-on-surface hover:bg-on-surface/10'
          "
          @click="selectAlbumCover(opt)"
        >
          <SImg :src="opt.url" class="size-7 rounded shrink-0" />
          <span class="flex-1 truncate">
            {{
              opt.kind === "motion" || opt.id === "motion"
                ? t("songList.context.motionCover")
                : opt.variantCode
                  ? t("songList.context.altCover", { code: opt.variantCode })
                  : t("songList.context.mainCover")
            }}
          </span>
          <IconCheck v-if="opt.id === activeCoverId" class="size-4 text-primary shrink-0" />
        </button>
      </div>
    </SPopover>
    <!-- 歌曲信息 -->
    <Transition name="slide-left" mode="out-in">
      <div v-if="media.track" :key="media.track.id" class="min-w-0 flex-1">
        <div class="flex items-center gap-1 min-w-0">
          <SMarquee
            fit
            class="min-w-0"
            :class="
              compact ? 'font-medium text-sm leading-tight' : 'font-bold text-base leading-snug'
            "
          >
            {{ media.track.title }}
          </SMarquee>
          <ExplicitTag
            v-if="media.track.contentRating === 'explicit' || media.track.explicit"
            :explicit="true"
            :content-rating="media.track.contentRating"
            class="text-on-surface-variant"
            :class="compact ? 'text-[14px]' : 'text-[16px]'"
          />
          <span
            v-else-if="media.track.contentRating === 'clean'"
            class="shrink-0 self-center px-1 rounded text-[9px] leading-[14px] font-bold border border-solid text-on-surface-variant/60 border-on-surface-variant/25 select-none"
            title="Clean"
          >
            Clean
          </span>
          <slot name="title-trailing" />
        </div>
        <PlayerBarLyric :compact="compact">
          <div
            key="artist"
            class="text-on-surface-variant truncate"
            :class="compact ? 'text-xs leading-tight mt-0.5' : 'text-sm mt-1'"
          >
            <template v-if="artists.length">
              <template v-for="(artist, i) in artists" :key="`${artist.id ?? ''}-${i}`">
                <span
                  :class="
                    isArtistLinkable(artist)
                      ? 'cursor-pointer transition-opacity hover:opacity-70'
                      : ''
                  "
                  @click.stop="goToResource(artistTarget(artist))"
                >
                  {{ artist.name }}
                </span>
                <span v-if="i < artists.length - 1" class="mx-0.5 opacity-50">/</span>
              </template>
            </template>
            <span v-else class="opacity-50">{{ $t("playlist.unknownArtist") }}</span>
          </div>
        </PlayerBarLyric>
      </div>
    </Transition>
  </div>
</template>
