import { type MaybeRefOrGetter, onScopeDispose, ref, toValue, watch } from "vue";

export type SwipeDirection = "left" | "right" | "up" | "down";

export interface UseSwipeGestureOptions {
  /** 触发有效滑动的最小位移（px），默认 48 */
  threshold?: number;
  /** 触发快速轻扫的速度阈值（px/ms），默认 0.45 */
  velocityThreshold?: number;
  /** 判定为主方向所需的正交比阈值，默认 1.25 */
  axisRatio?: number;
  /** 是否允许内部输入/滑块交互接管事件，默认 true */
  ignoreInteractiveTargets?: boolean;
  /** 实时拖拽偏移回调 */
  onProgress?: (dx: number, dy: number) => void;
  /** 滑动触发回调 */
  onSwipe?: (direction: SwipeDirection, dx: number, dy: number) => void;
  /** 手势结束或取消时的复位回调 */
  onEnd?: (triggered: boolean) => void;
}

const INTERACTIVE_SELECTOR =
  "input, textarea, select, button, a, [role='slider'], [data-no-swipe], .s-slider";

/** 检查事件起点链路上是否存在尚未到顶的纵向可滚动容器 */
const isInsideActiveVerticalScroll = (
  target: EventTarget | null,
  boundary: HTMLElement,
): boolean => {
  let node = target instanceof HTMLElement ? target : null;
  while (node && node !== boundary) {
    const style = window.getComputedStyle(node);
    const overflowY = style.overflowY;
    if (
      (overflowY === "auto" || overflowY === "scroll") &&
      node.scrollHeight > node.clientHeight + 2
    ) {
      if (node.scrollTop > 2) return true;
    }
    node = node.parentElement;
  }
  return false;
};

/** 检查事件起点是否位于可交互控件内部 */
const isInteractiveTarget = (target: EventTarget | null): boolean => {
  if (!(target instanceof Element)) return false;
  return Boolean(target.closest(INTERACTIVE_SELECTOR));
};

/**
 * 通用指针/触控滑动手势识别组合式函数
 * 支持方向锁、滚动容器边界退让与控件防误触
 * @param targetRef - 绑定的容器元素引用
 * @param options - 手势阈值与事件回调配置
 * @returns 手势状态与当前是否处于活跃拖拽中
 */
export const useSwipeGesture = (
  targetRef: MaybeRefOrGetter<HTMLElement | null | undefined>,
  options: UseSwipeGestureOptions = {},
) => {
  const threshold = options.threshold ?? 48;
  const velocityThreshold = options.velocityThreshold ?? 0.45;
  const axisRatio = options.axisRatio ?? 1.25;
  const ignoreInteractiveTargets = options.ignoreInteractiveTargets ?? true;

  const isSwiping = ref(false);
  let activePointerId: number | null = null;
  let startX = 0;
  let startY = 0;
  let startTime = 0;
  let startedInScroll = false;

  const reset = (triggered: boolean): void => {
    if (activePointerId === null) return;
    activePointerId = null;
    isSwiping.value = false;
    options.onEnd?.(triggered);
  };

  const onPointerDown = (event: PointerEvent): void => {
    if (event.button > 0 && event.pointerType === "mouse") return;
    const el = toValue(targetRef);
    if (!el) return;
    if (ignoreInteractiveTargets && isInteractiveTarget(event.target)) return;

    activePointerId = event.pointerId;
    startX = event.clientX;
    startY = event.clientY;
    startTime = event.timeStamp || performance.now();
    startedInScroll = isInsideActiveVerticalScroll(event.target, el);
    isSwiping.value = true;
  };

  const onPointerMove = (event: PointerEvent): void => {
    if (activePointerId === null || event.pointerId !== activePointerId) return;
    const dx = event.clientX - startX;
    const dy = event.clientY - startY;
    if (startedInScroll && dy > 0 && Math.abs(dy) > Math.abs(dx)) {
      reset(false);
      return;
    }
    options.onProgress?.(dx, dy);
  };

  const onPointerUp = (event: PointerEvent): void => {
    if (activePointerId === null || event.pointerId !== activePointerId) return;
    const dx = event.clientX - startX;
    const dy = event.clientY - startY;
    const absX = Math.abs(dx);
    const absY = Math.abs(dy);
    const dt = Math.max(1, (event.timeStamp || performance.now()) - startTime);
    const velocity = Math.max(absX, absY) / dt;

    let direction: SwipeDirection | null = null;
    const effectiveDistance = velocity >= velocityThreshold ? threshold * 0.6 : threshold;

    if (absX >= effectiveDistance && absX >= absY * axisRatio) {
      direction = dx > 0 ? "right" : "left";
    } else if (!startedInScroll && absY >= effectiveDistance && absY >= absX * axisRatio) {
      direction = dy > 0 ? "down" : "up";
    }

    if (direction) {
      options.onSwipe?.(direction, dx, dy);
    }
    reset(Boolean(direction));
  };

  const onPointerCancel = (event: PointerEvent): void => {
    if (activePointerId !== null && event.pointerId === activePointerId) {
      reset(false);
    }
  };

  watch(
    () => toValue(targetRef),
    (el, prevEl) => {
      if (prevEl) {
        prevEl.removeEventListener("pointerdown", onPointerDown);
        prevEl.removeEventListener("pointermove", onPointerMove);
        prevEl.removeEventListener("pointerup", onPointerUp);
        prevEl.removeEventListener("pointercancel", onPointerCancel);
      }
      if (el) {
        el.addEventListener("pointerdown", onPointerDown, { passive: true });
        el.addEventListener("pointermove", onPointerMove, { passive: true });
        el.addEventListener("pointerup", onPointerUp, { passive: true });
        el.addEventListener("pointercancel", onPointerCancel, { passive: true });
      }
    },
    { immediate: true, flush: "sync" },
  );

  onScopeDispose(() => {
    const el = toValue(targetRef);
    if (el) {
      el.removeEventListener("pointerdown", onPointerDown);
      el.removeEventListener("pointermove", onPointerMove);
      el.removeEventListener("pointerup", onPointerUp);
      el.removeEventListener("pointercancel", onPointerCancel);
    }
    reset(false);
  });

  return { isSwiping };
};
