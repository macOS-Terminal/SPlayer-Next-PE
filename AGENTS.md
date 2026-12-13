# AGENTS.md

SPlayer-Next is a desktop music player built with Electron, Vue 3, TypeScript, and Rust.

## Development

- Use Git Bash syntax on Windows and Windows-format paths for native tools.
- Use pnpm for installs and scripts. Run `pnpm install` from the repository root. Use the pnpm version in `packageManager` and the Node.js requirement in [package.json](package.json). See the [contributing guide](docs/contributing.md) for setup and packaging.
- `pnpm dev` builds debug native addons and starts Electron. Use `SKIP_NATIVE_BUILD=true pnpm dev` for work that can use existing addons or does not need them.
- See [scripts/build-native.ts](scripts/build-native.ts) for the native build, [test.yml](.github/workflows/test.yml) for Linux build dependencies, and [audio-engine/README.md](native/audio-engine/README.md) for audio engine tests.

## Verification

| Change            | Checks                                                                                                                                     |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| TypeScript or Vue | Run `pnpm typecheck`, `pnpm lint`, and the affected tests. `pnpm test` runs the Node and Vitest suites.                                    |
| Rust or NAPI-RS   | Run the affected crate tests and verify the native build with `pnpm build:native --dev`. `pnpm test:native` runs the Rust workspace tests. |
| VitePress docs    | Run `pnpm docs:build`.                                                                                                                     |

- Run Prettier on every file included in a commit and check the resulting diff. Keep formatting changes within the scope of the commit.
- Report which checks and platforms were exercised and note any gaps.

## Project boundaries

- `electron/main/` owns services, data storage, and IPC. `electron/preload/` exposes `window.api`. `src/` is the Vue renderer.
- `windows/` contains the standalone desktop lyric, Dynamic Island, and taskbar lyric windows. `native/` contains the Rust modules. `shared/` contains cross-process types and defaults.
- Use `@/` for `src/`, `@main/` for `electron/main/`, `@shared/` for `shared/`, and `@windows/` for `windows/`. Keep shared types in `shared/types` aligned with IPC payloads and return values.
- Use milliseconds throughout TypeScript. The Rust audio engine uses seconds internally. Convert at the IPC boundary in `electron/main/ipc/player.ts`.
- Use the preload `subscribe` helper for push events. Each unsubscribe removes its own handler. Reserve channel-wide cleanup for explicitly single-consumer channels. Components and composables unsubscribe on disposal. Application-wide singletons subscribe once.
- Use Pinia status for low-frequency playback UI updates and `src/services/playback.ts` for frame-by-frame time reads. Lyric windows use the shared synchronization and line-selection logic in `windows/shared`.
- Keep main-process data paths in `electron/main/utils/paths.ts`. Local playlists use main-process SQLite. The old renderer playlist store is migration-only.
- Define settings in `src/settings/schema.ts`. Route `system.*` bindings through main-process configuration. Update both renderer locales for new UI copy.
- For changes to streaming services, see [the streaming rules](electron/main/services/streaming/AGENTS.md).

## 默认验证方式

- 默认只做与本次改动直接相关的静态检查、类型检查、自动化测试或必要的构建检查，不做实机验证。
- 未经用户明确要求，不启动真实应用（包括 Electron、`pnpm dev`、preview）、浏览器或桌面自动化进行实机验证，不进行真实播放，不连接或操作用户正在使用的实例。
- 用户要求开发功能、修改设置、修复问题或构建打包，不等于授权实机验证；不得为了补充验证结论而自行启动实机，也不得改动用户实际数据、账号或设备设置。
- 验证临时文件、日志、缓存和隔离数据目录统一放在 E 盘，不在 C 盘堆放临时文件；任务结束后清理本任务创建的临时数据和进程。

## 默认构建与私房包交付

- 用户要求“构建”“打包”或“私房菜”时，默认先将当前功能分支完整合并进 `master`，再切到 `master` 构建；已经在 `master` 时直接构建。用户明确指定例外时按该次要求执行。
- 合并必须保留 `master` 和功能分支两侧的有效功能；冲突按实际实现整合，不用整文件覆盖或删功能来通过构建。
- 完整构建包含所有适用原生模块的 Release 编译、主进程与渲染端类型检查、应用生产构建，以及 Windows x64 安装版和便携版；不得设置 `SKIP_NATIVE_BUILD`，不得用分支旧产物代替 `master` 的新产物。
- 构建前提交必要的合并与冲突修复；构建后验证包内原生模块和本次改动路径，交付安装包路径、构建分支与提交号。默认不自动发布 GitHub Release、不擅自升级版本号。

## Shell

## Memory discipline

- For rendering, caching, or IPC changes, compare before-and-after `app.getAppMetrics()` samples under the same conditions. The main process logs them 60 seconds after startup and every 10 minutes thereafter.
- Gate high-frequency `position`, `fftData`, and `position-sync` updates with `broadcast(channel, data, true)` or an `isVisible()` check. Stop RAF and canvas work while hidden. Deliver low-frequency state and track events to hidden windows.
- Use the 300 px `cover` thumbnail for small images, blur, and color sampling. Reserve `coverOriginal` for visible large covers and poster export. Set `decoding="async"` on large images and wait for `img.decode()` before fading them in.
- Apply `will-change` dynamically near the viewport. Justify new full-screen `filter: blur` or `backdrop-filter` layers.
- Keep caches bounded with an eviction rule for each module-level cache. Use `shallowRef` for track collections and `toRaw` before persisting reactive values in IndexedDB. Keep `TrackDetail` in memory only for the current track and persist only `track` and `activeLyric` from the media store.

## Conventions

- Use the project aliases `NCM`, `QM`, `KG`, and `AM` for third-party music platforms in UI labels, messages, comments, documentation, and commit summaries. Use `PLATFORM_SHORT_NAME` for built-in source labels. Preserve platform IDs, code identifiers, and external or persisted values.

### Comments — Chinese, with JSDoc

All comments in Chinese. Every newly added or modified method must have a concise, meaningful
JSDoc description of its purpose and parameters, using `@param name - description` and
`@returns` when meaningful. This applies to internal helpers, class methods, adapter methods,
and exported APIs. Anonymous callbacks do not need redundant explanations of obvious logic

Avoid trailing periods in Chinese comments, JSDoc descriptions, and UI copy whenever possible.
Keep the wording concise and natural

```ts
/**
 * <Chinese method description>
 * @param trackId - <Chinese parameter description>
 * @returns <Chinese return description>
 */
```

Forbidden: `// ───` separator lines (including ones with section titles), prose-style multi-paragraph comments, restating-the-obvious comments, numbered enumerations (`1. 2. 3.`) inside comments. Write comments only when the **why** is non-obvious.

### Code Organization

Split logic into files rather than separator comments. Don't extract a helper for one-place callers (3+ uses justify it). No "just in case" defensive code or fallbacks for impossible scenarios. No configurable knobs (timeouts / retries / buffer sizes) unless required — write constants. Don't break errors into per-case enums; `anyhow` or plain `Error` is usually enough.

### Memory Discipline

Memory is a hard requirement. The main process logs memory usage through `app.getAppMetrics()`
60 seconds after launch and then every 10 minutes. Collect before/after runtime samples only
when the user explicitly requests real-device verification; otherwise use targeted automated checks.

- **Images by display size** — anything blurred, sampled, or rendered small uses the 300px `cover` thumbnail (player blur background, color extraction, lists). `coverOriginal` only for the visible large cover and poster export. Large `<img>`: add `decoding="async"`; preload with `img.decode()` before fading in.
- **Compositing layers are budgeted** — never put `will-change` in CSS on unbounded element collections; promote dynamically and only near the viewport (lyric engine `lineWillChange` pattern). New full-screen `filter: blur` / `backdrop-filter` layers need justification.
- **Hidden = silent** — high-frequency pushes (`position` / `fftData` / `position-sync`) must not reach hidden windows: `broadcast(channel, data, true)` or an `isVisible()` gate; consumers recover from the next push (≤200ms), no resync needed. Low-frequency state events (`stateChanged` / `ended` / track-change) always go through. RAF loops and canvases must stop when their surface is hidden (engine `freeze()` / `visibilitychange` pattern).
- **In-memory caches must be bounded** — every module-level Map/array cache needs an eviction rule (subsonic `viewAuthCache` evicts per-server). Never retain `TrackDetail`-sized data beyond the current track.

### Units

Frontend time is **milliseconds** everywhere. Rust engine uses seconds internally; `toMs()` in `electron/main/ipc/player.ts` converts.

### Types & Persistence

Never hand-write native module types — import from `@splayer/*`. Use `shallowRef` for `Track` arrays/collections (avoid deep proxy). Vue proxied objects can't be cloned by IDB (`DataCloneError`); use `toRaw` before persisting.

### Auto-imports

In Vue components, `vue / pinia / vue-router / @vueuse/core / vue-i18n` are auto-imported, and UI components in `src/components/` are auto-registered.
Icon components used only in Vue templates are auto-imported. Do not manually import them in
`<script setup>`; import an icon explicitly only when it is referenced by script code.

### Logging (Main Process)

Use scoped loggers from `@main/utils/logger` (`coreLog / playerLog / mediaLog / trayLog / taskbarLog / nativeLog`, etc.). Don't import `electron-log` directly.

### IPC Listeners

In preload's `onEvent`, always `ipcRenderer.removeAllListeners()` before adding a new listener (HMR accumulates otherwise). Renderer composables call the returned `unsubscribe` in `onBeforeUnmount`.

### Prettier

Double quotes, semicolons, 100-char width, trailing commas.

Before committing, run Prettier on every file included in the commit and verify the formatted
working tree before creating the commit. Do not leave formatting-only changes from the current task
outside the commit.

### Shared Types

## Code Review Rules

Write finding titles, descriptions, and review summaries in Simplified Chinese. Preserve code, paths, identifiers, and quoted diagnostics.

Use Conventional Commits with a Chinese summary: `<type>: <summary>`. Keep the title on one line;
do not add a body or bullets unless explicitly requested. Use the type that matches the change,
such as `feat`, `fix`, `refactor`, `perf`, `docs`, `test`, `build`, `ci`, `style`, or `chore`.

### 默认提交与推送

- 本任务的代码或文档修改完成并通过针对性验证后，默认自行提交并推送到 `origin` 的当前任务分支，不再等待用户额外要求或确认；用户明确要求暂不提交或推送时除外。
- 只提交本任务产生的改动，保留用户及其他任务的暂存和未暂存内容；不得为推送擅自合并到 `master`、强制推送或改写已有历史。
- 完成后提供分支名、提交号和远端链接；提交或推送失败时如实报告，不得宣称已发布。
