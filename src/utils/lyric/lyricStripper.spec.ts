import { describe, expect, it } from "vitest";
import type { LyricLine } from "lyric-kit";
import { stripLyricMetadata } from "lyric-kit";

const line = (text: string, startTime = 0, endTime = startTime + 2000): LyricLine => ({
  words: [{ word: text, startTime, endTime }],
  translatedLyric: "",
  romanLyric: "",
  startTime,
  endTime,
  isBG: false,
  isDuet: false,
});

describe("开头 歌名 - 歌手 歌词隐藏算法", () => {
  it("能识别紧连分隔符、反向歌手-歌名与带括号后缀的开头标题行", () => {
    const lines = [
      line("晴天-周杰伦", 0, 1500),
      line("作词：周杰伦", 1500, 3000),
      line("故事的小黄花", 4000, 8000),
      line("从出生那年就飘着", 8000, 12000),
    ];
    const cleaned = stripLyricMetadata(lines, {
      matchMetadata: { title: "晴天 (Live)", artists: ["周杰伦"] },
    });
    expect(cleaned.map((l) => l.words.map((w) => w.word).join(""))).toEqual([
      "故事的小黄花",
      "从出生那年就飘着",
    ]);

    const reversed = stripLyricMetadata(
      [line("周杰伦 (Jay Chou) - 《七里香》", 0, 2000), line("窗外的麻雀", 2500, 5000)],
      { matchMetadata: { title: "七里香", artists: ["周杰伦"] } },
    );
    expect(reversed.map((l) => l.words.map((w) => w.word).join(""))).toEqual(["窗外的麻雀"]);
  });

  it("在缺少完整歌手匹配时也能按首行分隔格式识别并在误判风险下保护正文", () => {
    const fallback = stripLyricMetadata(
      [line("稻香 - 周同学", 0, 2000), line("对这个世界如果你有太多的抱怨", 6500, 10000)],
      { matchMetadata: { title: "稻香", artists: [] } },
    );
    expect(fallback.map((l) => l.words.map((w) => w.word).join(""))).toEqual([
      "对这个世界如果你有太多的抱怨",
    ]);

    const lyricMentioningSong = stripLyricMetadata(
      [
        line("故事的小黄花", 0, 3000),
        line("我在晴天听周杰伦写的歌写进了很长很长的一段回忆里面", 4000, 9000),
      ],
      { matchMetadata: { title: "晴天", artists: ["周杰伦"] } },
    );
    expect(lyricMentioningSong).toHaveLength(2);
  });
});
