import type { AutoMixProPresetId } from "@shared/types/automix";

/**
 * 预设的端侧模型策略：
 * - `off`：永不读取 Beat This! / Demucs（iOS 26 纯 DSP）
 * - `required`：优先使用 Beat This! + Demucs，模型缺失时回退纯 DSP（iOS 27）
 * - `toggle`：由设置开关 `player.automixProUseModels` 决定（iOS 27 Pro）
 */
export type AutoMixModelPolicy = "off" | "required" | "toggle";

/** AutoMix Pro 单档预设参数（严格对齐 automix-engine 1.0.0 三预设规格） */
export interface AutoMixProPreset {
  id: AutoMixProPresetId;
  /** 允许对拍的最大 BPM 差值 */
  bpmDeltaMax: number;
  /** 时间拉伸倍率上限（1.08 = ±8%，1.16 = ±16%） */
  tempoScaleMax: number;
  /** 下一曲前奏保护时长（毫秒），避免跳过特征前奏 */
  introProtectionMs: number;
  /** 切入点激进度（0~1） */
  cueInAggression: number;
  /** 长段对拍融合最短时长（毫秒） */
  longBlendMinMs: number;
  /** 长段对拍融合最长时长（毫秒） */
  longBlendMaxMs: number;
  /** 固件动态时间规则：总过渡最大时长（毫秒，ios26=24s / ios27=22s / ios27_pro=30s） */
  maxTransitionDurationMs: number;
  /** 固件动态时间规则：最大允许交接小节数（ios26/ios27=8，ios27_pro=16） */
  maxBarCount: number;
  /** 固件动态时间规则：最小交接小节数 */
  minBarCount: number;
  /** 固件动态时间规则：距曲边界最大偏好偏移（毫秒） */
  maxBoundaryOffsetMs: number;
  /** 固件调度策略（ios26 = early_to_early，ios27/ios27_pro = late_to_early） */
  schedulingPolicy: "early_to_early" | "late_to_early";
  /** Outgoing 释放尾段拍数（1 小节 = 4 拍）与上下限（毫秒） */
  outgoingTailBeats: number;
  outgoingTailMinMs: number;
  outgoingTailMaxMs: number;
  /** 节奏或调性不兼容时的特效桥接时长（毫秒） */
  fxBridgeMs: number;
  /** 短交叉过渡回退时长（毫秒） */
  shortCrossfadeMs: number;
  /** 是否开启 150Hz Sub-Bass Swap 三段低频切换（ios27_pro） */
  subBassSwap: boolean;
  /** 低频切换分频点（Hz） */
  subBassCrossoverHz: number;
  /** 低频切换深度（0~1） */
  subBassDepth: number;
  /** 是否开启全局低通扫频（ios26 / ios27） */
  filterSweep: boolean;
  /** 扫频起始截止频率（Hz） */
  sweepStartHz: number;
  /** 扫频结束截止频率（Hz） */
  sweepEndHz: number;
  /** 扫频谐振 Q 值 */
  sweepQ: number;
  /** 是否允许节拍微循环 */
  loopEnabled: boolean;
  /** 循环重复次数（1 → 1/2 → 1/4） */
  loopRepetitions: number;
  /** 是否开启人声安全门控（人声活跃时禁止切循环） */
  vocalSafeFx: boolean;
  /** 允许触发循环的人声密度上限（0~1） */
  maxVocalDensityForLoop: number;
  /** 确定性微循环触发概率上限（0~1） */
  loopProbability: number;
  /** 混响尾音湿声比例 */
  reverbWet: number;
  /** 节拍同步延迟湿声比例 */
  delayWet: number;
  /** Outgoing 拍同步回声参数（延迟 = outgoing 拍长，限幅 110–900ms） */
  outgoingDelayBeats: number;
  outgoingDelayFeedback: number;
  outgoingDelayWet: number;
  outgoingDelayMinMs: number;
  outgoingDelayMaxMs: number;
  /** 仅在节奏/调性不兼容桥接时注入混响延迟 */
  fxOnlyForIncompatible: boolean;
  /** 端侧模型策略（Beat This! 节拍 + Demucs 四声部分离） */
  modelPolicy: AutoMixModelPolicy;
}

/** AutoMix Pro 三套洁净室预设表（默认 ios27_pro，严格对齐 automix-engine 1.0.0 TOML 校准表） */
export const AUTOMIX_PRO_PRESETS: Record<AutoMixProPresetId, AutoMixProPreset> = {
  ios27_pro: {
    id: "ios27_pro",
    bpmDeltaMax: 8,
    tempoScaleMax: 1.08,
    introProtectionMs: 12_000,
    cueInAggression: 0.7,
    longBlendMinMs: 8000,
    longBlendMaxMs: 16_000,
    maxTransitionDurationMs: 30_000,
    maxBarCount: 16,
    minBarCount: 2,
    maxBoundaryOffsetMs: 4000,
    schedulingPolicy: "late_to_early",
    outgoingTailBeats: 4,
    outgoingTailMinMs: 750,
    outgoingTailMaxMs: 2800,
    fxBridgeMs: 4000,
    shortCrossfadeMs: 5000,
    subBassSwap: true,
    subBassCrossoverHz: 150,
    subBassDepth: 0.85,
    filterSweep: false,
    sweepStartHz: 20_000,
    sweepEndHz: 12_000,
    sweepQ: 0.707,
    loopEnabled: true,
    loopRepetitions: 4,
    vocalSafeFx: true,
    maxVocalDensityForLoop: 0.08,
    loopProbability: 0.25,
    reverbWet: 0.05,
    delayWet: 0.04,
    outgoingDelayBeats: 1,
    outgoingDelayFeedback: 0.32,
    outgoingDelayWet: 0.12,
    outgoingDelayMinMs: 110,
    outgoingDelayMaxMs: 900,
    fxOnlyForIncompatible: true,
    modelPolicy: "toggle",
  },
  ios27: {
    id: "ios27",
    bpmDeltaMax: 7,
    tempoScaleMax: 1.08,
    introProtectionMs: 6000,
    cueInAggression: 0.45,
    longBlendMinMs: 4000,
    longBlendMaxMs: 8000,
    maxTransitionDurationMs: 22_000,
    maxBarCount: 8,
    minBarCount: 2,
    maxBoundaryOffsetMs: 3000,
    schedulingPolicy: "late_to_early",
    outgoingTailBeats: 4,
    outgoingTailMinMs: 750,
    outgoingTailMaxMs: 2800,
    fxBridgeMs: 4000,
    shortCrossfadeMs: 5000,
    subBassSwap: false,
    subBassCrossoverHz: 150,
    subBassDepth: 0,
    filterSweep: true,
    sweepStartHz: 14_000,
    sweepEndHz: 2800,
    sweepQ: 1.2,
    loopEnabled: true,
    loopRepetitions: 4,
    vocalSafeFx: false,
    maxVocalDensityForLoop: 1,
    loopProbability: 0.65,
    reverbWet: 0.18,
    delayWet: 0.12,
    outgoingDelayBeats: 1,
    outgoingDelayFeedback: 0.32,
    outgoingDelayWet: 0.14,
    outgoingDelayMinMs: 110,
    outgoingDelayMaxMs: 900,
    fxOnlyForIncompatible: true,
    modelPolicy: "required",
  },
  ios26: {
    id: "ios26",
    bpmDeltaMax: 12,
    tempoScaleMax: 1.16,
    introProtectionMs: 0,
    cueInAggression: 0.85,
    longBlendMinMs: 8000,
    longBlendMaxMs: 16_000,
    maxTransitionDurationMs: 24_000,
    maxBarCount: 8,
    minBarCount: 2,
    maxBoundaryOffsetMs: 4000,
    schedulingPolicy: "early_to_early",
    outgoingTailBeats: 4,
    outgoingTailMinMs: 750,
    outgoingTailMaxMs: 2800,
    fxBridgeMs: 0,
    shortCrossfadeMs: 5000,
    subBassSwap: false,
    subBassCrossoverHz: 150,
    subBassDepth: 0,
    filterSweep: true,
    sweepStartHz: 18_000,
    sweepEndHz: 3500,
    sweepQ: 0.9,
    loopEnabled: false,
    loopRepetitions: 0,
    vocalSafeFx: false,
    maxVocalDensityForLoop: 0,
    loopProbability: 0,
    reverbWet: 0,
    delayWet: 0,
    outgoingDelayBeats: 0,
    outgoingDelayFeedback: 0.3,
    outgoingDelayWet: 0,
    outgoingDelayMinMs: 110,
    outgoingDelayMaxMs: 900,
    fxOnlyForIncompatible: false,
    modelPolicy: "off",
  },
};

/**
 * 解析并回退到有效的 AutoMix Pro 预设配置
 * @param id - 预设标识，缺失或非法时回退 ios27_pro
 * @returns 对应的预设参数
 */
export const resolveAutoMixProPreset = (id?: AutoMixProPresetId): AutoMixProPreset =>
  (id && AUTOMIX_PRO_PRESETS[id]) || AUTOMIX_PRO_PRESETS.ios27_pro;

/**
 * 判断当前预设是否应该运行端侧模型
 * @param preset - 已解析的预设参数
 * @param proToggle - 设置页中 iOS 27 Pro 的模型开关
 * @returns 需要运行 Beat This! / Demucs 时为 true
 */
export const resolveAutoMixModelUse = (preset: AutoMixProPreset, proToggle: boolean): boolean =>
  preset.modelPolicy === "required" ? true : preset.modelPolicy === "toggle" ? proToggle : false;
