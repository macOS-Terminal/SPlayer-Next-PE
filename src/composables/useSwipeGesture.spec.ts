import { defineComponent, h, ref } from "vue";
import { mount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";
import { useSwipeGesture } from "./useSwipeGesture";

const createPointer = (type: string, x: number, y: number, pointerId = 1): Event => {
  const evt = new Event(type, { bubbles: true }) as PointerEvent;
  Object.defineProperties(evt, {
    clientX: { value: x },
    clientY: { value: y },
    pointerId: { value: pointerId },
    button: { value: 0 },
    pointerType: { value: "touch" },
  });
  return evt;
};

describe("useSwipeGesture 触控与指针手势", () => {
  it("识别下拉与左右滑动并在滑动滑块时自动忽略", () => {
    const onSwipe = vi.fn();
    const Comp = defineComponent({
      setup() {
        const area = ref<HTMLElement | null>(null);
        useSwipeGesture(area, { threshold: 40, onSwipe });
        return () =>
          h("div", { ref: area }, [h("div", { class: "s-slider", "data-test": "slider" })]);
      },
    });

    const wrapper = mount(Comp);
    const el = wrapper.element as HTMLElement;

    el.dispatchEvent(createPointer("pointerdown", 100, 100));
    el.dispatchEvent(createPointer("pointerup", 104, 180));
    expect(onSwipe).toHaveBeenCalledWith("down", 4, 80);

    el.dispatchEvent(createPointer("pointerdown", 200, 120));
    el.dispatchEvent(createPointer("pointerup", 120, 125));
    expect(onSwipe).toHaveBeenCalledWith("left", -80, 5);

    onSwipe.mockClear();
    const slider = wrapper.find("[data-test='slider']").element as HTMLElement;
    slider.dispatchEvent(createPointer("pointerdown", 10, 10));
    slider.dispatchEvent(createPointer("pointerup", 100, 10));
    expect(onSwipe).not.toHaveBeenCalled();

    wrapper.unmount();
  });
});
