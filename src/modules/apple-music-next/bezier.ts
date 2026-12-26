const NEWTON_ITERATIONS = 8;
const NEWTON_MIN_SLOPE = 1e-6;
const SUBDIVISION_PRECISION = 1e-7;
const MAX_BISECTION_ITERATIONS = 30;

const bezierCoordinate = (t: number, p1: number, p2: number): number => {
  const mt = 1 - t;
  return 3 * mt * mt * t * p1 + 3 * mt * t * t * p2 + t * t * t;
};

const bezierDerivative = (t: number, p1: number, p2: number): number => {
  const mt = 1 - t;
  return 3 * mt * mt * p1 + 6 * mt * t * (p2 - p1) + 3 * t * t * (1 - p2);
};

/**
 * 构造与 CAMediaTimingFunction 等价的单位三次贝塞尔求值函数
 * 先以 Newton-Raphson 求 t 使 x(t)=input，收敛失败时二分回退
 * @param x1 - 第一个控制点横坐标
 * @param y1 - 第一个控制点纵坐标
 * @param x2 - 第二个控制点横坐标
 * @param y2 - 第二个控制点纵坐标
 * @returns 输入进度到缓动进度的映射函数
 */
export const createCubicBezier = (
  x1: number,
  y1: number,
  x2: number,
  y2: number,
): ((input: number) => number) => {
  const solveT = (input: number): number => {
    let t = input;
    for (let i = 0; i < NEWTON_ITERATIONS; i++) {
      const x = bezierCoordinate(t, x1, x2) - input;
      if (Math.abs(x) < SUBDIVISION_PRECISION) return t;
      const d = bezierDerivative(t, x1, x2);
      if (Math.abs(d) < NEWTON_MIN_SLOPE) break;
      t -= x / d;
    }
    let lo = 0;
    let hi = 1;
    t = input;
    for (let i = 0; i < MAX_BISECTION_ITERATIONS; i++) {
      const x = bezierCoordinate(t, x1, x2);
      if (Math.abs(x - input) < SUBDIVISION_PRECISION) break;
      if (input > x) lo = t;
      else hi = t;
      t = (lo + hi) * 0.5;
    }
    return Math.min(1, Math.max(0, t));
  };

  return (input: number): number => {
    if (input <= 0) return 0;
    if (input >= 1) return 1;
    return bezierCoordinate(solveT(input), y1, y2);
  };
};

/** 原生 textureTransitionMix 曲线（init 0x1cf3584e0，控制点 0, 0, 0.3, 1） */
export const solveTextureTransitionMix = createCubicBezier(0, 0, 0.3, 1);

/** 原生 pinchMix 曲线（init 0x1cf358520，控制点 0.42, 0, 0.58, 1） */
export const solvePinchMix = createCubicBezier(0.42, 0, 0.58, 1);
