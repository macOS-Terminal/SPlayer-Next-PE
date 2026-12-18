import type { Ref } from "vue";
import type { PlaybackContext, Track } from "@shared/types/player";
import type { QualityLevel } from "@/utils/quality";
import type { CollectionType } from "@/types/collection";
import type { DropdownMenuItem } from "@/components/ui/SDropdownMenu.vue";
import * as player from "@/core/player";
import { useSettingsStore } from "@/stores/settings";
import { usePluginsStore } from "@/stores/plugins";
import { useStatusStore } from "@/stores/status";
import { useDownloadStore } from "@/stores/download";
import { useAlbumCoversStore } from "@/stores/albumCovers";
import { useLibraryStore } from "@/stores/library";
import { useCopyText } from "@/composables/useCopyText";
import { toast } from "@/composables/useToast";
import { buildDownloadQualityItems } from "@/composables/useDownload";
import { netease as neteaseApi } from "@/apis/netease";
import { fetchKugouArtist } from "@/apis/artist/kugou";
import { withPicSize } from "@/utils/format/netease";
import { qqArtistCover } from "@/utils/format/qqmusic";
import { getTrackShareUrl } from "@/utils/format/shareUrl";
import { openExternal } from "@/utils/url";
import { navigateToAlbum, navigateToArtist, navigateToMv } from "@/utils/navigate";
import { isMvSupportedSource, resolveTrackMvIds } from "@/apis/mv";
import { getValidArtists } from "@shared/utils/track";
import { setPlayerExpanded } from "@/services/playerTransition";
import IconPlay from "~icons/lucide/play";
import IconListEnd from "~icons/lucide/list-end";
import IconListPlus from "~icons/lucide/list-plus";
import IconDisc3 from "~icons/lucide/disc-3";
import IconUser from "~icons/lucide/user";
import IconClapperboard from "~icons/lucide/clapperboard";
import IconFolderOpen from "~icons/lucide/folder-open";
import IconSquarePen from "~icons/lucide/square-pen";
import IconDownload from "~icons/lucide/download";
import IconCopy from "~icons/lucide/copy";
import IconTrash2 from "~icons/lucide/trash-2";
import IconListMinus from "~icons/lucide/list-minus";
import IconCloudOff from "~icons/lucide/cloud-off";
import IconSearch from "~icons/lucide/search";
import IconMessageCircle from "~icons/lucide/message-circle";
import IconMoreHorizontal from "~icons/lucide/more-horizontal";
import IconPuzzle from "~icons/lucide/puzzle";
import IconImage from "~icons/lucide/image";
import IconCheck from "~icons/lucide/check";

/** 有界歌手头像内存缓存，避免重复请求同一歌手头像 */
const MAX_ARTIST_AVATAR_CACHE = 128;
const artistAvatarCache = new Map<string, string>();
const inflightArtistAvatar = new Set<string>();
const artistAvatarRevision = ref(0);

/** 有界歌曲 MV 补查缓存（用于历史播放等未自带 mvId 的曲目） */
const MAX_TRACK_MV_CACHE = 128;
const trackMvCache = new Map<string, string>();
const inflightTrackMv = new Set<string>();
const trackMvRevision = ref(0);

/**
 * 写入有界曲目 MV ID 缓存
 * @param key - source:id 键
 * @param mvId - 查得的 MV 标识（无 MV 记空串）
 */
const rememberTrackMv = (key: string, mvId: string): void => {
  if (trackMvCache.size >= MAX_TRACK_MV_CACHE) {
    const oldest = trackMvCache.keys().next().value;
    if (oldest) trackMvCache.delete(oldest);
  }
  trackMvCache.set(key, mvId);
  trackMvRevision.value += 1;
};

/**
 * 写入有界歌手头像缓存（超出上限时淘汰最早条目）
 * @param cacheKey - 歌手缓存键
 * @param url - 头像地址
 */
const rememberArtistAvatar = (cacheKey: string, url: string): void => {
  if (!url) return;
  if (artistAvatarCache.size >= MAX_ARTIST_AVATAR_CACHE) {
    const oldest = artistAvatarCache.keys().next().value;
    if (oldest) artistAvatarCache.delete(oldest);
  }
  artistAvatarCache.set(cacheKey, url);
  artistAvatarRevision.value += 1;
};

/**
 * 构建歌手头像缓存键
 * @param source - 音源标识
 * @param artistId - 歌手 ID
 * @param artistName - 歌手名称
 * @returns 唯一缓存键
 */
const buildArtistAvatarKey = (
  source: Track["source"] | undefined,
  artistId: string | number | undefined,
  artistName: string,
): string => `${source ?? "unknown"}:${artistId ?? artistName.trim().toLowerCase()}`;

export interface TrackMenuOptions {
  /** 集合类型 */
  collectionType?: CollectionType;
  /** 是否有权从集合中移除曲目 */
  canRemove?: boolean;
  /** 隐藏播放相关菜单项 */
  hidePlayActions?: boolean;
  /** 播放来源上下文 */
  playbackContext?: Ref<PlaybackContext | undefined>;
  /** 添加到歌单 */
  onAddToPlaylist?: (track: Track) => void;
  /** 从集合移除回调 */
  onRemove?: (track: Track) => void;
  /** 删除文件回调 */
  onDeleteFile?: (track: Track) => void;
  /** 编辑元数据回调 */
  onEditTags?: (track: Track) => void;
  /** 下载回调；quality 为空表示用设置中的默认音质 */
  onDownload?: (track: Track, quality?: QualityLevel) => void;
  /** 从云盘删除回调 */
  onRemoveFromCloud?: (track: Track) => void;
  /** 云盘歌曲纠错回调 */
  onCloudMatch?: (track: Track) => void;
}

/**
 * 歌曲操作菜单
 * @param track - 当前操作的歌曲
 * @param options - 配置项
 */
export const useTrackMenu = (
  track: Ref<Track | null | undefined>,
  options: TrackMenuOptions = {},
) => {
  const { t } = useI18n();
  const router = useRouter();
  const status = useStatusStore();
  const settings = useSettingsStore();
  const plugins = usePluginsStore();
  const download = useDownloadStore();
  const albumCovers = useAlbumCoversStore();
  const libraryStore = useLibraryStore();
  const { copy } = useCopyText();

  /**
   * 解析并按需预取多歌手列表项头像，确保前往歌手子菜单展示清晰圆形头像
   * @param artist - 歌手信息
   * @param source - 曲目音源
   * @returns 当前可用的头像地址
   */
  const resolveArtistAvatar = (
    artist: Track["artists"][number],
    source: Track["source"] | undefined,
  ): string | undefined => {
    if (artist.avatar) return artist.avatar;
    const key = buildArtistAvatarKey(source, artist.id, artist.name);
    const cached = artistAvatarCache.get(key);
    if (cached) return cached;
    if (source === "qqmusic" && artist.id) {
      const url = qqArtistCover(String(artist.id));
      if (url) {
        rememberArtistAvatar(key, url);
        return url;
      }
    }
    return libraryStore.getArtistAvatar(artist.name);
  };

  /**
   * 后台异步预取多歌手缺失头像并刷新菜单绑定
   * @param current - 当前曲目
   */
  const prefetchMultiArtistAvatars = (current: Track): void => {
    const source = current.source;
    if (source === "plugin") return;
    const linkable = getValidArtists(current.artists).filter(
      (artist) => source === "local" || !!artist.id,
    );
    if (linkable.length <= 1) return;

    for (const artist of linkable) {
      if (artist.avatar || (source === "qqmusic" && artist.id)) continue;
      const key = buildArtistAvatarKey(source, artist.id, artist.name);
      if (artistAvatarCache.has(key) || inflightArtistAvatar.has(key)) continue;
      if (source === "local") {
        const existing = libraryStore.getArtistAvatar(artist.name);
        if (existing) {
          rememberArtistAvatar(key, existing);
          continue;
        }
        inflightArtistAvatar.add(key);
        void window.api.library
          .fetchArtistAvatar(artist.name)
          .then((res) => {
            const url = res?.success ? res.data : null;
            if (url) rememberArtistAvatar(key, url);
          })
          .catch(() => {})
          .finally(() => {
            inflightArtistAvatar.delete(key);
          });
      } else if (source === "netease" && artist.id) {
        inflightArtistAvatar.add(key);
        void neteaseApi
          .artists({ id: String(artist.id) })
          .then((res) => {
            const raw =
              (res?.artist as { img1v1Url?: string; picUrl?: string } | undefined)?.img1v1Url ??
              (res?.artist as { picUrl?: string } | undefined)?.picUrl;
            const url = withPicSize(raw, 120);
            if (url) rememberArtistAvatar(key, url);
          })
          .catch(() => {})
          .finally(() => {
            inflightArtistAvatar.delete(key);
          });
      } else if (source === "kugou" && artist.id) {
        inflightArtistAvatar.add(key);
        void fetchKugouArtist(String(artist.id), artist.name)
          .then((profile) => {
            if (profile.avatar) rememberArtistAvatar(key, profile.avatar);
          })
          .catch(() => {})
          .finally(() => {
            inflightArtistAvatar.delete(key);
          });
      }
    }
  };

  /**
   * 为缺少 mvId 的在线曲目静默补查 MV 标识，确保右键菜单与播放页菜单均展示观看 MV
   * @param current - 当前曲目
   */
  const prefetchTrackMvId = (current: Track): void => {
    if (current.mvId || !isMvSupportedSource(current.source)) return;
    const key = `${current.source}:${current.id}`;
    if (trackMvCache.has(key) || inflightTrackMv.has(key)) return;
    inflightTrackMv.add(key);
    void resolveTrackMvIds([{ id: current.id, extId: current.extId, source: current.source }])
      .then((map) => {
        rememberTrackMv(key, map[key] ?? "");
      })
      .catch(() => {
        rememberTrackMv(key, "");
      })
      .finally(() => {
        inflightTrackMv.delete(key);
      });
  };

  /**
   * 获取曲目当前有效的 MV ID（优先曲目自带字段，其次读取补查缓存）
   * @param current - 当前曲目
   * @returns MV ID 或 undefined
   */
  const getEffectiveMvId = (current: Track | null | undefined): string | undefined => {
    if (!current || !isMvSupportedSource(current.source)) return undefined;
    if (current.mvId) return current.mvId;
    const cached = trackMvCache.get(`${current.source}:${current.id}`);
    return cached || undefined;
  };

  watch(
    track,
    (current) => {
      if (current) {
        void albumCovers.ensureLoaded(current);
        prefetchMultiArtistAvatars(current);
        prefetchTrackMvId(current);
      }
    },
    { immediate: true },
  );
  const isPlaylist = options.collectionType === "playlist";
  const isCloudView = options.collectionType === "cloud";
  const showPlay = !options.hidePlayActions;
  const canRemove = options.canRemove !== false;
  // 菜单项
  const items = computed<DropdownMenuItem[]>(() => {
    void artistAvatarRevision.value;
    void trackMvRevision.value;
    const source = track.value?.source;
    const effectiveMvId = getEffectiveMvId(track.value);
    const isLocal = source === "local";
    const isCue = !!track.value?.cuePath;
    const showCloudRemove = isCloudView && track.value?.cloud === true;
    // 本地歌单支持本地、网易云（含云盘/灰色/未购数字专辑）、QQ音乐与酷狗全平台曲目加入
    const canAddToPlaylist =
      source === "local" || source === "netease" || source === "qqmusic" || source === "kugou";
    const isOnline = !!getTrackShareUrl(track.value);
    const isAlbumLinkable =
      source !== "plugin" &&
      !!track.value?.album?.name &&
      (source === "local" || !!track.value?.album.id);
    const linkableArtists =
      source === "plugin"
        ? []
        : getValidArtists(track.value?.artists).filter(
            (artist) => source === "local" || !!artist.id,
          );
    const goToArtistItem: DropdownMenuItem =
      linkableArtists.length > 1
        ? {
            key: "goToArtist",
            label: t("songList.context.goToArtist"),
            icon: markRaw(IconUser),
            show: true,
            children: linkableArtists.map((artist, idx) => ({
              key: `goToArtist:${idx}`,
              label: artist.name,
              icon: markRaw(IconUser),
              image: resolveArtistAvatar(artist, source),
              imageRounded: "full" as const,
            })),
          }
        : {
            key: "goToArtist",
            label: t("songList.context.goToArtist"),
            icon: markRaw(IconUser),
            show: linkableArtists.length > 0,
          };
    const base: DropdownMenuItem[] = [
      { key: "play", label: t("songList.context.play"), icon: markRaw(IconPlay), show: showPlay },
      {
        key: "playNext",
        label: t("songList.context.playNext"),
        icon: markRaw(IconListEnd),
        show: showPlay,
      },
      {
        key: "addToPlaylist",
        label: t("collection.addTo", { type: t("collection.playlist") }),
        icon: markRaw(IconListPlus),
        separator: showPlay,
        show: canAddToPlaylist,
      },
      {
        key: "goToAlbum",
        label: t("songList.context.goToAlbum"),
        icon: markRaw(IconDisc3),
        show: isAlbumLinkable,
      },
      goToArtistItem,
      {
        key: "watchMv",
        label: t("songList.context.watchMv"),
        icon: markRaw(IconClapperboard),
        show: Boolean(effectiveMvId),
      },
      {
        key: "showInExplorer",
        label: t("songList.context.showInExplorer"),
        icon: markRaw(IconFolderOpen),
        separator: true,
        show: isLocal,
      },
      {
        key: "copyFile",
        label: t("songList.context.copyFile"),
        icon: markRaw(IconCopy),
        separator: !isLocal,
        show: isLocal || (!!track.value && download.isDownloaded(track.value)),
      },
      {
        key: "copyPath",
        label: t("songList.context.copyPath"),
        icon: markRaw(IconCopy),
        show: isLocal,
      },
      {
        key: "editTags",
        label: t("songList.context.editTags"),
        icon: markRaw(IconSquarePen),
        show: isLocal && !isCue && !!options.onEditTags,
      },
      {
        key: "download",
        label: t("songList.context.download"),
        icon: markRaw(IconDownload),
        separator: true,
        show:
          !isLocal &&
          source !== "plugin" &&
          !!options.onDownload &&
          settings.system.download.enabled,
        children: buildDownloadQualityItems(t("download.qualityDefault"), "download:"),
      },
      {
        key: "removeFromCollection",
        label: t("collection.removeFrom", { type: t("collection.playlist") }),
        icon: markRaw(IconListMinus),
        separator: true,
        danger: true,
        show: isPlaylist && canRemove,
      },
      {
        key: "deleteFile",
        label: t("songList.context.deleteFile"),
        icon: markRaw(IconTrash2),
        separator: !(isPlaylist && canRemove),
        danger: true,
        show: isLocal && !isCue,
      },
      {
        key: "cloudMatch",
        label: t("cloud.match.action"),
        icon: markRaw(IconSquarePen),
        separator: true,
        show: showCloudRemove && !!options.onCloudMatch,
      },
      {
        key: "removeFromCloud",
        label: t("cloud.removeAction"),
        icon: markRaw(IconCloudOff),
        separator: !options.onCloudMatch,
        danger: true,
        show: showCloudRemove,
      },
      {
        key: "searchSame",
        label: t("songList.context.searchSame"),
        icon: markRaw(IconSearch),
        separator: true,
      },
      {
        key: "comments",
        label: t("comments.name"),
        icon: markRaw(IconMessageCircle),
      },
      ...(() => {
        const covers = albumCovers.getCovers(track.value);
        if (covers.length <= 1) return [] as DropdownMenuItem[];
        const activeId = albumCovers.getActiveCoverId(track.value);
        return [
          {
            key: "switchAlbumCover",
            label: t("songList.context.switchAlbumCover"),
            icon: markRaw(IconImage),
            separator: true,
            children: covers.map((opt): DropdownMenuItem => ({
              key: `cover:${opt.id}`,
              label: `${
                opt.kind === "motion" || opt.id === "motion"
                  ? t("songList.context.motionCover")
                  : opt.variantCode
                    ? t("songList.context.altCover", { code: opt.variantCode })
                    : t("songList.context.mainCover")
              }${opt.id === activeId ? "  ✓" : ""}`,
              image: opt.url,
              imageRounded: "md",
              icon: opt.id === activeId ? markRaw(IconCheck) : undefined,
            })),
          },
        ] as DropdownMenuItem[];
      })(),
      {
        key: "more",
        label: t("songList.context.more"),
        icon: markRaw(IconMoreHorizontal),
        children: [
          {
            key: "copyTitle",
            label: t("songList.context.copyTitle"),
            icon: markRaw(IconCopy),
          },
          {
            key: "copyId",
            label: t("songList.context.copyId"),
            icon: markRaw(IconCopy),
            show: !isLocal,
          },
          {
            key: "copyUrl",
            label: t("songList.context.copyUrl"),
            icon: markRaw(IconCopy),
            show: isOnline,
          },
        ],
      },
    ];
    // 插件贡献：每个有 ui 权限的插件折叠成一个以插件名命名的子菜单
    const pluginGroups: DropdownMenuItem[] = [];
    for (const group of plugins.menuContributions) {
      const children = group.menus
        .filter((menu) => !menu.sources || menu.sources.includes(source ?? ""))
        .map((menu) => ({ key: `plugin:${group.pluginId}:${menu.id}`, label: menu.label }));
      if (!children.length) continue;
      pluginGroups.push({
        key: `plugin:${group.pluginId}`,
        label: group.pluginName,
        icon: markRaw(IconPuzzle),
        separator: pluginGroups.length === 0,
        children,
      });
    }
    return [...base, ...pluginGroups];
  });

  /**
   * 执行所选歌曲菜单操作
   * @param key - 菜单项标识
   */
  const handleSelect = async (key: string): Promise<void> => {
    const current = track.value;
    if (!current) return;
    // 切换数字专辑封面
    if (key.startsWith("cover:")) {
      const coverId = key.slice("cover:".length);
      const matched = albumCovers.getCovers(current).find((opt) => opt.id === coverId);
      if (matched) {
        albumCovers.selectCover(current, matched);
        const label =
          matched.kind === "motion" || matched.id === "motion"
            ? t("songList.context.motionCover")
            : matched.variantCode
              ? t("songList.context.altCover", { code: matched.variantCode })
              : t("songList.context.mainCover");
        toast.success(t("songList.toast.coverSwitched", { label }));
      }
      return;
    }
    // 下载子菜单：download:<音质>，空音质表示默认
    if (key.startsWith("download:")) {
      const quality = key.slice("download:".length);
      options.onDownload?.(current, quality ? (quality as QualityLevel) : undefined);
      return;
    }
    // 插件菜单：plugin:<插件id>:<菜单id>（插件 id 不含冒号，按首个冒号切分）
    if (key.startsWith("plugin:")) {
      const rest = key.slice("plugin:".length);
      const sep = rest.indexOf(":");
      if (sep <= 0) return;
      const res = await window.api.plugins.invokeMenu({
        pluginId: rest.slice(0, sep),
        menuId: rest.slice(sep + 1),
        track: toRaw(current),
      });
      if (!res?.ok) {
        if (res?.error) toast.error(res.error);
        return;
      }
      // 复制 / 开链由渲染层代执行（沙箱内无剪贴板、无法开窗）
      if (res.copyText) await copy(res.copyText);
      if (res.openUrl) openExternal(res.openUrl);
      if (res.toast) toast.success(res.toast);
      return;
    }
    switch (key) {
      case "play":
        player.playNow(current, options.playbackContext?.value);
        break;
      case "playNext":
        player.insertToQueue(current, undefined, options.playbackContext?.value);
        toast.success(t("songList.toast.addedToNext"));
        break;
      case "addToPlaylist":
        options.onAddToPlaylist?.(current);
        break;
      case "goToAlbum": {
        if (!current.album?.name) break;
        navigateToAlbum(current.album.name, {
          source: current.source,
          albumId: current.album.id,
          serverId: current.serverId,
        });
        if (status.isPlayerExpanded) setPlayerExpanded(false);
        break;
      }
      case "goToArtist": {
        const firstArtist = getValidArtists(current.artists).find(
          (artist) => current.source === "local" || !!artist.id,
        );
        if (!firstArtist?.name) break;
        navigateToArtist(firstArtist.name, {
          source: current.source,
          artistId: firstArtist.id,
          serverId: current.serverId,
        });
        if (status.isPlayerExpanded) setPlayerExpanded(false);
        break;
      }
      case "watchMv": {
        const targetMvId = getEffectiveMvId(current);
        if (!targetMvId) break;
        navigateToMv(targetMvId, {
          source: current.source,
          title: current.title,
          artist: current.artists.map((artist) => artist.name).join(" / "),
          cover: current.cover,
        });
        if (status.isPlayerExpanded) setPlayerExpanded(false);
        break;
      }
      default: {
        if (key.startsWith("goToArtist:")) {
          const artistIndex = Number(key.slice("goToArtist:".length));
          const linkable =
            current.source === "plugin"
              ? []
              : getValidArtists(current.artists).filter(
                  (artist) => current.source === "local" || !!artist.id,
                );
          const targetArtist = linkable[artistIndex];
          if (targetArtist?.name) {
            navigateToArtist(targetArtist.name, {
              source: current.source,
              artistId: targetArtist.id,
              serverId: current.serverId,
            });
            if (status.isPlayerExpanded) setPlayerExpanded(false);
          }
        }
        break;
      }
      case "showInExplorer":
        if (current.cueAudioPath ?? current.path) {
          window.api.system.showInExplorer((current.cueAudioPath ?? current.path)!);
        }
        break;
      case "copyPath":
        if (current.cueAudioPath ?? current.path)
          await copy((current.cueAudioPath ?? current.path)!);
        break;
      case "copyFile":
        try {
          const copied = await window.api.system.copyTrackFile(toRaw(current));
          if (copied) toast.success(t("common.copied"));
          else toast.error(t("common.copyFailed"));
        } catch {
          toast.error(t("common.copyFailed"));
        }
        break;
      case "removeFromCollection":
        options.onRemove?.(current);
        break;
      case "deleteFile":
        options.onDeleteFile?.(current);
        break;
      case "editTags":
        options.onEditTags?.(current);
        break;
      case "removeFromCloud":
        options.onRemoveFromCloud?.(current);
        break;
      case "cloudMatch":
        options.onCloudMatch?.(current);
        break;
      case "searchSame":
        router.push({
          path: "/search",
          query: {
            q: current.title,
            ...(current.source === "plugin"
              ? { plugin: current.plugin?.pluginId, source: current.plugin?.source }
              : {}),
          },
        });
        if (status.isPlayerExpanded) setPlayerExpanded(false);
        break;
      case "comments":
        status.showComments(current);
        break;
      case "copyTitle":
        await copy(current.title);
        break;
      case "copyId":
        await copy(current.id);
        break;
      case "copyUrl":
        await copy(getTrackShareUrl(current));
        break;
    }
  };

  /** 液态玻璃菜单顶部三键快捷操作（优先从可见叶节点选取） */
  const quickActions = computed<DropdownMenuItem[]>(() => {
    const priority = showPlay
      ? ["play", "playNext", "addToPlaylist", "goToAlbum", "goToArtist", "copyTitle"]
      : ["addToPlaylist", "goToAlbum", "goToArtist", "comments", "searchSame", "copyTitle"];
    const picked: DropdownMenuItem[] = [];
    for (const key of priority) {
      const found = items.value.find(
        (item) => item.key === key && item.show !== false && !item.children?.length,
      );
      if (found) picked.push(found);
      if (picked.length >= 3) break;
    }
    return picked;
  });

  return { items, quickActions, handleSelect };
};
