<script setup lang="ts">
import { useSettingsStore } from "@/stores/settings";

export interface SMarqueeProps {
  /** 滚动速度（px/s） */
  speed?: number;
  /** 固定一轮滚动时长（ms），设置后忽略 speed */
  duration?: number;
  /** 位移曲线；apple 为快起步、持续减速 */
  curve?: "default" | "apple";
  /** 开始滚动前的延迟（ms） */
  delay?: number;
  /** 统一的绝对启动时间戳（ms），用于多个跑马灯同时开始 */
  startAt?: number;
  /** 一轮滚动结束后在接缝处的停留时间（ms） */
  pause?: number;
  /** 两份内容之间的间隔（px） */
  gap?: number;
  /** 收缩适应内容 */
  fit?: boolean;
  /** 是否在超出滚动时启用边缘渐变遮罩 */
  mask?: boolean;
  /** 渐变遮罩宽度（px） */
  maskWidth?: number;
}

const props = withDefaults(defineProps<SMarqueeProps>(), {
  speed: 106,
  duration: 0,
  curve: "apple",
  delay: 0,
  pause: 5500,
  gap: 100,
  fit: false,
  mask: true,
  maskWidth: 12,
});

const settings = useSettingsStore();
const containerRef = ref<HTMLElement>();
const textRef = ref<HTMLElement>();
const trackRef = ref<HTMLElement>();
const isOverflowing = ref(false);
const contentWidth = ref(0);
const visibility = useDocumentVisibility();

let resizeObserver: ResizeObserver | null = null;
let intersectionObserver: IntersectionObserver | null = null;
let isInViewport = true;
let animation: Animation | null = null;
let phaseFrame: number | undefined;
let phaseTimer: ReturnType<typeof setTimeout> | undefined;
let checkTimer: ReturnType<typeof setTimeout> | undefined;
let currentLeftFade = 0;
/** 当前动画的参数指纹，参数不变时不重建动画，避免刷新重置进度 */
let animationKey = "";

/** 写入左侧渐隐遮罩宽度 CSS 变量（直接操作 DOM，避免逐帧触发 Vue 重渲染） */
const setLeftFadeWidth = (widthPx: number): void => {
  currentLeftFade = widthPx;
  containerRef.value?.style.setProperty("--marquee-left-mask-width", `${widthPx.toFixed(1)}px`);
};

/**
 * 同步滚动动画
 * 与 Apple Music 一致：内容复制一份并以间隔相隔，在接缝处停留数秒后按 Apple 节奏推进
 */
const syncAnimation = (): void => {
  const track = trackRef.value;
  if (!track) return;
  if (!isOverflowing.value) {
    animation?.cancel();
    animation = null;
    animationKey = "";
    stopPhaseTracking();
    track.style.transform = "";
    return;
  }
  const distance = contentWidth.value + props.gap;
  if (distance <= 1) return;
  const key = `${distance}|${props.speed}|${props.duration}|${props.curve}|${props.pause}|${props.startAt ?? props.delay}|${props.gap}`;
  if (animation && animationKey === key) {
    syncPlaybackVisibility();
    return;
  }
  const now = Date.now();
  const pending = props.startAt ? Math.max(0, props.startAt - now) : props.delay;
  const elapsed = props.startAt ? Math.max(0, now - props.startAt) : 0;
  // 负延迟让后挂载的跑马灯直接跳到共享起始点应有的相位
  const delay = pending - elapsed;
  const scrollMs = props.duration > 0 ? props.duration : (distance / props.speed) * 1000;
  const total = scrollMs + props.pause;
  const pauseRatio = props.pause / total;
  animation?.cancel();
  animation = track.animate(buildKeyframes(distance, pauseRatio, props.curve), {
    duration: total,
    delay,
    iterations: Infinity,
    easing: "linear",
    fill: "both",
  });
  animationKey = key;
  if (visibility.value !== "visible" || !isInViewport) {
    animation.pause();
    stopPhaseTracking();
    return;
  }
  startPhaseTracking(delay, total, props.pause, scrollMs, distance, props.curve);
};

/** 录屏实测速度曲线（归一化），用于生成位移关键帧 */
const SPEED_PROFILE = [
  0, 0.13, 0.78, 0.85, 0.89, 0.98, 0.98, 0.97, 1, 1, 0.96, 0.96, 0.88, 0.84, 0.76, 0.69, 0.59, 0.53,
  0.45, 0.39, 0.31, 0.22, 0.15, 0.07, 0.02, 0,
];

/**
 * 把速度曲线积分成归一化位移，供关键帧使用
 * @returns 归一化位移序列
 */
const buildTravelSteps = (): number[] => {
  const cumulative: number[] = [];
  let sum = 0;
  for (const speed of SPEED_PROFILE) {
    sum += speed;
    cumulative.push(sum);
  }
  const total = sum || 1;
  return cumulative.map((value) => value / total);
};

/** 预计算默认位移序列，避免重复分配 */
const DEFAULT_TRAVEL_STEPS = buildTravelSteps();
/** Apple 实测位移进度：快起步、持续减速 */
const APPLE_TRAVEL_STEPS = [0, 0.149, 0.306, 0.462, 0.609, 0.736, 0.839, 0.916, 0.971, 1];

/**
 * 在归一化位移表上线性插值求当前滚动比例，零 DOM 读取
 * @param steps - 归一化位移关键帧数组
 * @param progress - 滚动阶段进度（0~1）
 * @returns 对应位移比例（0~1）
 */
const sampleTravelRatio = (steps: number[], progress: number): number => {
  const clamped = Math.max(0, Math.min(1, progress));
  const scaled = clamped * (steps.length - 1);
  const idx = Math.floor(scaled);
  if (idx >= steps.length - 1) return 1;
  const frac = scaled - idx;
  return steps[idx] + (steps[idx + 1] - steps[idx]) * frac;
};

/**
 * 位移关键帧：停留段 + 加速/匀速/长减速段，全部线性插值
 * @param distance - 单轮滚动总距离
 * @param pauseRatio - 停留时长占单轮周期的比例
 * @param curve - 速度曲线类型
 * @returns WAAPI Keyframe 数组
 */
const buildKeyframes = (
  distance: number,
  pauseRatio: number,
  curve: "default" | "apple" = "default",
): Keyframe[] => {
  const steps = curve === "apple" ? APPLE_TRAVEL_STEPS : DEFAULT_TRAVEL_STEPS;
  const frames: Keyframe[] = [
    { transform: "translateX(0px)", offset: 0, easing: "linear" },
    { transform: "translateX(0px)", offset: pauseRatio, easing: "linear" },
  ];
  for (let i = 1; i < steps.length; i += 1) {
    frames.push({
      transform: `translateX(-${steps[i] * distance}px)`,
      offset: pauseRatio + (i / (steps.length - 1)) * (1 - pauseRatio),
      easing: "linear",
    });
  }
  return frames;
};

/** 当前周期跟踪参数缓存，供页面重新可见时恢复 */
let phaseParams: {
  startedAt: number;
  delay: number;
  total: number;
  pauseMs: number;
  scrollMs: number;
  distance: number;
  curve: "default" | "apple";
} | null = null;

/**
 * 纯解析式跟踪动画相位：零 getComputedStyle / scrollWidth 强制回流，停留期自动休眠不跑 RAF
 * @param delay - 动画开始延迟（ms）
 * @param total - 单轮总时长（ms）
 * @param pauseMs - 停留时长（ms）
 * @param scrollMs - 滚动时长（ms）
 * @param distance - 单轮滚动距离（px）
 * @param curve - 速度曲线类型
 */
const startPhaseTracking = (
  delay: number,
  total: number,
  pauseMs: number,
  scrollMs: number,
  distance: number,
  curve: "default" | "apple",
): void => {
  stopPhaseTracking();
  if (!props.mask || total <= 0 || scrollMs <= 0) return;
  phaseParams = {
    startedAt: performance.now(),
    delay,
    total,
    pauseMs,
    scrollMs,
    distance,
    curve,
  };
  schedulePhaseStep();
};

/** 推进一次渐隐遮罩状态并按需休眠或进入短时 RAF 过渡 */
const schedulePhaseStep = (): void => {
  phaseTimer = undefined;
  if (!phaseParams || visibility.value !== "visible" || !isInViewport) return;
  const { startedAt, delay, total, pauseMs, scrollMs, distance, curve } = phaseParams;
  const steps = curve === "apple" ? APPLE_TRAVEL_STEPS : DEFAULT_TRAVEL_STEPS;
  let lastFrameAt = performance.now();

  const tick = (): void => {
    phaseFrame = undefined;
    if (!phaseParams || visibility.value !== "visible" || !isInViewport) return;
    const now = performance.now();
    const animTime = animation?.currentTime;
    const elapsed =
      typeof animTime === "number" && Number.isFinite(animTime)
        ? animTime - delay
        : now - startedAt - delay;
    const delta = Math.min(now - lastFrameAt, 64);
    lastFrameAt = now;

    if (elapsed < 0) {
      if (currentLeftFade > 0) setLeftFadeWidth(0);
      phaseTimer = setTimeout(schedulePhaseStep, Math.min(1000, Math.max(16, -elapsed)));
      return;
    }

    const cyclePos = elapsed % total;
    let target = 0;
    if (cyclePos >= pauseMs) {
      const ratio = sampleTravelRatio(steps, (cyclePos - pauseMs) / scrollMs);
      const offset = ratio * distance;
      if (offset > 1 && offset < contentWidth.value - 8) target = props.maskWidth;
    }

    if (Math.abs(target - currentLeftFade) > 0.2) {
      const step = delta / 240;
      const next = currentLeftFade + (target - currentLeftFade) * Math.min(step, 1);
      setLeftFadeWidth(Math.abs(target - next) < 0.2 ? target : next);
      phaseFrame = requestAnimationFrame(tick);
      return;
    }

    if (currentLeftFade !== target) setLeftFadeWidth(target);

    // 稳态阶段切为低开销定时器唤醒，彻底避免空闲期间 60fps 空转
    const sleepMs =
      cyclePos < pauseMs
        ? Math.max(24, pauseMs - cyclePos)
        : target > 0
          ? 90
          : Math.max(24, total - cyclePos + pauseMs);
    phaseTimer = setTimeout(schedulePhaseStep, Math.min(sleepMs, 6000));
  };

  phaseFrame = requestAnimationFrame(tick);
};

/** 停止相位跟踪与定时器 */
const stopPhaseTracking = (): void => {
  if (phaseFrame !== undefined) {
    cancelAnimationFrame(phaseFrame);
    phaseFrame = undefined;
  }
  if (phaseTimer !== undefined) {
    clearTimeout(phaseTimer);
    phaseTimer = undefined;
  }
  phaseParams = null;
  setLeftFadeWidth(0);
};

/** 随页面可见性与视口相交状态暂停或恢复跑马灯动画 */
const syncPlaybackVisibility = (): void => {
  if (!animation) return;
  const active = visibility.value === "visible" && isInViewport && isOverflowing.value;
  if (active) {
    if (animation.playState === "paused") animation.play();
    if (phaseParams && phaseFrame === undefined && phaseTimer === undefined) {
      schedulePhaseStep();
    }
  } else {
    if (animation.playState === "running") animation.pause();
    if (phaseFrame !== undefined) {
      cancelAnimationFrame(phaseFrame);
      phaseFrame = undefined;
    }
    if (phaseTimer !== undefined) {
      clearTimeout(phaseTimer);
      phaseTimer = undefined;
    }
  }
};

/** 检测文字宽度是否溢出并同步跑马灯动画 */
const check = (): void => {
  const container = containerRef.value;
  const text = textRef.value;
  if (!container || !text) return;
  const sw = text.scrollWidth;
  const cw = container.clientWidth;
  if (cw <= 0) return;
  contentWidth.value = sw;
  const overflow = sw - cw;
  isOverflowing.value = settings.appearance.marqueeScroll && overflow > 1;
  nextTick(syncAnimation);
};

onMounted(() => {
  resizeObserver = new ResizeObserver(check);
  if (containerRef.value) resizeObserver.observe(containerRef.value);
  if (textRef.value) resizeObserver.observe(textRef.value);
  if (typeof IntersectionObserver !== "undefined" && containerRef.value) {
    intersectionObserver = new IntersectionObserver((entries) => {
      const visible = entries[0]?.isIntersecting ?? true;
      if (visible === isInViewport) return;
      isInViewport = visible;
      syncPlaybackVisibility();
    });
    intersectionObserver.observe(containerRef.value);
  }
  nextTick(check);
  requestAnimationFrame(check);
  checkTimer = setTimeout(check, 200);
  document.fonts?.ready.then(check).catch(() => {});
});

watch(visibility, syncPlaybackVisibility);
watch(() => settings.appearance.marqueeScroll, check);

// 统一启动时间变化时重建动画，保证多个跑马灯同时开始
watch(
  () => props.startAt,
  () => check(),
);

onUnmounted(() => {
  if (checkTimer !== undefined) clearTimeout(checkTimer);
  resizeObserver?.disconnect();
  intersectionObserver?.disconnect();
  animation?.cancel();
  stopPhaseTracking();
});
</script>

<template>
  <div
    ref="containerRef"
    class="overflow-x-clip overflow-y-visible"
    :class="[fit ? 'max-w-full' : 'w-full', isOverflowing && mask && 's-marquee-mask']"
    :style="{
      '--marquee-mask-width': `${maskWidth}px`,
      '--marquee-gap': `${gap}px`,
    }"
  >
    <div ref="trackRef" class="inline-flex min-w-full whitespace-nowrap">
      <span ref="textRef" class="inline-flex shrink-0 items-center whitespace-nowrap">
        <slot />
      </span>
      <span
        v-if="isOverflowing"
        class="inline-flex shrink-0 items-center whitespace-nowrap pl-[var(--marquee-gap,50px)]"
        aria-hidden="true"
      >
        <slot />
      </span>
    </div>
  </div>
</template>

<style scoped>
/* 左宽度由脚本逐帧插值，右侧固定；两者相加即为两侧渐隐 */
.s-marquee-mask {
  mask-image: linear-gradient(
    to right,
    transparent 0%,
    black var(--marquee-left-mask-width, 0px),
    black calc(100% - var(--marquee-mask-width, 12px)),
    transparent 100%
  );
  -webkit-mask-image: linear-gradient(
    to right,
    transparent 0%,
    black var(--marquee-left-mask-width, 0px),
    black calc(100% - var(--marquee-mask-width, 12px)),
    transparent 100%
  );
}
</style>
