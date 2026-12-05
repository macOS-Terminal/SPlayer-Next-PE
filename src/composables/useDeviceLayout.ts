import {
  detectAndroidFormFactor,
  detectAndroidOrientation,
  isAndroidEnvironment,
} from "@/platform/android/detect";
import { usePortraitMode } from "./usePortraitMode";

/**
 * 统一设备形态与屏幕方向状态（兼容桌面、Android 手机与 Android 平板横竖屏）
 * @returns 响应式设备形态、方向与平板/手机布尔标记
 */
export const useDeviceLayout = () => {
  const { width, height } = useWindowSize();
  const { isPortrait } = usePortraitMode();

  const isAndroid = computed(() => isAndroidEnvironment());
  const formFactor = computed(() => detectAndroidFormFactor(width.value, height.value));
  const orientation = computed(() => detectAndroidOrientation(width.value, height.value));
  const isTablet = computed(() => formFactor.value === "tablet");
  const isPhone = computed(() => formFactor.value === "phone");
  const isTabletPortrait = computed(
    () => isTablet.value && orientation.value === "portrait" && isPortrait.value,
  );
  const isTabletLandscape = computed(() => isTablet.value && orientation.value === "landscape");

  return {
    isAndroid,
    formFactor,
    orientation,
    isTablet,
    isPhone,
    isTabletPortrait,
    isTabletLandscape,
    isPortrait,
  };
};
