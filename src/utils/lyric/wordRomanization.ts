/**
 * 逐词音译补齐
 *
 * Apple Music 在 iOS / iPadOS 上可以逐词显示发音；其 TTML 用行级
 * `<span ttm:role="x-roman">` 携带整行罗马音，而 AMLL TTML DB 的条目只有行级文本，
 * lyric-kit 因此只填了 `line.romanLyric`，`word.romanWord` 始终为空 ——
 * 播放器里的「显示逐词音译」开关就一直没有内容可显示。
 *
 * 这里按词的字形权重把整行罗马音切分到每个词上，使逐词音译可用。
 */

import type { LyricLine } from "lyric-kit";

/** 平假名 + 片假名（含长音符） */
const KANA_RE = /[\u3040-\u309f\u30a0-\u30ff\uff66-\uff9f]/;
/** CJK 汉字（基本区 + 扩展 A + 叠字） */
const HAN_RE = /[\u4e00-\u9fff\u3400-\u4dbf\u3005\u3006]/;

/**
 * 估算一个词对应的音节数
 *
 * 日文罗马音按音节拼写，而汉字的读音通常是多个音节（夜 → yo ru），
 * 假名基本一词一音节。若直接按字符数均分，汉字密集的词会被严重低估，
 * 因此给汉字更高权重。
 * @param text - 词文本
 * @returns 估算音节权重
 */
const syllableWeight = (text: string): number => {
  let weight = 0;
  for (const char of text) {
    if (HAN_RE.test(char)) weight += 2;
    else if (KANA_RE.test(char)) weight += 1;
    else if (/[a-z0-9]/i.test(char)) weight += 1;
    else weight += 0.5;
  }
  return Math.max(weight, 1);
};

/**
 * 为歌词行补齐逐词音译（原地修改）
 *
 * 只处理「有行级罗马音、但还没有任何逐词罗马音」的行，避免覆盖原生逐词数据。
 * @param lines - 已解析的歌词行
 * @returns 是否实际写入过逐词罗马音
 */
export const applyWordRomanization = (lines: LyricLine[]): boolean => {
  let applied = false;
  for (const line of lines) {
    const roman = line.romanLyric?.trim();
    if (!roman) continue;
    const words = line.words;
    if (words.length < 2) continue;
    // 已有原生逐词罗马音时不动
    if (words.some((word) => word.romanWord)) continue;

    const tokens = roman.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;

    const weights = words.map((word) => syllableWeight(word.word));
    const total = weights.reduce((sum, value) => sum + value, 0);
    if (total <= 0) continue;

    // 按权重把 token 分配到各词；用累积边界避免逐个四舍五入丢音节
    let tokenIndex = 0;
    let weightSoFar = 0;
    let anyAssigned = false;
    for (let i = 0; i < words.length; i++) {
      weightSoFar += weights[i];
      const targetCount =
        i === words.length - 1
          ? tokens.length - tokenIndex
          : Math.round((tokens.length * weightSoFar) / total) - tokenIndex;
      const count = Math.max(0, Math.min(targetCount, tokens.length - tokenIndex));
      if (count > 0) {
        words[i].romanWord = tokens.slice(tokenIndex, tokenIndex + count).join("");
        tokenIndex += count;
        anyAssigned = true;
      }
      if (tokenIndex >= tokens.length) break;
    }
    // 剩余音节并到最后一个词，避免截断
    if (tokenIndex < tokens.length) {
      const last = words[words.length - 1];
      last.romanWord = `${last.romanWord ?? ""}${tokens.slice(tokenIndex).join("")}`;
      anyAssigned = true;
    }
    if (anyAssigned) applied = true;
  }
  return applied;
};
