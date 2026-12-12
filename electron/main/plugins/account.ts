/**
 * 插件平台账号与账号曲库
 *
 * 插件用 register({ account }) 声明账号后，宿主经这里调用登录、资料与曲库动作，
 * 并把插件返回的数据校验成渲染端可直接使用的形状
 */

import { z } from "zod/v4";
import type {
  AccountQrCheckRes,
  AccountQrRes,
  LibraryPlaylistRes,
  LibraryPlaylistsRes,
  MusicSearchRes,
  PluginAccountProfile,
  PluginAction,
  PluginLibraryPageArgs,
  PluginLibraryPlaylistArgs,
  PluginLibraryPlaylistResult,
  PluginLibraryPlaylistsArgs,
  PluginPlaylistInfo,
  PluginSearchResult,
} from "@shared/types/plugin";
import { ACTION_TIMEOUTS, PluginErrorCodes } from "@shared/defaults/plugin-api";
import { isPlayablePluginSource } from "@shared/utils/pluginSource";
import { pluginRegistry, type PluginRuntime } from "./registry";
import { callAction } from "./router";
import { candidatesToTracks } from "./search";

const pluginIdSchema = z.string().min(1).max(256);
const sourceSchema = z.string().min(1).max(128);
const pageSchema = {
  page: z.number().int().min(1).max(1000).default(1),
  limit: z.number().int().min(1).max(100).default(50),
};
const likedArgsSchema = z.strictObject({
  pluginId: pluginIdSchema,
  source: sourceSchema,
  ...pageSchema,
});
const playlistsArgsSchema = z.strictObject({ pluginId: pluginIdSchema, source: sourceSchema });
const playlistArgsSchema = z.strictObject({
  pluginId: pluginIdSchema,
  source: sourceSchema,
  id: z.string().min(1).max(512),
  ...pageSchema,
});

const qrSchema = z.object({
  key: z.string().min(1).max(2048),
  content: z.string().min(1).max(200_000),
});
const qrCheckSchema = z.object({
  state: z.enum(["expired", "waiting", "scanned", "success"]),
  nickname: z.string().max(256).optional(),
  avatarUrl: z.string().max(2048).optional(),
});
const profileSchema = z.object({
  userId: z.string().min(1).max(256),
  nickname: z.string().max(256),
  avatarUrl: z.string().max(2048).optional(),
  isVip: z.boolean().optional(),
});
const playlistInfoSchema = z.object({
  id: z.string().min(1).max(512),
  name: z.string().trim().min(1).max(512),
  cover: z.string().max(2048).optional(),
  description: z.string().max(4096).optional(),
  creator: z.string().max(256).optional(),
  trackCount: z.number().int().nonnegative().optional(),
});

/** 单个账号最多展示的歌单数 */
const MAX_PLAYLISTS = 500;

/**
 * 取出已就绪且声明了账号的插件运行时
 * @param pluginId - 插件标识
 * @returns 插件运行时
 */
const accountRuntime = (pluginId: string): PluginRuntime => {
  const id = pluginIdSchema.parse(pluginId);
  const rt = pluginRegistry.getRuntime(id);
  if (!rt?.enabled || rt.status.state !== "ready") {
    throw Object.assign(new Error(`plugin ${id} not ready`), {
      code: PluginErrorCodes.NOT_READY,
    });
  }
  if (!rt.account) {
    throw Object.assign(new Error("Plugin does not declare an account"), {
      code: PluginErrorCodes.ACTION_UNSUPPORTED,
    });
  }
  if (!pluginRegistry.getGrantedPermissions(id).includes("ui")) {
    throw Object.assign(new Error("Plugin UI permission denied"), {
      code: PluginErrorCodes.PERMISSION_DENIED,
    });
  }
  return rt;
};

/**
 * 取出账号曲库所在的独立来源运行时，并确认它声明了对应动作
 * @param pluginId - 插件标识
 * @param source - 插件内的来源 key
 * @param action - 需要调用的曲库动作
 * @returns 插件运行时
 */
const libraryRuntime = (pluginId: string, source: string, action: PluginAction): PluginRuntime => {
  const rt = accountRuntime(pluginId);
  const capability = rt.status.state === "ready" ? rt.status.sources[source] : undefined;
  if (!isPlayablePluginSource(capability) || !capability?.actions.includes(action)) {
    throw Object.assign(new Error(`Plugin source does not support ${action}`), {
      code: PluginErrorCodes.ACTION_UNSUPPORTED,
    });
  }
  return rt;
};

/**
 * 把插件返回的一页候选转换为曲目与分页信息
 * @param pluginId - 插件标识
 * @param source - 插件内的来源 key
 * @param result - 插件返回的分页结果
 * @param page - 页码，从 1 开始
 * @param limit - 每页数量
 * @returns 曲目列表及分页信息
 */
const toTrackPage = (
  pluginId: string,
  source: string,
  result: MusicSearchRes | undefined,
  page: number,
  limit: number,
): PluginSearchResult => {
  if (!Array.isArray(result?.list)) throw new Error("Invalid plugin library result");
  const items = candidatesToTracks(pluginId, source, result.list, limit);
  const total =
    Number.isSafeInteger(result.total) && result.total! >= 0
      ? result.total!
      : (page - 1) * limit + items.length;
  const hasMore =
    typeof result.hasMore === "boolean" ? result.hasMore : result.list.length >= limit;
  return { items, total, hasMore };
};

/**
 * 生成插件账号的登录二维码
 * @param pluginId - 插件标识
 * @returns 二维码标识与内容
 */
export const pluginAccountQr = async (pluginId: string): Promise<AccountQrRes> => {
  const rt = accountRuntime(pluginId);
  return qrSchema.parse(await callAction(rt, "accountQr", {}, ACTION_TIMEOUTS.accountQr));
};

/**
 * 查询插件账号的二维码状态
 * @param pluginId - 插件标识
 * @param key - 二维码标识
 * @returns 二维码状态
 */
export const pluginAccountQrCheck = async (
  pluginId: string,
  key: string,
): Promise<AccountQrCheckRes> => {
  const rt = accountRuntime(pluginId);
  const params = { key: z.string().min(1).max(2048).parse(key) };
  return qrCheckSchema.parse(
    await callAction(rt, "accountQrCheck", params, ACTION_TIMEOUTS.accountQrCheck),
  );
};

/**
 * 读取插件账号资料
 * @param pluginId - 插件标识
 * @returns 账号资料，未登录为 null
 */
export const pluginAccountProfile = async (
  pluginId: string,
): Promise<PluginAccountProfile | null> => {
  const rt = accountRuntime(pluginId);
  const result = await callAction(rt, "accountProfile", {}, ACTION_TIMEOUTS.accountProfile);
  return result ? profileSchema.parse(result) : null;
};

/**
 * 退出插件账号
 * @param pluginId - 插件标识
 */
export const pluginAccountLogout = async (pluginId: string): Promise<void> => {
  const rt = accountRuntime(pluginId);
  await callAction(rt, "accountLogout", {}, ACTION_TIMEOUTS.accountLogout);
};

/**
 * 分页读取插件账号喜欢的歌曲
 * @param args - 插件、来源与分页参数
 * @returns 曲目列表及分页信息
 */
export const pluginLibraryLiked = async (
  args: PluginLibraryPageArgs,
): Promise<PluginSearchResult> => {
  const { pluginId, source, page, limit } = likedArgsSchema.parse(args);
  const rt = libraryRuntime(pluginId, source, "libraryLiked");
  const result = await callAction<MusicSearchRes>(
    rt,
    "libraryLiked",
    { source, page, limit },
    ACTION_TIMEOUTS.libraryLiked,
  );
  return toTrackPage(pluginId, source, result, page, limit);
};

/**
 * 读取插件账号创建与收藏的歌单
 * @param args - 插件与来源
 * @returns 歌单列表
 */
export const pluginLibraryPlaylists = async (
  args: PluginLibraryPlaylistsArgs,
): Promise<PluginPlaylistInfo[]> => {
  const { pluginId, source } = playlistsArgsSchema.parse(args);
  const rt = libraryRuntime(pluginId, source, "libraryPlaylists");
  const result = await callAction<LibraryPlaylistsRes>(
    rt,
    "libraryPlaylists",
    { source },
    ACTION_TIMEOUTS.libraryPlaylists,
  );
  if (!Array.isArray(result?.list)) throw new Error("Invalid plugin playlists result");
  const playlists: PluginPlaylistInfo[] = [];
  const seen = new Set<string>();
  for (const item of result.list.slice(0, MAX_PLAYLISTS)) {
    const parsed = playlistInfoSchema.safeParse(item);
    if (!parsed.success || seen.has(parsed.data.id)) continue;
    seen.add(parsed.data.id);
    playlists.push(parsed.data);
  }
  return playlists;
};

/**
 * 分页读取插件歌单的歌曲
 * @param args - 插件、来源、歌单与分页参数
 * @returns 歌单信息、曲目列表及分页信息
 */
export const pluginLibraryPlaylist = async (
  args: PluginLibraryPlaylistArgs,
): Promise<PluginLibraryPlaylistResult> => {
  const { pluginId, source, id, page, limit } = playlistArgsSchema.parse(args);
  const rt = libraryRuntime(pluginId, source, "libraryPlaylist");
  const result = await callAction<LibraryPlaylistRes>(
    rt,
    "libraryPlaylist",
    { source, id, page, limit },
    ACTION_TIMEOUTS.libraryPlaylist,
  );
  const info = playlistInfoSchema.safeParse(result?.info);
  return {
    ...toTrackPage(pluginId, source, result, page, limit),
    info: info.success ? info.data : undefined,
  };
};
