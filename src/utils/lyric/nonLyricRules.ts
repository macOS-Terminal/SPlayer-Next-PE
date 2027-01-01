/**
 * 非歌词元数据与杂项行识别规则库
 *
 * 采用「规范职务词表 + 词干后缀组合推导 + 版权/平台/结构/影视特征 + 歌词正文防误伤护栏」多层判定，
 * 避免纯静态词典漏网（如「母带工程」「古筝实录」「钢琴/弦乐编写」）同时防止误删正常歌词与对唱角色标签
 */

/**
 * 扩展职务与制作元信息关键词表（已归一化为简体小写无空格，用于补充 lyric-kit 内置词典的覆盖缺口）
 * 严格排除易与对唱/说唱正文冲突的裸标签（如 男、女、合、念白、旁白、独白、Rap、说唱）
 */
const EXTRA_CREDIT_ROLE_WORDS: readonly string[] = [
  // 词曲编与改编（中文）
  "词",
  "曲",
  "编",
  "唱",
  "录",
  "混",
  "制",
  "监",
  "鼓",
  "填词",
  "词作",
  "作词人",
  "作词者",
  "作词统筹",
  "词作者",
  "曲作",
  "作曲人",
  "作曲者",
  "曲作者",
  "编曲人",
  "编曲者",
  "词曲编",
  "词曲唱",
  "词曲编唱",
  "词曲作者",
  "词曲制作",
  "原词",
  "原作",
  "原曲作者",
  "改词",
  "填翻",
  "翻填",
  "译词",
  "词译",
  "日文词",
  "粤语词",
  "台语词",
  "闽南语词",
  "说唱词",
  "歌词",
  "歌词作者",
  "歌词制作",
  "歌词编辑",
  "歌词校对",
  "歌词整理",
  "歌词提供",
  "歌词贡献",
  "歌词贡献者",
  "歌词来源",
  "翻译贡献",
  "翻译贡献者",
  "文本校对",
  "听译",
  "译制",
  "校对",
  "润色",
  "时间轴",
  "打轴",
  "字幕",
  "压制",
  "lrc制作",
  "lrc编辑",
  "动态歌词",
  "滚动歌词",
  "歌词制作人",
  // 虚拟歌手 / Vocaloid / 翻唱 / ACG / 同人
  "调声",
  "调律",
  "翻调",
  "歌姬",
  "声库",
  "音源",
  "声源",
  "vocaloid",
  "synthv",
  "synthesizerv",
  "sv调校",
  "sv调教",
  "utau",
  "utau调校",
  "utau调教",
  "ace调校",
  "ace调教",
  "cevio",
  "voisona",
  "演唱者",
  "歌唱",
  "主唱歌手",
  "领唱",
  "对轨",
  "贴唱",
  "贴唱混音",
  "贴唱后期",
  "分轨混音",
  "分轨导出",
  "人声对轨",
  "人声修音",
  "人声贴唱",
  "人声录混",
  "人声工程",
  "声乐制作",
  "配唱录音",
  "配唱指导",
  "合声演唱",
  "和声录制",
  "和声录混",
  "和声录音",
  "和声指导",
  "童声合唱",
  "合唱团",
  "戏腔指导",
  // 工程 / 混音 / 母带 / 后期 / 空间音频
  "母带工程",
  "母带后制",
  "母带缩混",
  "母带棚",
  "母带室",
  "母带录音棚",
  "母带处理室",
  "母带制作室",
  "母带版权",
  "混音工程",
  "混音制作",
  "混音母带工程",
  "混录",
  "录混",
  "录音工程",
  "录音版权",
  "音频工程",
  "音频后期",
  "音频制作",
  "声音工程",
  "声音制作",
  "声音设计",
  "声效",
  "声效设计",
  "音效",
  "音效制作",
  "后期",
  "后期混音",
  "后期缩混",
  "后期工程",
  "人声后期",
  "视频后期",
  "空间音频",
  "空间音频混音",
  "全景声混音",
  "全景声母带",
  "杜比全景声混音",
  "杜比全景声母带",
  "音编",
  "程序",
  "鼓编程",
  "节奏编程",
  // 乐器扩展
  "箱吉他",
  "原声吉他",
  "古典吉他",
  "主音吉他",
  "节奏吉他",
  "失真吉他",
  "吉他手",
  "吉他独奏",
  "吉他solo",
  "贝司",
  "低音贝斯",
  "贝斯手",
  "架子鼓",
  "爵士鼓",
  "真鼓",
  "鼓组",
  "鼓手",
  "打击乐",
  "打击乐器",
  "弦乐编写",
  "弦乐编曲",
  "弦乐配器",
  "管弦乐",
  "管弦乐编写",
  "管弦乐配器",
  "交响乐团",
  "爱乐乐团",
  "民乐",
  "民乐演奏",
  "古琴",
  "笛",
  "洞箫",
  "长笛",
  "单簧管",
  "萨克斯风",
  "键盘手",
  "钢琴手",
  "钢琴独奏",
  "合成器编程",
  "伴奏",
  "独奏",
  // 视觉 / 视频 / 宣发 / 出品 / 版权 / 商务
  "pv",
  "pv制作",
  "mv",
  "mv导演",
  "导演",
  "视频",
  "视频制作",
  "影像",
  "动画",
  "动画制作",
  "分镜",
  "立绘",
  "画师",
  "绘画",
  "插图",
  "美工",
  "美术",
  "美术指导",
  "平面设计",
  "字体设计",
  "海报",
  "海报设计",
  "封面绘制",
  "封面摄影",
  "视觉",
  "视觉统筹",
  "视觉总监",
  "排版",
  "摄影",
  "摄影师",
  "舞台",
  "舞台总监",
  "音乐制作人",
  "执行总监",
  "艺术总监",
  "执行监制",
  "联合监制",
  "联合制作人",
  "音乐监制",
  "艺人经纪",
  "经纪人",
  "宣发推广",
  "宣传推广",
  "企宣推广",
  "市场推广",
  "全案营销",
  "推广运营",
  "媒体统筹",
  "版权统筹",
  "联合发行",
  "全球发行",
  "数字发行",
  "实体发行",
  "特别出品",
  "联合呈现",
  "呈现",
  "致谢",
  "感谢",
  "支持",
  "特别支持",
  "指导单位",
  "支持单位",
  "出品单位",
  "主办单位",
  "合作单位",
  "协办单位",
  "版权方",
  "版权管理",
  "版权代理",
  "版权声明",
  "词版权",
  "曲版权",
  "词曲版权",
  "授权方",
  "商用授权",
  "商业授权",
  "商务合作",
  "合作联系",
  "联系方式",
  "联系邮箱",
  "投稿邮箱",
  "单曲",
  "曲名",
  "歌曲",
  "艺人",
  "嘉宾",
  // 日文制作元数据
  "作词",
  "作曲",
  "编曲",
  "作编曲",
  "作・编曲",
  "呗",
  "歌",
  "ボーカル",
  "コーラス",
  "ギター",
  "ベース",
  "ドラム",
  "ドラムス",
  "ピアノ",
  "キーボード",
  "シンセ",
  "シンセサイザー",
  "ストリングス",
  "バイオリン",
  "ヴァイオリン",
  "ビオラ",
  "チェロ",
  "ミックス",
  "ミキシング",
  "マスタリング",
  "エンジニア",
  "レコーディング",
  "プロデュース",
  "プロデューサー",
  "イラスト",
  "イラストレーション",
  "絵",
  "動画",
  "映像",
  "演奏",
  "协力",
  "监修",
  "ディレクター",
  // 韩文制作元数据
  "작사",
  "작곡",
  "편곡",
  "노래",
  "가창",
  "보컬",
  "코러스",
  "기타",
  "베이스",
  "드럼",
  "피아노",
  "키보드",
  "신스",
  "스트링",
  "바이올린",
  "첼로",
  "믹싱",
  "믹스",
  "마스터링",
  "녹음",
  "레코딩",
  "프로듀서",
  "프로듀싱",
  "제작",
  "기획",
  "유통",
  "발매",
  "원곡",
  // 英文制作元数据
  "words",
  "music",
  "songwriter",
  "vocals",
  "vocal",
  "vocalist",
  "singer",
  "harmony",
  "harmonies",
  "choir",
  "chorus",
  "leadguitar",
  "rhythmguitar",
  "electricguitar",
  "acousticguitar",
  "classicalguitar",
  "bassguitar",
  "electricbass",
  "drum",
  "percussion",
  "piano",
  "keyboard",
  "keyboards",
  "keys",
  "synth",
  "synthesizer",
  "violin",
  "flute",
  "sax",
  "saxophone",
  "trumpet",
  "trombone",
  "horn",
  "brass",
  "woodwinds",
  "harp",
  "instruments",
  "allinstruments",
  "programming",
  "drumprogramming",
  "sounddesign",
  "recording",
  "recordedby",
  "mixing",
  "mixedat",
  "mixingstudio",
  "mix",
  "mastering",
  "masteredat",
  "masteringstudio",
  "engineer",
  "engineeredby",
  "editing",
  "vocalediting",
  "vocaltuning",
  "tuning",
  "tunedby",
  "illustration",
  "illustrator",
  "artwork",
  "cover",
  "coverart",
  "visual",
  "video",
  "movie",
  "director",
  "directedby",
  "label",
  "distributor",
  "copyright",
  "courtesyof",
  "specialthanks",
  "thanks",
  "credits",
  "album",
  "title",
  "song",
  "track",
  "original",
  "originalsong",
  "coverby",
  "translation",
  "translator",
  "subtitles",
  "lrc",
  "syncedby",
  "timedby",
  "vocalsproducer",
  "backingvocal",
  "backgroundvocals",
  "leadvocals",
  "leadvocal",
];

/** 规范化的扩展制作人/职务词集合 */
export const EXTRA_CREDIT_ROLE_SET: ReadonlySet<string> = new Set(EXTRA_CREDIT_ROLE_WORDS);

/**
 * 构成中文复合职务 Key 的词干（前缀核心词）
 * 用于组合识别未逐条枚举的合法职务（如「母带工程」「古筝实录」「人声录混」「杜比全景声混音」）
 */
const CN_ROLE_STEMS: readonly string[] = [
  "杜比全景声",
  "空间音频",
  "全景声",
  "交响乐",
  "管弦乐",
  "打击乐",
  "架子鼓",
  "小提琴",
  "中提琴",
  "大提琴",
  "合成器",
  "木吉他",
  "电吉他",
  "电贝斯",
  "电贝司",
  "电钢琴",
  "电子鼓",
  "手风琴",
  "尤克里里",
  "马头琴",
  "三味线",
  "时间轴",
  "制作人",
  "词曲",
  "作词",
  "作曲",
  "填词",
  "谱曲",
  "编曲",
  "配器",
  "配唱",
  "演唱",
  "和声",
  "和音",
  "合声",
  "伴唱",
  "合唱",
  "主唱",
  "童声",
  "女声",
  "男声",
  "戏腔",
  "人声",
  "声乐",
  "录音",
  "混音",
  "混缩",
  "缩混",
  "母带",
  "后期",
  "后制",
  "音频",
  "声音",
  "声效",
  "音效",
  "分轨",
  "贴唱",
  "贴混",
  "修音",
  "调音",
  "调教",
  "调校",
  "调声",
  "对轨",
  "扒谱",
  "扒带",
  "抄谱",
  "制谱",
  "制作",
  "监制",
  "监唱",
  "企划",
  "策划",
  "统筹",
  "宣发",
  "宣传",
  "宣推",
  "推广",
  "营销",
  "发行",
  "出品",
  "版权",
  "授权",
  "商务",
  "视觉",
  "封面",
  "海报",
  "插画",
  "曲绘",
  "立绘",
  "绘画",
  "美术",
  "美工",
  "平面",
  "字体",
  "视频",
  "影像",
  "动画",
  "字幕",
  "歌词",
  "翻译",
  "乐器",
  "乐队",
  "乐团",
  "弦乐",
  "管乐",
  "铜管",
  "木管",
  "民乐",
  "节奏",
  "节拍",
  "吉他",
  "贝斯",
  "贝司",
  "钢琴",
  "键盘",
  "提琴",
  "竖琴",
  "古筝",
  "古琴",
  "二胡",
  "琵琶",
  "笛子",
  "竹笛",
  "长笛",
  "唢呐",
  "萨克斯",
  "小号",
  "长号",
  "圆号",
  "口琴",
  "风琴",
  "太鼓",
  "音乐",
  "单曲",
  "专辑",
  "项目",
  "艺人",
  "舞台",
  "灯光",
  "摄影",
  "妆造",
  "造型",
  "服装",
  "词",
  "曲",
  "编",
  "唱",
  "录",
  "混",
  "鼓",
  "笛",
  "箫",
  "琴",
];

/** 构成中文复合职务 Key 的后缀修饰词 */
const CN_ROLE_SUFFIXES: readonly string[] = [
  "录音工作室",
  "混音工作室",
  "母带工作室",
  "录音工程师",
  "混音工程师",
  "母带工程师",
  "制作工作室",
  "制作团队",
  "制作公司",
  "执行总监",
  "总制作人",
  "制作人",
  "工程师",
  "工程室",
  "录音师",
  "录音室",
  "录音棚",
  "混音师",
  "混音室",
  "混音棚",
  "母带师",
  "母带室",
  "母带棚",
  "工作室",
  "贡献者",
  "提供者",
  "演奏者",
  "演唱者",
  "制作室",
  "工程",
  "制作",
  "编写",
  "编排",
  "编曲",
  "配器",
  "配唱",
  "设计",
  "总监",
  "监制",
  "指导",
  "策划",
  "企划",
  "统筹",
  "推广",
  "宣传",
  "宣发",
  "营销",
  "运营",
  "发行",
  "出品",
  "协力",
  "支持",
  "鸣谢",
  "助理",
  "编辑",
  "处理",
  "后期",
  "后制",
  "录制",
  "录音",
  "录混",
  "混录",
  "实录",
  "混音",
  "缩混",
  "母带",
  "演唱",
  "演奏",
  "独奏",
  "伴奏",
  "对轨",
  "修音",
  "调校",
  "调教",
  "调音",
  "调声",
  "编程",
  "采样",
  "管理",
  "代理",
  "版权",
  "授权",
  "提供",
  "贡献",
  "校对",
  "润色",
  "导演",
  "剪辑",
  "压制",
  "绘制",
  "摄影",
  "单位",
  "公司",
  "团队",
  "部门",
  "机构",
  "联系",
  "合作",
  "顾问",
  "师",
  "人",
  "者",
  "手",
  "员",
  "团",
  "队",
  "组",
  "方",
  "室",
  "棚",
];

/** 构成英文复合职务 Key 的词元集合（如 "Lead Guitar", "Vocal Recording Engineer"） */
const EN_ROLE_TOKENS: ReadonlySet<string> = new Set([
  "a&r",
  "acoustic",
  "additional",
  "all",
  "and",
  "arranged",
  "arrangement",
  "arranger",
  "art",
  "artist",
  "artwork",
  "assistant",
  "associate",
  "at",
  "audio",
  "background",
  "backing",
  "band",
  "bass",
  "beat",
  "beatmaker",
  "beats",
  "brass",
  "bvox",
  "by",
  "cello",
  "chief",
  "choir",
  "chorus",
  "classical",
  "co",
  "company",
  "composed",
  "composer",
  "composition",
  "conductor",
  "coordination",
  "coordinator",
  "copyist",
  "copyright",
  "copywriting",
  "courtesy",
  "cover",
  "creative",
  "credit",
  "credits",
  "deputy",
  "design",
  "designer",
  "digital",
  "directed",
  "direction",
  "director",
  "distributed",
  "distribution",
  "distributor",
  "dolby",
  "atmos",
  "drum",
  "drums",
  "edit",
  "editing",
  "editor",
  "electric",
  "engineer",
  "engineered",
  "engineering",
  "executive",
  "flute",
  "foley",
  "from",
  "guitar",
  "guitars",
  "harmonies",
  "harmony",
  "harp",
  "horn",
  "horns",
  "illustration",
  "illustrator",
  "instrument",
  "instrumental",
  "instruments",
  "jointly",
  "keyboard",
  "keyboards",
  "keys",
  "label",
  "lead",
  "licensed",
  "lrc",
  "lyric",
  "lyricist",
  "lyrics",
  "management",
  "manager",
  "marketing",
  "master",
  "mastered",
  "mastering",
  "midi",
  "mix",
  "mixed",
  "mixer",
  "mixing",
  "movie",
  "music",
  "mv",
  "of",
  "op",
  "orchestra",
  "orchestration",
  "orchestrator",
  "organ",
  "original",
  "percussion",
  "performed",
  "performer",
  "pgm",
  "photography",
  "piano",
  "planner",
  "planning",
  "post",
  "pre",
  "presented",
  "presenter",
  "produced",
  "producer",
  "producing",
  "production",
  "program",
  "programmer",
  "programming",
  "project",
  "promotion",
  "published",
  "publisher",
  "pv",
  "record",
  "recorded",
  "recording",
  "release",
  "released",
  "remix",
  "remixed",
  "remixer",
  "repertoire",
  "rhythm",
  "sax",
  "saxophone",
  "second",
  "first",
  "singer",
  "solo",
  "song",
  "songwriter",
  "sound",
  "sp",
  "spatial",
  "special",
  "string",
  "strings",
  "studio",
  "studios",
  "sub",
  "subtitles",
  "supervised",
  "supervisor",
  "synced",
  "synth",
  "synthesizer",
  "team",
  "thanks",
  "timed",
  "title",
  "track",
  "transcriber",
  "transcription",
  "translation",
  "translator",
  "trombone",
  "trumpet",
  "tuned",
  "tuning",
  "turntable",
  "turntables",
  "video",
  "viola",
  "violin",
  "visual",
  "vocal",
  "vocalist",
  "vocaloid",
  "vocals",
  "voice",
  "woodwind",
  "woodwinds",
  "words",
  "writer",
  "written",
]);

/** 必须保护的演唱角色/对白标签与人称代词开头（绝不能被当成制作人 Key 过滤） */
const PROTECTED_SPEAKER_KEYS: ReadonlySet<string> = new Set([
  "男",
  "女",
  "合",
  "男合",
  "女合",
  "男女合",
  "齐",
  "齐唱",
  "众",
  "众人",
  "念白",
  "旁白",
  "独白",
  "对白",
  "口白",
  "道白",
  "说白",
  "rap",
  "说唱",
  "问",
  "答",
  "我",
  "你",
  "他",
  "她",
  "它",
  "我们",
  "你们",
  "他们",
  "她们",
  "谁",
  "a",
  "b",
  "c",
  "d",
  "all",
  "both",
  "boy",
  "girl",
  "man",
  "woman",
  "he",
  "she",
  "i",
  "you",
  "we",
  "they",
]);

/** 以典型动词或人称句式开头的冒号前文（如「我说：」「她说：」「你想：」），绝不是制作人标签 */
const DIALOGUE_KEY_RE =
  /^(?:[我你他她它谁这那]|我们|你们|他们|她们|大家|有人|无人|众人).*[说问答笑哭想看听道唱喊叫呢吗吧]?$|(?:说|问|答|道|喊|笑|叹|唱道|写道|问道)$/;

/** 句末或句中强停顿标点，出现时说明更像完整歌词长句而非人名/工作室 */
const LYRIC_SENTENCE_PUNCT_RE = /[。！？!?;；…]/;

/** 拆解复合职务 Key 的分隔符（支持 /、&、+、·、与、和、及 等） */
const COMPOUND_KEY_SPLIT_RE =
  /\s*(?:[/／&＆、+＋·・,，]|(?<=[\p{Script=Han}])(?:与|和|及)(?=[\p{Script=Han}]))\s*/u;

/** 判断中文单片段是否由「词干 + (1~2个后缀)」或双词干组成（如「母带工程」「古筝实录」「词曲编」） */
const isCompositeChineseRoleSegment = (seg: string): boolean => {
  if (!seg || seg.length > 16) return false;
  if (EXTRA_CREDIT_ROLE_SET.has(seg)) return true;

  for (const stem of CN_ROLE_STEMS) {
    if (!seg.startsWith(stem)) continue;
    const rest = seg.slice(stem.length);
    if (!rest) return stem.length >= 2;
    // 单字词干不能后接单字词干之外的任意字符，必须跟完整后缀（长度 >= 2）或合法职务单字后缀（如 词人/曲师/鼓手）
    if (stem.length === 1 && rest.length === 1) {
      if (["师", "人", "者", "手", "员", "团", "队", "室", "棚"].includes(rest)) return true;
      continue;
    }
    for (const suf of CN_ROLE_SUFFIXES) {
      if (rest === suf) return true;
      if (rest.startsWith(suf)) {
        const tail = rest.slice(suf.length);
        if (tail && CN_ROLE_SUFFIXES.includes(tail)) return true;
      }
    }
    // 允许双多字词干连写（如「混音母带」「钢琴弦乐」「吉他贝斯」）
    if (stem.length >= 2 && CN_ROLE_STEMS.some((s2) => s2.length >= 2 && rest === s2)) {
      return true;
    }
  }
  return false;
};

/** 判断英文/数字片段是否完全由合法职务词元构成（允许中英混写如「母带Mastering」） */
const isCompositeEnglishRoleSegment = (seg: string): boolean => {
  const words = seg.toLowerCase().replace(/[-_]/g, " ").split(/\s+/).filter(Boolean);
  if (words.length === 0 || words.length > 5) return false;
  // 排除纯介词/连词（如 "by", "at", "and", "all"）单独充当 Key
  const NON_STANDALONE = new Set([
    "and",
    "at",
    "by",
    "from",
    "of",
    "all",
    "co",
    "pre",
    "post",
    "sub",
    "re",
    "in",
    "on",
  ]);
  if (words.length === 1 && NON_STANDALONE.has(words[0])) return false;
  return words.every((w) => EN_ROLE_TOKENS.has(w) || EXTRA_CREDIT_ROLE_SET.has(w));
};

/**
 * 判定冒号左侧文本是否为制作/词曲/乐器/宣发等元数据职务 Key
 * 支持单语、双语混写（如「母带工程 Mastering」）与斜杠复合（如「钢琴/弦乐编写」「吉他/贝斯录音」）
 * @param rawKey - 冒号前的原始文本（已做繁简折叠与 NFKC）
 * @returns 是否判定为元数据职务 Key
 */
export const isCompositeCreditKey = (rawKey: string): boolean => {
  const cleaned = rawKey.replace(/^[([（【《「『]+|[)\]）】》」』]+$/g, "").trim();
  if (!cleaned || cleaned.length > 32) return false;
  if (LYRIC_SENTENCE_PUNCT_RE.test(cleaned)) return false;

  const compactLower = cleaned.toLowerCase().replace(/\s+/g, "");
  if (PROTECTED_SPEAKER_KEYS.has(compactLower)) return false;
  if (DIALOGUE_KEY_RE.test(compactLower)) return false;
  if (EXTRA_CREDIT_ROLE_SET.has(compactLower)) return true;

  // 拆分为复合子项，要求所有子项均为合法职务片段，严防「我和吉他：...」被误判
  const parts = cleaned
    .split(COMPOUND_KEY_SPLIT_RE)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0 || parts.length > 5) return false;

  return parts.every((part) => {
    const lower = part.toLowerCase();
    const compact = lower.replace(/\s+/g, "");
    if (PROTECTED_SPEAKER_KEYS.has(compact) || DIALOGUE_KEY_RE.test(compact)) return false;
    if (EXTRA_CREDIT_ROLE_SET.has(compact)) return true;

    // 拆分中英混写段（如「混音师 Mixing Engineer」「吉他Guitar」）分别校验
    const cjkMatches = part.match(
      /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu,
    );
    const latinMatches = lower.match(/[a-z0-9&]+(?:\s+[a-z0-9&]+)*/g);
    const hasCjk = Boolean(cjkMatches && cjkMatches.length > 0);
    const hasLatin = Boolean(latinMatches && latinMatches.length > 0);

    if (hasCjk && hasLatin) {
      const cjkOk = cjkMatches!.every((seg) => isCompositeChineseRoleSegment(seg));
      const latinOk = latinMatches!.every((seg) => isCompositeEnglishRoleSegment(seg));
      return cjkOk && latinOk;
    }
    if (hasCjk) {
      return isCompositeChineseRoleSegment(compact);
    }
    if (hasLatin) {
      return isCompositeEnglishRoleSegment(lower);
    }
    return false;
  });
};

/**
 * 判断冒号右侧值是否像合理的人员/工作室/公司名，而非被冒号隔开的长段抒情歌词
 * @param value - 冒号右侧文本
 * @param strict - 是否处于非头尾区块的严格校验模式
 * @returns 是否像元数据值
 */
export const isCreditValuePlausible = (value: string, strict: boolean): boolean => {
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (LYRIC_SENTENCE_PUNCT_RE.test(trimmed)) return false;
  // 明显是工作室/机构/制作人署名特征时直接放行
  if (CREDIT_VALUE_ENTITY_RE.test(trimmed)) return true;
  const maxLen = strict ? 36 : 72;
  if (trimmed.length > maxLen) return false;
  // 排除带逗号且含长中文分句的抒情诗句（兼容 NFKC 将全角逗号折为半角；允许逗号分隔多位人名如 "张三, 李四" 或 "Taylor Swift, Jack Antonoff"）
  if (/[,，]/.test(trimmed)) {
    const segments = trimmed.split(/[,，]/).map((s) => s.trim());
    if (segments.some((s) => (s.match(/[\p{Script=Han}]/gu)?.length ?? 0) >= 6)) return false;
  }
  return true;
};

/** 工作室、厂牌、公司、邮箱、@署名、Vocaloid P主 等强制作署名特征 */
export const CREDIT_VALUE_ENTITY_RE =
  /@[\w.-]+|工作室|录音棚|录音室|混音室|混音棚|母带室|唱片|文化|传媒|娱乐|音乐(?:集团|公司|有限|计划|人)?|有限公司|集团|乐团|乐队|乐社|Studio|Studios|Records|Music|Entertainment|Media|Productions?|Publishing|Group|Inc\.?|Ltd\.?|Co\.|(?<=[\p{Script=Han}a-z0-9])P$/iu;

/** 判断 Key 是否包含至少一个音乐/制作/视觉领域核心语素（用于邻接信用块温和延展） */
export const hasDomainMorpheme = (key: string): boolean => {
  const compact = key.toLowerCase().replace(/\s+/g, "");
  if (PROTECTED_SPEAKER_KEYS.has(compact) || DIALOGUE_KEY_RE.test(compact)) return false;
  return (
    CN_ROLE_STEMS.some((s) => s.length >= 2 && compact.includes(s)) ||
    CN_ROLE_SUFFIXES.some((s) => s.length >= 2 && compact.includes(s)) ||
    compact.split(/[^a-z]+/).some((w) => w.length >= 3 && EN_ROLE_TOKENS.has(w))
  );
};

/** 英文无冒号高置信制作署名句式（全文安全生效，排除易与英文诗句撞车的 words/music/written by） */
const EN_STRICT_BY_CREDIT_RE =
  /^(?:words\s+and\s+music|lyrics\s*(?:&|and)\s*(?:music|composition)|lyrics|composed|arranged|produced|co-produced|executive\s+produced|mixed|mastered|recorded|engineered|performed|backing\s+vocals?|background\s+vocals?|published|distributed|released|presented|licensed|synced|timed|translated|subtitled|tuned|remixed|courtesy)\s+(?:by|at|of)\s+\S+/i;

/** 英文无冒号宽泛署名句式（仅在头尾区域生效，覆盖 Written by / Music by / Words by / Directed by 等） */
const EN_EDGE_BY_CREDIT_RE = /^(?:written|words|music|vocals?|directed|covered)\s+(?:by|at)\s+\S+/i;

/**
 * 全文安全生效的高置信非歌词样板正则（版权声明、平台水印、AI 字幕提示、网址邮箱、社交联系方式等）
 */
const GLOBAL_BOILERPLATE_REGEXES: readonly RegExp[] = [
  // 版权与法律声明
  /(?:版权所有|翻版必究|侵权必究|版权归原作者所有|如有侵权请联系删除)/,
  /未经(?:著作权人|版权方|官方|书面|允许|同意|许可|授权).*(?:不得|禁止|严禁)/,
  /(?:不得|禁止|严禁)以任何(?:形式|方式).*(?:使用|翻唱|翻录|转载|商用)/,
  /本(?:歌曲|作品).*(?:商用授权|商业授权|版权归|来自.*音乐|独家发行)/,
  /(?:词曲|录音|录像|母带)版权.*(?:归|所有|代理|运营)/,
  /(?:^|\s)[©℗]\s*\d{4}\b/,
  /\ball\s+rights?\s+reserved\b/i,
  /\bunauthorized\s+(?:copying|reproduction|duplication|public\s+performance)\b/i,
  // 平台水印、LRC 制作声明与 AI 字幕提示
  /^本(?:字幕|歌词|歌曲歌词)由.*(?:生成|制作|提供|翻译|合成)/,
  /^(?:此)?(?:lrc|动态|滚动|逐字|同步)?歌词(?:由|制作|提供|编辑|来源|贡献|上传|校对|整理)(?:[:：]|\s+\S+|为)/i,
  /^(?:翻译|音译|罗马音)(?:由|制作|提供|贡献)(?:[:：]|\s+\S+)/,
  /(?:qq|酷狗|酷我|网易云|咪咕|虾米|汽水|千千|天天动听|百度|苹果|腾讯)音乐(?:官方|正版|独家|出品|发行|制作|人|动态歌词|歌词|客户端|就是歌多|提供|版权|会员|[，,\s]*(?:发现好音乐|听见好时光))/i,
  /(?:腾讯音乐人|网易云音乐人|网易音乐人|腾讯音乐娱乐|tme\s*制作家|青云\s*lab|飓风计划|彗星计划|星云计划|制作家工作室)/i,
  /^(?:欢迎使用|更多精彩|更多好听|高清无损|音乐下载|下载.*?(?:app|客户端)).{0,32}$/i,
  // 网址、邮箱与显式社交联系方式
  /(?:https?:\/\/|www\.[a-z0-9-]+\.[a-z]{2,})/i,
  /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i,
  /^(?:qq|qq群|微信号?|微信公众号|公众号|微博|b站|哔哩哔哩|抖音|小红书|商务合作|合作联系|联系邮箱|投稿邮箱)\s*[:：]\s*\S+/i,
  // 明显无词纯音乐提示（全文级，但当全曲只剩此类行时由外层兜底保护）
  /^(?:此歌曲为没有填词的(?:纯音乐|dj舞曲)[，,]?\s*请(?:您)?欣赏|纯音乐[，,\s]*(?:请|敬请)?欣赏|纯音乐[，,\s]*无歌词|暂无歌词|暂无字幕|无歌词|没有歌词|dj音乐[，,\s]*请(?:您)?欣赏)[。.~～!！]*$/i,
];

/** 括号或符号包裹的纯段落结构标签（如 [Verse 1]、[Chorus]、【间奏】、--- 间奏 ---、~ Music ~） */
const SECTION_TAG_CORE =
  "(?:intro|outro|verse(?:\\s*\\d+)?|pre[-\\s]?chorus(?:\\s*\\d+)?|chorus(?:\\s*\\d+)?|post[-\\s]?chorus(?:\\s*\\d+)?|bridge(?:\\s*\\d+)?|hook(?:\\s*\\d+)?|refrain|interlude|instrumental|inst\\.?|solo|guitar\\s+solo|piano\\s+solo|drum\\s+solo|sax\\s+solo|bass\\s+solo|drop|breakdown|coda|ending|end|music|break|前奏|间奏|尾奏|主歌(?:\\s*[一二三四\\d]+)?|副歌(?:\\s*[一二三四\\d]+)?|桥段|过门|独奏|纯音乐|伴奏|演奏|音乐|完|终|全曲终)";

const BRACKETED_SECTION_RE = new RegExp(
  `^[\\[\\(【（《「『<]\\s*${SECTION_TAG_CORE}\\s*[\\]\\)】）》」』>]$`,
  "i",
);

const DECORATED_SECTION_RE = new RegExp(
  `^[-–—~～=*·•♪♫♬\\s]{2,}${SECTION_TAG_CORE}[-–—~～=*·•♪♫♬\\s]{2,}$`,
  "i",
);

/** 纯符号/音符装饰行（不含任何字母、数字、中日韩文字，如 "---"、"==="、"♪ ♪ ♪"） */
const PURE_SYMBOL_NOISE_RE =
  /^[\s\-–—―_=*~～·•.,:;!?！？/\\|｜()（）[\]【】<>《》「」『』♪♫♬♩♭♯♥♡★☆✦✧]+$/;

/** 影视/动漫/游戏 OST 或专辑收录说明（仅限开头与结尾区域） */
const OST_OR_ALBUM_HEADER_RE =
  /^(?:(?:电影|电视剧|网剧|动画|动漫|番剧|国漫|纪录片|综艺|游戏|手游|端游|音乐剧|话剧|广播剧|微电影|短剧)\s*)?[《「『][^》」』]{1,36}[》」』]\s*(?:(?:片头|片尾|情感|宣传|推广|燃情|定制|概念|印象|人物|角色)?(?:主题曲|推广曲|宣传曲|片头曲|片尾曲|插曲|概念曲|印象曲|角色曲|人物曲|定制曲|剧情歌|同人曲|影视原声带|原声带|原声大碟|ost|op|ed|in|bgm|先行曲|主打曲|主打歌))(?:\s*[/／·•\-–—].{0,24})?$|^(?:收录于|出自|选自)?\s*(?:专辑|ep|单曲|合辑|原声带)\s*[:：]?\s*[《「『][^》」』]{1,36}[》」』]$/i;

/** 仅限结尾最后数行生效的独立结束语（绝不在歌曲中间误删正常歌词如 "End"） */
const OUTRO_END_MARKER_RE =
  /^(?:[-–—~～\s]*(?:the\s+)?end[-–—~～\s]*|fin\.?|完|终|本曲完|全曲终|谢谢欣赏|感谢欣赏|感谢聆听|谢谢聆听|感谢收听|感谢观看|敬请期待|thank\s+you\s+for\s+listening)[!！。.~～]*$/i;

/** 无冒号空格分隔的中文制作人行前缀（仅限头尾区域，要求多字明确职务，严禁单字以防误伤「曲 终人散」） */
const SPACE_CREDIT_PREFIXES: readonly string[] = [
  "作词",
  "作曲",
  "词曲",
  "填词",
  "谱曲",
  "编曲",
  "配器",
  "配唱",
  "制作人",
  "音乐制作",
  "执行制作人",
  "配唱制作人",
  "监制",
  "总监制",
  "策划",
  "总策划",
  "企划",
  "统筹",
  "出品",
  "出品人",
  "出品方",
  "发行",
  "发行方",
  "推广",
  "宣传",
  "营销",
  "混音",
  "混音师",
  "缩混",
  "混缩",
  "母带",
  "母带工程",
  "母带工程师",
  "母带处理",
  "母带制作",
  "录音",
  "录音师",
  "录音室",
  "录音棚",
  "后期",
  "后期制作",
  "人声编辑",
  "人声录音",
  "音频编辑",
  "修音",
  "调音",
  "调教",
  "调校",
  "调声",
  "和声",
  "和声编写",
  "和音",
  "伴唱",
  "弦乐",
  "弦乐编写",
  "吉他",
  "木吉他",
  "电吉他",
  "贝斯",
  "贝司",
  "钢琴",
  "键盘",
  "合成器",
  "架子鼓",
  "鼓手",
  "打击乐",
  "古筝",
  "二胡",
  "琵琶",
  "笛子",
  "箫",
  "唢呐",
  "萨克斯",
  "小提琴",
  "大提琴",
  "曲绘",
  "画师",
  "插画",
  "封面",
  "封面设计",
  "视觉设计",
  "海报设计",
  "美工",
  "原唱",
  "翻唱",
  "演唱",
  "歌姬",
  "声库",
  "音源",
  "鸣谢",
  "特别鸣谢",
  "文案",
  "版权",
  "op",
  "sp",
  "pv",
  "mv",
  "vocal",
  "lyrics",
  "music",
  "composer",
  "arranger",
  "producer",
  "mixing",
  "mastering",
  "guitar",
  "bass",
  "drums",
  "piano",
  "strings",
  "illustration",
];

const SPACE_CREDIT_PREFIX_SET: ReadonlySet<string> = new Set(SPACE_CREDIT_PREFIXES);

/**
 * 检测英文无冒号署名行（如 "Written by Taylor Swift", "Mixed by ... at ..."）
 * @param foldedText - 已繁简折叠并去首尾空白的行文本
 * @param inEdgeZone - 是否处于开头或结尾区域（非头尾区域仅放行高置信制作动词以防误伤英文歌词）
 * @returns 是否为英文署名行
 */
export const isEnglishByCreditLine = (foldedText: string, inEdgeZone = false): boolean => {
  if (!foldedText || foldedText.length > 96) return false;
  if (LYRIC_SENTENCE_PUNCT_RE.test(foldedText)) return false;
  if (EN_STRICT_BY_CREDIT_RE.test(foldedText)) return true;
  if (!inEdgeZone) return false;
  if (!EN_EDGE_BY_CREDIT_RE.test(foldedText)) return false;
  // 头尾区域内排除常见抒情宾语短语（如 "Written by the hand of fate" / "Music by the sea"）
  return !/\b(?:by|at)\s+(?:my|your|our|his|her|their|this|that)\b/i.test(foldedText);
};

/**
 * 检测全文安全生效的样板行（版权、平台水印、网址邮箱、纯音乐提示）
 * @param foldedText - 已繁简折叠并去首尾空白的行文本
 * @returns 是否命中样板规则
 */
export const isGlobalBoilerplateLine = (foldedText: string): boolean => {
  if (!foldedText) return false;
  return GLOBAL_BOILERPLATE_REGEXES.some((re) => re.test(foldedText));
};

/**
 * 检测括号/符号包裹的段落结构标签或纯符号装饰行
 * @param foldedText - 已繁简折叠并去首尾空白的行文本
 * @returns 是否为段落结构或装饰符号行
 */
export const isSectionOrNoiseLine = (foldedText: string): boolean => {
  if (!foldedText) return false;
  return (
    BRACKETED_SECTION_RE.test(foldedText) ||
    DECORATED_SECTION_RE.test(foldedText) ||
    PURE_SYMBOL_NOISE_RE.test(foldedText)
  );
};

/**
 * 检测影视/动漫/游戏 OST 或专辑收录标题行（仅在头尾区域调用）
 * @param foldedText - 已繁简折叠并去首尾空白的行文本
 * @returns 是否为 OST/专辑说明行
 */
export const isOstOrAlbumHeaderLine = (foldedText: string): boolean => {
  if (!foldedText || foldedText.length > 64) return false;
  return OST_OR_ALBUM_HEADER_RE.test(foldedText);
};

/**
 * 检测结尾独立结束语（仅在曲尾最后几行调用）
 * @param foldedText - 已繁简折叠并去首尾空白的行文本
 * @returns 是否为结尾结束语
 */
export const isOutroEndMarkerLine = (foldedText: string): boolean => {
  if (!foldedText || foldedText.length > 36) return false;
  return OUTRO_END_MARKER_RE.test(foldedText);
};

/**
 * 检测空格/破折号分隔的无冒号制作人行（如「作词 方文山」「母带工程 全相彦@Okmaster」），仅在头尾区域调用
 * @param foldedText - 已繁简折叠并去首尾空白的行文本
 * @returns 是否为无冒号制作人行
 */
export const isSpaceSeparatedCreditLine = (foldedText: string): boolean => {
  if (!foldedText || foldedText.length > 64) return false;
  if (LYRIC_SENTENCE_PUNCT_RE.test(foldedText)) return false;
  const match = foldedText.match(
    /^([^\s:：\-–—|｜=]+(?:\s*[/／&、]\s*[^\s:：\-–—|｜=]+)*)(?:\s+|\s*[-–—|｜=]\s*)(.+)$/,
  );
  if (!match?.[1] || !match[2]) return false;
  const rawPrefix = match[1].trim();
  const value = match[2].trim();
  if (!value || value.length > 44) return false;
  // 排除逗号句读较长的歌词句（允许人名列表）
  if (/[,，]/.test(value) && value.split(/[,，]/).some((seg) => seg.trim().length > 10)) {
    return false;
  }
  const subKeys = rawPrefix
    .split(/\s*[/／&、]\s*/)
    .map((k) => k.toLowerCase().trim())
    .filter(Boolean);
  if (subKeys.length === 0) return false;
  const SINGLE_CHAR_COMPOUND_ROLES = new Set([
    "词",
    "曲",
    "编",
    "唱",
    "录",
    "混",
    "制",
    "监",
    "鼓",
  ]);
  // 必须每个前缀都属于明确多字制作人词（或斜杠复合的单字词曲编，防止误杀 "曲 终人散" 或 "Guitar crying softly"）
  const allMatch = subKeys.every((k) => {
    if (SPACE_CREDIT_PREFIX_SET.has(k)) return true;
    if (subKeys.length >= 2 && SINGLE_CHAR_COMPOUND_ROLES.has(k)) return true;
    if (/^[\p{Script=Han}]{2,10}$/u.test(k) && isCompositeChineseRoleSegment(k)) return true;
    return false;
  });
  if (!allMatch) return false;
  // 若前缀是英文乐器/泛化词（如 Guitar/Piano/Strings/Music/Vocal），要求右侧看起来像短人名/专有名词（≤ 3 个词，无常见英文动词/代词）
  if (subKeys.every((k) => /^[a-z]+$/.test(k))) {
    const valWords = value.split(/\s+/);
    if (valWords.length > 4) return false;
    if (
      /\b(?:is|are|was|were|am|be|been|do|does|did|have|has|had|can|could|will|would|should|my|your|our|their|the|this|that|in|on|to|for|with|me|you|it|he|she|we|they)\b/i.test(
        value,
      )
    ) {
      return false;
    }
  }
  return true;
};

/**
 * 解析 `Key : Value` 或括号前缀 `【Key】Value` 结构（如「【编曲】瞿子千」「[Mix] John」），无法构成合法键值对时返回 null
 * @param foldedText - 已繁简折叠并去首尾空白的行文本
 * @returns 键值对象或 null
 */
export const parseKeyValueCredit = (foldedText: string): { key: string; value: string } | null => {
  // 先识别前置括号职务格式：【词】温茛、[Producer] Max、(Mix) John
  const bracketed = foldedText.match(
    /^[[(【（《「『]\s*([^\])】）》」』:：]{1,24})\s*[\])】）》」』]\s*[:：]?\s*(\S.*)$/,
  );
  if (bracketed?.[1] && bracketed[2]) {
    return { key: bracketed[1].trim(), value: bracketed[2].trim() };
  }
  const unwrapped = foldedText.replace(/^[([（【《「『]+|[)\]）】》」』]+$/g, "").trim();
  const match = unwrapped.match(/^([^:：]{1,36})\s*[:：]\s*(.*)$/);
  if (!match?.[1]) return null;
  const key = match[1].trim();
  const value = (match[2] ?? "").trim();
  if (!key) return null;
  return { key, value };
};

/**
 * 检测由分号串联的多段同行的制作人信息（如「词：温茛；曲：瞿子千；编曲：瞿子千」）
 * @param foldedText - 已繁简折叠并去首尾空白的行文本
 * @returns 所有分号分段均为合法职务键值对时返回 true
 */
export const isMultiCreditSemicolonLine = (foldedText: string): boolean => {
  if (!/[;；]/.test(foldedText) || !/[:：]/.test(foldedText)) return false;
  const parts = foldedText
    .split(/[;；]/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length < 2 || parts.length > 8) return false;
  return parts.every((part) => {
    const kv = parseKeyValueCredit(part);
    return Boolean(kv && isCompositeCreditKey(kv.key) && isCreditValuePlausible(kv.value, true));
  });
};

/**
 * 检测是否属于受保护的说话人/对唱/人称句式前缀
 * @param key - 冒号左侧键名
 * @returns 若为应保护的说话人或对话前缀则返回 true
 */
export const isProtectedSpeakerKey = (key: string): boolean => {
  const compact = key.toLowerCase().replace(/\s+/g, "");
  return PROTECTED_SPEAKER_KEYS.has(compact) || DIALOGUE_KEY_RE.test(compact);
};
