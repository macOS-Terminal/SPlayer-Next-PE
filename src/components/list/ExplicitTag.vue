<script setup lang="ts">
import { useSettingsStore } from "@/stores/settings";

withDefaults(
  defineProps<{
    /** 是否为脏词（Explicit）内容 */
    explicit?: boolean;
    /** 内容分级字段，兼容只有 contentRating 的数据源 */
    contentRating?: "clean" | "explicit" | null;
    /** 跟随歌词界面主题色显示，而非默认灰化 */
    tinted?: boolean;
  }>(),
  { explicit: false, contentRating: null, tinted: false },
);

const { t } = useI18n();
const settings = useSettingsStore();
</script>

<template>
  <!-- 用自绘徽章而不是 🅴 / ⓔ 字形：emoji 字体在部分发行版缺失或按彩色 emoji 渲染，
       会出现「开了脏标却看不到 E」的情况 -->
  <span
    v-if="(explicit || contentRating === 'explicit') && !settings.preset.hideExplicitTag"
    role="img"
    :aria-label="t('songList.explicitTagLabel')"
    :title="t('songList.explicitTagLabel')"
    class="explicit-badge shrink-0 self-center inline-flex items-center justify-center select-none"
    :class="tinted ? 'text-cover/85' : 'text-current opacity-70'"
  >
    <svg viewBox="0 0 16 16" aria-hidden="true" class="w-full h-full">
      <path
        fill="currentColor"
        fill-rule="evenodd"
        clip-rule="evenodd"
        d="M4 1h8a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H4a3 3 0 0 1-3-3V4a3 3 0 0 1 3-3Zm1 2.75v8.5h6v-1.6H6.75V8.8h3.5V7.2h-3.5V5.35H11v-1.6H5Z"
      />
    </svg>
  </span>
</template>

<style scoped>
.explicit-badge {
  width: 1em;
  height: 1em;
  vertical-align: -0.12em;
}
</style>
