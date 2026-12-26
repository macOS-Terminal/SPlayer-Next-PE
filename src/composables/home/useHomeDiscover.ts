import type { CoverItem } from "@/types/artist";
import { useUserStore } from "@/stores/user";
import { useSettingsStore } from "@/stores/settings";
import {
  fetchRecommendPlaylists,
  fetchRadarPlaylists,
  fetchArtists,
  fetchNewAlbums,
} from "@/apis/recommend/netease";

/** 首页推荐内容缓存有效期 */
const CACHE_TTL = 30 * 60 * 1000;

/** 首页推荐内容缓存 */
interface DiscoverCache {
  at: number;
  loggedIn: boolean;
  cookieFree: boolean;
  recommend: CoverItem[];
  radar: CoverItem[];
  artists: CoverItem[];
  albums: CoverItem[];
}

/** 模块级缓存，跨页面 / 重新挂载复用 */
let cache: DiscoverCache | null = null;

/** 包裹拉取：失败记日志并回退空数组，单区块失败不影响整体 */
const safe = (label: string, task: Promise<CoverItem[]>): Promise<CoverItem[]> =>
  task.catch((error) => {
    console.warn(`[home] ${label} failed:`, error);
    return [];
  });

/**
 * 首页推荐内容
 *
 * 聚合「推荐歌单 / 雷达 / 歌手 / 新碟」四个区块，统一拉取与缓存
 * 命中缓存（30 分钟内、登录态与无 Cookie 模式一致）直接复用，避免重新挂载首页时重复请求
 */
export const useHomeDiscover = () => {
  const { t } = useI18n();
  const user = useUserStore();
  const settings = useSettingsStore();

  /** 推荐歌单 / 专属歌单 */
  const recommendPlaylists = shallowRef<CoverItem[]>([]);
  /** 雷达歌单 */
  const radarPlaylists = shallowRef<CoverItem[]>([]);
  /** 歌手推荐 */
  const artists = shallowRef<CoverItem[]>([]);
  /** 新碟上架 */
  const newAlbums = shallowRef<CoverItem[]>([]);

  /** 是否强制走无 Cookie 推荐 */
  const useCookieFree = computed(() => Boolean(settings.general.cookieFreeRecommend));

  /** 推荐歌单标题 */
  const recommendTitle = computed(() =>
    user.isLoggedIn && !useCookieFree.value
      ? t("home.recommend.title")
      : t("home.recommend.titleGuest"),
  );
  /** 推荐歌单副标题 */
  const recommendSubtitle = computed(() =>
    user.isLoggedIn && !useCookieFree.value
      ? t("home.recommend.subtitle")
      : t("home.recommend.subtitleGuest"),
  );

  /** 用缓存填充各区块 */
  const apply = (data: DiscoverCache): void => {
    recommendPlaylists.value = data.recommend;
    radarPlaylists.value = data.radar;
    artists.value = data.artists;
    newAlbums.value = data.albums;
  };

  let loadToken = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  /** 清理冷启动失败后的延迟重试定时器 */
  const clearRetryTimer = (): void => {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  /** 拉取首页推荐内容 */
  const load = async (allowRetry = true): Promise<void> => {
    clearRetryTimer();
    const token = ++loadToken;
    const loggedIn = user.isLoggedIn;
    const cookieFree = useCookieFree.value;
    if (
      cache &&
      cache.recommend.length > 0 &&
      cache.loggedIn === loggedIn &&
      cache.cookieFree === cookieFree &&
      Date.now() - cache.at < CACHE_TTL
    ) {
      apply(cache);
      return;
    }
    const [recommend, radar, artistList, albums] = await Promise.all([
      safe("recommend playlists", fetchRecommendPlaylists(loggedIn)),
      loggedIn ? safe("radar playlists", fetchRadarPlaylists()) : Promise.resolve<CoverItem[]>([]),
      safe("artists", fetchArtists()),
      safe("new albums", fetchNewAlbums()),
    ]);
    if (token !== loadToken) return;
    const next: DiscoverCache = {
      at: Date.now(),
      loggedIn,
      cookieFree,
      recommend,
      radar,
      artists: artistList,
      albums,
    };
    // 仅在推荐歌单有效时写入完整缓存，防止冷启动会话刷新中断导致空推荐被缓存 30 分钟
    if (recommend.length > 0) {
      cache = next;
    }
    apply(next);
    // 冷启动阶段可能因登录态续期/匿名会话初始化中止首次请求，若推荐歌单为空则自动补拉一次
    if (allowRetry && recommend.length === 0) {
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (token === loadToken && recommendPlaylists.value.length === 0) {
          void load(false);
        }
      }, 800);
    }
  };

  // 登录态或无 Cookie 推荐开关变化时立即刷新推荐歌单
  watch([() => user.isLoggedIn, useCookieFree], () => {
    void load(true);
  });

  onScopeDispose(clearRetryTimer);

  return {
    recommendPlaylists,
    recommendTitle,
    recommendSubtitle,
    radarPlaylists,
    artists,
    newAlbums,
    load,
  };
};
