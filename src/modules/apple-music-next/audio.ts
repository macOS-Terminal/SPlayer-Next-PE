type Vec4 = [number, number, number, number];

/** 原生三频段范围（Hz），区间判定为严格 low < freq <= high */
export const NATIVE_FREQUENCY_BANDS: readonly (readonly [number, number])[] = [
  [20, 300],
  [300, 3500],
  [3500, 24000],
];

/** 原生 recentSamples 权重数组（0x1e7bca3d0） */
export const NATIVE_SAMPLE_WEIGHTS = [0.1, 0.2, 0.3, 0.4] as const;

const ARM_MAXNM = (a: number, b: number): number => {
  if (Number.isNaN(a)) return b;
  if (Number.isNaN(b)) return a;
  return a > b ? a : b;
};

const ARM_MINNM = (a: number, b: number): number => {
  if (Number.isNaN(a)) return b;
  if (Number.isNaN(b)) return a;
  return a < b ? a : b;
};

const clamp01nm = (x: number): number => ARM_MINNM(1, ARM_MAXNM(0, x));

const f32 = Math.fround;

/**
 * iOS 27.3 SpectrumAnalysis 状态机精确复刻
 * 输入为原生 vDSP FFT 得到的三个频段功率占比之和 b0..b2 与功率总和 powerLevel（vDSP_sve 结果）
 * 输出 spectrumPower 为经过四样本加权、峰值保持衰减、每帧插值与五次 smootherstep 后的 float4
 */
export class SpectrumAnalysisState {
  /** 原生 intensity 字段（歌词背景 1.0，封面沉浸默认 0.2），供 BackdropStateModel 环境状态选择使用 */
  intensity = 0.2;

  /**
   * 频谱采样增益：原生实现把 intensity=0.2 直接乘进采样后再过峰值保持与五次 smootherstep，
   * 会把输出压到 ~0.005（封面态几乎不跳）；这里将采样包络与场景环境选择解耦，
   * 默认 1.0 让歌词页与沉浸封面页都保留完整的原生频谱包络律动，强度由 beatIntensity 统一控制。
   */
  analysisGain = 1.0;

  private smoothing = 0.5;

  private recentSamples: Vec4[] = [
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
    [0, 0, 0, 0],
  ];

  private target: Vec4 = [0, 0, 0, 0];

  private power: Vec4 = [0, 0, 0, 0];

  /**
   * 推入一次音频分析报告（等价于 sub_1cf47ad80 回调计算后派发到主队列的入队闭包）
   * 原生公式：dB = 20*log10(powerLevel)，v1 = (b0,b1,b2,1)*(dB/120) 后 v1[3]=dB，
   * 逐分量执行 fmaxnm(0)/fminnm(1) 再乘 intensity，然后删除下标 0 并追加到 recentSamples 末尾
   * @param bands - 三个频段的归一化功率占比 b0、b1、b2
   * @param powerLevel - FFT 功率谱总和（原生 powerLevel）
   * @param sensitivity - 灵敏度倍率，1 为原生标定
   */
  pushBandReport(
    bands: readonly [number, number, number],
    powerLevel: number,
    sensitivity = 1,
  ): void {
    const safePower = powerLevel > 0 && Number.isFinite(powerLevel) ? powerLevel : 0;
    const dB = safePower > 0 ? f32(20 * Math.log10(safePower)) : Number.NEGATIVE_INFINITY;
    const scale = f32(f32(dB / 120) * sensitivity);
    const raw: Vec4 = [f32(bands[0] * scale), f32(bands[1] * scale), f32(bands[2] * scale), dB];
    const sample: Vec4 = [
      f32(clamp01nm(raw[0]) * this.analysisGain),
      f32(clamp01nm(raw[1]) * this.analysisGain),
      f32(clamp01nm(raw[2]) * this.analysisGain),
      f32(clamp01nm(raw[3]) * this.analysisGain),
    ];
    this.recentSamples.shift();
    this.recentSamples.push(sample);
  }

  /**
   * 推入静音报告（原生分析器停止/暂停时清零各频段与 powerLevel 并立即回调全零）
   */
  pushSilenceReport(): void {
    this.pushBandReport([0, 0, 0], 0, 1);
  }

  /**
   * 清空全部历史样本、峰值保持目标与当前 power（用于初始化或强制重置）
   */
  reset(): void {
    for (let i = 0; i < 4; i++) {
      this.recentSamples[i] = [0, 0, 0, 0];
    }
    this.target = [0, 0, 0, 0];
    this.power = [0, 0, 0, 0];
  }

  /**
   * 设置帧间平滑度（0.5 严格对应原生每帧 0.5 线性插值）
   * @param value - 平滑度，夹在 0 到 0.95 之间
   */
  setSmoothing(value: number): void {
    if (Number.isFinite(value)) {
      this.smoothing = Math.min(0.95, Math.max(0, value));
    }
  }

  /**
   * 每帧更新（对应原生 audio_perframe 0x1cf47ac88）
   * decay = (0.98*t0, 0.99*t1, 0.999*t2, 0)，target = maxnm(decay, Σ w_i*s_i)，
   * power = power + 0.5*(target - power)
   */
  stepFrame(): void {
    const t = this.target;
    const decayed: Vec4 = [
      f32(t[0] - f32(t[0] / 50)),
      f32(t[1] - f32(t[1] / 100)),
      f32(t[2] - f32(t[2] / 1000)),
      0,
    ];
    const weighted: Vec4 = [0, 0, 0, 0];
    for (let i = 0; i < 4; i++) {
      const s = this.recentSamples[i];
      const w = NATIVE_SAMPLE_WEIGHTS[i];
      for (let lane = 0; lane < 4; lane++) {
        weighted[lane] = f32(weighted[lane] + f32(s[lane] * w));
      }
    }
    const nextTarget: Vec4 = [
      ARM_MAXNM(decayed[0], weighted[0]),
      ARM_MAXNM(decayed[1], weighted[1]),
      ARM_MAXNM(decayed[2], weighted[2]),
      ARM_MAXNM(decayed[3], weighted[3]),
    ];
    this.target = nextTarget;
    for (let lane = 0; lane < 4; lane++) {
      const alpha = this.smoothing === 0.5 ? 0.5 : f32(1 - this.smoothing);
      this.power[lane] = f32(
        this.power[lane] + f32(alpha * f32(nextTarget[lane] - this.power[lane])),
      );
    }
  }

  /**
   * 原生 spectrumPower getter（0x1cf47a6c0）：对 clamp01nm(power) 做 x^3*(6x^2-15x+10)
   * @returns 四分量 smootherstep 后的频谱能量
   */
  getSpectrumPower(): Vec4 {
    return [
      this.smootherstep(this.power[0]),
      this.smootherstep(this.power[1]),
      this.smootherstep(this.power[2]),
      this.smootherstep(this.power[3]),
    ];
  }

  private smootherstep(v: number): number {
    const x = clamp01nm(v);
    return f32(f32(f32(x * x) * x) * f32(f32(f32(6 * x) - 15) * x + 10));
  }
}
