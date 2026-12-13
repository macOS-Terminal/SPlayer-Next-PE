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
const leftFadeWidth = ref(0);
const contentWidth = ref(0);

let resizeObserver: ResizeObserver | null = null;
let animation: Animation | null = null;
let phaseFrame: number | undefined;
/** 当前动画的参数指纹，参数不变时不重建动画，避免刷新重置进度 */
let animationKey = "";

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
  if (animation && animationKey === key) return;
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
  startPhaseTracking(delay);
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

/** Apple 实测位移进度：快起步、持续减速 */
const APPLE_TRAVEL_STEPS = [0, 0.149, 0.306, 0.462, 0.609, 0.736, 0.839, 0.916, 0.971, 1];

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
  const steps = curve === "apple" ? APPLE_TRAVEL_STEPS : buildTravelSteps();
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

/**
 * 跟踪动画相位：滚动段内侧渐隐，停留段仅保留右侧渐隐
 * @param delay - 动画开始延迟（ms）
 */
const startPhaseTracking = (delay: number): void => {
  stopPhaseTracking();
  const startedAt = performance.now();
  let lastFrameAt = performance.now();
  const tick = (): void => {
    const now = performance.now();
    const elapsed = now - startedAt - delay;
    const delta = Math.min(now - lastFrameAt, 64);
    lastFrameAt = now;
    const track = trackRef.value;
    const text = textRef.value;
    let target = 0;
    if (elapsed >= 0 && track && text) {
      // 读取当前位移：左边缘是否还有被裁切的文字，决定左侧渐隐
      const matrix = getComputedStyle(track).transform;
      const offset = Math.abs(matrix === "none" ? 0 : Number(matrix.split(",")[4] ?? 0));
      const textWidth = text.scrollWidth;
      if (offset > 1 && offset < textWidth - 8) target = props.maskWidth;
    }
    const step = delta / 240;
    leftFadeWidth.value += (target - leftFadeWidth.value) * Math.min(step, 1);
    if (Math.abs(target - leftFadeWidth.value) < 0.2) leftFadeWidth.value = target;
    phaseFrame = requestAnimationFrame(tick);
  };
  phaseFrame = requestAnimationFrame(tick);
};

/** 停止相位跟踪 */
const stopPhaseTracking = (): void => {
  if (phaseFrame !== undefined) {
    cancelAnimationFrame(phaseFrame);
    phaseFrame = undefined;
  }
  leftFadeWidth.value = 0;
};

/** 检测文字宽度是否溢出并同步跑马灯动画 */
const check = (): void => {
  const container = containerRef.value;
  const text = textRef.value;
  if (!container || !text) return;
  contentWidth.value = text.scrollWidth;
  const overflow = text.scrollWidth - container.clientWidth;
  isOverflowing.value = settings.appearance.marqueeScroll && overflow > 1;
  nextTick(syncAnimation);
};

onMounted(() => {
  resizeObserver = new ResizeObserver(check);
  if (containerRef.value) resizeObserver.observe(containerRef.value);
  if (textRef.value) resizeObserver.observe(textRef.value);
  nextTick(check);
  requestAnimationFrame(check);
  setTimeout(check, 200);
  document.fonts?.ready.then(check).catch(() => {});
});

onUpdated(check);

watch(() => settings.appearance.marqueeScroll, check);

// 统一启动时间变化时重建动画，保证多个跑马灯同时开始
watch(
  () => props.startAt,
  () => check(),
);

onUnmounted(() => {
  resizeObserver?.disconnect();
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
      '--marquee-left-mask-width': `${leftFadeWidth}px`,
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
