# Android Adaptation Guide

SPlayer-Next PE provides an Android adaptation layer, responsive layout hooks, and standardized JSBridge contracts covering **Android phones and tablets (both portrait and landscape)**. It allows Android WebView or Capacitor shells to run the full UI stack, including Liquid Glass, the Apple Music-inspired lyric player, and self-hosted streaming clients.

## Form Factors & Orientation Support

- **Phone (`phone`)**: Viewport shortest edge `< 600dp` (standard Android `sw600dp` breakpoint). Uses the portrait navigation bar / Liquid Glass Dock, drawer sidebar, and touch-friendly action rows; adapts cleanly when rotated horizontally.
- **Tablet (`tablet`)**: Viewport shortest edge `>= 600dp`.
  - **Landscape (`landscape`)**: Preserves the desktop-class sidebar + content split layout and full landscape player controls.
  - **Portrait (`portrait`)**: On Android, `usePortraitMode()` uses a `width < height` (`1.0`) threshold so 4:3, 3:2, and foldable tablets switch cleanly into the portrait layout when held vertically rather than squeezing the desktop layout.
- **Desktop Chrome Suppression**: Automatically hides desktop frameless window control buttons (minimize / maximize / close) on Android.

## JSBridge Contract (`window.SPlayerAndroid`)

Runtime detection and shimming live in [adapter.ts](file:///mnt/60CC4C56CC4C289C/Projects/SPlayer-Next/src/platform/android/adapter.ts) with TypeScript definitions in [types.ts](file:///mnt/60CC4C56CC4C289C/Projects/SPlayer-Next/src/platform/android/types.ts). When Electron's `window.api` is absent on Android, `installAndroidRuntime()` installs a compatible `window.api` shim routing calls to `window.SPlayerAndroid` (gracefully falling back to Web Audio and `localStorage` when native handlers are not registered):

| Bridge Member                          | Purpose                                                                                        |
| -------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `invoke(channel, payloadJson)`         | Async channel bridge (`player:*`, `config:*`, `library:*`, `streaming:*`, etc.)                |
| `send(channel, payloadJson)`           | Fire-and-forget host notifications (`system:setLocale`, etc.)                                  |
| `getSafeAreaInsets()`                  | Returns `{ top, right, bottom, left }` pixel insets mapped to `--android-safe-*` CSS variables |
| `getDeviceInfo()`                      | Optional device descriptor `{ formFactor, orientation, sdkInt, model, insets }`                |
| `setStatusBarStyle("dark" \| "light")` | Syncs Android status bar icon contrast with theme changes                                      |
| `exitApp()`                            | Invoked on hardware back press when at root with no dismissible overlay                        |

### Safe Area & Hardware Back Events

- Dispatch `window.dispatchEvent(new Event("splayer:android-insets"))` after inset changes to refresh `data-form-factor`, `data-orientation`, and `--android-safe-*` CSS properties.
- Dispatch `splayer:android-back` (or `backbutton`) on Android hardware/gesture Back press; expandable views (such as `FullPlayer`) and router history are popped before calling `exitApp()`.
