import { describe, expect, it, vi } from "vitest";
import { WebMaskAnimator } from "../../../../vendor/applemusic-like-lyrics/src/lyric-player/dom/animation/mask/animator-web";
import { Spring } from "../../../../vendor/applemusic-like-lyrics/src/utils/spring";
import { Duration } from "../../../../vendor/applemusic-like-lyrics/src/utils/time";

describe("AMLL 性能优化回归", () => {
  it("Spring 收敛后会保持 settled 并跳过无谓计算", () => {
    const spring = new Spring(0);
    expect(spring.arrived()).toBe(true);

    spring.setTargetPosition(120);
    expect(spring.arrived()).toBe(false);

    const step = Duration.fromMillis(16);
    for (let i = 0; i < 600; i++) {
      spring.update(step);
      if (spring.arrived()) break;
    }
    expect(spring.arrived()).toBe(true);
    expect(spring.getCurrentPosition()).toBe(120);

    // 收敛后继续调用 update 不应改变位置或退回未收敛状态
    spring.update(step);
    expect(spring.arrived()).toBe(true);
    expect(spring.getCurrentPosition()).toBe(120);
  });

  it("Spring 在 delay 到期且参数应用后能够正常收敛", () => {
    const spring = new Spring(0);
    spring.updateParams({ stiffness: 120 }, Duration.fromMillis(32));
    spring.setTargetPosition(80, Duration.fromMillis(32));
    expect(spring.arrived()).toBe(false);

    const step = Duration.fromMillis(16);
    for (let i = 0; i < 600; i++) {
      spring.update(step);
      if (spring.arrived()) break;
    }
    expect(spring.arrived()).toBe(true);
    expect(spring.getCurrentPosition()).toBe(80);
  });

  it("WebMaskAnimator 会合并连续静止平台期的重复关键帧", () => {
    const animator = new WebMaskAnimator([], {
      lineStartTime: 0,
      lineEndTime: 3000,
      wordFadeWidth: 0.5,
      supportMaskImage: true,
    });

    const frames: Keyframe[] = [];
    const pushUniqueFrame = (
      animator as unknown as {
        pushUniqueFrame(target: Keyframe[], offset: number, maskPosition: string): void;
      }
    ).pushUniqueFrame.bind(animator);

    pushUniqueFrame(frames, 0, "-100px 0");
    pushUniqueFrame(frames, 0.2, "-100px 0");
    pushUniqueFrame(frames, 0.4, "-100px 0");
    pushUniqueFrame(frames, 0.6, "-100px 0");
    pushUniqueFrame(frames, 1.0, "0px 0");

    expect(frames).toEqual([
      { offset: 0, maskPosition: "-100px 0" },
      { offset: 0.6, maskPosition: "-100px 0" },
      { offset: 1.0, maskPosition: "0px 0" },
    ]);
  });

  it("DomLyricPlayer 在禁用弹簧与视口恢复后仍会及时挂载可见歌词行", async () => {
    const { LyricPlayer: DomLyricPlayer } = await import("@applemusic-like-lyrics/core");
    const player = new DomLyricPlayer();
    const el = player.getElement();
    document.body.appendChild(el);
    // 模拟 ResizeObserver 初次上报有效尺寸（600px 高）
    player.size[0] = 480;
    player.size[1] = 600;
    player.setEnableSpring(false);
    player.setLyricLines(
      [
        {
          words: [{ startTime: 0, endTime: 2000, word: "第一行测试歌词", romanWord: "" }],
          startTime: 0,
          endTime: 2000,
          translatedLyric: "",
          romanLyric: "",
          isBG: false,
          isDuet: false,
        },
        {
          words: [{ startTime: 2000, endTime: 4000, word: "第二行测试歌词", romanWord: "" }],
          startTime: 2000,
          endTime: 4000,
          translatedLyric: "",
          romanLyric: "",
          isBG: false,
          isDuet: false,
        },
      ],
      0,
    );
    player.calcLayout("resize" as never);
    // 确保即便禁用弹簧或从刚恢复尺寸时，待挂载的歌词组也会保留未完成动作并被 commit 挂载到 DOM
    expect(player.isIdle()).toBe(false);
    player.update(16);
    expect(el.querySelectorAll('[class*="lyricLineWrapper"]').length).toBeGreaterThanOrEqual(2);
    player.dispose();
    el.remove();
  });

  it("WebMaskAnimator 会裁剪每个词到其真实擦除窗口的 delay 与 duration", () => {
    const animateCalls: Array<{
      keyframes: Keyframe[];
      options: KeyframeAnimationOptions;
    }> = [];
    const wordEls = [
      document.createElement("span"),
      document.createElement("span"),
      document.createElement("span"),
    ];
    for (const el of wordEls) {
      el.animate = ((
        keyframes: Keyframe[] | PropertyIndexedKeyframes | null,
        options?: number | KeyframeAnimationOptions,
      ) => {
        animateCalls.push({
          keyframes: (keyframes as Keyframe[]) ?? [],
          options: (typeof options === "number" ? { duration: options } : options) ?? {},
        });
        return {
          pause: vi.fn(),
          play: vi.fn(),
          cancel: vi.fn(),
          currentTime: 0,
          playbackRate: 1,
          playState: "paused",
          effect: { getComputedTiming: () => ({ delay: 0, duration: 1000 }) },
        } as unknown as Animation;
      }) as typeof el.animate;
    }

    const animator = new WebMaskAnimator(
      [
        {
          mainElement: wordEls[0],
          word: "第",
          startTime: 0,
          endTime: 500,
          width: 40,
          height: 40,
          padding: 8,
        },
        {
          mainElement: wordEls[1],
          word: "二",
          startTime: 1000,
          endTime: 2000,
          width: 40,
          height: 40,
          padding: 8,
        },
        {
          mainElement: wordEls[2],
          word: "字",
          startTime: 3500,
          endTime: 4000,
          width: 40,
          height: 40,
          padding: 8,
        },
      ],
      {
        lineStartTime: 0,
        lineEndTime: 4000,
        wordFadeWidth: 0.5,
        supportMaskImage: true,
      },
    );
    animator.apply();

    expect(animateCalls).toHaveLength(3);
    // 第一个词仅在起始窗口内运行，后续词带真实 delay 延迟激活，绝不再整行 4000ms 空跑全部词
    expect(Number(animateCalls[0].options.delay)).toBeGreaterThanOrEqual(0);
    expect(Number(animateCalls[0].options.duration)).toBeLessThan(2500);
    expect(Number(animateCalls[2].options.delay)).toBeGreaterThan(1000);
    expect(Number(animateCalls[2].options.duration)).toBeLessThan(4000);
    expect(animateCalls[1].keyframes[0].offset).toBe(0);
    expect(animateCalls[1].keyframes[animateCalls[1].keyframes.length - 1].offset).toBe(1);
    animator.dispose();
  });

  it("背景人声末尾长强调字保留词级 float-word 基准且单动画首尾回到零基线", async () => {
    const { LyricPlayer: DomLyricPlayer } = await import("@applemusic-like-lyrics/core");
    const recordedById: Array<{ id: string; frames: Keyframe[]; composite?: string }> = [];
    const origAnimate = Element.prototype.animate;
    Element.prototype.animate = function (
      this: Element,
      keyframes: Keyframe[] | PropertyIndexedKeyframes | null,
      options?: number | KeyframeAnimationOptions,
    ) {
      const opts = (typeof options === "number" ? { duration: options } : options) ?? {};
      recordedById.push({
        id: String(opts.id ?? ""),
        frames: (keyframes as Keyframe[]) ?? [],
        composite: opts.composite,
      });
      return {
        id: String(opts.id ?? ""),
        pause: vi.fn(),
        play: vi.fn(),
        cancel: vi.fn(),
        onfinish: null,
        currentTime: 0,
        playbackRate: 1,
        playState: "paused",
        effect: {
          getComputedTiming: () => ({
            delay: Number(opts.delay ?? 0),
            duration: Number(opts.duration ?? 0),
          }),
        },
      } as unknown as Animation;
    } as typeof Element.prototype.animate;

    const player = new DomLyricPlayer();
    const el = player.getElement();
    document.body.appendChild(el);
    try {
      player.size[0] = 480;
      player.size[1] = 600;
      player.setEnableSpring(false);
      player.setLyricLines(
        [
          {
            startTime: 0,
            endTime: 2200,
            words: [{ word: "耀", startTime: 0, endTime: 500, romanWord: "" }],
            translatedLyric: "",
            romanLyric: "",
            isBG: false,
            isDuet: false,
          },
          {
            startTime: 1000,
            endTime: 3200,
            words: [
              { word: "變", startTime: 1000, endTime: 1250, romanWord: "" },
              { word: "得", startTime: 1250, endTime: 1500, romanWord: "" },
              { word: "耀", startTime: 1500, endTime: 1800, romanWord: "" },
              { word: "眼", startTime: 1800, endTime: 3200, romanWord: "" },
            ],
            translatedLyric: "",
            romanLyric: "",
            isBG: true,
            isDuet: false,
          },
        ],
        0,
      );
      player.calcLayout("resize" as never);
      player.update(16);

      // 背景行 4 个字都挂载 float-word(-0.1em)，末尾长强调字仅创建单个 replace 合成动画且首尾均回到零位移基线
      const bgFloatAnims = recordedById.filter(
        (r) => r.id === "float-word" && r.frames.some((f) => f.transform === "translateY(-0.1em)"),
      );
      expect(bgFloatAnims).toHaveLength(4);
      const emphAnims = recordedById.filter((r) => r.id.startsWith("emphasize-word-"));
      expect(emphAnims.length).toBeGreaterThanOrEqual(1);
      for (const anim of emphAnims) {
        expect(anim.composite).toBe("replace");
        expect(anim.frames[0].offset).toBe(0);
        expect(anim.frames[0].transform).toContain("translate(0em, 0em)");
        expect(anim.frames[anim.frames.length - 1].transform).toContain("translate(0em, 0em)");
      }
      expect(recordedById.some((r) => r.id === "emphasize-word-float")).toBe(false);
    } finally {
      Element.prototype.animate = origAnimate;
      player.dispose();
      el.remove();
    }
  });
});
