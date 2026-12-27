/** 参考机型标识（对应 iOS 27.3 24C69 固件型号） */
export type AppleMusicNextDeviceId = "iPhone19,7" | "iPad17,3" | "iPhone19,4";

/** 四种 Now Playing 背景场景状态 */
export type AppleMusicNextScene =
  "portraitLyrics" | "portraitArtwork" | "landscapeLyrics" | "landscapeArtwork";

/** 背景风格档位，对应原生 Backdrop.Style */
/** 仅保留与 iOS/iPadOS 27.3 原生一致的标准风格（移除灵动/expressive 风格） */
export type AppleMusicNextStyle = "standard";

/** 细节/性能档位，native 严格等于原生离屏与像素倍率 */
/** 仅保留与原生 Apple Music 一致的原生细节档 */
export type AppleMusicNextDetailLevel = "native";

/** 原生环境参数（对应 CompositeRenderer 内部 env 结构体） */
export interface AppleMusicNextNativeEnv {
  /** 是否宽屏（原生 .standard 下由 outputHeight < outputWidth 决定，.expressive 强制 false） */
  isWide: boolean;
  /** 饱和度基数 */
  saturation: number;
  /** 目标模糊半径（pt），每帧以 ±1.0 向当前 rotation.blurRadius 步进 */
  blurRadius: number;
  /** 运动速度倍率（.standard 为 1.0，.expressive 为 2.0） */
  motionSpeed: number;
  /** 次级图层缩放（.standard 为 0.7，.expressive 为 0.5） */
  secondaryLayerScale: number;
}

/** 单个场景的原生配置项 */
export interface AppleMusicNextSceneConfig {
  scene: AppleMusicNextScene;
  /** 对应 SpectrumAnalysis.intensity（歌词背景 1.0，封面沉浸 0.2） */
  intensity: number;
  /** 原生 isWide 判定参考值 */
  isWide: boolean;
  /** 原生 pinch.isWide，决定使用 wideMesh 还是 compactMesh */
  pinchIsWide: boolean;
  saturation: number;
  blurRadius: number;
  motionSpeed: number;
  secondaryLayerScale: number;
  whiteScrimAlpha: number;
  blackScrimAlphaDark: number;
  blackScrimAlphaLight: number;
  /** 实机 UI 层等效压暗梯度 [近端alpha, 远端alpha, 方向(0=水平左→右,1=垂直上→下), 歌词额外压暗] */
  crossfadeDuration: number;
  meshKind: "compact" | "wide";
  meshN: number;
}

/** 单参考机型完整配置表 */
export interface AppleMusicNextDeviceProfile {
  id: AppleMusicNextDeviceId;
  marketingName: string;
  boardConfig: string;
  ipswSha256: string;
  mediaCoreUISha256: string;
  envSelectAddress: string;
  display: {
    nativePixelWidth: number;
    nativePixelHeight: number;
    scale: number;
    pointWidth: number;
    pointHeight: number;
    innerPixelWidth?: number;
    innerPixelHeight?: number;
  };
  scenes: Record<AppleMusicNextScene, AppleMusicNextSceneConfig>;
}

/** 渲染与交互热更新参数，默认值严格对应原生 */
export interface AppleMusicNextParams {
  /** 场景标识，映射到原生 intensity 与宽高方向 */
  scene: AppleMusicNextScene;
  /** 背景风格，默认 standard */
  style: AppleMusicNextStyle;
  /** 流速倍率基准刻度，默认 2.5，2.5 对应原生 1× 流速 */
  flowSpeed: number;
  /** 是否启用音频节拍/跳动响应，默认 true（原生默认开启） */
  beatEnabled: boolean;
  /** 节拍灵敏度，缩放频段能量映射，默认 1.0 */
  beatSensitivity: number;
  /** 节拍跳动强度，缩放输出 spectrumPower，默认 1.0 */
  beatIntensity: number;
  /** 节拍平滑度 0..0.95，默认 0.5 对应原生每帧 0.5 线性插值 */
  beatSmoothing: number;
  /** 模糊强度倍率，默认 1.0 对应原生 blurRadius */
  blurStrength: number;
  /** 饱和度倍率，默认 1.0 对应原生 env.saturation */
  saturationScale: number;
  /** 遮罩浓度倍率，缩放原生 whiteScrimAlpha 与 blackScrimAlpha，默认 1.0 */
  scrimStrength: number;
  /** 扭曲/波形强度倍率，默认 1.0 对应原生 Pinch 网格形变 */
  warpStrength: number;
  /** 色彩分级（3D LUT）混合强度 0..1，默认 1.0 对应原生纯 LUT 输出 */
  colorGradingStrength: number;
  /** 细节/性能档位，默认 native */
  detailLevel: AppleMusicNextDetailLevel;
  /** 目标帧率上限，默认 60，<=0 表示跟随屏幕刷新率 */
  fps: number;
  /** 主画布分辨率倍率（相对 drawable 像素），native 档内部恒按 1.0 处理，默认 1 */
  renderScale: number;
  /** 切歌交叉淡化时长（秒），原生默认 0.8 */
  crossfadeDuration: number;
  /** 是否暂停（对应原生 _isPaused，暂停时不更新时间也不绘制） */
  paused: boolean;
  /** 页面是否可见，隐藏时停止 RAF 并释放 FFT */
  visible: boolean;
  /** 深色模式（决定 blackScrimAlpha 0.5 或 0.35），默认 true */
  darkMode: boolean;
  /** 减弱动态效果（对应 UIAccessibilityIsReduceMotionEnabled，基准步长降为 1/600） */
  reducedMotion: boolean;
  /** 强制指定参考机型，"auto" 时按屏幕比例/形态推断 */
  deviceProfile: AppleMusicNextDeviceId | "auto";
  /** 随机 Pinch 预设种子，用于替代原生 arc4random 的可复现选择 */
  presetSeed: number;
}

/** 性能与运行状态快照 */
export interface AppleMusicNextStats {
  /** 最近窗口平均帧率 */
  fps: number;
  /** 最近窗口平均单帧 CPU 提交耗时（毫秒） */
  cpuFrameMs: number;
  /** 累计绘制的帧数 */
  frameCount: number;
  /** 当前 drawable 宽度（像素） */
  drawableWidth: number;
  /** 当前 drawable 高度（像素） */
  drawableHeight: number;
  /** 当前 1/4 模糊离屏纹理宽度 */
  blurTargetWidth: number;
  /** 当前 1/4 模糊离屏纹理高度 */
  blurTargetHeight: number;
  /** 估算的 GPU 纹理显存占用（MB） */
  estimatedGpuMemoryMb: number;
  /** WebGL context 丢失次数 */
  contextLossCount: number;
  /** 是否正在使用静态回退 */
  fallback: boolean;
  /** 当前生效的设备配置 ID */
  activeDeviceId: AppleMusicNextDeviceId;
}

/** 外部音频源提供的一帧频谱快照（优先原生 4096 FFT 三频段，缺失时由宿主兼容层补齐） */
export interface AppleMusicNextAudioFrame {
  /** 三频段归一化功率占比 [低频 20–300Hz, 中频 300–3500Hz, 高频 3500–24000Hz] */
  bands: readonly [number, number, number];
  /** 线性功率谱总和 powerLevel */
  powerLevel: number;
  /** 单调递增的采样序号，相同序号不重复入队 */
  sequence: number;
}

/** 音频帧拉取器，返回 null 表示当前无有效音频数据 */
export type AppleMusicNextAudioSource = () => AppleMusicNextAudioFrame | null;

/** 渲染器初始化回调与配置选项 */
export interface AppleMusicNextOptions {
  /** 参数初始覆盖 */
  params?: Partial<AppleMusicNextParams>;
  /** 外部音频源，未提供时不产生节拍跳动（不会使用伪随机或歌词行脉冲） */
  audioSource?: AppleMusicNextAudioSource;
  /** 为音频源订阅新报告回调，页面隐藏停止 RAF 时由模块调用返回的清理函数释放订阅 */
  subscribeAudio?: (onReport: () => void) => () => void;
  /** 是否保留 WebGL 绘制缓冲（供离屏逐帧截图与视频录制使用，默认 false） */
  preserveDrawingBuffer?: boolean;
  /** 致命错误回调（创建失败或 context 恢复失败时触发，触发后模块进入静态回退） */
  onError?: (error: Error) => void;
}

/** 模块对外公开实例接口 */
export interface AppleMusicNextInstance {
  /** 初始化画布、GL 管线与事件监听（构造后自动调用，重复调用幂等） */
  init(): void;
  /**
   * 更新封面（支持 URL、HTMLImageElement、HTMLCanvasElement、ImageBitmap）
   * @param source - 封面来源，null 或空串时使用原生 systemGrayColor 占位纹理
   * @param animated - 是否执行 0.8s 原生交叉淡化，默认 true
   */
  setCover(
    source: string | HTMLImageElement | HTMLCanvasElement | ImageBitmap | null,
    animated?: boolean,
  ): void;
  /** 切换四状态场景（竖屏歌词、竖屏沉浸封面、横屏歌词、横屏沉浸封面） */
  setScene(scene: AppleMusicNextScene): void;
  /** 热更新任意参数，立即生效 */
  updateParams(partial: Partial<AppleMusicNextParams>): void;
  /** 通知播放器播放状态（用于暂停冻结与静音节拍归零） */
  setPlaying(playing: boolean, audioPlaying?: boolean): void;
  /** 手动按当前尺寸重算 drawable 与离屏目标 */
  resize(): void;
  /**
   * 手动渲染一帧（确定性同步推进指定仿真步数后绘制一次，不启动 RAF，供离线对齐、截图与逐帧视频录制使用）
   * @param advanceFrames - 绘制前先推进的 1/60s 仿真步数，默认 0 表示仅按当前状态重绘
   */
  renderNow(advanceFrames?: number): void;
  /** 获取性能与运行状态快照 */
  getStats(): AppleMusicNextStats;
  /** 释放全部 GL 资源、DOM、RAF、事件与音频订阅 */
  dispose(): void;
}
