import { computed, onScopeDispose, ref, shallowRef, watch } from "vue";
import type { VocalBalanceState } from "@shared/types/vocalBalance";
import { useSettingsDialog } from "@/settings/useSettingsDialog";
import { useSettingsStore } from "@/stores/settings";
import { useStatusStore } from "@/stores/status";

/** K歌模式下最小人声比例（0% 对应纯伴奏） */
const MIN_VOCAL_LEVEL = 0;

/** 滑块底部纯伴奏死区 */
const SILENCE_DEADBAND = 0.015;

/** K歌开启时的默认导唱比例（对应人声平衡 -0.88） */
const DEFAULT_GUIDE_VOCAL_LEVEL = 0.12;

/** 开启状态下保持上游分离管线常热的最小偏向值 */
const ACTIVE_MIN_BALANCE = -0.01;

/**
 * 将 K歌滑块位置映射为上游人声平衡值（-1 为纯伴奏，0 为原声）
 * @param enabled - 是否处于 K歌模式
 * @param slider - 滑块位置（0..1）
 * @returns 上游人声平衡值（-1..0）
 */
export const mapKaraokeSliderToBalance = (enabled: boolean, slider: number): number => {
  if (!enabled) return 0;
  const clamped = Math.min(1, Math.max(MIN_VOCAL_LEVEL, slider));
  if (clamped <= SILENCE_DEADBAND) return -1;
  return Math.max(-1, Math.min(ACTIVE_MIN_BALANCE, clamped - 1));
};

/**
 * K歌人声分离控制，接入上游 AI 人声平衡引擎（window.api.vocalBalance）
 * @returns K歌开关、滑块值与控制方法
 */
export const useKaraokeVocal = () => {
  const settings = useSettingsStore();
  const status = useStatusStore();

  const vocalState = shallowRef<VocalBalanceState | null>(null);
  const enabled = ref(false);
  const sliderValue = ref(DEFAULT_GUIDE_VOCAL_LEVEL);
  const minValue = computed(() => MIN_VOCAL_LEVEL);
  const active = computed(() => enabled.value && sliderValue.value < 0.999);

  let lastGuideSlider = DEFAULT_GUIDE_VOCAL_LEVEL;
  let ipcInFlight = false;
  let pendingBalance: number | null = null;
  let lastSentKey = "";

  /**
   * 将主进程推送的人声平衡状态同步到本地 K歌滑块
   * @param snapshot - 主进程最新人声平衡快照
   */
  const syncFromSnapshot = (snapshot: VocalBalanceState): void => {
    vocalState.value = snapshot;
    if (ipcInFlight) return;
    if (snapshot.balance < -0.005) {
      enabled.value = true;
      const nextSlider = Math.max(MIN_VOCAL_LEVEL, Math.min(1, 1 + snapshot.balance));
      sliderValue.value = nextSlider;
      if (nextSlider < 0.985) lastGuideSlider = nextSlider;
    } else {
      enabled.value = false;
    }
  };

  /** 拉取主进程人声分离组件与当前平衡快照 */
  const refreshState = async (): Promise<VocalBalanceState | null> => {
    const api = window.api?.vocalBalance;
    if (!api) return null;
    try {
      const snapshot = await api.getState();
      syncFromSnapshot(snapshot);
      return snapshot;
    } catch {
      return null;
    }
  };

  if (window.api?.vocalBalance) {
    const unsubscribe = window.api.vocalBalance.onStateChanged(syncFromSnapshot);
    onScopeDispose(unsubscribe);
    void refreshState();
  }

  /** 串行合并队列：快速拖动时仅保留最新目标值，避免 IPC 乱序与积压 */
  const flushIpc = async (): Promise<void> => {
    const api = window.api?.vocalBalance;
    if (!api || ipcInFlight) return;
    ipcInFlight = true;
    try {
      while (pendingBalance !== null) {
        const next = pendingBalance;
        pendingBalance = null;
        const key = next.toFixed(4);
        if (key === lastSentKey) continue;
        try {
          await api.setBalance(next);
          lastSentKey = key;
        } catch {
          lastSentKey = "";
          const latest = await refreshState();
          if (next !== 0) {
            enabled.value = false;
            if (!settings.system?.system?.vocalSeparationEnabled) {
              useSettingsDialog().show("player", "vocalSeparationEnabled");
            } else if (latest && latest.component !== "ready") {
              status.vocalBalanceOpen = true;
            }
          }
        }
      }
    } finally {
      ipcInFlight = false;
      if (vocalState.value) syncFromSnapshot(vocalState.value);
    }
  };

  /**
   * 入队下发目标人声平衡值
   * @param balance - 上游人声平衡值（-1..0）
   */
  const queueBalance = (balance: number): Promise<void> => {
    pendingBalance = balance;
    return flushIpc();
  };

  /**
   * 校验上游人声分离开关与模型是否就绪，未就绪时引导至对应入口
   * @returns 是否可直接调节人声平衡
   */
  const ensureReady = async (): Promise<boolean> => {
    if (!settings.system?.system?.vocalSeparationEnabled) {
      useSettingsDialog().show("player", "vocalSeparationEnabled");
      return false;
    }
    const api = window.api?.vocalBalance;
    if (!api) return false;
    if (vocalState.value?.component === "ready") return true;
    const latest = await refreshState();
    if (latest?.component === "ready") return true;
    status.vocalBalanceOpen = true;
    return false;
  };

  /**
   * 按指定滑块值启用 K歌人声分离
   * @param targetSlider - 目标滑块位置（0..1）
   */
  const enableWithSlider = async (targetSlider: number): Promise<void> => {
    const ready = await ensureReady();
    if (!ready) {
      enabled.value = false;
      return;
    }
    const clamped = Math.min(1, Math.max(MIN_VOCAL_LEVEL, targetSlider));
    if (clamped < 0.985) lastGuideSlider = clamped;
    sliderValue.value = clamped;
    enabled.value = true;
    await queueBalance(mapKaraokeSliderToBalance(true, clamped));
  };

  /**
   * 调整人声保留比例
   * @param value - 目标滑块值（0..1）
   */
  const setSliderValue = (value: number): void => {
    const clamped = Math.min(1, Math.max(MIN_VOCAL_LEVEL, value));
    if (clamped < 0.985) lastGuideSlider = clamped;
    if (enabled.value) {
      sliderValue.value = clamped;
      void queueBalance(mapKaraokeSliderToBalance(true, clamped));
      return;
    }
    void enableWithSlider(clamped);
  };

  /** 切换 K歌开关；开启时回到上次导唱比例 */
  const toggle = async (): Promise<void> => {
    if (enabled.value) {
      disable();
      return;
    }
    await enableWithSlider(lastGuideSlider);
  };

  /** 关闭人声分离并恢复原曲 */
  const disable = (): void => {
    enabled.value = false;
    void queueBalance(0);
  };

  watch(
    () => Boolean(settings.system?.system?.vocalSeparationEnabled),
    (isEnabled) => {
      if (!isEnabled) {
        enabled.value = false;
        lastSentKey = "";
      } else {
        void refreshState();
      }
    },
  );

  return {
    enabled,
    sliderValue,
    minValue,
    active,
    setSliderValue,
    toggle,
    disable,
  };
};
