# Android 适配指南

SPlayer-Next PE 面向 **Android 手机与平板（横屏 / 竖屏）** 提供理论对齐的运行时适配层、响应式布局与 JSBridge 接口契约。本适配用于在 Android WebView / Capacitor 容器中直接复用桌面与竖屏全套界面，包括 Liquid Glass、Apple Music 风格歌词播放页与自建流媒体服务。

## 设备形态与横竖屏支持

- **手机端（`phone`）**：最短边 `< 600dp`（依据 Android 官方 `sw600dp` 断点），默认采用竖屏底部胶囊栏 / Liquid Glass Dock 导航、底部抽屉侧栏与全屏触摸交互；横向握持时自动切换为紧凑横屏布局。
- **平板端（`tablet`）**：最短边 `>= 600dp`。
  - **平板横屏（`landscape`）**：完整保留侧边栏 + 内容区双栏结构以及横屏播放器体验。
  - **平板竖屏（`portrait`）**：在 Android 环境下，`usePortraitMode()` 采用 `width < height`（阈值 `1.0`）判定，确保 4:3 / 3:2 / 折叠屏与主流 Android 平板旋转至竖屏时能够稳定切换到竖屏 UI，避免仍按桌面横屏宽度挤压页面。
- **窗口控制隐身**：在 Android 环境下自动隐藏桌面无边框三键窗口控制按钮（最小化 / 最大化 / 关闭）。

## 原生桥接协议（`window.SPlayerAndroid`）

运行时适配层位于 [adapter.ts](file:///mnt/60CC4C56CC4C289C/Projects/SPlayer-Next/src/platform/android/adapter.ts)，接口定义位于 [types.ts](file:///mnt/60CC4C56CC4C289C/Projects/SPlayer-Next/src/platform/android/types.ts)。当桌面 Electron `window.api` 不存在时，适配器会自动向 `window.api` 注入兼容层，并按通道转发至 `window.SPlayerAndroid`（缺失时自动回退至 Web Audio / `localStorage`）：

| 原生方法 / 事件                        | 用途                                                                                                     |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `invoke(channel, payloadJson)`         | 异步转发 IPC 风格通道（如 `player:load`、`player:play`、`library:getTracks`、`streaming:*`）             |
| `send(channel, payloadJson)`           | 单向通知宿主（如 `system:setLocale`）                                                                    |
| `getSafeAreaInsets()`                  | 返回状态栏、刘海/挖孔与导航栏 `{ top, right, bottom, left }`（像素），映射为 `--android-safe-*` CSS 变量 |
| `getDeviceInfo()`                      | 可选返回 `{ formFactor, orientation, sdkInt, model, insets }`                                            |
| `setStatusBarStyle("dark" \| "light")` | 根据深浅主题同步 Android 状态栏文字/图标明暗                                                             |
| `exitApp()`                            | 当路由处于根页面且无可关闭浮层时响应硬件返回键退出或退入后台                                             |

### 安全区与手势事件

- 容器可在状态栏或手势导航条变化时派发 `window.dispatchEvent(new Event("splayer:android-insets"))`，触发根节点 `data-form-factor`、`data-orientation` 与安全区 CSS 变量刷新。
- 按下系统返回键时派发 `splayer:android-back`（或 Cordova/Capacitor `backbutton`）；若页面存在全屏歌词页等可拦截状态，优先关闭浮层或执行路由后退，否则调用 `SPlayerAndroid.exitApp()`。
