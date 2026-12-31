import { describe, expect, it } from "vitest";
import type { LyricLine } from "lyric-kit";
import {
  stripMetadataWithCjkFold,
  stripOpeningTitleArtistLines,
  type OpeningTitleArtistContext,
} from "./lyricStripper";

const line = (text: string, startTime = 0, endTime = startTime + 2000): LyricLine => ({
  words: [{ word: text, startTime, endTime }],
  translatedLyric: "",
  romanLyric: "",
  startTime,
  endTime,
  isBG: false,
  isDuet: false,
});

const runStrip = (lines: LyricLine[], meta: OpeningTitleArtistContext | null): string[] => {
  const base = stripMetadataWithCjkFold(lines, {
    useDefaultRules: true,
    matchMetadata: {
      title: meta?.title,
      artists: meta?.artists ?? [],
    },
  });
  const final = stripOpeningTitleArtistLines(lines, base, meta);
  return final.map((l) => l.words.map((w) => w.word).join(""));
};

describe("开头 歌名 - 歌手 歌词隐藏算法", () => {
  it("能识别紧连分隔符、反向歌手-歌名与带括号后缀的开头标题行", () => {
    const lines = [
      line("晴天-周杰伦", 0, 1500),
      line("作词：周杰伦", 1500, 3000),
      line("故事的小黄花", 4000, 8000),
      line("从出生那年就飘着", 8000, 12000),
    ];
    expect(runStrip(lines, { title: "晴天 (Live)", artists: ["周杰伦"] })).toEqual([
      "故事的小黄花",
      "从出生那年就飘着",
    ]);

    expect(
      runStrip([line("周杰伦 (Jay Chou) - 《七里香》", 0, 2000), line("窗外的麻雀", 2500, 5000)], {
        title: "七里香",
        artists: ["周杰伦"],
      }),
    ).toEqual(["窗外的麻雀"]);
  });

  it("能处理繁简不一致、英文紧连横杠、单侧空格与三段式歌名-歌手-专辑", () => {
    // 简体元信息 + 繁体歌词首行
    expect(
      runStrip(
        [
          line("說好不哭 - 周杰倫", 0, 2000),
          line("作詞：方文山", 2000, 3000),
          line("沒有了聯絡 後來的生活", 12000, 16000),
        ],
        { title: "说好不哭", artists: ["周杰伦"] },
      ),
    ).toEqual(["沒有了聯絡 後來的生活"]);

    // 英文无空格紧连横杠与单侧空格
    expect(
      runStrip(
        [
          line("Free Loop-Daniel Powter", 0, 2000),
          line("I'm a little used to calling", 9000, 13000),
        ],
        { title: "Free Loop", artists: ["Daniel Powter"] },
      ),
    ).toEqual(["I'm a little used to calling"]);

    expect(
      runStrip(
        [
          line("Love Story -Taylor Swift - Fearless", 0, 2000),
          line("We were both young", 15000, 18000),
        ],
        { title: "Love Story (Taylor's Version)", artists: ["Taylor Swift"], album: "Fearless" },
      ),
    ).toEqual(["We were both young"]);
  });

  it("能处理多歌手合作、长前奏延迟首行、作词作曲前置异语种标题与双行歌名+歌手", () => {
    // 多歌手 + feat. 合作超出旧 16 字限制
    expect(
      runStrip(
        [
          line("STAY (Explicit) - The Kid LAROI / Justin Bieber", 0, 2000),
          line("I do the same thing I told you that I never would", 12000, 16000),
        ],
        { title: "STAY (with Justin Bieber)", artists: ["The Kid LAROI"] },
      ),
    ).toEqual(["I do the same thing I told you that I never would"]);

    // 超过 6 秒长前奏首行 + 英文艺名
    expect(
      runStrip([line("晴天 - Jay Chou", 9500, 12000), line("故事的小黄花", 18000, 22000)], {
        title: "晴天",
        artists: ["周杰伦"],
      }),
    ).toEqual(["故事的小黄花"]);

    // 位于作词/作曲元数据之前的标题行，即便缺失或译名不同也能剔除
    expect(
      runStrip(
        [
          line("我心永恒 - 席琳·迪翁", 0, 1500),
          line("作词：Will Jennings", 1500, 3000),
          line("Every night in my dreams", 18000, 22000),
        ],
        { title: "My Heart Will Go On", artists: ["Celine Dion"] },
      ),
    ).toEqual(["Every night in my dreams"]);

    // 双行独立歌名 + 歌手头
    expect(
      runStrip(
        [
          line("稻香", 0, 1200),
          line("周杰伦", 1200, 2400),
          line("对这个世界如果你有太多的抱怨", 16000, 20000),
        ],
        { title: "稻香", artists: ["周杰伦"] },
      ),
    ).toEqual(["对这个世界如果你有太多的抱怨"]);
  });

  it("保护真实正文歌词不被误伤（含以歌名开唱的歌曲与含歌名歌手的正文长句）", () => {
    // 独立歌名行后面紧跟正文而非歌手或词曲信息，必须保留
    expect(
      runStrip([line("Hello", 5000, 7500), line("It's me", 8000, 10500)], {
        title: "Hello",
        artists: ["Adele"],
      }),
    ).toEqual(["Hello", "It's me"]);

    const lyricMentioningSong = runStrip(
      [
        line("故事的小黄花", 0, 3000),
        line("我在晴天听周杰伦写的歌写进了很长很长的一段回忆里面", 4000, 9000),
      ],
      { title: "晴天", artists: ["周杰伦"] },
    );
    expect(lyricMentioningSong).toHaveLength(2);
  });
});
