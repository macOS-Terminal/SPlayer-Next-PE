import { app } from "electron";
import path from "node:path";
import { store } from "@main/store";
import { defaultCacheDir, isPortableMode } from "./paths";
import { isPackaged, resourcesRoot } from "./runtime";
import type { JocSettings } from "@shared/types/joc";

/**
 * 是否为开发环境
 *
 * 不以 `app.isPackaged` 直接判断：系统 electron 加载 app.asar 时该值为 false，
 * 会把发行版误判成开发环境（日志落到 dev 目录、自动更新被禁用）
 * @returns boolean
 */
export const isDev = !isPackaged();

/**
 * 解析随应用分发的 HRTF 路径，开发目录与原生模块使用相同根目录
 * @param hrtf - HRTF 标识
 * @returns 原生引擎可读取的文件路径
 */
export const getJocHrtfPath = (hrtf: JocSettings["hrtf"]): string =>
  path.join(resourcesRoot(), "joc", `joc-hrtf-${hrtf}.jochrtf`);

/** 是否为 Windows 系统 */
export const isWin = process.platform === "win32";
/** 是否为 macOS 系统 */
export const isMac = process.platform === "darwin";
/** 是否为 Linux 系统 */
export const isLinux = process.platform === "linux";

/** 是否为便携版 */
export const isPortable = isPortableMode;

/**
 * 是否为 AppX/MSIX 安装包
 * AppX 应用安装在 WindowsApps 目录下，路径包含该标识
 */
export const isAppX = isWin && process.execPath.includes("WindowsApps");

/**
 * 软件版本
 * @returns string
 */
export const appVersion = app.getVersion();

/** 应用名称 */
export const appName = app.getName();

/** 当前生效的缓存根目录 */
export const getAppCacheDir = (): string => store.get("cache.dir") || defaultCacheDir;

/** 当前生效的封面缩略图目录 */
export const getCoverCacheDir = (): string => path.join(getAppCacheDir(), "covers");

/** 当前生效的歌手头像目录 */
export const getArtistCacheDir = (): string => path.join(getAppCacheDir(), "artists");

/** 当前生效的背景图目录 */
export const getBackgroundsDir = (): string => path.join(getAppCacheDir(), "backgrounds");

/** 当前生效的歌曲缓存目录 */
export const getSongCacheDir = (): string => path.join(getAppCacheDir(), "songs");

/** 当前生效的 K 歌人声分离计算缓存目录（与歌曲缓存分离独立统计与清理） */
export const getVocalCacheDir = (): string => path.join(getAppCacheDir(), "vocal-balance");

/** 当前生效的动态封面目录 */
export const getMotionCoverCacheDir = (): string => path.join(getAppCacheDir(), "motion-covers");

/** 当前生效的下载目录（默认：系统音乐目录下的软件名子目录） */
export const getDownloadDir = (): string =>
  store.get("download.dir") || path.join(app.getPath("music"), appName);
