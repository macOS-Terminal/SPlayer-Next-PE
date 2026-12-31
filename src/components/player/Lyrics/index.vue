<script setup lang="ts">
import type { LyricLine } from "lyric-kit";

import { useSettingsStore } from "@/stores/settings";

const props = withDefaults(
  defineProps<{
    /** 歌词行数据数组 */
    lyricLines: LyricLine[];
    /** 初始播放时间（毫秒） */
    initialTime?: number;
    /** 是否正在播放 */
    playing?: boolean;
    /** 覆盖逐行模糊开关（不传时跟随全局设置） */
    enableBlur?: boolean;
    /** 竖屏布局模式（收低非当前行不透明度以突出当前句焦点） */
    portrait?: boolean;
    /** 可选激活行对齐上限（限制焦点位置上移以呈现多行渐进虚化层次） */
    alignPositionCap?: number;
  }>(),
  {
    initialTime: 0,
    playing: false,
    enableBlur: undefined,
    portrait: false,
    alignPositionCap: undefined,
  },
);

const emit = defineEmits<{
  (e: "seek", timeMs: number): void;
  (e: "ready"): void;
}>();

const settings = useSettingsStore();

type LyricEngineInstance = {
  setCurrentTime: (time: number, isSeeking?: boolean) => void;
  freeze: () => void;
  resume: () => void;
};

const activeEngineRef = shallowRef<LyricEngineInstance | null>(null);

/** 歌词引擎按需加载 */
const AMLLLyrics = defineAsyncComponent(() => import("./AMLLLyrics.vue"));
const DefaultLyrics = defineAsyncComponent(() => import("./DefaultLyrics.vue"));

const springConfig = computed(() => ({
  mass: settings.lyric.springMass,
  damping: settings.lyric.springDamping,
  stiffness: settings.lyric.springStiffness,
}));

const effectiveAlignPosition = computed(() => {
  const cap = props.alignPositionCap ?? (props.portrait ? 0.18 : 1);
  return Math.min(settings.lyric.alignPosition, cap);
});

const setCurrentTime = (time: number, isSeeking = false) => {
  activeEngineRef.value?.setCurrentTime(time, isSeeking);
};

const freeze = () => {
  activeEngineRef.value?.freeze();
};

const resume = () => {
  activeEngineRef.value?.resume();
};

defineExpose({
  setCurrentTime,
  freeze,
  resume,
});
</script>

<template>
  <AMLLLyrics
    v-if="settings.lyric.engine === 'amll'"
    ref="activeEngineRef"
    :lyric-lines="props.lyricLines"
    :initial-time="props.initialTime"
    :playing="props.playing"
    :align-position="effectiveAlignPosition"
    :word-fade-width="settings.lyric.wordFadeWidth"
    :hide-passed-lines="settings.lyric.hidePassedLines"
    :enable-blur="props.enableBlur ?? settings.lyric.enableBlur"
    :portrait="props.portrait"
    :show-translation="settings.lyric.showTranslation"
    :show-ruby="settings.lyric.showRuby"
    :show-pinyin="settings.lyric.chineseRuby"
    :show-romanization="settings.lyric.showRomanization"
    :show-word-romanization="settings.lyric.showWordRomanization"
    :bg-always-below="settings.lyric.bgAlwaysBelow"
    @seek="emit('seek', $event)"
    @ready="emit('ready')"
  >
    <template #bottom>
      <slot name="bottom">
        <LyricCredit />
      </slot>
    </template>
  </AMLLLyrics>
  <DefaultLyrics
    v-else
    ref="activeEngineRef"
    :lyric-lines="props.lyricLines"
    :initial-time="props.initialTime"
    :playing="props.playing"
    :align-position="effectiveAlignPosition"
    :word-fade-width="settings.lyric.wordFadeWidth"
    :spring-config="springConfig"
    :alignment="settings.lyric.alignment"
    :inactive-alpha="
      props.portrait
        ? 0.28
        : settings.lyric.lyricBlendMode === 'apple-music'
          ? 0.36
          : settings.lyric.inactiveAlpha
    "
    :hide-passed-lines="settings.lyric.hidePassedLines"
    :enable-blur="props.enableBlur ?? settings.lyric.enableBlur"
    :enable-word-highlight="settings.lyric.enableWordHighlight"
    :enable-float-animation="settings.lyric.enableFloatAnimation"
    :enable-emphasize-effect="settings.lyric.enableEmphasizeEffect"
    :enable-scale="settings.lyric.enableScale"
    :bg-always-below="settings.lyric.bgAlwaysBelow"
    :enable-balanced-wrap="settings.lyric.enableBalancedWrap"
    :show-translation="settings.lyric.showTranslation"
    :show-ruby="settings.lyric.showRuby"
    :show-pinyin="settings.lyric.chineseRuby"
    :show-romanization="settings.lyric.showRomanization"
    :show-word-romanization="settings.lyric.showWordRomanization"
    @seek="emit('seek', $event)"
    @ready="emit('ready')"
  >
    <template #bottom>
      <slot name="bottom">
        <LyricCredit />
      </slot>
    </template>
  </DefaultLyrics>
</template>
