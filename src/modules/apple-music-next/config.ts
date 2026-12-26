import type {
  AppleMusicNextDeviceId,
  AppleMusicNextDeviceProfile,
  AppleMusicNextNativeEnv,
  AppleMusicNextParams,
  AppleMusicNextScene,
  AppleMusicNextSceneConfig,
  AppleMusicNextStyle,
} from "./types";

export const DEFAULT_PARAMS: AppleMusicNextParams = {
  scene: "portraitArtwork",
  style: "standard",
  flowSpeed: 2.5,
  beatEnabled: true,
  beatSensitivity: 1.0,
  beatIntensity: 1.0,
  beatSmoothing: 0.5,
  blurStrength: 1.0,
  saturationScale: 1.0,
  scrimStrength: 1.0,
  warpStrength: 1.0,
  colorGradingStrength: 1.0,
  detailLevel: "native",
  fps: 60,
  renderScale: 1.0,
  crossfadeDuration: 0.8,
  paused: false,
  visible: true,
  darkMode: true,
  reducedMotion: false,
  deviceProfile: "auto",
  presetSeed: 2703,
};

/** 原生常量：uniforms downsample 字段恒写 4.0 */
export const NATIVE_DOWNSAMPLE = 4;

/** 原生常量：warpMix 正弦时间除数（秒），周期 2π*3.5 ≈ 21.99s */
export const NATIVE_WARP_TIMING_SPEED = 3.5;

/** 原生常量：models 三个实例的 timeScale（秒/圈）与层级关系 */
export const NATIVE_MODEL_SPECS = [
  { timeScale: 120, parent: -1 },
  { timeScale: 70, parent: -1 },
  { timeScale: 90, parent: 0 },
] as const;

/** 原生初始状态：rotation.blurRadius 初值 80，displayScale 初值 1，rawTexMix 初值 0，field_ac 初值 0 */
export const NATIVE_INITIAL_BLUR_RADIUS = 80;

const IPSW_SHA256: Record<AppleMusicNextDeviceId, string> = {
  "iPhone19,7": "e057798f6fa3388ff4d535c2a381cb0046302932124af7d5dd0328275e6df4ff",
  "iPad17,3": "78495ab0a7c66f19f71caf95d462f6c6dca87fb1158feab85f128a68994b6bc6",
  "iPhone19,4": "7f506c080636afbe083c537b889dc566a40705b86aeb45f206c9bd7b2f240a68",
};

const MCU_SHA256: Record<AppleMusicNextDeviceId, string> = {
  "iPhone19,7": "db246d4b4b415e3cf8534963d4d1d7ba78685d1d7d0a5600ab453452fb80f62d",
  "iPad17,3": "4f68bfb1d71a5918c0c3db3157d00a6e82b90ebb83934857d1f57197aad74c6c",
  "iPhone19,4": "3a2aae94129ec0af9a73c46aa4ebd75216d5e7392ed3b8eece9b8a7549a25a01",
};

const ENV_ADDR: Record<AppleMusicNextDeviceId, string> = {
  "iPhone19,7": "0x1cf358758",
  "iPad17,3": "0x1d0abb3f0",
  "iPhone19,4": "0x1cf358758",
};

interface DeviceMeta {
  marketingName: string;
  boardConfig: string;
  display: AppleMusicNextDeviceProfile["display"];
  presetSeedOffset: number;
}

const DEVICE_META: Record<AppleMusicNextDeviceId, DeviceMeta> = {
  "iPhone19,7": {
    marketingName: "iPhone 18 Pro Max",
    boardConfig: "v64sap",
    display: {
      nativePixelWidth: 1320,
      nativePixelHeight: 2868,
      scale: 3,
      pointWidth: 440,
      pointHeight: 956,
    },
    presetSeedOffset: 107,
  },
  "iPad17,3": {
    marketingName: "iPad Pro 13-inch (M5)",
    boardConfig: "j820ap",
    display: {
      nativePixelWidth: 2064,
      nativePixelHeight: 2752,
      scale: 2,
      pointWidth: 1032,
      pointHeight: 1376,
    },
    presetSeedOffset: 211,
  },
  "iPhone19,4": {
    marketingName: "iPhone Duo",
    boardConfig: "v68ap",
    display: {
      nativePixelWidth: 1398,
      nativePixelHeight: 2034,
      scale: 3,
      pointWidth: 466,
      pointHeight: 678,
      innerPixelWidth: 2007,
      innerPixelHeight: 2853,
    },
    presetSeedOffset: 307,
  },
};

/**
 * 原生 env_select 的纯函数复刻（0x1cf358758，iPad17,3 对应 0x1d0abb3f0）
 * .expressive 固定 saturation=2.4、blurRadius=50、motionSpeed=2.0、secondaryLayerScale=0.5 且 isWide=false
 * .standard 下由 intensity==1.0（歌词态）与 isWide（宽高方向）共同决定四组数值
 * @param style - 背景风格档位
 * @param intensity - SpectrumAnalysis 当前 intensity
 * @param drawableWidth - 渲染目标像素宽度
 * @param drawableHeight - 渲染目标像素高度
 * @returns 当前环境结构体参数
 */
export const computeNativeEnv = (
  style: AppleMusicNextStyle,
  intensity: number,
  drawableWidth: number,
  drawableHeight: number,
): AppleMusicNextNativeEnv => {
  if (style === "expressive") {
    return {
      isWide: false,
      saturation: 2.4,
      blurRadius: 50,
      motionSpeed: 2.0,
      secondaryLayerScale: 0.5,
    };
  }
  const isWide = drawableHeight < drawableWidth;
  const isBehindLyrics = intensity === 1.0;
  let saturation: number;
  let blurRadius: number;
  if (isBehindLyrics) {
    saturation = isWide ? 2.4 : 2.0;
    blurRadius = isWide ? 120 : 85;
  } else {
    saturation = isWide ? 2.9 : 2.4;
    blurRadius = isWide ? 200 : 160;
  }
  return {
    isWide,
    saturation,
    blurRadius,
    motionSpeed: 1.0,
    secondaryLayerScale: 0.7,
  };
};

const buildSceneConfig = (
  scene: AppleMusicNextScene,
  intensity: number,
  isWide: boolean,
): AppleMusicNextSceneConfig => {
  const env = computeNativeEnv("standard", intensity, isWide ? 2 : 1, isWide ? 1 : 2);
  return {
    scene,
    intensity,
    isWide,
    pinchIsWide: isWide,
    saturation: env.saturation,
    blurRadius: env.blurRadius,
    motionSpeed: env.motionSpeed,
    secondaryLayerScale: env.secondaryLayerScale,
    whiteScrimAlpha: 0.1,
    blackScrimAlphaDark: 0.5,
    blackScrimAlphaLight: 0.35,
    crossfadeDuration: 0.8,
    meshKind: isWide ? "wide" : "compact",
    meshN: isWide ? 8 : 5,
  };
};

const SCENE_KEYS: AppleMusicNextScene[] = [
  "portraitLyrics",
  "portraitArtwork",
  "landscapeLyrics",
  "landscapeArtwork",
];

const buildDeviceProfile = (id: AppleMusicNextDeviceId): AppleMusicNextDeviceProfile => {
  const meta = DEVICE_META[id];
  const scenes: Record<AppleMusicNextScene, AppleMusicNextSceneConfig> = {
    portraitLyrics: buildSceneConfig("portraitLyrics", 1.0, false),
    portraitArtwork: buildSceneConfig("portraitArtwork", 0.2, false),
    landscapeLyrics: buildSceneConfig("landscapeLyrics", 1.0, true),
    landscapeArtwork: buildSceneConfig("landscapeArtwork", 0.2, true),
  };
  return {
    id,
    marketingName: meta.marketingName,
    boardConfig: meta.boardConfig,
    ipswSha256: IPSW_SHA256[id],
    mediaCoreUISha256: MCU_SHA256[id],
    envSelectAddress: ENV_ADDR[id],
    display: meta.display,
    scenes,
  };
};

/** 三台参考机型的完整原生配置表（数值源自 iOS 27.3 固件，跨设备 diff 已证明数值一致但构建/地址/参考几何不同） */
export const DEVICE_PROFILES: Record<AppleMusicNextDeviceId, AppleMusicNextDeviceProfile> = {
  "iPhone19,7": buildDeviceProfile("iPhone19,7"),
  "iPad17,3": buildDeviceProfile("iPad17,3"),
  "iPhone19,4": buildDeviceProfile("iPhone19,4"),
};

export const DEVICE_PROFILE_IDS: AppleMusicNextDeviceId[] = [
  "iPhone19,7",
  "iPad17,3",
  "iPhone19,4",
];

/**
 * 获取指定场景对应的目标 intensity（isBehindLyrics）
 * @param scene - 场景标识
 * @returns 歌词页 1.0，封面沉浸页 0.2
 */
export const getSceneIntensity = (scene: AppleMusicNextScene): number =>
  scene === "portraitLyrics" || scene === "landscapeLyrics" ? 1.0 : 0.2;

/**
 * 确定性种子哈希（mulberry32 初始状态混合），为不同机型与网格类型生成稳定种子
 * @param baseSeed - 用户或默认基础种子
 * @param salt - 附加盐值
 * @returns 32 位无符号整数种子
 */
export const mixSeed = (baseSeed: number, salt: number): number => {
  let h = (baseSeed ^ salt) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d);
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b);
  return (h ^ (h >>> 16)) >>> 0;
};

/**
 * 从种子确定 0..maxInclusive 的整数索引，替代原生 arc4random 保证跨会话可复现
 * @param seed - 32 位种子
 * @param maxInclusive - 最大可选索引（闭区间）
 * @returns 选中的预设索引
 */
export const selectPresetIndex = (seed: number, maxInclusive: number): number => {
  let state = (seed || 1) >>> 0;
  state = (state + 0x6d2b79f5) >>> 0;
  let t = state;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  const rand = ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  return Math.min(maxInclusive, Math.floor(rand * (maxInclusive + 1)));
};

/**
 * 根据设备参考种子取得 compact 与 wide 网格的默认预设索引（原生在 5 组中独立随机各选一次）
 * @param deviceId - 参考机型标识
 * @param baseSeed - 基础种子
 * @returns compact 与 wide 预设索引
 */
export const getDefaultPresetIndices = (
  deviceId: AppleMusicNextDeviceId,
  baseSeed: number,
): { compact: number; wide: number } => {
  const salt = DEVICE_META[deviceId].presetSeedOffset;
  return {
    compact: selectPresetIndex(mixSeed(baseSeed, salt), 4),
    wide: selectPresetIndex(mixSeed(baseSeed, salt + 1), 4),
  };
};

/**
 * 自动推断参考机型配置表
 * 固件证据表明三台机型 .standard 数值一致，自动推断主要用于选择参考几何、预设种子和参考屏幕 scale
 * @param aspect - 宽高比（宽/高）
 * @param isCoarsePointer - 是否触控/移动形态设备
 * @returns 推断的参考机型标识
 */
export const inferDeviceProfileId = (
  aspect: number,
  isCoarsePointer = false,
): AppleMusicNextDeviceId => {
  const portraitAspect = aspect < 1 ? aspect : 1 / aspect;
  if (isCoarsePointer && portraitAspect > 0.63 && portraitAspect < 0.74) {
    return "iPhone19,4";
  }
  if (portraitAspect >= 0.71 && portraitAspect <= 0.8 && isCoarsePointer) {
    return "iPad17,3";
  }
  if (aspect >= 1 && isCoarsePointer) {
    return "iPad17,3";
  }
  return "iPhone19,7";
};

/**
 * 获取某机型某场景的原生配置项（4×3 矩阵访问入口）
 * @param deviceId - 参考机型标识
 * @param scene - 场景标识
 * @returns 场景配置项
 */
export const getDeviceSceneConfig = (
  deviceId: AppleMusicNextDeviceId,
  scene: AppleMusicNextScene,
): AppleMusicNextSceneConfig => DEVICE_PROFILES[deviceId].scenes[scene];

/**
 * 宿主四状态场景判定：沉浸封面在横竖屏均生效，非沉浸且有歌词时进入歌词页
 * @param hasLyric - 当前曲目是否有可显示歌词
 * @param immersive - 宿主是否处于沉浸封面形态（横竖屏均生效，直接对应封面页场景）
 * @param landscape - 当前容器或视口是否为横屏
 * @returns 四状态之一
 */
export const resolveAppleMusicNextScene = (
  hasLyric: boolean,
  immersive: boolean,
  landscape: boolean,
): AppleMusicNextScene => {
  const lyricsMode = hasLyric && !immersive;
  if (landscape) return lyricsMode ? "landscapeLyrics" : "landscapeArtwork";
  return lyricsMode ? "portraitLyrics" : "portraitArtwork";
};

export { SCENE_KEYS };
