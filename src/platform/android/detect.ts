import type { AndroidFormFactor, AndroidOrientation } from "./types";

/** Android 平板最小宽度断点（与 Android 官方 sw600dp 保持一致） */
export const ANDROID_TABLET_MIN_SHORTEST_EDGE_DP = 600;

/**
 * 检测当前运行环境是否为 Android（原生 WebView / Capacitor / Android UA）
 * @param win - 目标 Window 对象，默认为当前全局 window
 * @returns 是否处于 Android 环境
 */
export const isAndroidEnvironment = (
  win: Window | undefined = typeof window !== "undefined" ? window : undefined,
): boolean => {
  if (!win) return false;
  if (win.SPlayerAndroid) return true;
  if (win.Capacitor?.getPlatform?.() === "android") return true;
  if (win.document?.documentElement?.dataset?.platform === "android") return true;
  const ua = win.navigator?.userAgent ?? "";
  return /Android/i.test(ua);
};

/**
 * 按最短边 sw600dp 标准判定当前窗口属于 Android 手机还是平板形态
 * @param width - 视口逻辑宽度
 * @param height - 视口逻辑高度
 * @returns 设备形态（phone | tablet）
 */
export const detectAndroidFormFactor = (width: number, height: number): AndroidFormFactor => {
  const shortest = Math.min(Math.max(0, width), Math.max(0, height));
  return shortest >= ANDROID_TABLET_MIN_SHORTEST_EDGE_DP ? "tablet" : "phone";
};

/**
 * 判定当前窗口处于竖屏还是横屏方向
 * @param width - 视口逻辑宽度
 * @param height - 视口逻辑高度
 * @returns 方向（portrait | landscape）
 */
export const detectAndroidOrientation = (width: number, height: number): AndroidOrientation =>
  height >= width ? "portrait" : "landscape";
