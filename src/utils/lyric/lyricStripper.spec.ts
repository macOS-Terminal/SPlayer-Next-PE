import { describe, expect, it } from "vitest";
import type { LyricLine } from "lyric-kit";
import {
  stripMetadataWithCjkFold,
  stripNonLyricLines,
  type OpeningTitleArtistContext,
} from "./lyricStripper";

const line = (
  text: string,
  startTime = 0,
  endTime = startTime + 2000,
  isBG = false,
): LyricLine => ({
  words: [{ word: text, startTime, endTime }],
  translatedLyric: "",
  romanLyric: "",
  startTime,
  endTime,
  isBG,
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
  const final = stripNonLyricLines(lines, base, meta);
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
    expect(
      runStrip(
        [
          line("STAY (Explicit) - The Kid LAROI / Justin Bieber", 0, 2000),
          line("I do the same thing I told you that I never would", 12000, 16000),
        ],
        { title: "STAY (with Justin Bieber)", artists: ["The Kid LAROI"] },
      ),
    ).toEqual(["I do the same thing I told you that I never would"]);

    expect(
      runStrip([line("晴天 - Jay Chou", 9500, 12000), line("故事的小黄花", 18000, 22000)], {
        title: "晴天",
        artists: ["周杰伦"],
      }),
    ).toEqual(["故事的小黄花"]);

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
});

describe("全场景非歌词元数据与杂项过滤算法", () => {
  it("完整过滤《风之子 - 洛天依》开头全部词曲/调教/乐器/混音/母带工程/制作人行（含无元信息兜底）", () => {
    const lines = [
      line("风之子 - 洛天依", 0, 500),
      line("词：温茛", 500, 1000),
      line("曲：瞿子千", 1000, 1500),
      line("编曲：瞿子千", 1500, 2000),
      line("调教：哈士奇P", 2000, 2500),
      line("吉他：瞿子千/Zakk张梓洋", 2500, 3000),
      line("Bass：吴海涛", 3000, 3500),
      line("钢琴/弦乐编写：刘少卿", 3500, 4000),
      line("混音：啊鲤", 4000, 4500),
      line("母带工程：全相彦@Okmaster", 4500, 5000),
      line("制作人：瞿子千", 5000, 5500),
      line("吹过原野的风带走谁的歌", 15000, 19000),
      line("远方星光在夜空缓缓闪烁", 19000, 23000),
    ];

    expect(runStrip(lines, { title: "风之子", artists: ["洛天依"] })).toEqual([
      "吹过原野的风带走谁的歌",
      "远方星光在夜空缓缓闪烁",
    ]);
    // 即使缺乏 Track 元数据，也能靠信用块结构完整剔除开头杂项
    expect(runStrip(lines, null)).toEqual(["吹过原野的风带走谁的歌", "远方星光在夜空缓缓闪烁"]);
  });

  it("通过词干后缀组合与连续信用块推导捕获冷门复合职务、繁体与中日韩英制作信息", () => {
    // 复合中文职务 + 繁体 + 信用块夹心/邻接推导
    expect(
      runStrip(
        [
          line("作詞：方文山", 0, 500),
          line("編曲：鍾興民", 500, 1000),
          line("母帶後期工程：Chris Gehringer", 1000, 1500),
          line("古筝实录：丁雪儿", 1500, 2000),
          line("戏曲念白指导：王老师", 2000, 2500),
          line("杜比全景声混音工程师：张三", 2500, 3000),
          line("吉他/贝斯录音：李四", 3000, 3500),
          line("录制机构：青云音乐工作室", 3500, 4000),
          line("素胚勾勒出青花笔锋浓转淡", 18000, 22000),
        ],
        { title: "青花瓷", artists: ["周杰伦"] },
      ),
    ).toEqual(["素胚勾勒出青花笔锋浓转淡"]);

    // 日文 Vocaloid / J-Pop
    expect(
      runStrip(
        [
          line("作詞・作曲・編曲：Ayase", 0, 1000),
          line("唄：初音ミク", 1000, 2000),
          line("イラスト：米山舞", 2000, 3000),
          line("動画：藍瀬まなみ", 3000, 4000),
          line("Mix：友達募集P", 4000, 5000),
          line("Mastering：滝口博達", 5000, 6000),
          line("沈むように溶けてゆくように", 14000, 18000),
        ],
        { title: "夜に駆ける", artists: ["YOASOBI"] },
      ),
    ).toEqual(["沈むように溶けてゆくように"]);

    // 韩文 K-Pop
    expect(
      runStrip(
        [
          line("작사: 방시혁, Pdogg", 0, 1000),
          line("작곡: Pdogg", 1000, 2000),
          line("편곡: Pdogg", 2000, 3000),
          line("믹싱: Yang Ga", 3000, 4000),
          line("마스터링: Chris Gehringer", 4000, 5000),
          line("모든 게 궁금해 How's your day", 16000, 20000),
        ],
        null,
      ),
    ).toEqual(["모든 게 궁금해 How's your day"]);

    // 英文无冒号署名 + 复合英文职务
    expect(
      runStrip(
        [
          line("Written by Taylor Swift & Jack Antonoff", 0, 1000),
          line("Produced by Jack Antonoff", 1000, 2000),
          line("Lead & Rhythm Guitar: Jack Antonoff", 2000, 3000),
          line("Vocal Recording Engineer: Laura Sisk", 3000, 4000),
          line("Mixed by Serban Ghenea at MixStar Studios", 4000, 5000),
          line("Mastered by Randy Merrill", 5000, 6000),
          line("Fever dream high in the quiet of the night", 16000, 20000),
        ],
        { title: "Cruel Summer", artists: ["Taylor Swift"] },
      ),
    ).toEqual(["Fever dream high in the quiet of the night"]);
  });

  it("过滤无冒号空格分隔制作人、OST/专辑说明、平台水印、版权声明、段落标签、装饰符号与曲尾杂项", () => {
    const lines = [
      line("风之子 - 洛天依", 0, 500),
      line("电影《风之子》片尾主题曲", 500, 1000),
      line("收录于专辑《星辰大海》", 1000, 1500),
      line("作词 温茛", 1500, 2000),
      line("词/曲 瞿子千", 2000, 2500),
      line("母带工程 全相彦@Okmaster", 2500, 3000),
      line("腾讯音乐人·原力计划", 3000, 3500),
      line("LRC歌词由 某某 制作", 3500, 4000),
      line("歌词贡献者：路人甲", 4000, 4500),
      line("微信公众号：某某音乐", 4500, 5000),
      line("https://music.example.com/song/1", 5000, 5500),
      line("【前奏】", 5500, 6000),
      line("[Verse 1]", 6000, 6500),
      line("第一句真正的歌词", 15000, 19000),
      line("[Chorus]", 20000, 21000),
      line("第二句真正的歌词", 22000, 26000),
      line("--- 间奏 ---", 30000, 35000),
      line("♪ ♪ ♪", 35000, 38000),
      line("第三句真正的歌词", 42000, 46000),
      line("[Outro]", 50000, 52000),
      line("OP：北京某某文化传媒有限公司", 55000, 57000),
      line("SP：腾讯音乐娱乐集团", 57000, 59000),
      line("未经著作权人书面许可，不得以任何方式（包括翻唱、翻录等）使用", 59000, 61000),
      line("© 2026 Example Music All Rights Reserved", 61000, 63000),
      line("风之子 - 洛天依", 63000, 65000),
      line("END", 65000, 67000),
    ];

    expect(runStrip(lines, { title: "风之子", artists: ["洛天依"] })).toEqual([
      "第一句真正的歌词",
      "第二句真正的歌词",
      "第三句真正的歌词",
    ]);
  });

  it("支持括号前置职务（【词】/【母带工程】/[Producer]）、分号多段制作人与竖线/等号分隔，同时保护括号对唱标签", () => {
    const lines = [
      line("【词】温茛", 0, 500),
      line("【曲】瞿子千", 500, 1000),
      line("【编曲】瞿子千", 1000, 1500),
      line("【调教】哈士奇P", 1500, 2000),
      line("【母带工程】全相彦@Okmaster", 2000, 2500),
      line("[Producer] Max Martin", 2500, 3000),
      line("词：温茛；曲：瞿子千；编曲：瞿子千", 3000, 3500),
      line("混音|啊鲤", 3500, 4000),
      line("母带工程=全相彦", 4000, 4500),
      line("（男）我们一起走过", 12000, 16000),
      line("（女）不曾回头", 16000, 20000),
      line("（合）直到世界尽头", 20000, 24000),
    ];
    expect(runStrip(lines, null)).toEqual([
      "（男）我们一起走过",
      "（女）不曾回头",
      "（合）直到世界尽头",
    ]);
  });

  it("严防过度过滤：保护正常歌词、以歌名开唱、对唱/说唱/念白、含冒号诗句、含制作词汇的正文与纯音乐兜底", () => {
    // 独立歌名开唱
    expect(
      runStrip([line("Hello", 5000, 7500), line("It's me", 8000, 10500)], {
        title: "Hello",
        artists: ["Adele"],
      }),
    ).toEqual(["Hello", "It's me"]);

    // 对唱标签、念白、说唱、歌手名冒号前缀与对话冒号句必须全部保留
    const duetAndSpoken = [
      line("词：温茛", 0, 1000),
      line("曲：瞿子千", 1000, 2000),
      line("男：我愿化作一阵风吹过你身旁", 15000, 19000),
      line("女：轻轻拂过你的脸庞", 19000, 23000),
      line("合：相约在梦里不散场", 23000, 27000),
      line("念白：那年夏天，我们还没有学会告别", 27000, 32000),
      line("Rap：走在霓虹闪烁的街头", 32000, 36000),
      line("周杰伦：故事的小黄花", 36000, 40000),
      line("她说：别再回头看", 40000, 44000),
      line("时间：滴滴答答走个不停", 44000, 48000),
      line("男声：你说过永远不会离开我，为什么还要走？", 48000, 54000),
      line("词：写尽一生悲欢离合，却写不出你的名字", 54000, 60000),
      line("曲：终人散后，谁还记得那个夏天", 60000, 66000),
    ];
    expect(runStrip(duetAndSpoken, { title: "晴天", artists: ["周杰伦"] })).toEqual([
      "男：我愿化作一阵风吹过你身旁",
      "女：轻轻拂过你的脸庞",
      "合：相约在梦里不散场",
      "念白：那年夏天，我们还没有学会告别",
      "Rap：走在霓虹闪烁的街头",
      "周杰伦：故事的小黄花",
      "她说：别再回头看",
      "时间：滴滴答答走个不停",
      "男声：你说过永远不会离开我，为什么还要走？",
      "词：写尽一生悲欢离合，却写不出你的名字",
      "曲：终人散后，谁还记得那个夏天",
    ]);

    // 正文中自然出现乐器/制作词、英文短语、破折号、平台名与中段 "End" 全部保留
    const proseLyrics = [
      line("制作人的梦想在黑夜里发光", 5000, 9000),
      line("吉他声轻轻响起在那个雨夜", 9000, 13000),
      line("钢琴弹奏着我们的回忆", 13000, 17000),
      line("词不达意的告白", 17000, 21000),
      line("曲终人散后谁还在等", 21000, 25000),
      line("唱一首属于我们的歌", 25000, 29000),
      line("打开网易云音乐听一首老歌", 29000, 33000),
      line("我在晴天听周杰伦写的歌写进了很长很长的一段回忆里面", 33000, 39000),
      line("爱 - 是永恒的谜题", 39000, 43000),
      line("Music makes me lose control", 43000, 47000),
      line("Written in the stars a million miles away", 47000, 51000),
      line("Written by the hand of fate", 51000, 55000),
      line("Music by the fire", 55000, 59000),
      line("Guitar crying softly in the rain", 59000, 63000),
      line("Bridge over troubled water", 63000, 67000),
      line("End", 67000, 70000),
      line("End of the road, I can't let go", 70000, 75000),
      line("One - two - three - four", 75000, 79000),
    ];
    expect(runStrip(proseLyrics, { title: "晴天", artists: ["周杰伦"] })).toEqual(
      proseLyrics.map((l) => l.words[0].word),
    );

    // 纯音乐兜底：整首歌只有纯音乐提示时不应被清空
    expect(runStrip([line("纯音乐，请欣赏", 1000, 4000)], null)).toEqual(["纯音乐，请欣赏"]);
  });

  it("被过滤元数据行依附的背景人声行会联动清理，正文背景行保持完好", () => {
    const lines = [
      line("母带工程：全相彦@Okmaster", 1000, 2000, false),
      line("(Okmaster Studio)", 1200, 2000, true),
      line("真实的主歌词", 10000, 14000, false),
      line("真实的和声背景行", 11000, 14000, true),
    ];
    expect(runStrip(lines, null)).toEqual(["真实的主歌词", "真实的和声背景行"]);
  });
});
