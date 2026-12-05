export interface BilinearGaussianKernel {
  centerWeight: number;
  offsets: Float32Array;
  weights: Float32Array;
  tapCount: number;
}

/**
 * 基于连续高斯分布生成 1-texel 硬件双线性合并核（最多 maxPairs 对对称偏移）
 * 将相邻整数 texel 权重按 w = w1 + w2 与重心偏移合并为单次线性采样，保证全宽高比下无畸变平滑模糊
 * @param sigmaTex - 目标纹理空间内的标准差（单位：texel）
 * @param maxPairs - 单侧最大线性合并采样对数，默认 8（上限 17-tap）
 * @returns 归一化后的中心权重、双线性偏移与成对权重
 */
export const computeBilinearGaussianKernel = (
  sigmaTex: number,
  maxPairs = 8,
): BilinearGaussianKernel => {
  const safeMaxPairs = Math.max(1, Math.floor(maxPairs));
  const offsets = new Float32Array(safeMaxPairs);
  const weights = new Float32Array(safeMaxPairs);

  if (!Number.isFinite(sigmaTex) || sigmaTex <= 0.05) {
    return {
      centerWeight: 1,
      offsets,
      weights,
      tapCount: 0,
    };
  }

  const twoSigmaSq = 2 * sigmaTex * sigmaTex;
  const tapCount = Math.min(safeMaxPairs, Math.max(1, Math.ceil((sigmaTex * 2.5) / 2)));

  let sum = 1;
  for (let p = 0; p < tapCount; p++) {
    const i1 = 1 + p * 2;
    const i2 = i1 + 1;
    const w1 = Math.exp(-(i1 * i1) / twoSigmaSq);
    const w2 = Math.exp(-(i2 * i2) / twoSigmaSq);
    const w = w1 + w2;
    offsets[p] = w > 0 ? (i1 * w1 + i2 * w2) / w : i1;
    weights[p] = w;
    sum += 2 * w;
  }

  const invSum = 1 / sum;
  for (let p = 0; p < tapCount; p++) {
    weights[p] *= invSum;
  }

  return {
    centerWeight: invSum,
    offsets,
    weights,
    tapCount,
  };
};
