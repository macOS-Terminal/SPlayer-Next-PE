import { useSettingsStore } from "@/stores/settings";

/** K歌模式下最小人声增益（0% 即尽量消除中置人声） */
const MIN_VOCAL_GAIN = 0;

/** 滑块底部严格静音死区（在此之上连续 C1 过渡，消除跳变） */
const SILENCE_DEADBAND = 0.015;

/** K歌开启时的默认导唱滑块位置 */
const DEFAULT_GUIDE_VOCAL_GAIN = 0.12;

interface VocalIpcPayload {
  enabled: boolean;
  vocalGain: number;
  accompanimentGain: number;
}

/**
 * 将滑块位置映射为连续感知人声增益（底部死区严格静音，过渡无阶跃）
 * @param enabled - 是否处于 K歌模式
 * @param slider - 滑块位置（0..1）
 * @returns 线性人声增益（0..1）
 */
export const mapKaraokeSliderToGain = (enabled: boolean, slider: number): number => {
  if (!enabled) return 1;
  const clamped = Math.min(1, Math.max(MIN_VOCAL_GAIN, slider));
  if (clamped <= SILENCE_DEADBAND) return 0;
  const normalized = (clamped - SILENCE_DEADBAND) / (1 - SILENCE_DEADBAND);
  return Math.pow(normalized, 1.8);
};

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

  /** IPC 串行合并队列：快速拖动时只保留最新目标值，避免并发乱序与主进程积压 */
  let ipcInFlight = false;
  let pendingPayload: VocalIpcPayload | null = null;
  let lastSentKey = "";

  const flushIpc = async (): Promise<void> => {
    if (ipcInFlight) return;
    ipcInFlight = true;
    try {
      while (pendingPayload) {
        const next = pendingPayload;
        pendingPayload = null;
        const key = `${next.enabled ? 1 : 0}:${next.vocalGain.toFixed(5)}:${next.accompanimentGain.toFixed(3)}`;
        if (key === lastSentKey) continue;
        try {
          await window.api.player.setVocalIsolation(
            next.enabled,
            next.vocalGain,
            next.accompanimentGain,
          );
          lastSentKey = key;
        } catch {
          /* 引擎未就绪时清空缓存键，下一次设置会重试 */
          lastSentKey = "";
        }
      }
    } finally {
      ipcInFlight = false;
    }
  };

  /** 推送人声分离增益到音频引擎（保持 K歌管线常热，拖到 100% 不重置 STFT） */
  const applyToEngine = async (): Promise<void> => {
    const perceivedGain = mapKaraokeSliderToGain(enabled.value, sliderValue.value);
    pendingPayload = {
      enabled: enabled.value,
      vocalGain: perceivedGain,
      accompanimentGain: 1,
    };
    await flushIpc();
  };

  watch([enabled, sliderValue], () => void applyToEngine(), { immediate: true });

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
