import { SpectrumAnalysisState } from "./audio";
import { solvePinchMix, solveTextureTransitionMix } from "./bezier";
import {
  computeNativeEnv,
  NATIVE_DOWNSAMPLE,
  NATIVE_INITIAL_BLUR_RADIUS,
  NATIVE_MODEL_SPECS,
  NATIVE_WARP_TIMING_SPEED,
} from "./config";
import type { AppleMusicNextNativeEnv, AppleMusicNextParams, AppleMusicNextStyle } from "./types";

const clampInt16 = (v: number): number => Math.min(32767, Math.max(-32768, Math.trunc(v)));

/** 一帧完整 uniform 快照（语义对应原生 368B Uniforms 结构体，用户倍率已在原生默认值下恒为 1 时保持严格原值） */
export interface ComputedUniforms {
  time: number;
  /** 当前经 ±1.0 步进后的 rotation.blurRadius（pt） */
  blurRadiusCurrent: number;
  viewMatrix: Float32Array;
  modelMatrices: Float32Array;
  modelTimeScales: Float32Array;
  textureTransitionMix: number;
  warpMix: number;
  pinchMix: number;
  downsample: number;
  width: number;
  height: number;
  saturation: number;
  whiteScrimAlpha: number;
  blackScrimAlpha: number;
  spectrumPower: [number, number, number, number];
  env: AppleMusicNextNativeEnv;
}

/**
 * CompositeRenderer 的 CPU 侧状态与过渡机
 * 时序与原生 update_uniforms（0x1cf35a88c）和 step_transitions（0x1cf35aaa0）一致：
 * time += dt * env.motionSpeed -> audio_perframe -> step_transitions(2*dt) -> 组装 uniform 字段
 */
export class BackdropStateModel {
  readonly spectrum = new SpectrumAnalysisState();

  /** 当前风格，默认 standard */
  style: AppleMusicNextStyle = "standard";

  /** 运动时间累计值（秒） */
  time = 0;

  /** 原始封面过渡进度（对应 ivar 0x988），初值 0 */
  rawTexMix = 0;

  /** Pinch 过渡内部进度（对应 ivar 0x990 field_ac），歌词态递增到 1、沉浸态递减到 0 */
  fieldAc = 0;

  /** rotation.blurRadius 当前值，初值 80.0，向 env.blurRadius 每帧 ±1.0 步进 */
  blurRadius = NATIVE_INITIAL_BLUR_RADIUS;

  /** crossfadeDuration（Float32），默认 0.8 */
  crossfadeDuration = Math.fround(0.8);

  /** 封面切换时需要在下一次绘制前将 outputTexture 快照复制到 destTexture 的标志 */
  pendingBlitToDest = false;

  private viewMatrix = new Float32Array(16);
  private modelMatrices = new Float32Array(48);
  private modelTimeScales = new Float32Array(3);

  constructor(initialIntensity = 0.2) {
    this.spectrum.intensity = initialIntensity;
    this.fieldAc = initialIntensity === 1.0 ? 1 : 0;
    this.rawTexMix = 1;
  }

  /**
   * 设置 isBehindLyrics 对应的原生 intensity（1.0 歌词页 / 0.2 沉浸封面页）
   * 对应原生 isBehindLyrics setter（0x1cf357128）与 Host.setIntensity：立即写入 SpectrumAnalysis.intensity 并触发 env_select
   * @param value - 目标 intensity
   */
  setIntensity(value: number): void {
    this.spectrum.intensity = Math.fround(value);
  }

  /**
   * 设置背景风格（.standard / .expressive），风格改变时立即吸附 rotation.blurRadius 与 models
   * @param style - 风格档位
   * @param drawableWidth - 当前 drawable 像素宽度
   * @param drawableHeight - 当前 drawable 像素高度
   */
  setStyle(style: AppleMusicNextStyle, drawableWidth: number, drawableHeight: number): void {
    if (this.style === style) return;
    this.style = style;
    const env = computeNativeEnv(
      this.style,
      this.spectrum.intensity,
      drawableWidth,
      drawableHeight,
    );
    this.blurRadius = env.blurRadius;
  }

  /**
   * 原生 setImage 应用状态机入口：标记源纹理切换与交叉淡化起点
   * 对应 sub_1cf358d64：rawTexMix = animated ? 0 : 1，并设置 blitToDest
   * @param animated - 是否交叉淡化
   */
  beginImageTransition(animated: boolean): void {
    this.rawTexMix = animated ? 0 : 1;
    this.pendingBlitToDest = animated;
  }

  /**
   * 更新 crossfadeDuration（原生 Float32，非正数回退默认 0.8）
   * @param seconds - 秒数
   */
  setCrossfadeDuration(seconds: number): void {
    if (Number.isFinite(seconds) && seconds > 0) {
      this.crossfadeDuration = Math.fround(seconds);
    }
  }

  /**
   * 消费 blitToDest 标志（渲染器在 Pass 1 之前调用，返回 true 时需先快照 outputTexture 到 destTexture）
   * @returns 本次绘制是否需要执行快照复制
   */
  consumeBlitToDest(): boolean {
    const need = this.pendingBlitToDest;
    this.pendingBlitToDest = false;
    return need;
  }

  /**
   * 按原生固定步长推进一个仿真帧并计算 uniform 快照
   * 原生 draw 回调每帧传入固定 dt = 1/60（减弱动态为 1/600），flowSpeed=2.5 时流速系数恰为 1.0
   * flowSpeed 只缩放 time 累计（同时驱动旋转角度与 warpMix 呼吸），不改变切歌过渡、模糊步进与音频衰减速度
   * @param dt - 原生基准固定步长（非减弱动态 1/60，减弱动态 1/600）
   * @param isDarkMode - 是否深色模式
   * @param drawableWidth - drawable 像素宽度
   * @param drawableHeight - drawable 像素高度
   * @param params - 当前用户参数（倍率在默认 1.0、flowSpeed 2.5 下不改变任何原生数值）
   * @returns 本帧完整 uniform 数据
   */
  advance(
    dt: number,
    isDarkMode: boolean,
    drawableWidth: number,
    drawableHeight: number,
    params: AppleMusicNextParams,
  ): ComputedUniforms {
    const env = computeNativeEnv(
      this.style,
      this.spectrum.intensity,
      drawableWidth,
      drawableHeight,
    );

    const flowFactor = params.flowSpeed / 2.5;
    this.time = Math.fround(
      this.time + Math.fround(Math.fround(dt * env.motionSpeed) * flowFactor),
    );
    this.spectrum.setSmoothing(params.beatSmoothing);
    this.spectrum.stepFrame();

    const cd = this.crossfadeDuration > 0 ? this.crossfadeDuration : Math.fround(0.8);
    const step = Math.fround(Math.fround(2 * dt) / cd);
    this.rawTexMix = Math.min(1, this.rawTexMix + step);
    if (this.spectrum.intensity !== 1.0) {
      this.fieldAc = Math.max(0, this.fieldAc - step);
    } else {
      this.fieldAc = Math.min(1, this.fieldAc + step);
    }

    if (env.blurRadius > this.blurRadius) {
      this.blurRadius += 1;
    } else if (env.blurRadius < this.blurRadius) {
      this.blurRadius -= 1;
    }

    const w = Math.max(0, drawableWidth);
    const h = Math.max(1e-3, drawableHeight);
    const aspect = Math.fround(w / h);
    const s2 = aspect < 1 ? Math.fround(1 / aspect) : 1;
    const s0 = aspect < 1 ? 1 : aspect;
    this.viewMatrix.set([s2, 0, 0, 0, 0, s0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

    const s = env.secondaryLayerScale;
    this.modelMatrices.set(
      [
        1.4,
        0,
        0,
        0,
        0,
        1.4,
        0,
        0,
        0,
        0,
        1,
        0,
        0,
        0,
        0,
        1,
        s,
        0,
        0,
        0,
        0,
        s,
        0,
        0,
        0,
        0,
        1,
        0,
        -0.25,
        0.15,
        0,
        1,
        s,
        0,
        0,
        0,
        0,
        s,
        0,
        0,
        0,
        0,
        1,
        0,
        0.7,
        0.7,
        0,
        1,
      ],
      0,
    );
    for (let i = 0; i < 3; i++) {
      this.modelTimeScales[i] = NATIVE_MODEL_SPECS[i].timeScale;
    }

    const rawSpectrum = this.spectrum.getSpectrumPower();
    const beatScale = params.beatEnabled ? params.beatIntensity : 0;
    // 原生 SpectrumAnalysis.intensity 在封面态为 0.2，会把三频段幅度整体压低 5 倍；
    // 桌面端按 1/intensity 补偿后再乘 beatIntensity，保留原生 alpha=0.5 包络与着色器增益系数，
    // 使背景跳动在沉浸封面态与歌词态都清晰可见且不会过冲
    const intensityComp =
      this.spectrum.intensity > 0 ? Math.min(5, 1 / this.spectrum.intensity) : 1;
    const beatGain = beatScale * intensityComp;
    const spectrumPower: [number, number, number, number] = [
      Math.min(1, rawSpectrum[0] * beatGain),
      Math.min(1, rawSpectrum[1] * beatGain),
      Math.min(1, rawSpectrum[2] * beatGain),
      Math.min(1, rawSpectrum[3] * beatGain),
    ];

    return {
      time: this.time,
      blurRadiusCurrent: this.blurRadius,
      viewMatrix: this.viewMatrix,
      modelMatrices: this.modelMatrices,
      modelTimeScales: this.modelTimeScales,
      textureTransitionMix: solveTextureTransitionMix(this.rawTexMix),
      warpMix: 0.5 * (Math.sin(Math.fround(this.time / Math.fround(NATIVE_WARP_TIMING_SPEED))) + 1),
      pinchMix: solvePinchMix(this.fieldAc),
      downsample: NATIVE_DOWNSAMPLE,
      width: clampInt16(w),
      height: clampInt16(h),
      saturation: env.saturation * params.saturationScale,
      whiteScrimAlpha: 0.1 * params.scrimStrength,
      blackScrimAlpha: (isDarkMode ? 0.5 : 0.35) * params.scrimStrength,
      spectrumPower,
      env,
    };
  }
}
