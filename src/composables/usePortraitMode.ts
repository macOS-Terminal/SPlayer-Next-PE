import { isAndroidEnvironment } from "@/platform/android/detect";

/** 桌面窗口竖屏宽高比阈值：宽度小于高度的 0.85 倍视为手机/竖屏窗口 */
const DESKTOP_PORTRAIT_ASPECT_THRESHOLD = 0.85;
/** Android 端（含 4:3 / 3:2 旋转竖屏平板）只要宽度小于高度即进入竖屏界面 */
const ANDROID_PORTRAIT_ASPECT_THRESHOLD = 1.0;

/**
 * 判断当前窗口是否处于竖屏比例
 * 在桌面端基于窄窗口比例避免误切；在 Android 手机与旋转竖屏平板上按宽高比严格对齐
 * @returns 响应式的竖屏状态
 */
export const usePortraitMode = () => {
  const { width, height } = useWindowSize();
  const isPortrait = computed(() => {
    if (height.value <= 0) return false;
    const threshold = isAndroidEnvironment()
      ? ANDROID_PORTRAIT_ASPECT_THRESHOLD
      : DESKTOP_PORTRAIT_ASPECT_THRESHOLD;
    return width.value / height.value < threshold;
  });
  return { isPortrait };
};
