import { describe, expect, it } from "vitest";
import { computeBilinearGaussianKernel } from "./blur-kernel";

describe("computeBilinearGaussianKernel", () => {
  it("当 sigmaTex <= 0.05 或非有限数时退化为单位冲击核", () => {
    for (const bad of [0, 0.05, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const kernel = computeBilinearGaussianKernel(bad, 8);
      expect(kernel.centerWeight).toBe(1);
      expect(kernel.tapCount).toBe(0);
      expect(kernel.offsets.length).toBe(8);
      expect(kernel.weights.length).toBe(8);
    }
  });

  it("权重归一化严格等于 1，且随偏移单调递减", () => {
    for (const sigma of [1.2, 4.5, 6.8, 12.0]) {
      const kernel = computeBilinearGaussianKernel(sigma, 8);
      expect(kernel.tapCount).toBeGreaterThanOrEqual(1);
      expect(kernel.tapCount).toBeLessThanOrEqual(8);

      let total = kernel.centerWeight;
      for (let i = 0; i < kernel.tapCount; i++) {
        total += 2 * kernel.weights[i];
        expect(kernel.offsets[i]).toBeGreaterThan(1 + i * 2);
        expect(kernel.offsets[i]).toBeLessThanOrEqual(2 + i * 2);
        if (i > 0) {
          expect(kernel.weights[i]).toBeLessThanOrEqual(kernel.weights[i - 1]);
          expect(kernel.offsets[i]).toBeGreaterThan(kernel.offsets[i - 1]);
        }
      }
      expect(total).toBeCloseTo(1, 5);
    }
  });
});
