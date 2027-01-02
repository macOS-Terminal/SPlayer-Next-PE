/** 用户选择的歌曲过渡模式 */
export type TransitionMode = "none" | "crossfade" | "automix" | "automix-pro";

/** AutoMix Pro 引擎预设档位 */
export type AutoMixProPresetId = "ios27_pro" | "ios27" | "ios26";

/** 原生输出流实际执行的接续方式 */
export type PlaybackTransitionMode = "gapless" | "crossfade" | "automix" | "automix-pro";

/** 提交给原生音频引擎的 AutoMix Pro 实时 DSP 链参数（音频回调零分配） */
export interface AutoMixProDspPlan {
  preset: AutoMixProPresetId;
  subBassSwap: boolean;
  subBassCrossoverHz: number;
  subBassDepth: number;
  filterSweep: boolean;
  sweepStartHz: number;
  sweepEndHz: number;
  sweepQ: number;
  loopEnabled: boolean;
  loopBeatMs: number;
  loopRepetitions: number;
  reverbWet: number;
  delayWet: number;
  delayMs: number;
  /** 前导效果窗占总过渡跨度的归一化比例（0~0.5，对应 firmware_timing 动态前导窗） */
  effectLeadRatio?: number;
  /** Outgoing 释放尾段占总过渡跨度的归一化比例（0~0.35，对应 endTime 后 1 小节扩散与回声消散段） */
  outgoingTailRatio?: number;
  /** 重叠起点后 300ms 前导高频衔接区占总过渡跨度的归一化比例（0~0.15） */
  preRollHandoffRatio?: number;
  /** 拍同步 outgoing 回声反馈系数（ios27 / ios27_pro = 0.32） */
  outgoingDelayFeedback?: number;
  /** 拍同步 outgoing 回声湿声权重（ios27 = 0.14，ios27_pro = 0.12，ios26 = 0） */
  outgoingDelayWet?: number;
  /** 拍同步 outgoing 回声延迟毫秒（= outgoing 拍长，有效区间 110–900ms） */
  outgoingDelayMs?: number;
  /** iOS 27 Pro 专属增强：对称响度匹配、歌词尾奏提前过渡、有无模型听感一致等，仅该预设开启 */
  enhanced?: boolean;
  /**
   * iOS 27 Pro 交接段局部响度匹配增益：以当前曲尾奏窗口与下一曲进入窗口的实际 RMS 差为基础，
   * 在 overlap 起点乘到下一曲总线上、并在 overlap 内平滑回到 1.0，避免下一曲以整曲电平突然压过上一曲尾奏
   */
  incomingEntryGain?: number;
}

/** 用户分别管理的分析模型和运行时 */
export type AutoMixComponentId = "beat" | "demucs" | "runtime";

/** 单个可下载组件的紧凑状态 */
export interface AutoMixModelStatus {
  id: AutoMixComponentId;
  state: "missing" | "downloading" | "ready" | "error" | "unsupported";
  received: number;
  total: number;
  error?: string;
  bytesPerSecond?: number;
}

/** 手动下载的 AutoMix 分析组件状态 */
export interface AutoMixComponentStatus {
  state: "missing" | "downloading" | "ready" | "error";
  models: AutoMixModelStatus[];
}

/** 临时分离音频，只在主进程和原生解码器之间传递路径 */
export interface AutoMixStemWindow {
  path: string;
  startMs: number;
  frames: number;
}

/** 首尾窗口的节拍证据，时间均为音源绝对毫秒 */
export interface AutoMixProfile {
  startMs: number;
  endMs: number;
  downbeats: number[];
  periodMs: number | null;
  stability: number;
  /** 可验证的局部匀速区间，不向残响或不规则前奏外推网格 */
  gridStartMs: number | null;
  gridEndMs: number | null;
  firstAudibleMs: number;
  lastAudibleMs: number;
  /** 相对窗口主体电平测得的边界，避免把微弱残响当作仍在演奏 */
  bodyEndMs: number;
  /** 最多四十秒、每一百毫秒一个 RMS 电平，仅用于当前有限窗口 */
  levels: number[];
  /** 与电平同一时间轴的十二维音级能量，不推断整首曲目的调性 */
  chroma: number[];
  /** 根据局部音色和能量变化测得的候选段落边界 */
  boundaries: number[];
}

/** 相对混音起点的音量交接区间，当前曲由一降至零，下一曲由零升至一 */
export interface AutoMixEnvelope {
  startMs: number;
  endMs: number;
}

/** 主进程提交给原生引擎的有限混音计划 */
export interface AutoMixPlan {
  outStartMs: number;
  inStartMs: number;
  durationMs: number;
  outgoingRate: number;
  /** 两个实际重叠窗口的电平比，在交接两端恢复原始增益 */
  levelRatio: number;
  /** 顺序为当前曲与下一曲各自的鼓、贝斯、人声、伴奏，均在音频回调按帧执行（AutoMix Pro 纯 DSP 模式可为空数组） */
  envelopes: AutoMixEnvelope[];
  /** 对拍乐句、短旋律交接或鼓不重叠的原速桥接 */
  strategy: "phrase" | "handoff" | "bridge";
  stems?: { outgoing: AutoMixStemWindow; incoming: AutoMixStemWindow };
  /** AutoMix Pro 实时 DSP 效果链配置，省略时沿用分轨混音路径 */
  proDsp?: AutoMixProDspPlan;
  /** 本次计划是否由端侧模型（Beat This! / Demucs）参与求解，仅用于诊断与日志 */
  modelBacked?: boolean;
  /** iOS 27 Pro 实际交接起点（含前导效果窗），供前端与原生 out_start 严格对齐 */
  armStartMs?: number;
}

/** 分轨窗口绑定前的声部编排 */
export type AutoMixArrangement = Omit<AutoMixPlan, "stems" | "proDsp">;

/** 随预载提交的 AutoMix 范围，不包含服务器凭据 */
export interface AutoMixPrepareOptions {
  mode: PlaybackTransitionMode;
  endMs?: number;
  /** AutoMix Pro 模式使用的预设档位 */
  proPreset?: AutoMixProPresetId;
  /** AutoMix Pro（iOS 27 Pro 档位）是否启用端侧 AI 模型 */
  proUseModels?: boolean;
}

/** 分析组件管理接口，不会在查询状态时自动下载 */
export interface AutoMixApi {
  /**
   * 查询组件文件的安装状态
   * @returns 模型和运行时的安装状态
   */
  getStatus(): Promise<AutoMixComponentStatus>;
  /**
   * 下载固定版本的模型与运行时
   * @param id - 组件标识
   * @returns 安装完成后的组件状态
   */
  download(id: AutoMixComponentId): Promise<AutoMixComponentStatus>;
  /** 取消当前下载 */
  cancelDownload(): Promise<void>;
  /** 订阅状态，返回解绑函数 */
  onStatus(callback: (status: AutoMixComponentStatus) => void): () => void;
}
