/**
 * 数字专辑多封面解析（主封面 / 封面 A / 封面 B...）
 * 严格按歌曲当前播放平台查询接口，并按规范化 CDN/尺寸键值去重，仅在本地切换展示封面
 */

import { createRequest } from "@main/apis/netease/core/request";
import { qmRequest } from "@main/apis/qqmusic/core/request";
import type { AlbumCoverOption, Track } from "@shared/types/player";

/** 模块级有界缓存，最多保留最近 100 张专辑 */
const MAX_CACHE_ENTRIES = 100;
const coverCache = new Map<string, AlbumCoverOption[]>();
const inflight = new Map<string, Promise<AlbumCoverOption[]>>();

const IMAGE_URL_RE = /\.(jpe?g|png|webp|avif|bmp)(?:[?#].*)?$/i;
const COVER_PATH_HINT_RE =
  /(y\.gtimg\.cn\/music\/photo_new|y\.qq\.com\/music\/photo_new|p\d+\.music\.126\.net)/i;
const IGNORE_URL_RE = /(avatar|icon|badge|logo|emoji|button|arrow|vip|loading|placeholder|banner)/i;

/** 仅允许明确属于数字专辑多封面的白名单字段，避免误抓推荐专辑/艺人头像/宣传横幅 */
const DIGITAL_COVER_ARRAY_KEYS = new Set([
  "albumcovers",
  "multicovers",
  "coverlist",
  "extracovers",
  "extcovers",
  "extcoverpics",
  "coverpicurls",
  "picurls",
  "covers",
  "album_covers",
  "multi_covers",
  "cover_list",
  "ext_covers",
  "pic_urls",
]);

const DIGITAL_COVER_LEAF_KEYS = new Set([
  "cover",
  "coverurl",
  "coverimgurl",
  "albumcoverurl",
  "picurl",
  "url",
  "img",
  "imgurl",
  "pic",
  "pic_url",
  "cover_url",
]);

/** 构造按来源与专辑标识隔离的缓存键 */
const buildCacheKey = (track: Track): string | null => {
  const albumId = track.album?.id?.trim();
  const albumName = track.album?.name?.trim();
  if (!albumId && !albumName) return null;
  return `${track.source}:${track.serverId ?? ""}:${albumId || albumName}`;
};

/**
 * 提取用于严格去重的封面规范标识（消除网易云 p1..p4 子域名、QQ 音乐尺寸前缀与查询参数差异）
 * @param rawUrl - 原始图片链接
 * @returns 去重键
 */
export const canonicalImageKey = (rawUrl: string): string => {
  try {
    const u = new URL(rawUrl.trim().replace(/^http:/i, "https:"));
    let host = u.hostname.toLowerCase();
    let pathname = u.pathname.toLowerCase();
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
 * 规范化并升级图片地址到 HTTPS 高清版本
 * @param rawUrl - 原始图片地址
 * @returns 清理后的 HTTPS URL
 */
const normalizeImageUrl = (rawUrl: string): string => {
  const https = rawUrl.trim().replace(/^http:/i, "https:");
  return https.split("?")[0] ?? https;
};

/** 判断候选链接是否为有效专辑封面图片（过滤图标、视频、头像与横幅） */
const isLikelyCoverUrl = (rawUrl: string): boolean => {
  if (!/^https?:\/\//i.test(rawUrl)) return false;
  if (/\.(mp4|m3u8|svg|gif)(\?|$)/i.test(rawUrl)) return false;
  if (IGNORE_URL_RE.test(rawUrl)) return false;
  return IMAGE_URL_RE.test(rawUrl) || COVER_PATH_HINT_RE.test(rawUrl);
};

/** 仅从白名单数字专辑多封面字段提取 URL，不扫描艺人、推荐、富文本等无关字段 */
const extractCoverListNode = (node: unknown, out: string[], depth = 0): void => {
  if (depth > 4 || node == null) return;
  if (typeof node === "string") {
    const trimmed = node.trim();
    if (!trimmed) return;
    if ((trimmed.startsWith("{") || trimmed.startsWith("[")) && depth < 3) {
      try {
        extractCoverListNode(JSON.parse(trimmed), out, depth + 1);
      } catch {
        // 非 JSON 字符串忽略
      }
      return;
    }
    if (isLikelyCoverUrl(trimmed)) out.push(normalizeImageUrl(trimmed));
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) extractCoverListNode(item, out, depth + 1);
    return;
  }
  if (typeof node === "object") {
    const record = node as Record<string, unknown>;
    if (record.type !== undefined && typeof record.resource === "string" && record.type !== 2) {
      return;
    }
    for (const [k, v] of Object.entries(record)) {
      const lower = k.toLowerCase();
      if (DIGITAL_COVER_LEAF_KEYS.has(lower) || DIGITAL_COVER_ARRAY_KEYS.has(lower)) {
        extractCoverListNode(v, out, depth + 1);
      }
    }
  }
};

/** 从容器对象读取指定数字专辑字段并收集候选封面（仅校验真实 albumId/albumMid，避免误拒 mall product id） */
const pickExplicitDigitalFields = (
  container: Record<string, unknown> | undefined,
  acceptedIds: ReadonlySet<string>,
  out: string[],
  isProductContainer = false,
): void => {
  if (!container) return;
  const returnedAlbumId =
    container.albumId ??
    container.album_id ??
    container.albumMid ??
    container.album_mid ??
    (isProductContainer ? undefined : container.id);
  if (
    returnedAlbumId != null &&
    String(returnedAlbumId).trim() &&
    !acceptedIds.has(String(returnedAlbumId).trim())
  ) {
    return;
  }
  for (const [k, v] of Object.entries(container)) {
    const lower = k.toLowerCase();
    if (DIGITAL_COVER_ARRAY_KEYS.has(lower)) {
      extractCoverListNode(v, out, 0);
    } else if ((lower === "skulist" || lower === "skus") && Array.isArray(v)) {
      for (const sku of v) {
        if (sku && typeof sku === "object") extractCoverListNode(sku, out, 0);
      }
    }
  }
};

/**
 * 获取网易云数字专辑全部公开封面（优先请求 `vipmall/albumproduct/detail/v2` 读取官方 `multipleVersionInfos`，单封面或未开放多封面直接返回空）
 * @param albumId - 网易云专辑 ID
 * @returns 候选封面链接列表与是否至少有一路请求成功
 */
const fetchNeteaseDigitalCovers = async (
  albumId: string,
): Promise<{ urls: string[]; hasOfficialMain: boolean; anyFulfilled: boolean }> => {
  const urls: string[] = [];
  const acceptedIds = new Set([albumId]);
  let hasOfficialMain = false;
  let anyFulfilled = false;
  const [v2Res, v1Res] = await Promise.allSettled([
    createRequest("/api/vipmall/albumproduct/detail/v2", { id: albumId }, { crypto: "weapi" }),
    createRequest("/api/vipmall/albumproduct/detail", { id: albumId }, { crypto: "weapi" }),
  ]);

  let v2ExplicitSingle = false;
  if (v2Res.status === "fulfilled" && v2Res.value?.body) {
    anyFulfilled = true;
    const raw = v2Res.value.body as {
      code?: number;
      multipleType?: number;
      albumSimpleData?: { albumId?: string | number; coverUrl?: string };
      multipleVersionInfos?: Array<{
        albumVersionId?: string;
        coverUrl?: string;
        coverTitle?: string;
      }> | null;
      data?: {
        multipleType?: number;
        albumSimpleData?: { albumId?: string | number; coverUrl?: string };
        multipleVersionInfos?: Array<{
          albumVersionId?: string;
          coverUrl?: string;
          coverTitle?: string;
        }> | null;
      };
    };
    const data = raw.data ?? (raw as unknown as NonNullable<typeof raw.data>);
    if (raw.code === undefined || Number(raw.code) === 200) {
      const returnedAlbumId = data?.albumSimpleData?.albumId;
      const idMatched =
        returnedAlbumId == null ||
        String(returnedAlbumId).trim() === "" ||
        acceptedIds.has(String(returnedAlbumId).trim());
      if (idMatched && data) {
        const multipleType = data.multipleType;
        const versions = Array.isArray(data.multipleVersionInfos)
          ? data.multipleVersionInfos
          : null;
        if (multipleType !== undefined && Number(multipleType) === 0 && !versions) {
          v2ExplicitSingle = true;
        }
        if (versions && (multipleType === undefined || Number(multipleType) !== 0)) {
          // 官方 default 版本排在首位，其余按返回顺序作为封面 A/B/...
          const sorted = [...versions].sort((a, b) => {
            if (a.albumVersionId === "default") return -1;
            if (b.albumVersionId === "default") return 1;
            return 0;
          });
          if (sorted.some((ver) => ver?.albumVersionId === "default" && ver?.coverUrl)) {
            hasOfficialMain = true;
          }
          for (const ver of sorted) {
            if (typeof ver?.coverUrl === "string" && isLikelyCoverUrl(ver.coverUrl)) {
              urls.push(normalizeImageUrl(ver.coverUrl));
            }
          }
        }
      }
    }
  }

  if (urls.length === 0 && !v2ExplicitSingle && v1Res.status === "fulfilled" && v1Res.value?.body) {
    anyFulfilled = true;
    const raw = v1Res.value.body as {
      code?: number;
      album?: Record<string, unknown>;
      product?: Record<string, unknown>;
      data?: {
        album?: Record<string, unknown>;
        product?: Record<string, unknown>;
      };
    };
    const body = raw.data ?? raw;
    if (raw.code === undefined || Number(raw.code) === 200) {
      pickExplicitDigitalFields(body.product, acceptedIds, urls, true);
      pickExplicitDigitalFields(body.album, acceptedIds, urls, false);
      if (raw.data) {
        pickExplicitDigitalFields(
          raw.data as unknown as Record<string, unknown>,
          acceptedIds,
          urls,
          true,
        );
      }
    }
  }

  return { urls, hasOfficialMain, anyFulfilled };
};

/**
 * 读取单条 SKU / 商品项中的封面图并写入输出列表
 * @param item - SKU 或扁平 productItem 对象
 * @param saleMainPic - 空封面时兜底的主封面图
 * @param out - 输出列表
 */
const pushQmSkuCover = (
  item: Record<string, unknown>,
  saleMainPic: string,
  out: string[],
): void => {
  const rawCover =
    (typeof item.cover === "string" && item.cover.trim()) ||
    (typeof item.pic === "string" && item.pic.trim()) ||
    (typeof item.coverUrl === "string" && item.coverUrl.trim()) ||
    "";
  const candidate = rawCover || saleMainPic;
  if (candidate && isLikelyCoverUrl(candidate)) {
    out.push(normalizeImageUrl(candidate));
  }
};

/**
 * 解析 QQ 音乐 `SalePageCgi.GetAlbumBaseSaleInfo` 售卖页中的数字专辑封面（兼容扁平 productItems、嵌套 skuList 与顶层 skuList，严格过滤 productCategory === 1）
 * @param data - GetAlbumBaseSaleInfo 返回结构
 * @param acceptedIds - 目标专辑 MID / ID 集合
 * @param fallbackMainUrl - 主封面兜底地址（当某版本 sku cover 为空字符串时使用）
 * @returns 候选封面地址列表
 */
const extractQmSaleInfoCovers = (
  data: Record<string, unknown> | undefined,
  acceptedIds: ReadonlySet<string>,
  fallbackMainUrl: string,
): string[] => {
  const urls: string[] = [];
  if (!data) return urls;
  const code = data.code;
  if (code !== undefined && Number(code) !== 0) return urls;

  const returnedIds = [data.albumMid, data.album_mid, data.mid, data.albumId, data.album_id]
    .filter((id) => id != null && String(id).trim() !== "")
    .map((id) => String(id).trim());
  if (returnedIds.length > 0 && !returnedIds.some((id) => acceptedIds.has(id))) {
    return urls;
  }

  const headPicList = Array.isArray(data.headpiclist)
    ? (data.headpiclist as Array<Record<string, unknown>>)
    : [];
  const saleMainPic =
    (typeof data.Falbumpic === "string" && data.Falbumpic.trim()) ||
    (typeof headPicList[0]?.picurl === "string" && headPicList[0].picurl.trim()) ||
    fallbackMainUrl;

  const productItems = Array.isArray(data.productItems)
    ? (data.productItems as Array<Record<string, unknown>>)
    : [];

  for (const item of productItems) {
    // 严格只取数字专辑商品分类 (1)，排除 VIP 联合活动等非专辑封面 (如 4)
    if (item.productCategory !== undefined && Number(item.productCategory) !== 1) continue;
    const skuList = Array.isArray(item.skuList)
      ? (item.skuList as Array<Record<string, unknown>>)
      : null;
    if (skuList && skuList.length > 0) {
      for (const sku of skuList) {
        pushQmSkuCover(sku, saleMainPic, urls);
      }
    } else {
      // QQ 音乐实测返回扁平 productItems，每个条目本身即为独立封面 SKU
      pushQmSkuCover(item, saleMainPic, urls);
    }
  }

  // 同时解析顶层 skuList（部分专辑仅在顶层或两者并行返回版本封面）
  const topSkuList = Array.isArray(data.skuList)
    ? (data.skuList as Array<Record<string, unknown>>)
    : [];
  for (const sku of topSkuList) {
    if (sku.productCategory !== undefined && Number(sku.productCategory) !== 1) continue;
    pushQmSkuCover(sku, saleMainPic, urls);
  }

  // 兼容额外显式数组字段
  const expandedIds = new Set([...acceptedIds, ...returnedIds]);
  pickExplicitDigitalFields(data, expandedIds, urls, false);
  return urls;
};

/**
 * 获取 QQ 音乐数字专辑多封面候选列表（使用 SalePageCgi.GetAlbumBaseSaleInfo 与 AlbumInfoServer.GetAlbumDetail）
 * @param albumMidOrId - 专辑 MID 或数字专辑 ID
 * @param fallbackMainUrl - 主封面兜底 URL
 * @returns 候选封面链接列表与是否至少有一路请求成功
 */
const fetchQmDigitalCovers = async (
  albumMidOrId: string,
  fallbackMainUrl: string,
): Promise<{ urls: string[]; anyFulfilled: boolean }> => {
  const urls: string[] = [];
  const acceptedIds = new Set([albumMidOrId]);
  const isNumeric = /^\d+$/.test(albumMidOrId);
  let anyFulfilled = false;

  const [saleRes, detailRes] = await Promise.allSettled([
    qmRequest<Record<string, unknown>>(
      "music.musicmallcgi.SalePageCgi",
      "GetAlbumBaseSaleInfo",
      isNumeric
        ? { albumId: Number(albumMidOrId), album_id: Number(albumMidOrId) }
        : { albumMid: albumMidOrId, mid: albumMidOrId },
      { session: false, auth: false },
    ),
    qmRequest<Record<string, unknown>>(
      "music.musichallAlbum.AlbumInfoServer",
      "GetAlbumDetail",
      isNumeric ? { albumId: Number(albumMidOrId) } : { albumMid: albumMidOrId },
      { session: false, auth: false },
    ),
  ]);

  let resolvedMid = "";
  if (detailRes.status === "fulfilled" && detailRes.value) {
    anyFulfilled = true;
    const basicInfo = detailRes.value.basicInfo as Record<string, unknown> | undefined;
    if (basicInfo) {
      for (const rawId of [
        basicInfo.albumMid,
        basicInfo.album_mid,
        basicInfo.albumId,
        basicInfo.albumID,
      ]) {
        if (rawId != null && String(rawId).trim()) {
          acceptedIds.add(String(rawId).trim());
        }
      }
      if (typeof basicInfo.albumMid === "string" && basicInfo.albumMid.trim()) {
        resolvedMid = basicInfo.albumMid.trim();
      }
      pickExplicitDigitalFields(basicInfo, acceptedIds, urls);
    }
  }

  if (saleRes.status === "fulfilled" && saleRes.value) {
    anyFulfilled = true;
    urls.push(...extractQmSaleInfoCovers(saleRes.value, acceptedIds, fallbackMainUrl));
  }

  // 若入参为纯数字 ID 导致售卖接口未返回内容，补充使用详情页拿到的 albumMid 再查一次
  if (isNumeric && resolvedMid && resolvedMid !== albumMidOrId && urls.length === 0) {
    try {
      const retrySale = await qmRequest<Record<string, unknown>>(
        "music.musicmallcgi.SalePageCgi",
        "GetAlbumBaseSaleInfo",
        { albumMid: resolvedMid, mid: resolvedMid },
        { session: false, auth: false },
      );
      if (retrySale) {
        anyFulfilled = true;
        urls.push(...extractQmSaleInfoCovers(retrySale, acceptedIds, fallbackMainUrl));
      }
    } catch {
      // 回退重试失败保持静默
    }
  }

  return { urls, anyFulfilled };
};

/** 写入有界 LRU 缓存 */
const setCache = (key: string, options: AlbumCoverOption[]): void => {
  if (coverCache.has(key)) coverCache.delete(key);
  coverCache.set(key, options);
  if (coverCache.size > MAX_CACHE_ENTRIES) {
    const oldest = coverCache.keys().next().value;
    if (oldest) coverCache.delete(oldest);
  }
};

/** 清空内存缓存（仅用于单元测试隔离） */
export const clearAlbumCoverCacheForTests = (): void => {
  coverCache.clear();
};

/**
 * 解析当前歌曲所属数字专辑的多版本封面（严格按歌曲当前播放源查询，单封面或非数字专辑返回空数组）
 * @param track - 曲目元数据
 * @returns 去重后的多封面选项（主封面 + A/B...）；仅有一张或非数字专辑时返回空数组
 */
export const resolveAlbumCovers = async (track: Track): Promise<AlbumCoverOption[]> => {
  const albumId = track.album?.id?.trim();
  if (!albumId || (track.source !== "netease" && track.source !== "qqmusic")) {
    return [];
  }

  const key = buildCacheKey(track);
  if (!key) return [];
  const hit = coverCache.get(key);
  if (hit) {
    coverCache.delete(key);
    coverCache.set(key, hit);
    return hit;
  }
  const running = inflight.get(key);
  if (running) return running;

  const task = (async (): Promise<AlbumCoverOption[]> => {
    const primaryUrl = (track.coverOriginal || track.cover || "").trim();
    const extras: string[] = [];
    let hasOfficialMain = false;
    let anyFulfilled = false;

    try {
      if (track.source === "netease") {
        const res = await fetchNeteaseDigitalCovers(albumId);
        extras.push(...res.urls);
        hasOfficialMain = res.hasOfficialMain;
        anyFulfilled = res.anyFulfilled;
      } else {
        const res = await fetchQmDigitalCovers(albumId, primaryUrl);
        extras.push(...res.urls);
        anyFulfilled = res.anyFulfilled;
      }
    } catch {
      return [];
    }

    const seen = new Set<string>();
    const options: AlbumCoverOption[] = [];

    // 网易云若用户已将封面 A 设为默认显示封面，track.cover 返回的是 A，
    // 此时必须以官方 default 版本（extras[0]）作为主封面，避免主封面与 A 互换
    const useOfficialMainFirst = hasOfficialMain && extras.length > 0;
    if (useOfficialMainFirst) {
      const mainClean = normalizeImageUrl(extras[0]!);
      if (mainClean) {
        seen.add(canonicalImageKey(mainClean));
        options.push({
          id: "main",
          kind: "static",
          url: mainClean,
          originalUrl: mainClean,
        });
      }
    } else if (primaryUrl) {
      seen.add(canonicalImageKey(primaryUrl));
      options.push({
        id: "main",
        kind: "static",
        url: track.cover || primaryUrl,
        originalUrl: primaryUrl,
      });
    }

    let altIndex = 0;
    const candidateList = useOfficialMainFirst ? extras.slice(1) : extras;
    for (const raw of candidateList) {
      const clean = normalizeImageUrl(raw);
      if (!clean) continue;
      const canon = canonicalImageKey(clean);
      if (seen.has(canon)) continue;
      seen.add(canon);
      const letter = String.fromCharCode(65 + (altIndex % 26));
      altIndex++;
      options.push({
        id: `alt-${letter.toLowerCase()}`,
        kind: "static",
        variantCode: letter,
        url: clean,
        originalUrl: clean,
      });
    }

    if (useOfficialMainFirst && primaryUrl) {
      const primaryClean = normalizeImageUrl(primaryUrl);
      const primaryCanon = canonicalImageKey(primaryClean);
      if (primaryClean && !seen.has(primaryCanon)) {
        seen.add(primaryCanon);
        const letter = String.fromCharCode(65 + (altIndex % 26));
        options.push({
          id: `alt-${letter.toLowerCase()}`,
          kind: "static",
          variantCode: letter,
          url: track.cover || primaryClean,
          originalUrl: primaryClean,
        });
      }
    }

    const result = options.length > 1 ? options : [];
    if (anyFulfilled || result.length > 0) {
      setCache(key, result);
    }
    return result;
  })().finally(() => {
    inflight.delete(key);
  });

  inflight.set(key, task);
  return task;
};
