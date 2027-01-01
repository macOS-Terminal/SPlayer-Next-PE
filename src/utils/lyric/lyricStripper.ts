/**
 * 元数据行清理器
 *
 * 用于清理歌词中开头和结尾的元数据行，例如：
 *
 * (歌曲名) - (歌手名)
 * 词：...
 * 曲：...
 * 编曲：...
 * 制作人：...
 * 真正的歌词行 1
 * 真正的歌词行 2
 */

import type { LyricLine } from "lyric-kit";
import { stripLyricMetadata } from "lyric-kit";

import type { Track } from "@shared/types/player";
import { useSettingsStore } from "@/stores/settings";
import {
  CREDIT_VALUE_ENTITY_RE,
  hasDomainMorpheme,
  isCompositeCreditKey,
  isCreditValuePlausible,
  isEnglishByCreditLine,
  isGlobalBoilerplateLine,
  isMultiCreditSemicolonLine,
  isOstOrAlbumHeaderLine,
  isOutroEndMarkerLine,
  isProtectedSpeakerKey,
  isSectionOrNoiseLine,
  isSpaceSeparatedCreditLine,
  parseKeyValueCredit,
} from "./nonLyricRules";

/** 用于纯前端同步繁简归一化的常见歌名/歌手/词曲繁体到简体映射（严格成对且无同形字） */
const TRAD_PAIRS: readonly (readonly [string, string])[] = [
  ["倫", "伦"],
  ["傑", "杰"],
  ["陳", "陈"],
  ["張", "张"],
  ["鄧", "邓"],
  ["劉", "刘"],
  ["楊", "杨"],
  ["黃", "黄"],
  ["趙", "赵"],
  ["許", "许"],
  ["孫", "孙"],
  ["鄭", "郑"],
  ["謝", "谢"],
  ["韓", "韩"],
  ["蘇", "苏"],
  ["葉", "叶"],
  ["羅", "罗"],
  ["吳", "吴"],
  ["蕭", "萧"],
  ["鍾", "钟"],
  ["盧", "卢"],
  ["說", "说"],
  ["聽", "听"],
  ["話", "话"],
  ["語", "语"],
  ["詞", "词"],
  ["樂", "乐"],
  ["聲", "声"],
  ["響", "响"],
  ["愛", "爱"],
  ["夢", "梦"],
  ["風", "风"],
  ["雲", "云"],
  ["陽", "阳"],
  ["陰", "阴"],
  ["開", "开"],
  ["關", "关"],
  ["門", "门"],
  ["車", "车"],
  ["書", "书"],
  ["畫", "画"],
  ["請", "请"],
  ["讓", "让"],
  ["給", "给"],
  ["還", "还"],
  ["這", "这"],
  ["個", "个"],
  ["為", "为"],
  ["與", "与"],
  ["無", "无"],
  ["從", "从"],
  ["來", "来"],
  ["過", "过"],
  ["對", "对"],
  ["錯", "错"],
  ["傷", "伤"],
  ["淚", "泪"],
  ["裡", "里"],
  ["裏", "里"],
  ["麼", "么"],
  ["會", "会"],
  ["樣", "样"],
  ["點", "点"],
  ["線", "线"],
  ["紅", "红"],
  ["藍", "蓝"],
  ["綠", "绿"],
  ["銀", "银"],
  ["飛", "飞"],
  ["鳥", "鸟"],
  ["魚", "鱼"],
  ["龍", "龙"],
  ["馬", "马"],
  ["齊", "齐"],
  ["發", "发"],
  ["髮", "发"],
  ["東", "东"],
  ["華", "华"],
  ["國", "国"],
  ["時", "时"],
  ["間", "间"],
  ["見", "见"],
  ["覺", "觉"],
  ["寫", "写"],
  ["讀", "读"],
  ["學", "学"],
  ["問", "问"],
  ["題", "题"],
  ["當", "当"],
  ["經", "经"],
  ["離", "离"],
  ["別", "别"],
  ["長", "长"],
  ["遠", "远"],
  ["輕", "轻"],
  ["靜", "静"],
  ["動", "动"],
  ["誰", "谁"],
  ["變", "变"],
  ["歡", "欢"],
  ["氣", "气"],
  ["歲", "岁"],
  ["獨", "独"],
  ["嘆", "叹"],
  ["願", "愿"],
  ["憶", "忆"],
  ["戀", "恋"],
  ["牽", "牵"],
  ["掛", "挂"],
  ["塵", "尘"],
  ["煙", "烟"],
  ["燒", "烧"],
  ["燈", "灯"],
  ["盞", "盏"],
  ["歸", "归"],
  ["舊", "旧"],
  ["難", "难"],
  ["終", "终"],
  ["斷", "断"],
  ["橋", "桥"],
  ["殘", "残"],
  ["櫻", "樱"],
  ["飄", "飘"],
  ["蒼", "苍"],
  ["滄", "沧"],
  ["顏", "颜"],
  ["溫", "温"],
  ["單", "单"],
  ["閃", "闪"],
  ["爍", "烁"],
  ["電", "电"],
  ["戲", "戏"],
  ["劇", "剧"],
  ["場", "场"],
  ["記", "记"],
  ["錄", "录"],
  ["純", "纯"],
  ["實", "实"],
  ["萬", "万"],
  ["億", "亿"],
  ["雙", "双"],
  ["隻", "只"],
  ["兩", "两"],
  ["幾", "几"],
  ["總", "总"],
  ["結", "结"],
  ["繼", "继"],
  ["續", "续"],
  ["恆", "恒"],
  ["暫", "暂"],
  ["號", "号"],
  ["碼", "码"],
  ["網", "网"],
  ["絡", "络"],
  ["頁", "页"],
  ["轉", "转"],
  ["換", "换"],
  ["選", "选"],
  ["擇", "择"],
  ["認", "认"],
  ["識", "识"],
  ["諒", "谅"],
  ["釋", "释"],
  ["懷", "怀"],
  ["堅", "坚"],
  ["棄", "弃"],
  ["擁", "拥"],
  ["親", "亲"],
  ["約", "约"],
  ["諾", "诺"],
  ["謊", "谎"],
  ["遺", "遗"],
  ["執", "执"],
  ["著", "着"],
  ["徬", "彷"],
  ["潰", "溃"],
  ["癒", "愈"],
  ["鐵", "铁"],
  ["軌", "轨"],
  ["臺", "台"],
  ["邊", "边"],
  ["傘", "伞"],
  ["紙", "纸"],
  ["機", "机"],
  ["輪", "轮"],
  ["灘", "滩"],
  ["島", "岛"],
  ["嶼", "屿"],
  ["嶺", "岭"],
  ["訊", "讯"],
  ["頻", "频"],
  ["節", "节"],
  ["鋼", "钢"],
  ["嗩", "唢"],
  ["吶", "呐"],
  ["簫", "箫"],
  ["鐘", "钟"],
  ["鈴", "铃"],
  ["鐺", "铛"],
  ["貓", "猫"],
  ["蟬", "蝉"],
  ["鯨", "鲸"],
  ["鳳", "凤"],
  ["楓", "枫"],
  ["蘭", "兰"],
  ["擱", "搁"],
  ["淺", "浅"],
  ["藉", "借"],
  ["跡", "迹"],
  ["園", "园"],
  ["遊", "游"],
  ["頭", "头"],
  ["極", "极"],
  ["棧", "栈"],
  ["捲", "卷"],
  ["爺", "爷"],
  ["種", "种"],
  ["調", "调"],
  ["戰", "战"],
  ["殤", "殇"],
  ["將", "将"],
  ["軍", "军"],
  ["亂", "乱"],
  ["獸", "兽"],
  ["鬥", "斗"],
  ["掃", "扫"],
  ["麥", "麦"],
  ["鱗", "鳞"],
  ["綱", "纲"],
  ["術", "术"],
  ["喬", "乔"],
  ["詩", "诗"],
  ["該", "该"],
  ["課", "课"],
  ["偉", "伟"],
  ["標", "标"],
  ["準", "准"],
  ["現", "现"],
  ["專", "专"],
  ["輯", "辑"],
  ["視", "视"],
  ["演", "演"],
  ["製", "制"],
  ["編", "编"],
  ["監", "监"],
  ["權", "权"],
  ["粵", "粤"],
  ["閩", "闽"],
  ["簡", "简"],
  ["體", "体"],
  ["藝", "艺"],
  ["凱", "凯"],
  ["鋒", "锋"],
  ["澤", "泽"],
  ["強", "强"],
  ["輝", "辉"],
  ["榮", "荣"],
  ["麗", "丽"],
  ["穎", "颖"],
  ["瑤", "瑶"],
  ["潔", "洁"],
  ["姍", "姗"],
  ["儀", "仪"],
  ["軒", "轩"],
  ["鈞", "钧"],
  ["銘", "铭"],
  ["欽", "钦"],
  ["鈺", "钰"],
  ["錦", "锦"],
  ["銳", "锐"],
  ["鎮", "镇"],
  ["鴻", "鸿"],
  ["鵬", "鹏"],
  ["鶴", "鹤"],
  ["鳴", "鸣"],
  ["勳", "勋"],
  ["帶", "带"],
  ["師", "师"],
  ["團", "团"],
  ["協", "协"],
  ["統", "统"],
  ["籌", "筹"],
  ["劃", "划"],
  ["宣", "宣"],
  ["傳", "传"],
  ["廣", "广"],
  ["營", "营"],
  ["銷", "销"],
  ["絃", "弦"],
  ["後", "后"],
  ["計", "计"],
  ["設", "设"],
  ["導", "导"],
  ["聯", "联"],
  ["執", "执"],
  ["獨", "独"],
  ["構", "构"],
  ["數", "数"],
  ["攝", "摄"],
  ["妝", "妆"],
  ["廳", "厅"],
  ["業", "业"],
  ["務", "务"],
  ["繫", "系"],
  ["郵", "邮"],
  ["嚴", "严"],
  ["載", "载"],
  ["盜", "盗"],
  ["賞", "赏"],
  ["貼", "贴"],
  ["縮", "缩"],
  ["壓", "压"],
  ["軸", "轴"],
  ["潤", "润"],
  ["訂", "订"],
  ["審", "审"],
  ["採", "采"],
  ["擬", "拟"],
  ["譜", "谱"],
  ["譯", "译"],
  ["圖", "图"],
  ["廠", "厂"],
  ["紀", "纪"],
  ["賓", "宾"],
  ["箏", "筝"],
  ["豎", "竖"],
  ["薩", "萨"],
  ["圓", "圆"],
  ["銅", "铜"],
  ["腦", "脑"],
  ["韻", "韵"],
  ["唄", "呗"],
];

const TRAD_TO_SIMP_MAP = new Map<string, string>(
  TRAD_PAIRS.filter(([trad, simp]) => trad !== simp),
);

/**
 * 将常见繁体中文折叠为简体，避免歌名/歌手与歌词繁简不一致导致无法匹配
 * @param text - 原始字符串
 * @returns 繁简折叠后的字符串
 */
const foldTradToSimp = (text: string): string => {
  let out = "";
  for (const ch of text) {
    out += TRAD_TO_SIMP_MAP.get(ch) ?? ch;
  }
  return out;
};

/** 提取单行纯文本 */
const getLineText = (line: LyricLine): string =>
  line.words
    .map((w) => w.word)
    .join("")
    .trim();

/** 常见歌名尾部版本/影视后缀模式（用于从 track.title 提取核心歌名） */
const TITLE_TRAILING_SUFFIX_RE =
  /\s*[-–—―－]\s*(?:live|remix|acoustic|remaster(?:ed)?(?:\s*\d{4})?|taylor'?s\s+version|radio\s+edit|explicit|clean|original|instrumental|karaoke|ver\.?|version|edit|mix|demo|mono|stereo|现场版?|完整版?|伴奏|纯音乐|消音版?|女声版?|男声版?|dj版?|《[^》]+》.*|电影.*|电视剧.*|动画.*|游戏.*|网剧.*)$/i;

/** 常见歌名-歌手标题行中的版本与角色修饰词（剔除后再估算残留正文长度） */
const HEADER_FILLER_RE =
  /(?:featuring|feat|ft|with|vs|prod|remix|live|acoustic|remastered|remaster|version|ver|edit|explicit|clean|original|instrumental|cover|ost|radio|taylor'?s|by|演?唱|原唱|翻唱|合唱|伴奏|纯音乐|完整版|现场版|主题曲|插曲|片尾曲|片头曲|推广曲|宣传曲|专辑|单曲|电影|电视剧|动画|游戏)/gi;

/** 含句内标点说明更像真实歌词正文而非简短的歌名/歌手元信息 */
const SENTENCE_PUNCT_RE = /[。！？!?;；…]/;

/** 各类开头「歌名 - 歌手」显式分隔符（支持双侧空格、单侧空格与中日韩紧连分隔） */
const EXPLICIT_SPLIT_RE =
  /(?:\s+[-–—―－~～/／·•|｜:：]\s+|\s+[-–—―－]|[-–—―－]\s+|\s+(?:by)\s+|(?<=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])[-–—―－/／·•|｜:：](?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}A-Za-z0-9])|(?<=[A-Za-z0-9])[-–—―－/／·•|｜:：](?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]))/iu;

/** 紧连 ASCII 横杠分隔（如 Free Loop-Daniel Powter），仅在标题/歌手命中场景启用以防误切英文连字符词 */
const TIGHT_ASCII_DASH_RE = /(?<=[A-Za-z0-9\p{Script=Han}])[-–—―－](?=[A-Za-z0-9\p{Script=Han}])/u;

/** 去除括号/书名号包装后缀并完成繁简归一化 */
const normalizeCore = (str: string): string =>
  foldTradToSimp(str.normalize("NFKC"))
    .toLowerCase()
    .replace(/\([^)]*\)|（[^）]*）|\[[^\]]*\]|【[^】]*】/g, " ")
    .replace(/[《》「」『』""''<>]/g, " ")
    .replace(TITLE_TRAILING_SUFFIX_RE, "")
    .replace(/\s+/g, " ")
    .trim();

/** 仅保留有效文字与数字用于模糊包含比较 */
const compactKey = (str: string): string =>
  foldTradToSimp(str.normalize("NFKC"))
    .toLowerCase()
    .replace(/[\s\-–—―－/／·•|｜,:：、&+._~～!?！？'"()（）[\]【】《》「」『』×]/g, "");

/**
 * 从歌曲元信息构建候选歌名列表（兼容括号后缀、版本后缀、书名号及 `歌手 - 歌名` 文件名）
 * @param title - 歌曲原始标题
 * @returns 去重后的紧凑歌名候选列表
 */
const buildTitleCandidates = (title?: string): string[] => {
  const raw = title?.trim();
  if (!raw) return [];
  const candidates = new Set<string>();
  const add = (value: string) => {
    const k = compactKey(value);
    if (k.length >= 1) candidates.add(k);
  };
  add(raw);
  add(normalizeCore(raw));
  // 兼容整段被书名号或括号包裹的标题，以及 `歌名 - 副标题` 形式
  const strippedTrailing = raw.replace(TITLE_TRAILING_SUFFIX_RE, "").trim();
  if (strippedTrailing) {
    add(strippedTrailing);
    add(normalizeCore(strippedTrailing));
  }
  const bookTitle = raw.match(/[《「『]([^》」』]+)[》」』]/);
  if (bookTitle?.[1]) add(bookTitle[1]);
  // 本地无标签文件常见 `歌手 - 歌名` 直接作为 title，拆出两段以防误漏
  const split = raw.split(/\s+[-–—―－]\s+/);
  if (split.length === 2) {
    for (const part of split) {
      const clean = normalizeCore(part);
      if (clean.length >= 2) add(clean);
    }
  }
  return [...candidates].sort((a, b) => b.length - a.length);
};

/**
 * 从歌手列表与歌名括号内的 feat./with 提取所有歌手检索词（兼容多歌手与中英文别名）
 * @param artists - 歌手名列表
 * @param title - 歌曲原始标题（可能含 feat. 合作歌手）
 * @returns 去重后的紧凑歌手词列表
 */
const buildArtistTokens = (artists: readonly string[], title?: string): string[] => {
  const sources = [...artists];
  if (title) {
    const featMatches = title.matchAll(
      /(?:\(|（|\[|【|\s)(?:feat\.?|ft\.?|featuring|with)\s+([^)）\]】-]+)/gi,
    );
    for (const match of featMatches) {
      if (match[1]) sources.push(match[1]);
    }
  }
  const tokens = new Set<string>();
  const add = (value: string) => {
    const k = compactKey(value);
    if (
      k.length >= 2 ||
      (k.length >= 1 && /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(k))
    ) {
      tokens.add(k);
    }
  };
  for (const raw of sources) {
    if (!raw?.trim()) continue;
    const nfkc = foldTradToSimp(raw.normalize("NFKC")).toLowerCase();
    for (const part of nfkc.split(/[/／&,，、;；×]|\b(?:feat|ft|featuring|with|vs)\b\.?/i)) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const parenMatch = trimmed.match(/^(.*?)\(([^)]+)\)$/);
      if (parenMatch) {
        add(parenMatch[1] ?? "");
        add(parenMatch[2] ?? "");
      }
      add(trimmed);
      add(normalizeCore(trimmed));
      // 兼顾 `G.E.M. 邓紫棋` / `Jay Chou 周杰伦` 这种中英混写艺名
      const cjkPart = trimmed.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/gu);
      if (cjkPart) {
        const joined = cjkPart.join("");
        if (joined.length >= 2) add(joined);
      }
      const latinPart = trimmed.match(/[a-z0-9]{2,}(?:\s+[a-z0-9]+)*/gi);
      if (latinPart) {
        for (const latin of latinPart) {
          if (compactKey(latin).length >= 3) add(latin);
        }
      }
    }
  }
  return [...tokens].sort((a, b) => b.length - a.length);
};

/**
 * 将单行标题拆分为候选段落，支持常规分隔、书名号+歌手与括号歌手等常见格式
 * @param text - 单行原始文本
 * @param allowTightAsciiDash - 是否允许拆解无空格的英文连字符（仅配合元数据强校验使用）
 * @returns 拆解后的非空分段数组
 */
const splitHeaderParts = (text: string, allowTightAsciiDash: boolean): string[] => {
  const trimmed = text.trim();
  if (!trimmed) return [];

  const explicit = trimmed
    .split(EXPLICIT_SPLIT_RE)
    .map((p) => p.trim())
    .filter(Boolean);
  if (explicit.length >= 2) return explicit;

  // 兼容 `《歌名》 周杰伦`、`【歌名】周杰伦`
  const wrappedMatch = trimmed.match(/^[《【「『]([^》】」』]+)[》】」』]\s*(.+)$/);
  if (wrappedMatch?.[1] && wrappedMatch[2]) {
    return [wrappedMatch[1].trim(), wrappedMatch[2].trim()];
  }

  // 兼容 `歌名 (歌手)`、`歌名（歌手）`
  const trailingParenMatch = trimmed.match(/^(.+?)\s*[(（]([^()（）]+)[)）]$/);
  if (trailingParenMatch?.[1] && trailingParenMatch[2]) {
    return [trailingParenMatch[1].trim(), trailingParenMatch[2].trim()];
  }

  if (allowTightAsciiDash) {
    const tight = trimmed
      .split(TIGHT_ASCII_DASH_RE)
      .map((p) => p.trim())
      .filter(Boolean);
    if (tight.length >= 2) return tight;
  }

  return [trimmed];
};

/** 判断某段归一化文本是否与歌名候选高度一致 */
const matchesTitleSide = (sideCompact: string, titleCandidates: readonly string[]): boolean => {
  if (!sideCompact) return false;
  return titleCandidates.some(
    (t) =>
      sideCompact === t ||
      ((sideCompact.includes(t) || t.includes(sideCompact)) &&
        Math.min(sideCompact.length, t.length) / Math.max(sideCompact.length, t.length) >= 0.62),
  );
};

/** 判断某段归一化文本是否高度匹配歌手列表 */
const matchesArtistSide = (sideCompact: string, artistTokens: readonly string[]): boolean => {
  if (!sideCompact || artistTokens.length === 0) return false;
  let remaining = sideCompact;
  let hit = false;
  for (const artist of artistTokens) {
    if (remaining.includes(artist)) {
      remaining = remaining.replaceAll(artist, "");
      hit = true;
    }
  }
  if (!hit) return false;
  const cleanedRemain = remaining.replace(HEADER_FILLER_RE, "");
  return cleanedRemain.length <= Math.max(8, Math.floor(sideCompact.length * 0.45));
};

/** 判断分段是否为合理的简短标题/歌手/专辑短语，排除完整歌词长句 */
const isPlausibleHeaderSegment = (segment: string): boolean => {
  const trimmed = segment.trim();
  if (!trimmed || SENTENCE_PUNCT_RE.test(trimmed)) return false;
  // 中文逗号超过 1 个或英文词数过多时大概率是正文句子
  const commaCount = (trimmed.match(/[,，]/g) ?? []).length;
  if (commaCount > 2) return false;
  const compact = compactKey(trimmed);
  return compact.length >= 1 && compact.length <= 36;
};

/** 判断两行文本是否有显式分隔符（用于作词/作曲区块之前的无元数据兜底） */
const hasExplicitHeaderSeparator = (text: string): boolean =>
  EXPLICIT_SPLIT_RE.test(text.trim()) ||
  /^[《【「『][^》】」』]+[》】」』]\s*\S+/.test(text.trim());

/** 开头标题元数据过滤所需上下文 */
export interface OpeningTitleArtistContext {
  title?: string;
  artists?: string[];
  album?: string;
}

/**
 * 增强版开头「歌名 - 歌手」过滤：在 lyric-kit 常规元数据剥离的基础上，
 * 补齐繁简差异、无空格/单侧空格分隔、多歌手/专辑三段式、作词作曲前置标题行与双行歌名+歌手头
 * @param originalLines - 原始解析歌词行（用于识别作词/作曲区块位置）
 * @param strippedLines - 经 lyric-kit 常规规则清理后的歌词行
 * @param meta - 当前歌曲的标题、歌手与专辑元信息
 * @returns 进一步过滤开头「歌名 - 歌手」后的歌词行数组
 */
export const stripOpeningTitleArtistLines = (
  originalLines: readonly LyricLine[],
  strippedLines: readonly LyricLine[],
  meta: OpeningTitleArtistContext | null,
): LyricLine[] => {
  if (strippedLines.length === 0) return [];

  // 反查每条留存行在原始歌词中的下标，精准定位位于「作词/作曲/编曲」等元数据区块之前的开头行
  const strippedSet = new Set<LyricLine>(strippedLines);
  const origIndexByLine = new Map<LyricLine, number>();
  let lastOpeningCreditIdx = -1;
  let leadingNonCreditCount = 0;
  for (let i = 0; i < originalLines.length; i++) {
    const line = originalLines[i];
    origIndexByLine.set(line, i);
    if (i < 18) {
      const isStrippedCredit = !strippedSet.has(line) && getLineText(line).length > 0;
      if (isStrippedCredit) {
        if (leadingNonCreditCount <= 2) lastOpeningCreditIdx = i;
      } else if (getLineText(line).length > 0) {
        leadingNonCreditCount++;
      }
    }
  }

  const titleCandidates = buildTitleCandidates(meta?.title);
  const artistTokens = buildArtistTokens(meta?.artists ?? [], meta?.title);
  const albumKey = meta?.album ? compactKey(normalizeCore(meta.album)) : "";

  const texts = strippedLines.map(getLineText);
  const dropIndices = new Set<number>();

  /** 校验单行是否属于开头「歌名 - 歌手」标题行 */
  const shouldDropHeaderLine = (idx: number, scanned: number): boolean => {
    const line = strippedLines[idx];
    const text = texts[idx];
    if (!text) return false;
    const startTime = line.startTime;
    const origIdx = origIndexByLine.get(line) ?? idx;
    const beforeCredits = lastOpeningCreditIdx >= 0 && origIdx < lastOpeningCreditIdx;

    const compactCore = compactKey(normalizeCore(text));
    const compactRaw = compactKey(text);

    // 规则 1：歌名 + 歌手双向命中（自动折叠繁简、兼容多歌手/版本后缀/专辑名，剔除全部元信息后无长正文残留）
    if (
      titleCandidates.length > 0 &&
      artistTokens.length > 0 &&
      (beforeCredits || scanned === 0 || startTime <= 25_000)
    ) {
      const matchedTitle = titleCandidates.find(
        (t) => compactRaw.includes(t) || compactCore.includes(t),
      );
      if (matchedTitle) {
        const hitArtists = artistTokens.filter(
          (a) => compactRaw.includes(a) || compactCore.includes(a),
        );
        if (hitArtists.length > 0) {
          let remainder = compactCore.includes(matchedTitle) ? compactCore : compactRaw;
          remainder = remainder.replace(matchedTitle, "");
          for (const artist of hitArtists) {
            remainder = remainder.replaceAll(artist, "");
          }
          if (albumKey.length >= 2) remainder = remainder.replaceAll(albumKey, "");
          remainder = remainder.replace(HEADER_FILLER_RE, "");
          const limit = beforeCredits || scanned === 0 ? 18 : 12;
          if (remainder.length <= limit) return true;
        }
      }
    }

    // 规则 2：显式或紧连分隔的「歌名 - 歌手 (- 专辑)」2~3 段结构，允许译名/英文别名/无歌手元数据场景
    if (titleCandidates.length > 0 && (beforeCredits || (scanned <= 1 && startTime <= 20_000))) {
      const parts = splitHeaderParts(text, true);
      if (parts.length >= 2 && parts.length <= 3 && parts.every(isPlausibleHeaderSegment)) {
        const cleanParts = parts.map((p) => compactKey(normalizeCore(p)) || compactKey(p));
        const titlePartIdx = cleanParts.findIndex((p) => matchesTitleSide(p, titleCandidates));
        if (titlePartIdx !== -1) {
          const otherParts = cleanParts.filter((_, i) => i !== titlePartIdx);
          // 至少有一个其他段匹配歌手/专辑，或是位于前奏首行的典型 2 段式「歌名 - 歌手」
          const hasMetaCompanion = otherParts.some(
            (p) =>
              matchesArtistSide(p, artistTokens) ||
              (albumKey.length >= 2 && (p === albumKey || p.includes(albumKey))),
          );
          if (hasMetaCompanion || (parts.length === 2 && (beforeCredits || scanned === 0))) {
            return true;
          }
        }
      }
    }

    // 规则 3：歌手精准匹配 + 分隔结构（应对歌曲标题中英文译名不一致，如 Track="My Heart Will Go On" 而歌词="我心永恒 - Celine Dion"）
    if (artistTokens.length > 0 && (beforeCredits || (scanned === 0 && startTime <= 15_000))) {
      const parts = splitHeaderParts(text, true);
      if (parts.length >= 2 && parts.length <= 3 && parts.every(isPlausibleHeaderSegment)) {
        const cleanParts = parts.map((p) => compactKey(normalizeCore(p)) || compactKey(p));
        const hasExactArtist = cleanParts.some(
          (p) => p.length >= 2 && matchesArtistSide(p, artistTokens),
        );
        if (hasExactArtist) return true;
      }
    }

    // 规则 4：位于原歌词「作词/作曲/编曲」元数据区块之前的显式分隔标题行（即便缺失或错配 Track 元数据也能清理）
    if (beforeCredits && startTime <= 12_000 && hasExplicitHeaderSeparator(text)) {
      const parts = splitHeaderParts(text, false);
      if (parts.length >= 2 && parts.length <= 3 && parts.every(isPlausibleHeaderSegment)) {
        return true;
      }
    }

    return false;
  };

  // 扫描开头最多 6 条非空留存行（遇到真实正文行且不在 credits 区块之前时尽快停止）
  let scanned = 0;
  for (let idx = 0; idx < strippedLines.length && scanned < 6; idx++) {
    if (!texts[idx]) continue;
    if (shouldDropHeaderLine(idx, scanned)) {
      dropIndices.add(idx);
    }
    scanned++;
  }

  // 规则 5：首两行分别为独立「歌名」与独立「歌手」的双行标题头（仅配对出现或紧邻 credits 区块时剔除，严防误删以歌名开唱的正文）
  const firstActiveIdx = strippedLines.findIndex(
    (_, i) => !dropIndices.has(i) && texts[i].length > 0,
  );
  if (firstActiveIdx !== -1 && titleCandidates.length > 0) {
    const firstLine = strippedLines[firstActiveIdx];
    const firstCompact =
      compactKey(normalizeCore(texts[firstActiveIdx])) || compactKey(texts[firstActiveIdx]);
    const firstOrigIdx = origIndexByLine.get(firstLine) ?? firstActiveIdx;
    const firstBeforeCredits = lastOpeningCreditIdx >= 0 && firstOrigIdx < lastOpeningCreditIdx;

    if (firstLine.startTime <= 10_000 && matchesTitleSide(firstCompact, titleCandidates)) {
      if (firstBeforeCredits) {
        dropIndices.add(firstActiveIdx);
      } else {
        const secondIdx = strippedLines.findIndex(
          (_, i) => i > firstActiveIdx && !dropIndices.has(i) && texts[i].length > 0,
        );
        if (secondIdx !== -1 && artistTokens.length > 0) {
          const secondLine = strippedLines[secondIdx];
          const secondCompact =
            compactKey(normalizeCore(texts[secondIdx])) || compactKey(texts[secondIdx]);
          if (
            secondLine.startTime <= 12_000 &&
            secondLine.startTime - firstLine.startTime <= 5000 &&
            matchesArtistSide(secondCompact, artistTokens)
          ) {
            dropIndices.add(firstActiveIdx);
            dropIndices.add(secondIdx);
          }
        }
      }
    }
  }

  // 规则 6：曲尾独立「歌名 - 歌手」回声行（仅限最后 2 条非空行且歌名与歌手双向命中，防止误删副歌收尾）
  if (titleCandidates.length > 0 && artistTokens.length > 0 && strippedLines.length >= 4) {
    let tailScanned = 0;
    for (let idx = strippedLines.length - 1; idx >= 0 && tailScanned < 2; idx--) {
      if (dropIndices.has(idx) || !texts[idx]) continue;
      tailScanned++;
      const text = texts[idx];
      const compactCore = compactKey(normalizeCore(text));
      const compactRaw = compactKey(text);
      const matchedTitle = titleCandidates.find(
        (t) => compactRaw.includes(t) || compactCore.includes(t),
      );
      if (!matchedTitle) continue;
      const hitArtists = artistTokens.filter(
        (a) => compactRaw.includes(a) || compactCore.includes(a),
      );
      if (hitArtists.length === 0) continue;
      let remainder = compactCore.includes(matchedTitle) ? compactCore : compactRaw;
      remainder = remainder.replace(matchedTitle, "");
      for (const artist of hitArtists) remainder = remainder.replaceAll(artist, "");
      if (albumKey.length >= 2) remainder = remainder.replaceAll(albumKey, "");
      remainder = remainder.replace(HEADER_FILLER_RE, "");
      if (remainder.length <= 10 && hasExplicitHeaderSeparator(text)) {
        dropIndices.add(idx);
      }
    }
  }

  if (dropIndices.size === 0) return strippedLines as LyricLine[];

  // 联动剔除依附于被过滤主行的背景人声行
  let currentMainIdx = -1;
  for (let idx = 0; idx < strippedLines.length; idx++) {
    if (!strippedLines[idx].isBG) {
      currentMainIdx = idx;
    } else if (currentMainIdx === -1 || dropIndices.has(currentMainIdx)) {
      dropIndices.add(idx);
    }
  }

  // 保留有效正文起始点之后的歌词，避免全曲被误清空
  const remaining = strippedLines.filter((_, idx) => !dropIndices.has(idx));
  const hasSurvivingText = remaining.some((line) => getLineText(line).length > 0);
  if (!hasSurvivingText) return strippedLines as LyricLine[];

  let firstContent = 0;
  while (firstContent < remaining.length && getLineText(remaining[firstContent]).length === 0) {
    firstContent++;
  }
  return firstContent > 0 ? remaining.slice(firstContent) : remaining;
};

/** 歌曲中段可能与对唱/诗句撞车的冒号键名（若冒号右侧明显是完整歌词长句，则禁止被 lyric-kit 误删） */
const MID_SONG_AMBIGUOUS_KEYS: ReadonlySet<string> = new Set([
  "词",
  "曲",
  "编",
  "唱",
  "录",
  "混",
  "制",
  "监",
  "鼓",
  "阮",
  "箫",
  "笙",
  "埙",
  "男声",
  "女声",
  "主唱",
  "伴唱",
  "合唱",
  "和声",
  "合声",
  "童声",
  "人声",
]);

/**
 * 结合繁简折叠调用 lyric-kit 元数据清理，确保繁体词曲信息（如「作詞」「編曲」「製作人」）同样被识别，
 * 同时保护歌曲中段含冒号的正常诗句/对唱歌词不被过度过滤，并完整保留原始歌词行的未改写文本
 * @param lines - 原始解析歌词行
 * @param options - 传递给 stripLyricMetadata 的选项
 * @returns 保留原始文本对象、清理常规元数据后的歌词行数组
 */
export const stripMetadataWithCjkFold = (
  lines: readonly LyricLine[],
  options: Parameters<typeof stripLyricMetadata>[1],
): LyricLine[] => {
  if (lines.length === 0) return [];
  const shieldedOrigIndices = new Set<number>();
  const foldedLines: LyricLine[] = lines.map((line, idx) => {
    const foldedText = foldTradToSimp(getLineText(line).normalize("NFKC"));
    // 保护歌曲非前奏段「单字词/男声/女声：长句抒情歌词」不被 lyric-kit 静态词表误伤（含结尾行）
    const isNonIntro = idx >= 2 && line.startTime >= 15_000;
    if (isNonIntro && foldedText) {
      const kv = parseKeyValueCredit(foldedText);
      if (
        kv &&
        MID_SONG_AMBIGUOUS_KEYS.has(kv.key.toLowerCase().replace(/\s+/g, "")) &&
        !isCreditValuePlausible(kv.value, true)
      ) {
        shieldedOrigIndices.add(idx);
      }
    }
    return {
      ...line,
      words: line.words.map((word) => ({
        ...word,
        word: foldTradToSimp(word.word),
      })),
    };
  });
  const foldedToOriginal = new Map<LyricLine, LyricLine>();
  for (let i = 0; i < lines.length; i++) {
    foldedToOriginal.set(foldedLines[i], lines[i]);
  }
  const keptFolded = stripLyricMetadata(foldedLines, {
    ...options,
    matchMetadata: options?.matchMetadata
      ? {
          title: options.matchMetadata.title
            ? foldTradToSimp(options.matchMetadata.title)
            : undefined,
          artists: options.matchMetadata.artists?.map(foldTradToSimp),
        }
      : undefined,
  });
  const keptSet = new Set<LyricLine>(keptFolded.map((line) => foldedToOriginal.get(line) ?? line));
  if (shieldedOrigIndices.size === 0) {
    return keptFolded.map((line) => foldedToOriginal.get(line) ?? line);
  }
  return lines.filter((line, idx) => keptSet.has(line) || shieldedOrigIndices.has(idx));
};

/**
 * 多层非歌词元数据与杂项行清理：
 * 1. 全文高置信清理：复合职务 Key:Value、英文制作署名、版权/平台水印/网址邮箱、括号段落标签与纯符号装饰行
 * 2. 头尾上下文清理：OST/专辑说明、无冒号空格分隔制作人行、连续信用块夹心与邻接延展、结尾结束语
 * 3. 开头/结尾「歌名 - 歌手」标题行清理与背景行联动回收
 * @param originalLines - 原始解析歌词行（用于还原被 lyric-kit 清理掉的信用块边界）
 * @param stage1Lines - 经 lyric-kit 常规清理后的歌词行
 * @param meta - 当前歌曲的标题、歌手与专辑元信息
 * @returns 过滤非歌词杂项后的歌词行数组
 */
export const stripNonLyricLines = (
  originalLines: readonly LyricLine[],
  stage1Lines: readonly LyricLine[],
  meta: OpeningTitleArtistContext | null,
): LyricLine[] => {
  if (stage1Lines.length === 0) return [];

  // 构建全量时间轴视图：标记已被 Stage 1 (lyric-kit) 确认清理的制作人行位置，供后续头尾连续信用块推导使用
  const stage1Set = new Set<LyricLine>(stage1Lines);
  const origIdxMap = new Map<LyricLine, number>();
  const confirmedCreditOrigIdx = new Set<number>();

  for (let i = 0; i < originalLines.length; i++) {
    const line = originalLines[i];
    origIdxMap.set(line, i);
    if (!stage1Set.has(line) && getLineText(line).length > 0) {
      confirmedCreditOrigIdx.add(i);
    }
  }

  const foldedTexts = stage1Lines.map((line) =>
    foldTradToSimp(getLineText(line).normalize("NFKC")),
  );
  const dropIndices = new Set<number>();

  // Pass A：全文高置信规则（复合职务 Key:Value、英文制作署名、版权与平台水印、段落结构标签与纯符号噪声）
  for (let idx = 0; idx < stage1Lines.length; idx++) {
    const text = foldedTexts[idx];
    if (!text) continue;
    const origIdx = origIdxMap.get(stage1Lines[idx]) ?? idx;

    if (
      isGlobalBoilerplateLine(text) ||
      isSectionOrNoiseLine(text) ||
      isMultiCreditSemicolonLine(text)
    ) {
      dropIndices.add(idx);
      confirmedCreditOrigIdx.add(origIdx);
      continue;
    }

    if (isEnglishByCreditLine(text, false)) {
      dropIndices.add(idx);
      confirmedCreditOrigIdx.add(origIdx);
      continue;
    }

    const kv = parseKeyValueCredit(text);
    if (kv && isCompositeCreditKey(kv.key)) {
      const normalizedKey = kv.key.toLowerCase().replace(/\s+/g, "");
      const isAmbiguousKey = MID_SONG_AMBIGUOUS_KEYS.has(normalizedKey);
      // 歧义单字/人声键名始终严格校验右侧值；其他明确制作键名在中段也启用严格校验
      const inEdge =
        !isAmbiguousKey &&
        (idx < 18 || idx >= stage1Lines.length - 14 || stage1Lines[idx].startTime <= 25_000);
      if (isCreditValuePlausible(kv.value, !inEdge)) {
        dropIndices.add(idx);
        confirmedCreditOrigIdx.add(origIdx);
      }
    }
  }

  // Pass B1：头尾区域扫描（OST/专辑说明、宽泛英文 by 署名、无冒号空格分隔制作人行）
  // 头部允许跳过 1 条短标题候选（例如尚未清理的「歌名 - 歌手」），避免挡住紧随其后的 OST/无冒号制作人行；遇到真实正文立即止步
  let headNonHeaderStreak = 0;
  for (let idx = 0; idx < stage1Lines.length && idx < 24; idx++) {
    if (dropIndices.has(idx) || !foldedTexts[idx]) continue;
    const text = foldedTexts[idx];
    const origIdx = origIdxMap.get(stage1Lines[idx]) ?? idx;
    const nearHeadCredit =
      confirmedCreditOrigIdx.has(origIdx - 1) ||
      confirmedCreditOrigIdx.has(origIdx + 1) ||
      confirmedCreditOrigIdx.has(origIdx + 2);
    if (stage1Lines[idx].startTime > 45_000 && !nearHeadCredit) break;

    if (
      isOstOrAlbumHeaderLine(text) ||
      isEnglishByCreditLine(text, true) ||
      isSpaceSeparatedCreditLine(text)
    ) {
      dropIndices.add(idx);
      confirmedCreditOrigIdx.add(origIdx);
      headNonHeaderStreak = 0;
      continue;
    }

    // 仅允许开头前 2 行中存在 1 条简短无句读标题行作为前导占位，其余视作正文起唱并停止头部扫描
    const looksLikeShortHeader = idx <= 1 && text.length <= 42 && !SENTENCE_PUNCT_RE.test(text);
    if (looksLikeShortHeader && headNonHeaderStreak === 0) {
      headNonHeaderStreak++;
      continue;
    }
    break;
  }

  // 尾部从后向前推进，遇到第一条真实正文行立即停止，严防侵入副歌正文
  for (let idx = stage1Lines.length - 1; idx >= 0; idx--) {
    if (dropIndices.has(idx) || !foldedTexts[idx]) continue;
    const text = foldedTexts[idx];
    const origIdx = origIdxMap.get(stage1Lines[idx]) ?? idx;
    if (
      isOstOrAlbumHeaderLine(text) ||
      isEnglishByCreditLine(text, true) ||
      isSpaceSeparatedCreditLine(text)
    ) {
      dropIndices.add(idx);
      confirmedCreditOrigIdx.add(origIdx);
      continue;
    }
    break;
  }

  // Pass B2：连续制作人信用块推导（夹心行 + 邻接延展行），兜底捕获冷门自创职务 Key（如「戏腔指导」「录制机构」）
  for (let pass = 0; pass < 2; pass++) {
    for (let idx = 0; idx < stage1Lines.length; idx++) {
      if (dropIndices.has(idx) || !foldedTexts[idx]) continue;
      const kv = parseKeyValueCredit(foldedTexts[idx]);
      if (!kv || kv.key.length > 18 || isProtectedSpeakerKey(kv.key)) continue;
      if (!isCreditValuePlausible(kv.value, true) || !kv.value) continue;

      const origIdx = origIdxMap.get(stage1Lines[idx]) ?? idx;
      const hasCreditBefore =
        confirmedCreditOrigIdx.has(origIdx - 1) || confirmedCreditOrigIdx.has(origIdx - 2);
      const hasCreditAfter =
        confirmedCreditOrigIdx.has(origIdx + 1) || confirmedCreditOrigIdx.has(origIdx + 2);

      // 情形 1：夹在两条已确认制作人行之间（真实歌词不会插在两条制作人信息中间）
      if (hasCreditBefore && hasCreditAfter) {
        dropIndices.add(idx);
        confirmedCreditOrigIdx.add(origIdx);
        continue;
      }

      // 情形 2：紧邻头尾已确认信用块（至少连续 2 条信用行），且 Key 含领域语素或 Value 含工作室/公司/@署名特征
      const inOpeningOrClosing = origIdx < 24 || origIdx >= originalLines.length - 16;
      if (!inOpeningOrClosing) continue;
      const beforeBlock =
        confirmedCreditOrigIdx.has(origIdx - 1) && confirmedCreditOrigIdx.has(origIdx - 2);
      const afterBlock =
        confirmedCreditOrigIdx.has(origIdx + 1) && confirmedCreditOrigIdx.has(origIdx + 2);
      if (
        (beforeBlock || afterBlock) &&
        (hasDomainMorpheme(kv.key) || CREDIT_VALUE_ENTITY_RE.test(kv.value))
      ) {
        const neighborOrigIdx = beforeBlock ? origIdx - 1 : origIdx + 1;
        const neighborLine = originalLines[neighborOrigIdx];
        const timeDelta = neighborLine
          ? Math.abs(stage1Lines[idx].startTime - neighborLine.startTime)
          : 0;
        if (timeDelta <= 8000) {
          dropIndices.add(idx);
          confirmedCreditOrigIdx.add(origIdx);
        }
      }
    }
  }

  // Pass B3：曲尾独立结束语（仅在剩余正文 >= 3 行时检查最后 2 条非空行）
  let survivingCount = 0;
  for (let i = 0; i < stage1Lines.length; i++) {
    if (!dropIndices.has(i) && foldedTexts[i].length > 0) survivingCount++;
  }
  if (survivingCount >= 3) {
    let tailChecked = 0;
    for (let i = stage1Lines.length - 1; i >= 0 && tailChecked < 2 && survivingCount >= 3; i--) {
      if (dropIndices.has(i) || !foldedTexts[i]) continue;
      tailChecked++;
      if (isOutroEndMarkerLine(foldedTexts[i])) {
        dropIndices.add(i);
        survivingCount--;
      } else {
        break;
      }
    }
  }

  // Pass C：背景行联动清理与全曲防误清空保护
  let stage2Lines: LyricLine[] = stage1Lines as LyricLine[];
  if (dropIndices.size > 0) {
    let currentMainIdx = -1;
    for (let idx = 0; idx < stage1Lines.length; idx++) {
      if (!stage1Lines[idx].isBG) {
        currentMainIdx = idx;
      } else if (currentMainIdx === -1 || dropIndices.has(currentMainIdx)) {
        dropIndices.add(idx);
      }
    }
    const kept = stage1Lines.filter((_, idx) => !dropIndices.has(idx));
    if (kept.some((line) => getLineText(line).length > 0)) {
      let first = 0;
      while (first < kept.length && getLineText(kept[first]).length === 0) first++;
      let last = kept.length - 1;
      while (last >= first && getLineText(kept[last]).length === 0) last--;
      stage2Lines = kept.slice(first, last + 1);
    }
  }

  // Pass D：执行开头与结尾「歌名 - 歌手」标题行清理（沿用已更新的 originalLines 信用块位置上下文）
  return stripOpeningTitleArtistLines(originalLines, stage2Lines, meta);
};

/**
 * 清理歌词元数据行（含词曲制作人、工程/乐器/宣发、版权水印、段落标签及头尾「歌名 - 歌手」标题行）
 * @param lines - 解析后的歌词行
 * @param track - 当前歌曲（用于检测「歌名 - 歌手」首尾行）
 * @returns 过滤元数据后的歌词行数组
 */
export const applyLyricExclude = (lines: LyricLine[], track: Track | null): LyricLine[] => {
  if (lines.length === 0) return lines;

  const settings = useSettingsStore().lyric;
  if (!settings.enableExcludeLyrics) return lines;

  const artistNames = track?.artists?.map((a) => a.name).filter(Boolean) ?? [];

  const stripped = stripMetadataWithCjkFold(lines, {
    useDefaultRules: true,
    keywords: settings.excludeLyricsUserKeywords,
    regexPatterns: settings.excludeLyricsUserRegexes,
    matchMetadata: {
      title: track?.title || undefined,
      artists: artistNames,
    },
  });

  return stripNonLyricLines(lines, stripped, {
    title: track?.title || undefined,
    artists: artistNames,
    album: track?.album?.name || undefined,
  });
};
