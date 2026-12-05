/**
 * 中文歌词拼音注音（Ruby）
 *
 * Apple Music 在 iOS / iPadOS 上会为中文歌词显示拼音注音，其 TTML 用
 * `<span tts:ruby="container">` 携带；而 AMLL TTML DB 的条目普遍只有日文
 * `x-roman` 音译，没有中文拼音。这里在宿主侧补齐：对含汉字的歌词行按字生成
 * 拼音 ruby，走与 TTML 原生 ruby 相同的渲染链路。
 *
 * 语言门控是硬条件：只给 `line.language === "zh-CN"` 的行注音，
 * 否则日文歌里的汉字（世界 / 東京）会被误注成拼音。
 */

import type { LyricLine, LyricSpan } from "lyric-kit";
import { pinyin } from "pinyin-pro";

/** CJK 统一表意文字（基本区 + 扩展 A），只对这部分生成拼音 */
const HAN_RE = /[\u4e00-\u9fff\u3400-\u4dbf]/;

/**
 * 判断歌词是否值得生成拼音
 * @param lines - 已解析的歌词行
 * @returns 存在中文行且尚无 ruby 时为 true
 */
const needsPinyin = (lines: readonly LyricLine[]): boolean => {
  for (const line of lines) {
    // 只认中文行：日文/韩文/拉丁行一律跳过
    if (line.language !== "zh-CN") continue;
    for (const word of line.words) {
      // 已有原生 ruby（TTML 自带注音）时不重复生成
      if (word.ruby?.length) return false;
      if (HAN_RE.test(word.word)) return true;
    }
  }
  return false;
};

/**
 * 为一个词生成逐字 ruby
 *
 * 中文歌词的逐字时间戳通常已细分到单字；若某个词包含多个字，
 * 按字符数均分该词的时间区间，使注音跟随逐字高亮。
 * @param word - 待注音的歌词词
 * @returns 逐字 ruby 片段，无汉字时为 undefined
 */
const buildRuby = (word: LyricLine["words"][number]): LyricSpan[] | undefined => {
  const text = word.word;
  if (!text || !HAN_RE.test(text)) return undefined;
  const chars = Array.from(text);
  const spans: LyricSpan[] = [];
  const total = word.endTime - word.startTime;
  const step = chars.length > 0 ? total / chars.length : 0;
  for (let i = 0; i < chars.length; i++) {
    const char = chars[i];
    if (!HAN_RE.test(char)) continue;
    const syllables = pinyin(char, { type: "array", toneType: "symbol" });
    const reading = Array.isArray(syllables) ? syllables.join("") : String(syllables);
    if (!reading?.trim()) continue;
    spans.push({
      word: reading,
      startTime: Math.round(word.startTime + step * i),
      endTime: Math.round(word.startTime + step * (i + 1)),
    });
    // 多音字：pinyin-pro 默认取常用读音，足够注音展示
    void char;
  }
  return spans.length > 0 ? spans : undefined;
};

/**
 * 为中文歌词行补充拼音注音（原地修改）
 *
 * 必须在 `applyLyricLanguages` 之后调用，语言门控依赖 `line.language`。
 * @param lines - 已解析并完成语言标注的歌词行
 * @param enabled - 用户是否开启「中文拼音注音」；默认关闭
 * @returns 是否实际写入过 ruby
 */
export const applyChineseRuby = (lines: LyricLine[], enabled = false): boolean => {
  if (!enabled || !needsPinyin(lines)) return false;
  let applied = false;
  for (const line of lines) {
    if (line.language !== "zh-CN") continue;
    for (const word of line.words) {
      if (word.ruby?.length) continue;
      const ruby = buildRuby(word);
      if (!ruby) continue;
      word.ruby = ruby;
      applied = true;
    }
  }
  return applied;
};
