/**
 * 平台网页登录窗口管理
 *
 * 打开独立的 BrowserWindow 加载平台官方登录页，使用专属 session 分区隔离 cookie；
 * 用户登录成功后从该分区读取关键 cookie 并返回
 *
 * 同一时刻只允许一个登录窗口存在。
 */

import { BrowserWindow, session, type Session } from "electron";
import { getMainWindow } from "./main";
import { getKgAppid } from "@main/apis/kugou/core/config";
import { coreLog } from "@main/utils/logger";
import { t } from "@main/utils/i18n";

/**
 * 伪装成普通桌面 Chrome
 * 默认 UA 含 "Electron/..."，部分平台会判定为不受支持环境，渲染极慢且无法跳转
 */
const FAKE_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

/** 平台登录窗口配置 */
interface LoginPlatformConfig {
  titleKey: Parameters<typeof t>[0];
  url: string;
  partition: string;
  logTag: string;
  allowPopupHosts?: string[];
  collectCookies: (ses: Session) => Promise<Record<string, string> | null>;
}

let activeWin: BrowserWindow | null = null;
let pollTimer: NodeJS.Timeout | null = null;

const stopPolling = (): void => {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
};

/**
 * 通用平台登录窗口创建与轮询管理
 * @param config - 平台配置
 * @returns 登录成功返回 cookies 对象；用户关闭窗口返回 null
 */
const openLoginWindow = async (
  config: LoginPlatformConfig,
): Promise<Record<string, string> | null> => {
  // 已存在则先聚焦
  if (activeWin && !activeWin.isDestroyed()) {
    activeWin.focus();
    return null;
  }

  // 清除旧的登录会话数据，避免残留 cookie 干扰
  const ses = session.fromPartition(config.partition);
  await ses.clearStorageData({ storages: ["cookies", "localstorage", "indexdb"] });
  ses.setUserAgent(FAKE_UA);

  const parent = getMainWindow() ?? undefined;

  activeWin = new BrowserWindow({
    parent,
    modal: false,
    width: 1024,
    height: 720,
    minWidth: 800,
    minHeight: 600,
    center: true,
    title: t(config.titleKey),
    autoHideMenuBar: true,
    backgroundColor: "#ffffff",
    show: false,
    webPreferences: {
      session: ses,
      // sandbox 模式下部分音乐网站 JS 渲染极慢；登录窗口无自有业务代码，关闭沙箱影响可控
      sandbox: false,
      spellcheck: false,
      backgroundThrottling: false,
      nodeIntegration: false,
      contextIsolation: true,
    },
  });

  const childWindows = new Set<BrowserWindow>();
  activeWin.webContents.setUserAgent(FAKE_UA);
  activeWin.webContents.setWindowOpenHandler(({ url }) => {
    if (!config.allowPopupHosts?.length) return { action: "deny" };
    try {
      const host = new URL(url).hostname;
      if (
        config.allowPopupHosts.some(
          (allowed) => host === allowed || host.endsWith(`.${allowed}`),
        )
      ) {
        return {
          action: "allow",
          overrideBrowserWindowOptions: {
            parent: activeWin ?? undefined,
            width: 560,
            height: 640,
            autoHideMenuBar: true,
            backgroundColor: "#ffffff",
            webPreferences: {
              session: ses,
              sandbox: false,
              spellcheck: false,
              nodeIntegration: false,
              contextIsolation: true,
            },
          },
        };
      }
    } catch {
      /* 非法 URL 一律拦截 */
    }
    return { action: "deny" };
  });
  activeWin.webContents.on("did-create-window", (child) => {
    child.webContents.setUserAgent(FAKE_UA);
    childWindows.add(child);
    child.once("closed", () => childWindows.delete(child));
  });

  return await new Promise<Record<string, string> | null>((resolve) => {
    let settled = false;
    const finish = (result: Record<string, string> | null): void => {
      if (settled) return;
      settled = true;
      stopPolling();
      for (const child of childWindows) {
        if (!child.isDestroyed()) child.destroy();
      }
      childWindows.clear();
      if (activeWin && !activeWin.isDestroyed()) activeWin.destroy();
      activeWin = null;
      resolve(result);
    };

    // ready-to-show 比 did-finish-load 更早，避免被大量异步资源拖住显示
    activeWin!.once("ready-to-show", () => activeWin?.show());

    activeWin!.webContents.once("dom-ready", () => {
      pollTimer = setInterval(async () => {
        try {
          const cookies = await config.collectCookies(ses);
          if (cookies) finish(cookies);
        } catch (err) {
          coreLog.warn(`${config.logTag} poll cookies failed:`, err);
        }
      }, 1000);
    });

    activeWin!.on("closed", () => finish(null));

    activeWin!.loadURL(config.url, { userAgent: FAKE_UA }).catch((err) => {
      coreLog.error(`${config.logTag} loadURL failed:`, err);
      finish(null);
    });
  });
};

/** NCM 关心的关键 cookie；未取到 MUSIC_U 视为未登录 */
const NETEASE_COOKIE_KEYS = ["MUSIC_U", "__csrf", "NMTID", "MUSIC_A"];

/** NCM 登录配置 */
const NETEASE_CONFIG: LoginPlatformConfig = {
  titleKey: "loginNetease",
  url: "https://music.163.com/#/login",
  partition: "persist:netease-login",
  logTag: "[login]",
  collectCookies: async (ses) => {
    // 按 URL 取，能拿到 domain 和 .domain 两种维度，否则部分 cookie 漏取
    const all = await ses.cookies.get({ url: "https://music.163.com" });
    const musicU = all.find((c) => c.name === "MUSIC_U");
    if (!musicU?.value) return null;
    const out: Record<string, string> = {};
    for (const key of NETEASE_COOKIE_KEYS) {
      const hit = all.find((c) => c.name === key);
      if (hit?.value) out[key] = hit.value;
    }
    return out;
  },
};

/**
 * 打开 NCM 网页登录窗口
 * @returns 登录成功返回 cookies 对象；用户关闭窗口返回 null
 */
export const openNeteaseLoginWindow = async (): Promise<Record<string, string> | null> => {
  return await openLoginWindow(NETEASE_CONFIG);
};

/** 安全的 URL / %uXXXX 解码，用于解析 KG 复合 Cookie 内昵称与头像 */
const safeDecodeKugouValue = (raw: string): string => {
  const unicodeDecoded = raw.replace(/%u([0-9a-fA-F]{4})/g, (_, hex) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
  try {
    return decodeURIComponent(unicodeDecoded);
  } catch {
    return unicodeDecoded;
  }
};

/**
 * 从 KG 原始 Cookie 键值对中提取标准化凭据（兼容直传 token/userid 与网页复合 KuGoo Cookie）
 * @param rawCookies - 原始 Cookie 字典
 * @returns 提取到的有效 KG 凭据；不满足条件返回 null
 */
export const parseKugouCookieRecord = (
  rawCookies: Record<string, string>,
): Record<string, string> | null => {
  const directUid = String(rawCookies.userid || "").trim();
  const directToken = String(rawCookies.token || "").trim();
  if (/^\d+$/.test(directUid) && Number(directUid) > 0 && directToken.length >= 16) {
    return {
      ...rawCookies,
      userid: directUid,
      token: directToken,
    };
  }

  const compound = rawCookies.KuGoo || rawCookies.kugoo;
  if (!compound) return null;
  const parts = new URLSearchParams(compound);
  const userid = (parts.get("KugooID") || parts.get("userid") || "").trim();
  const token = (parts.get("t") || parts.get("token") || "").trim();
  if (!/^\d+$/.test(userid) || Number(userid) <= 0 || token.length < 16) {
    return null;
  }

  const out: Record<string, string> = { userid, token };
  const t1 = parts.get("t1")?.trim();
  const authAppid = parts.get("a_id")?.trim();
  const nickname = parts.get("NickName")?.trim();
  const avatar = parts.get("Pic")?.trim();
  if (t1) out.t1 = t1;
  if (authAppid) out.authAppid = authAppid;
  if (nickname) out.nickname = safeDecodeKugouValue(nickname);
  if (avatar) {
    out.avatar = safeDecodeKugouValue(avatar).replace(/^http:\/\//, "https://");
  }
  return out;
};

/** QM 网页登录关键 cookie 键名 */
const QQMUSIC_COOKIE_KEYS = [
  "uin",
  "p_uin",
  "wxuin",
  "qm_str_musicid",
  "qm_keyst",
  "qqmusic_key",
  "pskey",
  "p_skey",
  "skey",
  "wxopenid",
  "wxrefresh_token",
  "wxunionid",
  "euin",
  "tmeLoginType",
  "login_type",
  "musicid",
  "musickey",
];

/** QM 网页登录配置 */
const QQMUSIC_CONFIG: LoginPlatformConfig = {
  titleKey: "loginQQMusic",
  url: "https://y.qq.com/n/ryqq/profile",
  partition: "persist:qqmusic-login",
  logTag: "[login-qm]",
  allowPopupHosts: [
    "y.qq.com",
    "music.qq.com",
    "graph.qq.com",
    "ptlogin2.qq.com",
    "ssl.ptlogin2.qq.com",
    "xui.ptlogin2.qq.com",
    "open.weixin.qq.com",
    "wx.qq.com",
  ],
  collectCookies: async (ses) => {
    const all = await ses.cookies.get({ domain: "qq.com" });
    const raw: Record<string, string> = {};
    for (const key of QQMUSIC_COOKIE_KEYS) {
      const hit = all.find((c) => c.name === key && c.value);
      if (hit?.value) raw[key] = hit.value;
    }
    const key = raw.qm_keyst || raw.qqmusic_key || raw.musickey;
    const rawUin =
      raw.qm_str_musicid || raw.uin || raw.wxuin || raw.p_uin || raw.musicid || "";
    const cleanUin = rawUin.replace(/^o0*/, "");
    if (!key || !cleanUin || cleanUin === "0") return null;

    if (!raw.qm_keyst) raw.qm_keyst = key;
    if (!raw.uin && !raw.wxuin) raw.uin = cleanUin;
    if (!raw.tmeLoginType && (raw.wxuin || raw.wxopenid || /^W_X/i.test(key))) {
      raw.tmeLoginType = "1";
    }
    return raw;
  },
};

/**
 * 打开 QM 网页登录窗口
 * @returns 登录成功返回 cookies 对象；用户关闭窗口返回 null
 */
export const openQQMusicLoginWindow = async (): Promise<Record<string, string> | null> => {
  return await openLoginWindow(QQMUSIC_CONFIG);
};

/**
 * 打开 KG 网页登录窗口
 * @returns 登录成功返回凭据对象；用户关闭窗口返回 null
 */
export const openKugouLoginWindow = async (): Promise<Record<string, string> | null> => {
  const url = `https://login-user.kugou.com/login/?appid=${getKgAppid()}&ref=https://www.kugou.com/reg/web/&redirect_uri=https://staticssl.kugou.com/common/html/login/regok.html`;
  return await openLoginWindow({
    titleKey: "loginKugou",
    url,
    partition: "persist:kugou-login",
    logTag: "[login-kg]",
    allowPopupHosts: [
      "login-user.kugou.com",
      "openplat-user.kugou.com",
      "www.kugou.com",
      "staticssl.kugou.com",
      "graph.qq.com",
      "xui.ptlogin2.qq.com",
      "ssl.ptlogin2.qq.com",
      "ptlogin2.qq.com",
      "open.weixin.qq.com",
      "wx.qq.com",
    ],
    collectCookies: async (ses) => {
      const all = await ses.cookies.get({ domain: "kugou.com" });
      const raw: Record<string, string> = {};
      for (const c of all) {
        if (c.value) raw[c.name] = c.value;
      }
      return parseKugouCookieRecord(raw);
    },
  });
};
