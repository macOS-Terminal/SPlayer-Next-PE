/** Android 安全区域、前置摄像头挖孔与输入法边距（CSS 逻辑像素） */
export interface AndroidSafeAreaInsets {
  top: number;
  right: number;
  bottom: number;
  left: number;
  /** 顶部挖孔安全区高度 */
  cutoutTop?: number;
  /** 右侧挖孔安全区宽度 */
  cutoutRight?: number;
  /** 前置摄像头挖孔底边距屏幕顶部距离（关闭条与顶栏据此自动避让） */
  cutoutBottom?: number;
  /** 左侧挖孔安全区宽度 */
  cutoutLeft?: number;
  /** 设备是否存在前置摄像头挖孔/刘海 */
  hasCutout?: boolean;
  /** 当前弹出的软键盘（IME）遮挡高度 */
  imeBottom?: number;
}

/** Android 设备形态：手机或平板（基于 sw600dp 标准断点） */
export type AndroidFormFactor = "phone" | "tablet";

/** Android 屏幕方向 */
export type AndroidOrientation = "portrait" | "landscape";

/** Android 宿主上报的设备环境信息 */
export interface AndroidDeviceInfo {
  formFactor?: AndroidFormFactor;
  orientation?: AndroidOrientation;
  sdkInt?: number;
  model?: string;
  insets?: Partial<AndroidSafeAreaInsets>;
}

/** Android 原生 WebView / Capacitor JSBridge 接口契约 */
export interface AndroidBridge {
  /**
   * 异步调用 Android 原生能力（返回 JSON 字符串或原生值）
   * @param channel - 通道名称，例如 `player:play`、`config:get`
   * @param payloadJson - JSON 序列化参数数组
   * @returns Promise 或同步返回值
   */
  invoke?: (channel: string, payloadJson?: string) => Promise<unknown> | unknown;
  /**
   * 单向发送通知到 Android 原生宿主
   * @param channel - 事件或指令通道名称
   * @param payloadJson - JSON 序列化负载
   */
  send?: (channel: string, payloadJson?: string) => void;
  /** 读取当前系统状态栏与导航栏安全区边距（JSON 字符串或对象） */
  getSafeAreaInsets?: () => Partial<AndroidSafeAreaInsets> | string;
  /** 读取 Android 设备与形态信息（JSON 字符串或对象） */
  getDeviceInfo?: () => AndroidDeviceInfo | string;
  /** 同步状态栏浅色/深色图标样式 */
  setStatusBarStyle?: (style: "dark" | "light") => void;
  /** 在系统外部浏览器打开链接 */
  openExternal?: (url: string) => void;
  /** 调用 Android 原生系统分享 */
  shareText?: (text: string) => void;
  /** 在根页面按返回键时退出或退回后台 */
  exitApp?: () => void;
}

declare global {
  interface Window {
    SPlayerAndroid?: AndroidBridge;
    Capacitor?: {
      getPlatform?: () => string;
      isNativePlatform?: () => boolean;
    };
  }
}
