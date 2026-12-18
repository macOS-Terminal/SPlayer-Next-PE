import type { Album, Artist, AudioQuality, Playlist, Track } from "@shared/types/player";
import type { UserSubcount } from "@/types/user";
import type { NeteasePrivilege, NeteaseSong } from "@shared/types/platform/netease";

const NETEASE_EXPLICIT_MARK = 1 << 20;

interface NeteaseError {
  code?: number;
  message?: string;
  msg?: string;
}

/**
 * 校验 NCM 接口响应
 * code !== 200 时抛 Error，message 取自 body.message / body.msg
 */
export const ensureOk = <T>(body: T): T => {
  const meta = body as NeteaseError | null | undefined;
  if (!meta || meta.code !== 200) {
    throw new Error(meta?.message ?? meta?.msg ?? "");
  }
  return body;
};

/**
 * 给封面 URL 拼尺寸
 * @param url - 封面原始 URL
 * @param size - 期望像素边长，默认 300
 */
export const withPicSize = (url: string | undefined, size = 300): string | undefined => {
  if (!url) return undefined;
  if (url.includes("?param=")) return url;
  return `${url}?param=${size}y${size}`;
};

/**
 * 判断接口返回的音质档对象是否可用
 *
 * 站内 song 列表接口在某些曲目上会返回空壳（`{}` 或 `sr/br` 为 0），
 * 旧实现只看对象是否存在就当作 Hi-Res，并硬编码 24 bit，
 * 于是「只有 SQ 的歌」在列表里被标成高解析度无损。
 * @param quality - 原始音质档对象
 * @returns 是否带有效的采样率与码率
 */
const isUsableQuality = (quality: NeteaseSong["hr"]): boolean =>
  !!quality && Number(quality.sr) > 0 && Number(quality.br) > 0;

/**
 * 云端档位字符串 → 应用内音质等级
 *
 * 网易云 `privilege.maxBrLevel` / `song/url` 的 `level` 取值：
 * standard / higher / exhigh / lossless / hires / jyeffect / sky / jymaster / dolby
 */
export const NETEASE_CLOUD_LEVEL: Record<string, AudioQuality["level"]> = {
  standard: "lq",
  higher: "sq",
  exhigh: "hq",
  lossless: "lossless",
  hires: "hi-res",
  jyeffect: "lossless",
  sky: "lossless",
  jymaster: "hi-res",
  dolby: "dolby",
};

/**
 * 归一化云端档位
 * @param level - 接口返回的档位字符串
 * @returns 应用内音质等级；无法识别时返回 undefined
 */
export const normalizeCloudLevel = (level: unknown): AudioQuality["level"] => {
  if (typeof level !== "string") return undefined;
  return NETEASE_CLOUD_LEVEL[level.toLowerCase()];
};

/**
 * 根据 song 对象选择最佳音质
 *
 * 档位（`level`）按云端元数据显式给出，界面以它为准；
 * 采样率/位深/码率只作为展示细节，不再参与等级反推。
 * @param song - 原始 song 对象
 * @returns 最佳音质
 */
const pickQuality = (song: NeteaseSong): AudioQuality | undefined => {
  const hr = isUsableQuality(song.hr) ? song.hr! : null;
  const sq = isUsableQuality(song.sq) ? song.sq! : null;
  const mp3 = song.h ?? song.m ?? song.l ?? null;

  /** 云端权限声明的最高档位；缺失时按元数据推导 */
  const rawMaxLevel = song.privilege?.maxBrLevel?.toLowerCase();
  const cloudLevel = normalizeCloudLevel(rawMaxLevel);

  /** 元数据推导档位：只说明"这首歌云端有哪一档资源" */
  const metaLevel: AudioQuality["level"] = hr
    ? "hi-res"
    : sq
      ? "lossless"
      : mp3
        ? (mp3.br ?? 0) >= 320_000
          ? "hq"
          : (mp3.br ?? 0) >= 192_000
            ? "sq"
            : "lq"
        : undefined;

  // maxBrLevel 为 jymaster 但元数据没有 hr 档时，不凭空把 SQ 标成高解析度无损
  const level =
    rawMaxLevel === "jymaster" && !hr && metaLevel === "lossless"
      ? "lossless"
      : (cloudLevel ?? metaLevel);
  if (!level) return undefined;

  // 杜比档位：接口不下发 5.1 参数，按 E-AC-3 标注，播放时以实际流为准
  if (level === "dolby") {
    return {
      codec: "eac3",
      sampleRate: hr?.sr || sq?.sr || 48_000,
      bitsPerSample: 16,
      bitRate: 899_000,
      channels: 6,
      level,
    };
  }

  // 高解析度：优先用 hr 参数，云端只标了档位但没下发参数时退回无损参数
  if (level === "hi-res") {
    const src = hr ?? sq ?? mp3;
    return {
      codec: "flac",
      sampleRate: src?.sr || 48_000,
      bitsPerSample: hr ? 24 : 16,
      bitRate: src?.br || 1_411_200,
      channels: 2,
      level,
    };
  }

  // 无损：用 sq 参数
  if (level === "lossless") {
    const src = sq ?? hr ?? mp3;
    return {
      codec: "flac",
      sampleRate: src?.sr || 44_100,
      // SQ 就是 CD 级；只有云端确实给了 24 bit 母带参数时才标 24
      bitsPerSample: src && src === sq && sq.br > 1_411_200 && sq.sr > 44_100 ? 24 : 16,
      bitRate: src?.br || 1_411_200,
      channels: 2,
      level,
    };
  }

  // 有损档位：用对应的 mp3 参数
  const src = mp3 ?? sq ?? hr;
  if (!src) return undefined;
  return {
    codec: "mp3",
    sampleRate: src.sr || 44_100,
    bitsPerSample: 16,
    bitRate: src.br || 320_000,
    channels: 2,
    level,
  };
};

/**
 * 解析碟片字段，接口可能返回 "01"、"CD2" 或 "1 碟片名称"
 * @param cd - 原始 cd 字段
 * @returns 碟号与碟片名称
 */
const parseDisc = (cd: string | undefined): Pick<Track, "disc" | "discTitle"> => {
  const match = cd?.trim().match(/^(?:cd|disc)?\s*(\d+)\s*(.*)$/i);
  if (!match) return {};
  return { disc: Number(match[1]) || undefined, discTitle: match[2] || undefined };
};

/**
 * 解析毫秒时间戳对应的发行年份
 * @param publishTime - 发行时间（Unix ms）
 * @returns 有效年份，缺失或无效时返回 undefined
 */
const parsePublishYear = (publishTime: number | undefined): number | undefined => {
  if (!publishTime || !Number.isFinite(publishTime)) return undefined;
  const year = new Date(publishTime).getFullYear();
  return year >= 1800 && year <= 9999 ? year : undefined;
};

/**
 * song → 应用层 Track
 * @param song - 原始 song 对象
 * @returns 统一 Track 对象
 */
export const songToTrack = (song: NeteaseSong): Track => {
  // 兼容旧字段
  const album = song.al ?? song.album;
  const ar = song.ar ?? song.artists ?? [];
  const aliasList = song.alia ?? song.alias;
  const cover = withPicSize(album?.picUrl);
  const coverOriginal = withPicSize(album?.picUrl, 1024);
  const comment = aliasList?.find((s) => s?.trim()) ?? undefined;
  const year = parsePublishYear(song.publishTime ?? album?.publishTime);
  const track = song.no && song.no > 0 ? song.no : undefined;
  const rawMv = song.mv ?? (song as { mvid?: number }).mvid;
  const mvId = rawMv && Number(rawMv) > 0 ? String(rawMv) : undefined;
  return {
    id: String(song.id),
    mvId,
    source: "netease",
    title: song.name,
    comment,
    artists: ar
      .filter((artist) => artist.name?.trim())
      .map((artist) => ({ id: String(artist.id), name: artist.name.trim() })),
    album: album ? { id: String(album.id), name: album.name, cover, year } : undefined,
    ...parseDisc(song.cd),
    track,
    year,
    duration: song.dt ?? song.duration ?? 0,
    cover,
    coverOriginal,
    quality: pickQuality(song),
    fee: song.fee,
    explicit: song.mark != null && (song.mark & NETEASE_EXPLICIT_MARK) !== 0 ? true : undefined,
    cloud: song.pc != null ? true : undefined,
  };
};

/**
 *  songs 列表 → Track 列表，空/缺省安全
 * @param songs - 接口返回的 songs 数组
 */
/**
 * song 列表 → 应用层 Track 列表
 *
 * 网易云的 `privileges` 是与 `songs` 并列的数组，需要按 id 合并回歌曲对象，
 * 否则 `maxBrLevel`（云端声明的最高档位）永远读不到，音质只能靠参数猜。
 * @param songs - 原始 song 列表
 * @param privileges - 与 songs 并列的权限列表
 * @returns Track 列表
 */
export const songsToTracks = (
  songs: NeteaseSong[] | undefined | null,
  privileges?: NeteasePrivilege[] | null,
): Track[] => {
  if (!songs?.length) return [];
  const byId = new Map<number, NeteasePrivilege>();
  for (const item of privileges ?? []) {
    if (item?.id != null) byId.set(Number(item.id), item);
  }
  return songs.map((song) =>
    byId.size && !song.privilege
      ? songToTrack({ ...song, privilege: byId.get(Number(song.id)) })
      : songToTrack(song),
  );
};

/**
 * 歌单条目 → 应用层 Playlist
 * 适用 `/user/playlist` 与 `/playlist/detail` 的 playlist 字段
 */
export const toPlaylist = (raw: any): Playlist => ({
  id: String(raw.id),
  name: raw.name,
  cover: withPicSize(raw.coverImgUrl),
  description: raw.description,
  trackCount: raw.trackCount,
  owner: raw.creator?.nickname,
});

/** 收藏专辑（/album/sublist 元素）→ 应用层 Album */
export const toAlbum = (raw: any): Album => ({
  id: String(raw.id),
  name: raw.name,
  cover: withPicSize(raw.picUrl),
  artist: raw.artists?.map((a: { name: string }) => a.name).join(" / ") ?? raw.artist?.name,
  trackCount: raw.size,
  year: raw.publishTime ? new Date(raw.publishTime).getFullYear() : undefined,
});

/** 收藏歌手（/artist/sublist 元素）→ 应用层 Artist */
export const toArtist = (raw: any): Artist => ({
  id: String(raw.id),
  name: raw.name,
  avatar: withPicSize(raw.img1v1Url ?? raw.picUrl),
  albumCount: raw.albumSize,
});

/** 订阅计数（/user/subcount）→ 应用层 UserSubcount */
export const toSubcount = (raw: any): UserSubcount => ({
  createdPlaylistCount: raw.createdPlaylistCount ?? 0,
  subPlaylistCount: raw.subPlaylistCount ?? 0,
  artistCount: raw.artistCount ?? 0,
});
