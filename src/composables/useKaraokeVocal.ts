import { useSettingsStore } from "@/stores/settings";

/** K歌模式下最小人声增益（0% 即尽量消除中置人声） */
const MIN_VOCAL_GAIN = 0;

/** K歌开启时的默认导唱滑块位置 */
const DEFAULT_GUIDE_VOCAL_GAIN = 0.12;

/**
 * K歌人声分离控制（Apple Music Sing 风格：保留伴奏，实时将原唱从 0% 调至 100%）
 * @returns K歌开关、滑块值与控制方法
 */
export const useKaraokeVocal = () => {
  const settings = useSettingsStore();

  /** 是否启用 */
  const enabled = computed(() => settings.player.karaokeEnabled);
  /** 滑块最小值 */
  const minValue = computed(() => MIN_VOCAL_GAIN);
  /** 当前人声滑块值（0..1） */
  const sliderValue = computed(() =>
    Math.min(1, Math.max(MIN_VOCAL_GAIN, settings.player.karaokeVocalGain)),
  );
  /** 是否真的在改变声音（按钮高亮依据） */
  const active = computed(() => enabled.value && sliderValue.value < 0.999);

  /** 推送人声分离增益到音频引擎（低位滑块平滑收敛至严格静音并保持清晰人声频响） */
  const applyToEngine = async (): Promise<void> => {
    const perceivedGain = !enabled.value
      ? 1
      : sliderValue.value <= 0.02
        ? 0
        : Math.pow(sliderValue.value, 1.8);
    try {
      await window.api.player.setVocalIsolation(enabled.value && active.value, perceivedGain, 1);
    } catch {
      /* 引擎未就绪时忽略，下一次设置会重试 */
    }
  };

  watch([enabled, active, sliderValue], () => void applyToEngine(), { immediate: true });

  /**
   * 调整人声保留比例
   * @param value - 目标滑块值（0..1）
   */
  const setSliderValue = (value: number): void => {
    const clamped = Math.min(1, Math.max(MIN_VOCAL_GAIN, value));
    settings.player.karaokeVocalGain = clamped;
    settings.player.karaokeEnabled = true;
  };

  /** 切换 K歌开关；首次开启若为原曲满值则回到默认导唱比例 */
  const toggle = (): void => {
    const next = !settings.player.karaokeEnabled;
    settings.player.karaokeEnabled = next;
    if (next && settings.player.karaokeVocalGain >= 0.999) {
      settings.player.karaokeVocalGain = DEFAULT_GUIDE_VOCAL_GAIN;
    }
  };

  /** 关闭人声分离，恢复原曲与正常音量 */
  const disable = (): void => {
    settings.player.karaokeEnabled = false;
    settings.player.karaokeVocalGain = 1;
  };

  return {
    enabled,
    sliderValue,
    minValue,
    active,
    setSliderValue,
    toggle,
    disable,
    applyToEngine,
  };
};
