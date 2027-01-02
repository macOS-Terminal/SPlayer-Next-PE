import type { PlayerEvent, PlayerState, PlayerStatus } from "@shared/types/player";
import type { VocalBalanceState } from "@shared/types/vocalBalance";
import { detectAndroidFormFactor, detectAndroidOrientation, isAndroidEnvironment } from "./detect";
import type { AndroidBridge, AndroidDeviceInfo, AndroidSafeAreaInsets } from "./types";

const CONFIG_STORAGE_KEY = "splayer:android:config";
const DEFAULT_INSETS: AndroidSafeAreaInsets = { top: 0, right: 0, bottom: 0, left: 0 };

/**
 * 安全解析桥接层返回的 JSON 字符串或对象
 * @param raw - 原始桥接返回值
 * @returns 解析后的值；失败返回 undefined
 */
export const parseBridgeJson = <T>(raw: unknown): T | undefined => {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    try {
      return JSON.parse(trimmed) as T;
    } catch {
      return undefined;
    }
  }
  return raw as T;
};

/**
 * 从 Android 桥接读取并规范化安全区、前置摄像头挖孔与输入法边距
 * @param bridge - Android 原生桥接实例
 * @returns 四周安全区、挖孔底缘及软键盘高度（CSS 像素）
 */
export const readSafeAreaInsets = (bridge?: AndroidBridge): AndroidSafeAreaInsets => {
  const fromDevice = parseBridgeJson<AndroidDeviceInfo>(bridge?.getDeviceInfo?.())?.insets;
  const fromInsets = parseBridgeJson<Partial<AndroidSafeAreaInsets>>(bridge?.getSafeAreaInsets?.());
  const merged = { ...DEFAULT_INSETS, ...fromDevice, ...fromInsets };
  const sanitize = (v: unknown): number =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0;
  const top = sanitize(merged.top);
  const right = sanitize(merged.right);
  const bottom = sanitize(merged.bottom);
  const left = sanitize(merged.left);
  const cutoutTop = sanitize(merged.cutoutTop);
  const cutoutRight = sanitize(merged.cutoutRight);
  const cutoutLeft = sanitize(merged.cutoutLeft);
  const hasCutout = Boolean(
    merged.hasCutout ||
    cutoutTop > 0 ||
    sanitize(merged.cutoutBottom) > 0 ||
    cutoutLeft > 0 ||
    cutoutRight > 0,
  );
  const rawCutoutBottom = sanitize(merged.cutoutBottom);
  const cutoutBottom =
    rawCutoutBottom > 0 ? rawCutoutBottom : hasCutout ? Math.max(cutoutTop, top) : 0;
  const imeBottom = sanitize(merged.imeBottom);
  return {
    top,
    right,
    bottom,
    left,
    cutoutTop,
    cutoutRight,
    cutoutBottom,
    cutoutLeft,
    hasCutout,
    imeBottom,
  };
};

/**
 * 结合原生 IME 高度与 VisualViewport 回退计算软键盘抬升高度
 * @param win - 目标 Window 对象
 * @param nativeImeBottom - 原生上报的软键盘高度（CSS 像素）
 * @returns 应抬升的软键盘高度（CSS 像素）
 */
const resolveImeHeight = (win: Window, nativeImeBottom: number): number => {
  if (nativeImeBottom > 0) return nativeImeBottom;
  const vv = win.visualViewport;
  if (!vv || !Number.isFinite(vv.height) || vv.height <= 0) return 0;
  const layoutH = win.innerHeight || win.document?.documentElement?.clientHeight || 0;
  const diff = Math.round(layoutH - vv.height - (vv.offsetTop || 0));
  // 过滤小于 80px 的地址栏/手势条微抖，仅在真实输入法弹起时抬升底栏
  return diff >= 80 ? diff : 0;
};

/**
 * 同步 Android 平台标记、形态（手机/平板）、屏幕方向、前置摄像头挖孔及输入法 CSS 变量到根节点
 * @param win - 目标 Window 对象
 */
export const applyAndroidDocumentAttributes = (win: Window): void => {
  const docEl = win.document?.documentElement;
  if (!docEl) return;
  const bridge = win.SPlayerAndroid;
  const deviceInfo = parseBridgeJson<AndroidDeviceInfo>(bridge?.getDeviceInfo?.());
  const w = Math.max(1, win.innerWidth || docEl.clientWidth || 390);
  const h = Math.max(1, win.innerHeight || docEl.clientHeight || 844);
  const formFactor = deviceInfo?.formFactor ?? detectAndroidFormFactor(w, h);
  const orientation = deviceInfo?.orientation ?? detectAndroidOrientation(w, h);
  const insets = readSafeAreaInsets(bridge);
  const imeHeight = resolveImeHeight(win, insets.imeBottom ?? 0);

  docEl.dataset.platform = "android";
  docEl.dataset.formFactor = formFactor;
  docEl.dataset.orientation = orientation;
  docEl.dataset.hasCutout = insets.hasCutout ? "true" : "false";
  docEl.style.setProperty("--android-safe-top", `${insets.top}px`);
  docEl.style.setProperty("--android-safe-right", `${insets.right}px`);
  docEl.style.setProperty("--android-safe-bottom", `${insets.bottom}px`);
  docEl.style.setProperty("--android-safe-left", `${insets.left}px`);
  docEl.style.setProperty("--android-cutout-top", `${insets.cutoutTop ?? 0}px`);
  docEl.style.setProperty("--android-cutout-right", `${insets.cutoutRight ?? 0}px`);
  docEl.style.setProperty("--android-cutout-bottom", `${insets.cutoutBottom ?? 0}px`);
  docEl.style.setProperty("--android-cutout-left", `${insets.cutoutLeft ?? 0}px`);
  docEl.style.setProperty("--android-ime-height", `${imeHeight}px`);
};

/** 调用 Android 原生桥接，若原生未实现该通道则退回 Web 兜底逻辑 */
const callBridge = async <T>(
  bridge: AndroidBridge | undefined,
  channel: string,
  args: unknown[],
  fallback: () => T | Promise<T>,
): Promise<T> => {
  if (typeof bridge?.invoke === "function") {
    try {
      const raw = await bridge.invoke(channel, JSON.stringify(args));
      const parsed = parseBridgeJson<T>(raw);
      if (parsed !== undefined) return parsed;
    } catch {
      // 桥接尚未注册该通道时平滑回落到 Web 兜底
    }
  }
  return await fallback();
};

/** 构造按通道透传到 Android 原生桥接的子命名空间代理 */
const createNamespaceProxy = <T extends object>(
  namespace: string,
  bridge: AndroidBridge | undefined,
  overrides: Record<string, unknown> = {},
): T =>
  new Proxy(overrides as T, {
    get(target, prop) {
      if (typeof prop === "symbol") return undefined;
      if (prop in target) return target[prop as keyof T];
      if (prop.startsWith("on") && prop.length > 2) {
        return () => () => {};
      }
      return (...args: unknown[]) =>
        callBridge(bridge, `${namespace}:${prop}`, args, () => undefined);
    },
  });

/** 构造兼容 Electron `IpcResponse` 的成功响应 */
const ipcOk = <T>(data: T): { success: true; data: T } => ({ success: true, data });

/**
 * 构造统计接口兜底实现，返回空集合避免首页启动阶段读取数组属性报错
 * @param bridge - Android 原生桥接实例
 * @returns 与 Electron StatsApi 兼容的统计接口
 */
const createAndroidStatsBridge = (bridge?: AndroidBridge): Window["api"]["stats"] => ({
  recordPlay: () => {},
  recordFavorite: () => {},
  getStatsSummary: () =>
    callBridge(bridge, "stats:getStatsSummary", [], () => ({
      todayListenedMs: 0,
      weekListenedMs: 0,
      lastWeekListenedMs: 0,
      totalListenedMs: 0,
      weekPlayCount: 0,
      totalPlayCount: 0,
      weekFavoriteAdds: 0,
      streakDays: 0,
    })),
  getTopTracks: (limit) => callBridge(bridge, "stats:getTopTracks", [limit], () => []),
  getRecentTracks: (limit) => callBridge(bridge, "stats:getRecentTracks", [limit], () => []),
  getLibraryStats: () =>
    callBridge(bridge, "stats:getLibraryStats", [], () => ({
      trackCount: 0,
      albumCount: 0,
      artistCount: 0,
      totalDurationMs: 0,
      totalFileSize: 0,
      codecs: [],
    })),
  getPlayHistoryDaily: (days) => callBridge(bridge, "stats:getPlayHistoryDaily", [days], () => []),
  getPlayHistoryHourly: () => callBridge(bridge, "stats:getPlayHistoryHourly", [], () => []),
  getTopAlbums: (limit) => callBridge(bridge, "stats:getTopAlbums", [limit], () => []),
  getTopArtists: (limit) => callBridge(bridge, "stats:getTopArtists", [limit], () => []),
});

/**
 * 构造流媒体服务器接口兜底实现，返回空服务器列表避免读取 `servers` 报错
 * @param bridge - Android 原生桥接实例
 * @returns 与 Electron StreamingApi 兼容的流媒体接口
 */
const createAndroidStreamingBridge = (bridge?: AndroidBridge): Window["api"]["streaming"] =>
  createNamespaceProxy<Window["api"]["streaming"]>("streaming", bridge, {
    listServers: () => callBridge(bridge, "streaming:listServers", [], () => []),
    loadServers: () =>
      callBridge(bridge, "streaming:loadServers", [], () => ({
        servers: [],
        activeServerId: null,
      })),
    getSnapshot: () =>
      callBridge(bridge, "streaming:getSnapshot", [], () => ({
        songs: [],
        albums: [],
        artists: [],
        playlists: [],
      })),
  });

/**
 * 构造 Android 端音频播放桥接实现（优先转发原生媒体服务，缺失时回落 Web Audio）
 * @param bridge - Android 原生桥接实例
 * @returns 与 Electron PlayerApi 兼容的播放接口
 */
export const createAndroidPlayerBridge = (bridge?: AndroidBridge): Window["api"]["player"] => {
  const listeners = new Set<(event: PlayerEvent) => void>();
  let state: PlayerState = "idle";
  let position = 0;
  let duration = 0;
  let volume = 1;
  const speed = 1;
  let isFinished = false;
  const audio = typeof Audio !== "undefined" ? new Audio() : null;

  const snapshot = (): PlayerStatus => ({
    state,
    position,
    duration,
    volume,
    speed,
    isFinished,
  });

  const emit = (event: PlayerEvent): void => {
    for (const listener of listeners) {
      try {
        listener(event);
      } catch {
        // 隔离单监听异常
      }
    }
  };

  if (audio) {
    audio.addEventListener("playing", () => {
      state = "playing";
      isFinished = false;
      emit({ type: "status", data: snapshot() });
    });
    audio.addEventListener("pause", () => {
      if (state !== "idle") {
        state = "paused";
        emit({ type: "status", data: snapshot() });
      }
    });
    audio.addEventListener("ended", () => {
      state = "idle";
      isFinished = true;
      emit({ type: "ended" });
    });
    audio.addEventListener("timeupdate", () => {
      position = Math.round(audio.currentTime * 1000);
      duration = Number.isFinite(audio.duration) ? Math.round(audio.duration * 1000) : duration;
      emit({ type: "position", data: { position, duration } });
    });
  }

  return createNamespaceProxy<Window["api"]["player"]>("player", bridge, {
    load: (url: string, options?: { autoplay?: boolean }) =>
      callBridge(bridge, "player:load", [url, options], () => {
        if (!audio) return { ok: false, error: "Audio unavailable" };
        audio.src = url;
        isFinished = false;
        state = options?.autoplay === false ? "paused" : "playing";
        if (options?.autoplay !== false) {
          void audio.play().catch(() => {});
        }
        return { ok: true, duration: Number.isFinite(audio.duration) ? audio.duration * 1000 : 0 };
      }),
    play: () =>
      callBridge(bridge, "player:play", [], async () => {
        if (audio) await audio.play().catch(() => {});
        state = "playing";
        isFinished = false;
        emit({ type: "status", data: snapshot() });
      }),
    pause: () =>
      callBridge(bridge, "player:pause", [], () => {
        audio?.pause();
        state = "paused";
        emit({ type: "status", data: snapshot() });
      }),
    stop: () =>
      callBridge(bridge, "player:stop", [], () => {
        if (audio) {
          audio.pause();
          audio.currentTime = 0;
        }
        state = "idle";
        position = 0;
        emit({ type: "status", data: snapshot() });
      }),
    seek: (timeMs: number) =>
      callBridge(bridge, "player:seek", [timeMs], () => {
        position = Math.max(0, timeMs);
        if (audio) audio.currentTime = position / 1000;
        emit({ type: "position", data: { position, duration } });
      }),
    setVolume: (nextVol: number) =>
      callBridge(bridge, "player:setVolume", [nextVol], () => {
        volume = Math.max(0, Math.min(1, nextVol));
        if (audio) audio.volume = volume;
      }),
    getState: (): Promise<PlayerStatus> => callBridge(bridge, "player:getState", [], snapshot),
    onEvent: (callback: (event: PlayerEvent) => void) => {
      listeners.add(callback);
      return () => {
        listeners.delete(callback);
      };
    },
  });
};

/** 从本地存储读取 Android Web 配置映射 */
const readStoredConfig = (win: Window): Record<string, unknown> => {
  try {
    const raw = win.localStorage?.getItem(CONFIG_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

/** 写入 Android Web 配置映射 */
const writeStoredConfig = (win: Window, next: Record<string, unknown>): void => {
  try {
    win.localStorage?.setItem(CONFIG_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // 忽略受限 WebView 存储异常
  }
};

/**
 * 构造兼容 Desktop Window["api"] 的 Android WebView / JSBridge 适配层
 * @param win - 目标 Window 对象
 * @returns 完整兼容 Window["api"] 的接口对象
 */
export const createAndroidWindowApi = (win: Window): Window["api"] => {
  const bridge = win.SPlayerAndroid;
  return {
    config: createNamespaceProxy<Window["api"]["config"]>("config", bridge, {
      get: (key?: string) =>
        callBridge(bridge, "config:get", key ? [key] : [], () => {
          const all = readStoredConfig(win);
          return key ? all[key] : all;
        }),
      set: (key: string, value: unknown) =>
        callBridge(bridge, "config:set", [key, value], () => {
          const all = readStoredConfig(win);
          all[key] = value;
          writeStoredConfig(win, all);
        }),
      onChanged: () => () => {},
    }),
    player: createAndroidPlayerBridge(bridge),
    automix: createNamespaceProxy("automix", bridge),
    // Android 无人声分离模型服务，桥接未提供时回落到 unsupported 状态，避免 UI 读空对象崩溃
    vocalBalance: createNamespaceProxy<Window["api"]["vocalBalance"]>("vocalBalance", bridge, {
      getState: () =>
        callBridge<VocalBalanceState>(bridge, "vocalBalance:getState", [], () => ({
          balance: 0,
          component: "unsupported",
          status: "idle",
          received: 0,
          total: 0,
        })),
      setBalance: () => callBridge(bridge, "vocalBalance:setBalance", [0], () => undefined),
    }),
    system: {
      installType: "portable",
      platform: "android" as unknown as NodeJS.Platform,
      osInfo: {
        type: "Android",
        arch: "arm64",
        release: win.navigator?.userAgent ?? "Android",
      },
      toggleDevTools: async () => {},
      showInExplorer: async () => {},
      copyTrackFile: async () => false,
      writeClipboardText: async (text: string) =>
        callBridge(bridge, "system:writeClipboardText", [text], async () => {
          try {
            await win.navigator?.clipboard?.writeText?.(text);
            return true;
          } catch {
            return false;
          }
        }),
      readClipboardText: async () =>
        callBridge(bridge, "system:readClipboardText", [], async () => {
          try {
            return (await win.navigator?.clipboard?.readText?.()) ?? "";
          } catch {
            return "";
          }
        }),
      openLogsDir: async () => "",
      setLocale: (locale) => {
        bridge?.send?.("system:setLocale", JSON.stringify([locale]));
      },
      focusMainWindow: async () => {},
      openSettings: async () => {},
      onOpenSettings: () => () => {},
      listFonts: async () => ["Roboto", "Noto Sans CJK SC", "sans-serif"],
      fetchRemoteBytes: async (url) =>
        callBridge(bridge, "system:fetchRemoteBytes", [url], async () => {
          try {
            const resp = await fetch(url);
            if (!resp.ok) return { success: false, error: `HTTP ${resp.status}`, data: null };
            const buf = await resp.arrayBuffer();
            return { success: true, data: buf as unknown as Buffer };
          } catch (error) {
            return {
              success: false,
              error: error instanceof Error ? error.message : String(error),
              data: null,
            };
          }
        }),
      saveFile: async () => ({ success: false, canceled: true }),
      relaunch: async () => {
        win.location?.reload?.();
      },
      testNetworkProxy: async () => true,
      onProtocolUrl: () => () => {},
      consumePendingProtocolUrl: async () => null,
      onOpenFiles: () => () => {},
      consumePendingAudioFiles: async () => [],
      getPathForFile: () => "",
    },
    library: createNamespaceProxy("library", bridge, {
      getTracks: () => callBridge(bridge, "library:getTracks", [], () => ipcOk([])),
      getFolders: () => callBridge(bridge, "library:getFolders", [], () => ipcOk([])),
      getStats: () =>
        callBridge(bridge, "library:getStats", [], () =>
          ipcOk({
            trackCount: 0,
            albumCount: 0,
            artistCount: 0,
            totalSize: 0,
          }),
        ),
      getTrackCount: () => callBridge(bridge, "library:getTrackCount", [], () => ipcOk(0)),
      getRandomTrack: () => callBridge(bridge, "library:getRandomTrack", [], () => ipcOk(null)),
      getRandomTracks: (limit) =>
        callBridge(bridge, "library:getRandomTracks", [limit], () => ipcOk([])),
      getAlbums: () => callBridge(bridge, "library:getAlbums", [], () => ipcOk([])),
      getArtists: () => callBridge(bridge, "library:getArtists", [], () => ipcOk([])),
    }),
    playlist: createNamespaceProxy("playlist", bridge, {
      list: () => callBridge(bridge, "playlist:list", [], () => []),
    }),
    window: createNamespaceProxy("window", bridge, {
      minimize: async () => {},
      maximize: async () => {},
      close: async () => {},
      quit: async () => {
        bridge?.exitApp?.();
      },
      isMaximized: async () => false,
      isBorderless: async () => false,
      onMaximizedChange: () => () => {},
      setThemeColor: (color?: string) => {
        const isDark = color
          ? color.toLowerCase().includes("0, 0, 0") || color === "#000000"
          : true;
        bridge?.setStatusBarStyle?.(isDark ? "light" : "dark");
      },
    }),
    desktopLyric: createNamespaceProxy("desktopLyric", bridge),
    dynamicIsland: createNamespaceProxy("dynamicIsland", bridge),
    taskbarLyric: createNamespaceProxy("taskbarLyric", bridge),
    nowPlaying: createNamespaceProxy("nowPlaying", bridge),
    plugins: createNamespaceProxy("plugins", bridge, {
      list: () => callBridge(bridge, "plugins:list", [], () => []),
    }),
    apis: createNamespaceProxy("apis", bridge),
    cloud: createNamespaceProxy("cloud", bridge),
    lyrics: createNamespaceProxy("lyrics", bridge),
    opencc: createNamespaceProxy("opencc", bridge),
    comments: createNamespaceProxy("comments", bridge),
    download: createNamespaceProxy("download", bridge, {
      list: () => callBridge(bridge, "download:list", [], () => []),
    }),
    mv: createNamespaceProxy<Window["api"]["mv"]>("mv", bridge, {
      getDetail: () => callBridge(bridge, "mv:getDetail", [], () => ({ ok: false })),
      getUrl: () => callBridge(bridge, "mv:getUrl", [], () => ({ ok: false })),
      getComments: () =>
        callBridge(bridge, "mv:getComments", [], () => ({
          ok: false,
        })),
      resolveTrackMvIds: () => callBridge(bridge, "mv:resolveTrackMvIds", [], () => ({})),
      download: () =>
        callBridge(bridge, "mv:download", [], () => ({
          ok: false,
          error: "Android 端暂不支持 MV 下载",
        })),
      cancelDownload: () => callBridge(bridge, "mv:cancelDownload", [], () => undefined),
      onDownloadProgress: () => () => {},
    }),
    motionCover: {
      resolve: (track, source, variant) =>
        callBridge(bridge, "motionCover:resolve", [track, source, variant], () => null),
      preload: (track, source, variant) =>
        callBridge(bridge, "motionCover:preload", [track, source, variant], () => null),
    },
    albumCovers: {
      get: (track) => callBridge(bridge, "albumCovers:get", [track], () => []),
      fetchDataUrl: (url) => callBridge(bridge, "albumCovers:fetchDataUrl", [url], () => null),
    },
    matugen: {
      read: () => callBridge(bridge, "matugen:read", [], () => null),
      start: () => callBridge(bridge, "matugen:start", [], () => ({ success: false })),
      stop: () => callBridge(bridge, "matugen:stop", [], () => ({ success: true })),
      onChanged: () => () => {},
    },
    theme: createNamespaceProxy("theme", bridge),
    cache: {
      getStats: () => callBridge(bridge, "cache:getStats", [], () => []),
      clear: (id) => callBridge(bridge, "cache:clear", [id], () => undefined),
      clearAllByKind: (kind) => callBridge(bridge, "cache:clearAllByKind", [kind], () => undefined),
      getDir: () => callBridge(bridge, "cache:getDir", [], () => ""),
      pickDir: () =>
        callBridge(bridge, "cache:pickDir", [], () => ({ ok: false, dir: "", reason: "canceled" })),
      resetDir: () => callBridge(bridge, "cache:resetDir", [], () => ""),
      song: {
        lookup: (cacheKey) => callBridge(bridge, "cache:song:lookup", [cacheKey], () => null),
        fetch: (cacheKey, source, streamUrl, preloadId) =>
          callBridge(
            bridge,
            "cache:song:fetch",
            [cacheKey, source, streamUrl, preloadId],
            () => null,
          ),
        cancel: (cacheKey) => callBridge(bridge, "cache:song:cancel", [cacheKey], () => undefined),
      },
    },
    stats: createAndroidStatsBridge(bridge),
    hotkey: createNamespaceProxy("hotkey", bridge),
    streaming: createAndroidStreamingBridge(bridge),
    recognition: createNamespaceProxy("recognition", bridge),
    lastfm: createNamespaceProxy("lastfm", bridge),
    externalApi: {
      restart: () =>
        callBridge(bridge, "externalApi:restart", [], () => ({
          listening: false,
          allowLan: false,
          host: null,
          port: null,
          error: null,
        })),
      getStatus: () =>
        callBridge(bridge, "externalApi:getStatus", [], () => ({
          listening: false,
          allowLan: false,
          host: null,
          port: null,
          error: null,
        })),
      onStatus: () => () => {},
    },
    mcp: {
      restart: () =>
        callBridge(bridge, "mcp:restart", [], () => ({
          listening: false,
          port: null,
          error: null,
        })),
      getStatus: () =>
        callBridge(bridge, "mcp:getStatus", [], () => ({
          listening: false,
          port: null,
          error: null,
        })),
      getClientConfigParams: () =>
        callBridge(bridge, "mcp:getClientConfigParams", [], () => ({
          port: 0,
          accessKey: "",
        })),
      detectAgents: () => callBridge(bridge, "mcp:detectAgents", [], () => []),
      injectAgentConfig: (agentId, params) =>
        callBridge(bridge, "mcp:injectAgentConfig", [agentId, params], () => false),
      onStatus: () => () => {},
    },
    aiModel: createNamespaceProxy("aiModel", bridge),
    update: createNamespaceProxy("update", bridge),
  };
};

/**
 * 安装 Android 移动端与平板运行环境适配层（注入属性、安全区变量、返回键拦截及 window.api 垫片）
 * 非 Android 桌面环境直接返回非激活状态，不产生任何副作用
 * @param win - 目标 Window 对象
 * @returns 安装状态与清理函数
 */
export const installAndroidRuntime = (
  win: Window | undefined = typeof window !== "undefined" ? window : undefined,
): { active: boolean; cleanup: () => void } => {
  if (!win || !isAndroidEnvironment(win)) {
    return { active: false, cleanup: () => {} };
  }

  applyAndroidDocumentAttributes(win);

  if (!win.api) {
    win.api = createAndroidWindowApi(win);
  }

  const syncLayout = (): void => applyAndroidDocumentAttributes(win);
  const handleBack = (event: Event): void => {
    const cancelableEvent = new CustomEvent("splayer:android-back-request", { cancelable: true });
    win.dispatchEvent(cancelableEvent);
    if (cancelableEvent.defaultPrevented) {
      event.preventDefault();
      return;
    }
    if (win.history && win.history.length > 1) {
      event.preventDefault();
      win.history.back();
      return;
    }
    win.SPlayerAndroid?.exitApp?.();
  };

  win.addEventListener("resize", syncLayout, { passive: true });
  win.addEventListener("orientationchange", syncLayout, { passive: true });
  win.addEventListener("splayer:android-insets", syncLayout as EventListener);
  win.addEventListener("backbutton", handleBack);
  win.addEventListener("splayer:android-back", handleBack);
  win.visualViewport?.addEventListener("resize", syncLayout, { passive: true });
  win.visualViewport?.addEventListener("scroll", syncLayout, { passive: true });

  return {
    active: true,
    cleanup: () => {
      win.removeEventListener("resize", syncLayout);
      win.removeEventListener("orientationchange", syncLayout);
      win.removeEventListener("splayer:android-insets", syncLayout as EventListener);
      win.removeEventListener("backbutton", handleBack);
      win.removeEventListener("splayer:android-back", handleBack);
      win.visualViewport?.removeEventListener("resize", syncLayout);
      win.visualViewport?.removeEventListener("scroll", syncLayout);
    },
  };
};
