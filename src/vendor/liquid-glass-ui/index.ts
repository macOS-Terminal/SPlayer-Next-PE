import "./liquid-glass-ui.css";
import lgModule from "./liquid-glass-ui.js";
import type LiquidGlassUIType from "./liquid-glass-ui.d";

export type * from "./liquid-glass-ui.d";

type LiquidGlassApi = typeof LiquidGlassUIType;

/**
 * 解析打包环境下的 LiquidGlassUI 运行时实例（兼容 ESM 与 UMD 全局挂载）
 * @returns LiquidGlassUI 库实例
 */
const resolveLiquidGlassApi = (): LiquidGlassApi => {
  const candidate = lgModule as unknown as Partial<LiquidGlassApi> | undefined;
  if (candidate && typeof candidate.init === "function") {
    return candidate as LiquidGlassApi;
  }
  const winGlobal = (globalThis as unknown as { LiquidGlassUI?: LiquidGlassApi }).LiquidGlassUI;
  if (winGlobal && typeof winGlobal.init === "function") {
    return winGlobal;
  }
  throw new Error("[liquid-glass-ui] 运行时实例加载失败");
};

export const LiquidGlassUI = resolveLiquidGlassApi();
export default LiquidGlassUI;
