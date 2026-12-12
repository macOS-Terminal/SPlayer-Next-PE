import type { Track } from "@shared/types/player";
import type { PlatformProfile } from "@shared/types/platform";
import type { PluginPlaylistInfo } from "@shared/types/plugin";
import { usePluginsStore } from "@/stores/plugins";

/** 插件声明的平台账号 */
export interface PluginAccountEntry {
  pluginId: string;
  /** 平台展示名 */
  name: string;
  /** 账号曲库对应的独立来源 key */
  source: string;
  userIdLabel: string;
  supportsLiked: boolean;
  supportsPlaylists: boolean;
}

/** 喜欢列表单页数量与最多页数，限制单个账号常驻内存的曲目量 */
const LIKED_PAGE_SIZE = 100;
const LIKED_MAX_PAGES = 30;

/**
 * 生成插件歌单的合集 ID
 * @param pluginId - 插件标识
 * @param source - 插件内的来源 key
 * @param playlistId - 来源内的歌单 ID
 * @returns 可放进合集路由的 ID
 */
export const encodePluginCollectionId = (
  pluginId: string,
  source: string,
  playlistId: string,
): string => [pluginId, source, playlistId].map(encodeURIComponent).join(":");

/**
 * 解析插件歌单的合集 ID
 * @param id - 合集 ID
 * @returns 插件、来源与歌单 ID，格式不符时为 null
 */
export const decodePluginCollectionId = (
  id: string,
): { pluginId: string; source: string; playlistId: string } | null => {
  const parts = id.split(":");
  if (parts.length !== 3 || parts.some((part) => !part)) return null;
  const [pluginId, source, playlistId] = parts.map(decodeURIComponent);
  return { pluginId, source, playlistId };
};

/** 插件平台账号及其喜欢、歌单数据 */
export const usePluginAccountStore = defineStore("pluginAccount", () => {
  const plugins = usePluginsStore();

  const profiles = ref<Record<string, PlatformProfile>>({});
  const likedTracks = shallowRef<Record<string, Track[]>>({});
  const likedLoading = ref<Record<string, boolean>>({});
  const playlists = shallowRef<Record<string, PluginPlaylistInfo[]>>({});
  /** 账号切换或退出后丢弃在途请求的结果 */
  const generations = new Map<string, number>();

  /** 已就绪且授权了界面扩展的插件账号 */
  const accounts = computed<PluginAccountEntry[]>(() =>
    plugins.list.flatMap((info) => {
      if (!info.enabled || info.permissions?.ui !== true || info.status.state !== "ready") {
        return [];
      }
      const account = info.status.account;
      if (!account) return [];
      const actions = info.status.sources[account.source]?.actions ?? [];
      return [
        {
          pluginId: info.manifest.id,
          name: account.name,
          source: account.source,
          userIdLabel: account.userIdLabel ?? "ID",
          supportsLiked: actions.includes("libraryLiked"),
          supportsPlaylists:
            actions.includes("libraryPlaylists") && actions.includes("libraryPlaylist"),
        },
      ];
    }),
  );

  /** 已登录的插件账号 */
  const loggedInAccounts = computed(() =>
    accounts.value.filter((account) => profiles.value[account.pluginId]),
  );

  /**
   * 丢弃某个插件账号的缓存数据
   * @param pluginId - 插件标识
   */
  const clear = (pluginId: string): void => {
    generations.set(pluginId, (generations.get(pluginId) ?? 0) + 1);
    const { [pluginId]: _profile, ...restProfiles } = profiles.value;
    profiles.value = restProfiles;
    const { [pluginId]: _liked, ...restLiked } = likedTracks.value;
    likedTracks.value = restLiked;
    const { [pluginId]: _playlists, ...restPlaylists } = playlists.value;
    playlists.value = restPlaylists;
    delete likedLoading.value[pluginId];
  };

  /**
   * 向插件读取账号资料并同步登录状态
   * @param pluginId - 插件标识
   * @returns 账号资料，未登录为 null
   */
  const refreshProfile = async (pluginId: string): Promise<PlatformProfile | null> => {
    const latest = await window.api.plugins.accountProfile(pluginId);
    if (!latest) {
      if (profiles.value[pluginId]) clear(pluginId);
      return null;
    }
    if (profiles.value[pluginId] && profiles.value[pluginId].userId !== latest.userId) {
      clear(pluginId);
    }
    const profile: PlatformProfile = {
      userId: latest.userId,
      nickname: latest.nickname || latest.userId,
      avatarUrl: latest.avatarUrl ?? "",
      isVip: latest.isVip === true,
    };
    profiles.value = { ...profiles.value, [pluginId]: profile };
    return profile;
  };

  /**
   * 退出插件账号并清空其数据
   * @param pluginId - 插件标识
   */
  const logout = async (pluginId: string): Promise<void> => {
    await window.api.plugins.accountLogout(pluginId);
    clear(pluginId);
  };

  /**
   * 加载插件账号喜欢的歌曲
   * @param pluginId - 插件标识
   * @param force - 是否忽略已有数据重新拉取
   */
  const ensureLiked = async (pluginId: string, force = false): Promise<void> => {
    const account = accounts.value.find((item) => item.pluginId === pluginId);
    if (!account?.supportsLiked || likedLoading.value[pluginId]) return;
    if (!force && likedTracks.value[pluginId]) return;
    const generation = generations.get(pluginId) ?? 0;
    likedLoading.value[pluginId] = true;
    try {
      const tracks: Track[] = [];
      const seen = new Set<string>();
      for (let page = 1; page <= LIKED_MAX_PAGES; page++) {
        const result = await window.api.plugins.libraryLiked({
          pluginId,
          source: account.source,
          page,
          limit: LIKED_PAGE_SIZE,
        });
        if ((generations.get(pluginId) ?? 0) !== generation) return;
        for (const track of result.items) {
          if (seen.has(track.id)) continue;
          seen.add(track.id);
          tracks.push(track);
        }
        likedTracks.value = { ...likedTracks.value, [pluginId]: tracks.slice() };
        if (!result.hasMore || result.items.length === 0) break;
      }
    } finally {
      if ((generations.get(pluginId) ?? 0) === generation) delete likedLoading.value[pluginId];
    }
  };

  /**
   * 加载插件账号的歌单
   * @param pluginId - 插件标识
   * @param force - 是否忽略已有数据重新拉取
   */
  const ensurePlaylists = async (pluginId: string, force = false): Promise<void> => {
    const account = accounts.value.find((item) => item.pluginId === pluginId);
    if (!account?.supportsPlaylists) return;
    if (!force && playlists.value[pluginId]) return;
    const generation = generations.get(pluginId) ?? 0;
    const list = await window.api.plugins.libraryPlaylists({ pluginId, source: account.source });
    if ((generations.get(pluginId) ?? 0) !== generation) return;
    playlists.value = { ...playlists.value, [pluginId]: list };
  };

  watch(
    accounts,
    (next, previous) => {
      const active = new Set(next.map((account) => account.pluginId));
      for (const account of previous ?? []) {
        if (!active.has(account.pluginId)) clear(account.pluginId);
      }
      const known = new Set((previous ?? []).map((account) => account.pluginId));
      for (const account of next) {
        if (known.has(account.pluginId)) continue;
        refreshProfile(account.pluginId).catch((err) => {
          console.warn("[pluginAccount] 读取账号资料失败", account.pluginId, err);
        });
      }
    },
    { immediate: true },
  );

  if (!plugins.loaded) void plugins.load();

  return {
    accounts,
    loggedInAccounts,
    profiles,
    likedTracks,
    likedLoading,
    playlists,
    refreshProfile,
    logout,
    ensureLiked,
    ensurePlaylists,
  };
});
