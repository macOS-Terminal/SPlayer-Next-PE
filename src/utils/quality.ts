import type { AudioQuality } from "@shared/types/player";

/** 音质等级 */
export type QualityLevel = "hi-res" | "lossless" | "hq" | "sq" | "lq" | "dolby";

/** 无损编解码器 */
const LOSSLESS_CODECS = new Set(["flac", "alac", "ape", "wav", "aiff", "wavpack", "tta"]);

/** 杜比编码名（E-AC-3 / AC-3 / Atmos） */
const DOLBY_CODECS = new Set([
  "eac3",
  "e-ac-3",
  "ec-3",
  "eac3joc",
  "ac3",
  "ac-3",
  "atmos",
  "dolby",
  "dolbyatmos",
]);

/**
 * 判断编解码器是否为无损格式
 * @param codec - 编解码器名称
 * @returns 是否为无损格式
 */
export const isLosslessCodec = (codec: string): boolean => LOSSLESS_CODECS.has(codec.toLowerCase());

/**
 * 归一化编解码器名称：去掉容器前缀、分隔符与空格
 * @param codec - 原始编解码器名称
 * @returns 归一化后的名称
 */
const normalizeCodec = (codec: string): string =>
  codec
    .trim()
    .toLowerCase()
    .replace(/^(audio\/|codec[:_-]?)/, "")
    .replace(/[\s_.]/g, "");

/**
 * 判断编解码器是否为杜比系（E-AC-3 / AC-3 / Dolby Atmos）
 * @param codec - 编解码器名称
 * @returns 是否为杜比编码
 */
export const isEAC3Codec = (codec?: string): boolean => {
  if (!codec) return false;
  const c = normalizeCodec(codec);
  if (DOLBY_CODECS.has(c)) return true;
  return c.includes("eac3") || c.includes("atmos") || c.includes("dolby") || c.includes("ec3");
};

/** 列表与常规区域音质短码文案 */
export const QUALITY_LABELS: Record<QualityLevel, string> = {
  "hi-res": "Hi-Res",
  lossless: "无损",
  hq: "HQ",
  sq: "SQ",
  lq: "LQ",
  dolby: "Dolby Atmos",
};

/** 播放详情与歌词界面音质文案（还原高解析度无损展示） */
const PLAYER_QUALITY_LABELS: Record<QualityLevel, string> = {
  "hi-res": "高解析度无损",
  lossless: "无损",
  hq: "HQ",
  sq: "SQ",
  lq: "LQ",
  dolby: "Dolby Atmos",
};

/** 等级完整文案 */
const QUALITY_FULL_LABELS: Record<QualityLevel, string> = {
  "hi-res": "高解析度无损",
  lossless: "无损",
  hq: "High Quality",
  sq: "Standard Quality",
  lq: "Low Quality",
  dolby: "Dolby Atmos",
};

/** 无损高清判定阈值：需超过 48 kHz、位深大于 16 bit 或码率高于 1600 kbps */
const HIRES_FALLBACK_SAMPLE_RATE = 48_000;
const CD_BITS = 16;
const HIRES_FALLBACK_BIT_RATE = 1_600_000;

/**
 * 缺省云端档位时的本地 Hi-Res 兜底判定
 *
 * 48 kHz / 16 bit 无损属于常规 SQ，不可按 Hi-Res 处理；
 * 只有 24 bit、大于 48 kHz 或高码率无损母带才视为高解析度无损
 * @param quality - 音质信息
 * @returns 是否达到高解析度
 */
const isHiResLossless = (quality: AudioQuality): boolean => {
  const sampleRate = quality.sampleRate || 0;
  const bits = quality.bitsPerSample || 0;
  const bitRate = quality.bitRate || 0;
  return (
    sampleRate > HIRES_FALLBACK_SAMPLE_RATE || bits > CD_BITS || bitRate > HIRES_FALLBACK_BIT_RATE
  );
};

/**
 * 判断音质等级；信息不全时回落到 LQ
 *
 * `quality.level` 是云端声明的权威档位，存在时直接采用：
 * 采样率/位深只是"文件实际参数"，无法区分「云端有无 Hi-Res 版本」，
 * 用参数反推会把 48 kHz 的无损（云端 SQ）标成高解析度无损。
 * @param quality - AudioQuality；undefined / 无 codec 时按最低档处理
 * @returns 音质等级
 */
export const getQualityLevel = (quality: AudioQuality | undefined): QualityLevel => {
  if (!quality || !quality.codec || quality.codec === "unknown") return "lq";
  // 云端档位优先
  if (quality.level) return quality.level;
  // 杜比（E-AC-3 / Atmos）优先归类，不走码率分档
  if (isDolbyAtmosQuality(quality)) return "dolby";
  if (isLosslessCodec(quality.codec)) return isHiResLossless(quality) ? "hi-res" : "lossless";
  const kbps = quality.bitRate / 1000;
  if (kbps >= 320) return "hq";
  if (kbps >= 192) return "sq";
  return "lq";
};

/**
 * 取列表与常规界面的音质标签（Hi-Res 在列表中显示英文 Hi-Res）
 * @param quality - 音质信息；缺少信息时使用默认 LQ
 * @returns 音质标签（Dolby Atmos / LQ / SQ / HQ / 无损 / Hi-Res）
 */
export const getQualityLabel = (quality: AudioQuality | undefined): string =>
  isDolbyAtmosQuality(quality) ? "Dolby Atmos" : QUALITY_LABELS[getQualityLevel(quality)];

/**
 * 取歌词与全屏播放界面的音质标签（高解析度无损显示中文完整名称）
 * @param quality - 音质信息；缺少信息时使用默认 LQ
 * @returns 播放器音质标签（Dolby Atmos / LQ / SQ / HQ / 无损 / 高解析度无损）
 */
export const getPlayerQualityLabel = (quality: AudioQuality | undefined): string =>
  isDolbyAtmosQuality(quality) ? "Dolby Atmos" : PLAYER_QUALITY_LABELS[getQualityLevel(quality)];

/**
 * 取音质完整文案；杜比音源不按码率显示为 High Quality
 * @param quality - 音质信息；缺少信息时使用默认 Low Quality
 * @returns 音质完整文案
 */
export const getQualityFullLabel = (quality: AudioQuality | undefined): string =>
  isDolbyAtmosQuality(quality) ? "Dolby Atmos" : QUALITY_FULL_LABELS[getQualityLevel(quality)];

/** 是否为无损级别（hi-res 或 lossless） */
export const isLosslessQuality = (quality: AudioQuality | undefined): boolean => {
  const level = getQualityLevel(quality);
  return level === "hi-res" || level === "lossless";
};

/**
 * 判断当前音质是否需要在播放界面展示徽标（仅展示杜比全景声、无损与高解析度无损）
 * @param quality - 音质信息
 * @returns 属于杜比全景声、无损或高解析度无损时返回 true
 */
export const shouldShowPlayerQualityBadge = (quality: AudioQuality | undefined): boolean =>
  Boolean(quality && (isDolbyAtmosQuality(quality) || isLosslessQuality(quality)));

/**
 * 判断是否为杜比全景声音质
 *
 * 应用内出现的 E-AC-3 / AC-3 只可能来自站内的杜比全景声（5.1 / JOC）音源；
 * 引擎可能按解码后的下混声道数报 2，因此不再用声道数做判据，
 * 避免杜比歌曲掉进码率分档被误标成 HQ。
 * @param quality - 音质信息
 * @returns 是否为杜比全景声
 */
export const isDolbyAtmosQuality = (quality: AudioQuality | undefined): boolean => {
  if (!quality) return false;
  // 云端档位声明为杜比时同样显示 Dolby 标识
  if (quality.level === "dolby") return true;
  return isEAC3Codec(quality.codec);
};
