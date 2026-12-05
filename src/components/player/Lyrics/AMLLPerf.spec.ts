import { describe, expect, it } from "vitest";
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
});
