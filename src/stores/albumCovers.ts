import type { AlbumCoverOption, Track } from "@shared/types/player";
import { useMediaStore } from "@/stores/media";
import { useSettingsStore } from "@/stores/settings";
import { queueEntries } from "@/stores/queue";

const MAX_VARIANTS_CACHE = 64;
const MAX_OVERRIDES = 200;

interface SavedCoverOverride {
  id: string;
  url: string;
  originalUrl?: string;
}

/** 归一化封面地址用于比对（忽略协议、查询参数与网易云节点前缀） */
const canonicalCoverKey = (rawUrl: string): string => {
  try {
    const parsed = new URL(rawUrl.trim().replace(/^http:/i, "https:"));
    let host = parsed.hostname.toLowerCase();
    let pathname = parsed.pathname.toLowerCase();
    if (/^p\d+\.music\.126\.net$/.test(host)) {
      host = "music.126.net";
    }
    if (host.endsWith("gtimg.cn") || host === "y.qq.com") {
      pathname = pathname.replace(/\/t002r\d+x\d+m000/i, "/t002m000");
      pathname = pathname.replace(/\/t011r\d+x\d+m000/i, "/t011m000");
    }
    return `${host}${pathname}`;
  } catch {
    return rawUrl.trim().toLowerCase();
  }
};

/**
 * 数字专辑多封面状态管理与用户封面偏好持久化
 */
export const useAlbumCoversStore = defineStore(
  "albumCovers",
  () => {
    /** 已选替代封面的持久化映射（按专辑键索引） */
    const overrides = ref<Record<string, SavedCoverOverride>>({});

    /** 已加载的多封面候选列表缓存（LRU 上限 64） */
    const variantsMap = shallowRef<Record<string, AlbumCoverOption[]>>({});

    /** 各专辑是否可用动态封面（用于单独展示“动态封面”切换项） */
    const motionAvailableMap = shallowRef<Record<string, boolean>>({});

    /** 原始主封面快照（切回主封面时恢复） */
    const originalMainCovers = new Map<string, { url: string; originalUrl?: string }>();
    const inflight = new Map<string, Promise<AlbumCoverOption[]>>();
    const motionInflight = new Map<string, Promise<boolean>>();

    /**
     * 生成专辑唯一标识键
     * @param track - 曲目元数据
     */
    const getAlbumKey = (track: Track | null | undefined): string | null => {
      if (!track) return null;
      const albumId = track.album?.id?.trim();
      const albumName = track.album?.name?.trim();
      if (!albumId && !albumName) return null;
      return `${track.source}:${track.serverId ?? ""}:${albumId || albumName}`;
    };

    /** 记住专辑的原始主封面地址，避免切换替代封面后丢失默认地址 */
    const rememberOriginalCover = (track: Track): void => {
      const key = getAlbumKey(track);
      if (!key || originalMainCovers.has(key)) return;
      const override = overrides.value[key];
      const currentUrl = track.cover || track.coverOriginal;
      if (!currentUrl) return;
      if (override && currentUrl === override.url) return;
      if (originalMainCovers.size >= MAX_VARIANTS_CACHE) {
        const oldest = originalMainCovers.keys().next().value;
        if (oldest) originalMainCovers.delete(oldest);
      }
      originalMainCovers.set(key, {
        url: track.cover || currentUrl,
        originalUrl: track.coverOriginal || track.cover || currentUrl,
      });
    };

    /**
     * 更新专辑的动态封面可用状态
     * @param track - 目标曲目
     * @param available - 是否存在可用动态封面
     */
    const setMotionAvailable = (track: Track | null | undefined, available: boolean): void => {
      const key = getAlbumKey(track);
      if (!key) return;
      if (motionAvailableMap.value[key] === available) return;
      const next = { ...motionAvailableMap.value };
      const keys = Object.keys(next);
      if (keys.length >= MAX_VARIANTS_CACHE && !(key in next)) {
        delete next[keys[0]!];
      }
      next[key] = available;
      motionAvailableMap.value = next;
    };

    /** 探测当前曲目所属专辑是否存在可用动态封面 */
    const probeMotionAvailability = async (track: Track, key: string): Promise<boolean> => {
      const cached = motionAvailableMap.value[key];
      if (cached !== undefined) return cached;
      const settings = useSettingsStore();
      const source = settings.player.motionCoverSource;
      if (source === "off" || !window.api?.motionCover?.resolve) return false;
      const running = motionInflight.get(key);
      if (running) return running;

      const task = (async () => {
        try {
          const rawTrack = toRaw(track);
          let res = await window.api.motionCover
            .resolve(rawTrack, source, "square")
            .catch(() => null);
          if (!res) {
            res = await window.api.motionCover.resolve(rawTrack, source, "tall").catch(() => null);
          }
          const available = Boolean(res);
          setMotionAvailable(track, available);
          return available;
        } catch {
          return false;
        } finally {
          motionInflight.delete(key);
        }
      })();
      motionInflight.set(key, task);
      return task;
    };

    /** 判断当前是否启用了动态封面且该专辑存在动态封面 */
    const hasMotionOptionForKey = (key: string): boolean => {
      const settings = useSettingsStore();
      return settings.player.motionCoverSource !== "off" && motionAvailableMap.value[key] === true;
    };

    /** 获取已缓存的可选封面列表（含独立的动态封面选项） */
    const getCovers = (track: Track | null | undefined): AlbumCoverOption[] => {
      const key = getAlbumKey(track);
      if (!key) return [];
      const base = variantsMap.value[key] ?? [];
      if (base.length === 0) return [];
      if (!hasMotionOptionForKey(key)) return base;
      const mainOpt = base.find((opt) => opt.id === "main") ?? base[0]!;
      return [
        {
          id: "motion",
          kind: "motion",
          url: mainOpt.url,
          originalUrl: mainOpt.originalUrl || mainOpt.url,
        },
        ...base,
      ];
    };

    /** 获取当前曲目生效的封面 ID */
    const getActiveCoverId = (track: Track | null | undefined): string => {
      const key = getAlbumKey(track);
      if (!key) return "main";
      const hasMotion = hasMotionOptionForKey(key);
      const override = overrides.value[key];
      if (override) {
        if (override.id === "motion") return hasMotion ? "motion" : "main";
        return override.id;
      }
      if (hasMotion) return "motion";
      const list = variantsMap.value[key];
      const rawUrl = track?.cover || track?.coverOriginal;
      if (list?.length && rawUrl) {
        const currentKey = canonicalCoverKey(rawUrl);
        const matched = list.find((opt) => canonicalCoverKey(opt.url) === currentKey);
        if (matched) return matched.id;
      }
      return "main";
    };

    /**
     * 判断当前专辑是否显式切换为静态数字封面（用于关闭歌词界面的动态封面覆盖）
     * @param track - 目标曲目
     * @returns 是否显式选择了静态封面
     */
    const isStaticCoverSelected = (track: Track | null | undefined): boolean => {
      const key = getAlbumKey(track);
      if (!key) return false;
      const override = overrides.value[key];
      return Boolean(override && override.id !== "motion");
    };

    /** 按偏好覆盖更新单首曲目对象并返回副本（无变化返回原引用） */
    const withAppliedOverride = (track: Track): Track => {
      const key = getAlbumKey(track);
      if (!key) return track;
      rememberOriginalCover(track);
      const override = overrides.value[key];
      if (!override || override.id === "motion") return track;
      if (track.cover === override.url) return track;
      return {
        ...track,
        cover: override.url,
        coverOriginal: override.originalUrl || override.url,
      };
    };

    /**
     * 异步加载某首曲目所属专辑的多封面选项
     * @param track - 目标曲目
     */
    const ensureLoaded = async (track: Track | null | undefined): Promise<AlbumCoverOption[]> => {
      if (!track) return [];
      const key = getAlbumKey(track);
      if (!key) return [];
      rememberOriginalCover(track);
      const cached = variantsMap.value[key];
      if (cached) {
        if (motionAvailableMap.value[key] === undefined) {
          await probeMotionAvailability(track, key);
        }
        return getCovers(track);
      }
      const running = inflight.get(key);
      if (running) return running;

      const orig = originalMainCovers.get(key);
      const queryTrack: Track = orig
        ? { ...toRaw(track), cover: orig.url, coverOriginal: orig.originalUrl }
        : toRaw(track);

      const task = (window.api?.albumCovers?.get(queryTrack) ?? Promise.resolve([]))
        .then(async (list) => {
          if (list.length > 0) {
            const officialMain = list.find((item) => item.id === "main");
            if (officialMain) {
              originalMainCovers.set(key, {
                url: officialMain.url,
                originalUrl: officialMain.originalUrl || officialMain.url,
              });
            }
            const next = { ...variantsMap.value };
            const keys = Object.keys(next);
            if (keys.length >= MAX_VARIANTS_CACHE && !(key in next)) {
              delete next[keys[0]!];
            }
            next[key] = list;
            variantsMap.value = next;
            await probeMotionAvailability(queryTrack, key);
          }
          return getCovers(track);
        })
        .catch(() => [] as AlbumCoverOption[])
        .finally(() => {
          inflight.delete(key);
        });

      inflight.set(key, task);
      return task;
    };

    /**
     * 切换专辑显示封面，并即时同步当前播放与队列
     * @param track - 目标曲目
     * @param option - 选中的封面选项
     */
    const selectCover = (track: Track, option: AlbumCoverOption): void => {
      const key = getAlbumKey(track);
      if (!key) return;
      rememberOriginalCover(track);

      const orig = originalMainCovers.get(key);
      const isMotionOption = option.kind === "motion" || option.id === "motion";
      const isMainOrMotion = isMotionOption || option.id === "main";
      const targetUrl = isMainOrMotion ? orig?.url || option.url : option.url;
      const targetOrigUrl = isMainOrMotion
        ? orig?.originalUrl || option.originalUrl || targetUrl
        : option.originalUrl || option.url;

      const nextOverrides = { ...overrides.value };
      const initialUrl = track.cover || track.coverOriginal;
      const shouldClearOverride =
        isMotionOption ||
        (option.id === "main" &&
          !hasMotionOptionForKey(key) &&
          (!initialUrl || canonicalCoverKey(initialUrl) === canonicalCoverKey(targetUrl)));

      if (shouldClearOverride) {
        delete nextOverrides[key];
      } else {
        delete nextOverrides[key];
        const existingKeys = Object.keys(nextOverrides);
        if (existingKeys.length >= MAX_OVERRIDES) {
          delete nextOverrides[existingKeys[0]!];
        }
        nextOverrides[key] = {
          id: option.id,
          url: targetUrl,
          originalUrl: targetOrigUrl,
        };
      }
      overrides.value = nextOverrides;

      const media = useMediaStore();
      if (getAlbumKey(media.track) === key && media.track) {
        media.track = {
          ...media.track,
          cover: targetUrl,
          coverOriginal: targetOrigUrl,
        };
      }

      if (queueEntries.value.some((entry) => getAlbumKey(entry.track) === key)) {
        queueEntries.value = queueEntries.value.map((entry) =>
          getAlbumKey(entry.track) === key
            ? {
                ...entry,
                track: { ...entry.track, cover: targetUrl, coverOriginal: targetOrigUrl },
              }
            : entry,
        );
      }
    };

    return {
      overrides,
      getAlbumKey,
      getCovers,
      getActiveCoverId,
      isStaticCoverSelected,
      setMotionAvailable,
      withAppliedOverride,
      ensureLoaded,
      selectCover,
    };
  },
  {
    persist: {
      storage: localStorage,
      pick: ["overrides"],
    },
  },
);
