<script setup lang="ts">
/**
 * 沉浸封面边缘渐进模糊低开销画布
 *
 * 将静态封面或动态视频下采样到 <=88px 的微型 2D Canvas 并做一次性轻高斯模糊，
 * 再由浏览器 GPU 硬件双线性插值拉伸铺满容器，彻底替代高开销多层 backdrop-filter / CSS filter: blur。
 * - 静态封面：仅在封面切换或尺寸变化时重绘一次（0ms/帧，无 RAF）
 * - 动态视频：播放且可见时按 ~16fps 节流重绘（<0.15ms/次），暂停或隐藏立即停止 RAF
 */

const props = withDefaults(
  defineProps<{
    /** 静态封面 300px 缩略图地址 */
    coverSrc: string;
    /** 当前是否展示动态封面视频 */
    motionReady: boolean;
    /** 获取当前激活的动态封面视频元素 */
    getVideo?: () => HTMLVideoElement | undefined;
    /** 是否处于激活可见态 */
    active: boolean;
    /** 当前音频是否正在播放（动态封面仅播放时轮询） */
    playing: boolean;
    /** 与底层 PlayerCover 对齐的水平 object-position（0~1） */
    objectPosX?: number;
    /** 与底层 PlayerCover 对齐的垂直 object-position（0~1） */
    objectPosY?: number;
    /** 微画布模糊半径（画布像素，84px 缓冲下约 2.6~3.0px 对应 ~20px CSS 柔焦） */
    blurPx?: number;
    /** 竖屏沉浸原画向下延展渐进迷雾模式（由封面下半部无缝镜像延展并分段施加渐进模糊） */
    extendMist?: boolean;
    /** 延展迷雾模式下上方清晰封面的视口高度占比（0~1，用于像素级对齐交界线） */
    coverHeightRatio?: number;
    /** 横屏沉浸双向延展模式：向底部播控区扩散中轴暖光并向右侧漫射彩窗光晕（零 backdrop-filter，稳 60 FPS） */
    landscapeExtend?: boolean;
    /** 横屏双向延展模式下清晰封面占本画布宽度的比例（0~1，用于右缘像素级对齐） */
    coverWidthRatio?: number;
  }>(),
  {
    getVideo: undefined,
    objectPosX: 0.5,
    objectPosY: 0.5,
    blurPx: 3.6,
    extendMist: false,
    coverHeightRatio: 0.65,
    landscapeExtend: false,
    coverWidthRatio: 0.7,
  },
);

/** 横屏边缘微画布最长边像素上限（88px 既能保留细腻渐进柔焦又维持 <0.15ms 绘制开销） */
const MAX_CANVAS_SIDE = 88;
/** 竖屏延展迷雾画布最长边像素（略大以平滑承载两段式渐进模糊过渡） */
const MAX_MIST_SIDE = 128;
/** 动态封面模糊层刷新间隔（横屏柔焦边约 10fps 肉眼丝滑，大幅降低视频纹理回读） */
const VIDEO_REDRAW_INTERVAL_MS = 100;

const canvasRef = ref<HTMLCanvasElement | null>(null);
const visibility = useDocumentVisibility();

let ctx: CanvasRenderingContext2D | null = null;
let scratchCanvas: HTMLCanvasElement | null = null;
let scratchCtx: CanvasRenderingContext2D | null = null;
let deepCanvas: HTMLCanvasElement | null = null;
let deepCtx: CanvasRenderingContext2D | null = null;
let loadedImage: HTMLImageElement | null = null;
let loadedSrc = "";
let loadToken = 0;
let rafId = 0;
let lastVideoDraw = 0;
let resizeObserver: ResizeObserver | null = null;
let boxWidth = 88;
let boxHeight = 88;

/**
 * 同步微画布物理缓冲区宽高，使其宽高比严格匹配容器，确保 object-fit: cover 裁切无形变
 */
const syncCanvasSize = (): void => {
  const canvas = canvasRef.value;
  if (!canvas || boxWidth <= 0 || boxHeight <= 0) return;
  const maxSide = props.extendMist || props.landscapeExtend ? MAX_MIST_SIDE : MAX_CANVAS_SIDE;
  const aspect = boxWidth / boxHeight;
  let targetW: number;
  let targetH: number;
  if (aspect >= 1) {
    targetW = maxSide;
    targetH = Math.max(24, Math.round(maxSide / aspect));
  } else {
    targetH = maxSide;
    targetW = Math.max(24, Math.round(maxSide * aspect));
  }
  if (canvas.width !== targetW || canvas.height !== targetH) {
    canvas.width = targetW;
    canvas.height = targetH;
  }
};

/**
 * 计算按 object-fit: cover + object-position 裁切源画面的矩形区域
 * @param srcW - 源固有宽度
 * @param srcH - 源固有高度
 * @param destW - 目标区域宽度
 * @param destH - 目标区域高度
 * @returns 源裁切矩形 { sx, sy, sw, sh }
 */
const computeCoverCrop = (
  srcW: number,
  srcH: number,
  destW: number,
  destH: number,
): { sx: number; sy: number; sw: number; sh: number } => {
  const destAspect = destW / destH;
  const srcAspect = srcW / srcH;
  let sx = 0;
  let sy = 0;
  let sw = srcW;
  let sh = srcH;
  if (srcAspect > destAspect) {
    sw = srcH * destAspect;
    sx = (srcW - sw) * props.objectPosX;
  } else {
    sh = srcW / destAspect;
    sy = (srcH - sh) * props.objectPosY;
  }
  return { sx, sy, sw, sh };
};

/**
 * 确保离屏复用画布存在且尺寸与主画布同步（零每帧分配）
 * @param width - 目标宽度
 * @param height - 目标高度
 */
const ensureMistOffscreen = (width: number, height: number): boolean => {
  if (!scratchCanvas) {
    scratchCanvas = document.createElement("canvas");
    scratchCtx = scratchCanvas.getContext("2d", { alpha: false });
  }
  if (!deepCanvas) {
    deepCanvas = document.createElement("canvas");
    deepCtx = deepCanvas.getContext("2d");
  }
  if (!scratchCtx || !deepCtx) return false;
  if (scratchCanvas.width !== width || scratchCanvas.height !== height) {
    scratchCanvas.width = width;
    scratchCanvas.height = height;
  }
  if (deepCanvas.width !== width || deepCanvas.height !== height) {
    deepCanvas.width = width;
    deepCanvas.height = height;
  }
  return true;
};

/**
 * 竖屏全高延展渐进迷雾绘制：上方与清晰封面像素对齐，下方无缝镜像延展并叠加两段渐进高斯模糊与极轻底缘收敛
 * @param source - 图片或视频元素
 * @param srcW - 源固有宽度
 * @param srcH - 源固有高度
 */
const drawExtendedMistFrame = (source: CanvasImageSource, srcW: number, srcH: number): void => {
  const canvas = canvasRef.value;
  if (!canvas || srcW <= 0 || srcH <= 0) return;
  syncCanvasSize();
  ctx ??= canvas.getContext("2d", { alpha: false });
  if (!ctx) return;

  const cw = canvas.width;
  const ch = canvas.height;
  if (!ensureMistOffscreen(cw, ch) || !scratchCanvas || !scratchCtx || !deepCanvas || !deepCtx) {
    return;
  }

  const coverH = Math.max(8, Math.round(ch * props.coverHeightRatio));
  const extH = Math.max(4, ch - coverH);
  const { sx, sy, sw, sh } = computeCoverCrop(srcW, srcH, cw, coverH);

  // 拼出无接缝全高底图：上半部与清晰封面严格对齐，下半部将封面底段垂直镜像柔和延展
  scratchCtx.save();
  scratchCtx.imageSmoothingEnabled = true;
  scratchCtx.imageSmoothingQuality = "medium";
  scratchCtx.drawImage(source, sx, sy, sw, sh, 0, 0, cw, coverH);
  const mirrorSliceH = sh * 0.62;
  const mirrorSrcY = sy + sh - mirrorSliceH;
  scratchCtx.translate(0, coverH + extH);
  scratchCtx.scale(1, -1);
  scratchCtx.drawImage(source, sx, mirrorSrcY, sw, mirrorSliceH, 0, 0, cw, extH);
  scratchCtx.restore();

  // 中度柔焦基底，承接渐进模糊过渡带并保留衣袖与边缘明暗起伏
  const bleedMid = Math.ceil(props.blurPx * 2.2) + 2;
  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "medium";
  ctx.filter = `blur(${props.blurPx}px) saturate(0.92) brightness(0.95)`;
  ctx.drawImage(
    scratchCanvas,
    0,
    0,
    cw,
    ch,
    -bleedMid,
    -bleedMid,
    cw + bleedMid * 2,
    ch + bleedMid * 2,
  );
  ctx.restore();

  // 深雾柔焦层从半屏附近平滑叠入至底端，形成通透低饱和雾感背景
  const deepBlur = Math.max(6.2, props.blurPx * 2.4);
  const bleedDeep = Math.ceil(deepBlur * 1.8) + 3;
  deepCtx.save();
  deepCtx.globalCompositeOperation = "source-over";
  deepCtx.clearRect(0, 0, cw, ch);
  deepCtx.imageSmoothingEnabled = true;
  deepCtx.imageSmoothingQuality = "medium";
  deepCtx.filter = `blur(${deepBlur}px) saturate(0.82) brightness(0.88)`;
  deepCtx.drawImage(
    scratchCanvas,
    0,
    0,
    cw,
    ch,
    -bleedDeep,
    -bleedDeep,
    cw + bleedDeep * 2,
    ch + bleedDeep * 2,
  );
  deepCtx.filter = "none";
  deepCtx.globalCompositeOperation = "destination-in";
  const mistMask = deepCtx.createLinearGradient(0, ch * 0.48, 0, ch * 0.78);
  mistMask.addColorStop(0, "rgba(0, 0, 0, 0)");
  mistMask.addColorStop(0.45, "rgba(0, 0, 0, 0.58)");
  mistMask.addColorStop(1, "rgba(0, 0, 0, 1)");
  deepCtx.fillStyle = mistMask;
  deepCtx.fillRect(0, 0, cw, ch);
  deepCtx.restore();

  ctx.save();
  ctx.filter = "none";
  ctx.drawImage(deepCanvas, 0, 0);
  // 最底端叠加极轻柔的微暗收敛，保障底栏白字与图标可读且不发黑
  const bottomScrim = ctx.createLinearGradient(0, ch * 0.52, 0, ch);
  bottomScrim.addColorStop(0, "rgba(0, 0, 0, 0)");
  bottomScrim.addColorStop(0.35, "rgba(0, 0, 0, 0.06)");
  bottomScrim.addColorStop(0.75, "rgba(0, 0, 0, 0.14)");
  bottomScrim.addColorStop(1, "rgba(0, 0, 0, 0.22)");
  ctx.fillStyle = bottomScrim;
  ctx.fillRect(0, ch * 0.52, cw, ch * 0.48);
  ctx.restore();
};

/**
 * 横屏沉浸双向延展绘制：在低分辨率画布中对齐清晰封面，同时向底部播控区拉长中轴光影、
 * 向右侧（x: 46%~74%）漫射封面右缘彩窗反射光晕，再经两段高斯柔焦输出平滑无残影光层
 * @param source - 图片或视频元素
 * @param srcW - 源固有宽度
 * @param srcH - 源固有高度
 */
const drawLandscapeExtendedFrame = (
  source: CanvasImageSource,
  srcW: number,
  srcH: number,
): void => {
  const canvas = canvasRef.value;
  if (!canvas || srcW <= 0 || srcH <= 0) return;
  syncCanvasSize();
  ctx ??= canvas.getContext("2d", { alpha: false });
  if (!ctx) return;

  const cw = canvas.width;
  const ch = canvas.height;
  if (!ensureMistOffscreen(cw, ch) || !scratchCanvas || !scratchCtx || !deepCanvas || !deepCtx) {
    return;
  }

  const coverW = Math.max(12, Math.round(cw * props.coverWidthRatio));
  const coverH = Math.max(12, Math.round(ch * props.coverHeightRatio));
  const extW = Math.max(4, cw - coverW);
  const extH = Math.max(4, ch - coverH);
  const { sx, sy, sw, sh } = computeCoverCrop(srcW, srcH, coverW, coverH);

  // 1) 拼接四象限无缝底图：左上原画与清晰封面严格像素对齐，左下垂直镜像延展底光，右上/右下水平镜像延展右缘亮窗光晕
  scratchCtx.save();
  scratchCtx.imageSmoothingEnabled = true;
  scratchCtx.imageSmoothingQuality = "medium";
  // 左上：原画区域
  scratchCtx.drawImage(source, sx, sy, sw, sh, 0, 0, coverW, coverH);
  // 左下：底部 55% 区域垂直镜像向下拉长中轴走廊暖光
  const bottomSliceH = sh * 0.55;
  const bottomSrcY = sy + sh - bottomSliceH;
  scratchCtx.save();
  scratchCtx.translate(0, coverH + extH);
  scratchCtx.scale(1, -1);
  scratchCtx.drawImage(source, sx, bottomSrcY, sw, bottomSliceH, 0, 0, coverW, extH);
  scratchCtx.restore();
  // 右上：右缘 42% 区域水平镜像向右漫射彩窗光源
  const rightSliceW = sw * 0.42;
  const rightSrcX = sx + sw - rightSliceW;
  scratchCtx.save();
  scratchCtx.translate(coverW + extW, 0);
  scratchCtx.scale(-1, 1);
  scratchCtx.drawImage(source, rightSrcX, sy, rightSliceW, sh, 0, 0, extW, coverH);
  scratchCtx.restore();
  // 右下：将已拼好的左下光带水平镜像到右下，避免接缝色块
  scratchCtx.save();
  scratchCtx.translate(coverW + extW, 0);
  scratchCtx.scale(-1, 1);
  scratchCtx.drawImage(
    scratchCanvas,
    Math.max(0, coverW - Math.round(coverW * 0.42)),
    coverH,
    Math.max(4, Math.round(coverW * 0.42)),
    extH,
    0,
    coverH,
    extW,
    extH,
  );
  scratchCtx.restore();
  scratchCtx.restore();

  // 2) 中段渐进模糊基底（对应约 32~38px CSS 柔焦），承接歌名附近与右窗外缘的柔和散焦过渡
  const midBlur = Math.max(3.8, props.blurPx);
  const bleedMid = Math.ceil(midBlur * 2.0) + 2;
  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "medium";
  ctx.filter = `blur(${midBlur.toFixed(2)}px) saturate(1.04) brightness(0.94)`;
  ctx.drawImage(
    scratchCanvas,
    0,
    0,
    cw,
    ch,
    -bleedMid,
    -bleedMid,
    cw + bleedMid * 2,
    ch + bleedMid * 2,
  );
  ctx.restore();

  // 3) 强模糊漫射层（对应约 52~64px CSS 强模糊），在底部播控区与右窗外侧彻底消除竖线残影并拉出连续光晕
  const deepBlur = Math.max(7.2, midBlur * 1.85);
  const bleedDeep = Math.ceil(deepBlur * 1.8) + 3;
  deepCtx.save();
  deepCtx.globalCompositeOperation = "source-over";
  deepCtx.clearRect(0, 0, cw, ch);
  deepCtx.imageSmoothingEnabled = true;
  deepCtx.imageSmoothingQuality = "medium";
  deepCtx.filter = `blur(${deepBlur.toFixed(2)}px) saturate(1.06) brightness(0.88)`;
  deepCtx.drawImage(
    scratchCanvas,
    0,
    0,
    cw,
    ch,
    -bleedDeep,
    -bleedDeep,
    cw + bleedDeep * 2,
    ch + bleedDeep * 2,
  );
  deepCtx.filter = "none";
  deepCtx.globalCompositeOperation = "destination-in";
  // 底部（y: 52% -> 76%）与右侧（x: coverW*0.78 -> coverW*1.08）叠加进入强模糊漫射
  const vMask = deepCtx.createLinearGradient(0, ch * 0.5, 0, ch * 0.78);
  vMask.addColorStop(0, "rgba(0, 0, 0, 0)");
  vMask.addColorStop(0.45, "rgba(0, 0, 0, 0.55)");
  vMask.addColorStop(1, "rgba(0, 0, 0, 1)");
  deepCtx.fillStyle = vMask;
  deepCtx.fillRect(0, 0, cw, ch);
  deepCtx.restore();

  ctx.save();
  ctx.filter = "none";
  ctx.drawImage(deepCanvas, 0, 0);
  // 再次对右侧漫射带做强模糊柔化叠加，让彩窗光晕由紧贴右缘处向外平滑发散
  deepCtx.save();
  deepCtx.globalCompositeOperation = "source-over";
  deepCtx.clearRect(0, 0, cw, ch);
  deepCtx.imageSmoothingEnabled = true;
  deepCtx.imageSmoothingQuality = "medium";
  deepCtx.filter = `blur(${deepBlur.toFixed(2)}px) saturate(1.08) brightness(0.92)`;
  deepCtx.drawImage(
    scratchCanvas,
    0,
    0,
    cw,
    ch,
    -bleedDeep,
    -bleedDeep,
    cw + bleedDeep * 2,
    ch + bleedDeep * 2,
  );
  deepCtx.filter = "none";
  deepCtx.globalCompositeOperation = "destination-in";
  const hMask = deepCtx.createLinearGradient(coverW * 0.74, 0, coverW * 1.06, 0);
  hMask.addColorStop(0, "rgba(0, 0, 0, 0)");
  hMask.addColorStop(0.5, "rgba(0, 0, 0, 0.62)");
  hMask.addColorStop(1, "rgba(0, 0, 0, 1)");
  deepCtx.fillStyle = hMask;
  deepCtx.fillRect(0, 0, cw, ch);
  deepCtx.restore();
  ctx.drawImage(deepCanvas, 0, 0);
  ctx.restore();
};

/**
 * 以 object-fit: cover + object-position 算法将图片或视频帧绘制到微画布并施加柔和模糊
 * @param source - 图片或视频元素
 * @param srcW - 源固有宽度
 * @param srcH - 源固有高度
 */
const drawCoverFrame = (source: CanvasImageSource, srcW: number, srcH: number): void => {
  if (props.extendMist) {
    drawExtendedMistFrame(source, srcW, srcH);
    return;
  }
  if (props.landscapeExtend) {
    drawLandscapeExtendedFrame(source, srcW, srcH);
    return;
  }
  const canvas = canvasRef.value;
  if (!canvas || srcW <= 0 || srcH <= 0) return;
  syncCanvasSize();
  ctx ??= canvas.getContext("2d", { alpha: false });
  if (!ctx) return;

  const cw = canvas.width;
  const ch = canvas.height;
  // 适度向外扩边，避免 blur 采样画布边界外透明黑导致边缘发灰
  const bleed = Math.ceil(props.blurPx * 2.4) + 2;
  const destW = cw + bleed * 2;
  const destH = ch + bleed * 2;
  const { sx, sy, sw, sh } = computeCoverCrop(srcW, srcH, destW, destH);

  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "medium";
  ctx.filter = `blur(${props.blurPx.toFixed(2)}px)`;
  ctx.drawImage(source, sx, sy, sw, sh, -bleed, -bleed, destW, destH);
  ctx.restore();
};

/**
 * 尝试绘制一帧当前画面（动态封面优先取视频帧，未就绪时回退静态封面）
 * @returns 是否成功绘制
 */
const drawOnce = (): boolean => {
  if (props.motionReady) {
    const video = props.getVideo?.();
    if (video && video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
      drawCoverFrame(video, video.videoWidth, video.videoHeight);
      return true;
    }
  }
  if (loadedImage && loadedImage.complete && loadedImage.naturalWidth > 0) {
    drawCoverFrame(loadedImage, loadedImage.naturalWidth, loadedImage.naturalHeight);
    return true;
  }
  return false;
};

/** 停止动态封面节流重绘循环 */
const stopLoop = (): void => {
  if (rafId) {
    cancelAnimationFrame(rafId);
    rafId = 0;
  }
};

/**
 * 动态封面节流重绘循环（仅在动态封面激活、播放且页面可见时运行）
 * @param now - RAF 高精度时间戳
 */
const tick = (now: number): void => {
  rafId = 0;
  if (!props.active || !props.motionReady || !props.playing || visibility.value !== "visible") {
    return;
  }
  if (now - lastVideoDraw >= VIDEO_REDRAW_INTERVAL_MS) {
    if (drawOnce()) {
      lastVideoDraw = now;
    }
  }
  rafId = requestAnimationFrame(tick);
};

/** 根据当前状态决定执行一次性绘制或启动动态封面低频循环 */
const syncPlayback = (): void => {
  stopLoop();
  if (!props.active) return;
  drawOnce();
  if (props.motionReady && props.playing && visibility.value === "visible") {
    lastVideoDraw = 0;
    rafId = requestAnimationFrame(tick);
  }
};

/**
 * 加载静态 300px 封面缩略图并触发单次绘制
 * @param src - 封面地址
 */
const loadCoverImage = (src: string): void => {
  if (!src) {
    loadedImage = null;
    loadedSrc = "";
    return;
  }
  if (src === loadedSrc && loadedImage) {
    drawOnce();
    return;
  }
  const token = ++loadToken;
  const img = new Image();
  img.decoding = "async";
  img.onload = () => {
    if (token !== loadToken) return;
    loadedImage = img;
    loadedSrc = src;
    drawOnce();
  };
  img.src = src;
};

watch(
  () => props.coverSrc,
  (src) => loadCoverImage(src),
  { immediate: true },
);

watch(
  () => [
    props.active,
    props.motionReady,
    props.playing,
    props.objectPosX,
    props.objectPosY,
    props.blurPx,
    props.extendMist,
    props.coverHeightRatio,
    props.landscapeExtend,
    props.coverWidthRatio,
    visibility.value,
  ],
  () => syncPlayback(),
  { immediate: true, flush: "post" },
);

onMounted(() => {
  const canvas = canvasRef.value;
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  if (rect.width > 0 && rect.height > 0) {
    boxWidth = rect.width;
    boxHeight = rect.height;
  }
  resizeObserver = new ResizeObserver((entries) => {
    const cr = entries[0]?.contentRect;
    if (!cr || cr.width <= 0 || cr.height <= 0) return;
    boxWidth = cr.width;
    boxHeight = cr.height;
    syncCanvasSize();
    drawOnce();
  });
  resizeObserver.observe(canvas);
  syncCanvasSize();
  syncPlayback();
});

onBeforeUnmount(() => {
  loadToken++;
  stopLoop();
  resizeObserver?.disconnect();
  resizeObserver = null;
  if (loadedImage) {
    loadedImage.onload = null;
    loadedImage.src = "";
    loadedImage = null;
  }
  if (scratchCanvas) {
    scratchCanvas.width = 0;
    scratchCanvas.height = 0;
    scratchCanvas = null;
    scratchCtx = null;
  }
  if (deepCanvas) {
    deepCanvas.width = 0;
    deepCanvas.height = 0;
    deepCanvas = null;
    deepCtx = null;
  }
  ctx = null;
});
</script>

<template>
  <canvas
    ref="canvasRef"
    width="88"
    height="88"
    class="pointer-events-none block size-full"
    :style="props.extendMist || props.landscapeExtend ? 'transform: translateZ(0)' : undefined"
    aria-hidden="true"
  />
</template>
