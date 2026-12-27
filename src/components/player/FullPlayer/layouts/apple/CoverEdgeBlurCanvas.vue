<script setup lang="ts">
/**
 * 沉浸封面边缘渐进模糊低开销画布
 *
 * 将静态封面或动态视频下采样到 <=128px 的微型 2D Canvas 并做单 pass 高斯模糊，
 * 再由浏览器 GPU 硬件双线性插值拉伸铺满容器，彻底替代高开销多层 backdrop-filter / 全分辨率 CSS filter: blur。
 * - 静态封面：仅在封面切换或尺寸变化时重绘一次（0ms/帧，无 RAF）
 * - 动态视频：播放且可见时按 ~10fps 节流重绘（<0.15ms/次），暂停或隐藏立即停止 RAF
 */

const props = withDefaults(
  defineProps<{
    /** 静态封面 300px 缩略图地址 */
    coverSrc: string;
    /** 当前是否展示动态封面视频 */
    motionReady: boolean;
    /** 获取当前激活的动态封面视频元素 */
    getVideo?: () => HTMLVideoElement | undefined;
    /** 获取当前清晰封面舞台 DOM，用于按真实像素边界对齐横屏中/深两层渐进模糊画布 */
    getCoverElement?: () => HTMLElement | null;
    /** 是否处于激活可见态 */
    active: boolean;
    /** 当前音频是否正在播放（动态封面仅播放时轮询） */
    playing: boolean;
    /** 与底层 PlayerCover 对齐的水平 object-position（0~1） */
    objectPosX?: number;
    /** 与底层 PlayerCover 对齐的垂直 object-position（0~1） */
    objectPosY?: number;
    /** 微画布模糊半径（画布像素，128px 缓冲下 2.1px ≈ 15px CSS 柔焦，5.6px ≈ 44px CSS 强模糊） */
    blurPx?: number;
    /** 竖屏沉浸原画向下延展渐进迷雾模式（由封面下半部无缝镜像延展并分段施加渐进模糊） */
    extendMist?: boolean;
    /** 延展迷雾模式下上方清晰封面的视口高度占比（0~1，用于像素级对齐交界线） */
    coverHeightRatio?: number;
    /** 横屏沉浸双向延展模式：单画布同步输出右彩窗漫射光晕、歌名区暖柔焦与下半屏中轴暖金反射 */
    landscapeExtend?: boolean;
    /** 横屏双向延展模式下清晰封面占本画布宽度的默认兜底比例（0~1） */
    coverWidthRatio?: number;
  }>(),
  {
    getVideo: undefined,
    getCoverElement: undefined,
    objectPosX: 0.5,
    objectPosY: 0.5,
    blurPx: 3.6,
    extendMist: false,
    coverHeightRatio: 0.65,
    landscapeExtend: false,
    coverWidthRatio: 0.62,
  },
);

/** 普通微画布最长边像素上限 */
const MAX_CANVAS_SIDE = 80;
/** 延展模糊画布最长边像素（96px 较 128px 像素量降 44%，兼顾细腻柔焦与 50–60 FPS） */
const MAX_MIST_SIDE = 96;
/** 动态封面模糊层刷新间隔（8fps 柔焦反射与肉眼 60fps 无差，显著降低视频帧回读开销） */
const VIDEO_REDRAW_INTERVAL_MS = 125;

const canvasRef = ref<HTMLCanvasElement | null>(null);
const visibility = useDocumentVisibility();

let ctx: CanvasRenderingContext2D | null = null;
let scratchCanvas: HTMLCanvasElement | null = null;
let scratchCtx: CanvasRenderingContext2D | null = null;
let deepCanvas: HTMLCanvasElement | null = null;
let deepCtx: CanvasRenderingContext2D | null = null;
let maskCanvas: HTMLCanvasElement | null = null;
let maskCtx: CanvasRenderingContext2D | null = null;
let loadedImage: HTMLImageElement | null = null;
let loadedSrc = "";
let loadToken = 0;
let rafId = 0;
let lastVideoDraw = 0;
let resizeObserver: ResizeObserver | null = null;
let observedCoverEl: HTMLElement | null = null;
let coverTransitionCleanup: (() => void) | null = null;
let boxWidth = 88;
let boxHeight = 88;
let coverRelLeft = 0;
let coverRelTop = 0;
let coverRelW = 0;
let coverRelH = 0;

/** 绑定或更新清晰封面舞台元素的尺寸与过渡监听，确保横屏模糊层始终与清晰封面像素对齐 */
const bindCoverElementObserver = (): void => {
  const nextEl = props.landscapeExtend ? (props.getCoverElement?.() ?? null) : null;
  if (nextEl === observedCoverEl) return;
  if (observedCoverEl && resizeObserver) {
    resizeObserver.unobserve(observedCoverEl);
  }
  coverTransitionCleanup?.();
  coverTransitionCleanup = null;
  observedCoverEl = nextEl;
  if (nextEl) {
    resizeObserver?.observe(nextEl);
    const onTransitionEnd = (e: TransitionEvent) => {
      if (e.target !== nextEl) return;
      syncCanvasSize();
      drawOnce();
    };
    nextEl.addEventListener("transitionend", onTransitionEnd);
    coverTransitionCleanup = () => nextEl.removeEventListener("transitionend", onTransitionEnd);
  }
};

/**
 * 同步微画布物理缓冲区宽高，并更新横屏清晰封面相对本画布的归一化矩形坐标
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
  if (props.landscapeExtend) {
    const coverEl = props.getCoverElement?.();
    if (coverEl) {
      const cRect = canvas.getBoundingClientRect();
      const sRect = coverEl.getBoundingClientRect();
      if (cRect.width > 0 && cRect.height > 0 && sRect.width > 0 && sRect.height > 0) {
        coverRelLeft = (sRect.left - cRect.left) / cRect.width;
        coverRelTop = (sRect.top - cRect.top) / cRect.height;
        coverRelW = sRect.width / cRect.width;
        coverRelH = sRect.height / cRect.height;
        return;
      }
    }
    coverRelLeft = 0;
    coverRelTop = 0;
    coverRelW = props.coverWidthRatio;
    coverRelH = props.coverHeightRatio;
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
 * @param needDeep - 是否需要第二离屏缓冲（竖屏双段迷雾与横屏合一双层合成需要）
 * @param needMask - 是否需要第三离屏蒙版缓冲（横屏合一双层 alpha 整形需要）
 * @returns 离屏上下文是否就绪
 */
const ensureOffscreen = (
  width: number,
  height: number,
  needDeep: boolean,
  needMask = false,
): boolean => {
  if (!scratchCanvas) {
    scratchCanvas = document.createElement("canvas");
    scratchCtx = scratchCanvas.getContext("2d", { alpha: false });
  }
  if (!scratchCtx) return false;
  if (scratchCanvas.width !== width || scratchCanvas.height !== height) {
    scratchCanvas.width = width;
    scratchCanvas.height = height;
  }
  if (needDeep) {
    if (!deepCanvas) {
      deepCanvas = document.createElement("canvas");
      deepCtx = deepCanvas.getContext("2d");
    }
    if (!deepCtx) return false;
    if (deepCanvas.width !== width || deepCanvas.height !== height) {
      deepCanvas.width = width;
      deepCanvas.height = height;
    }
  }
  if (needMask) {
    if (!maskCanvas) {
      maskCanvas = document.createElement("canvas");
      maskCtx = maskCanvas.getContext("2d");
    }
    if (!maskCtx) return false;
    if (maskCanvas.width !== width || maskCanvas.height !== height) {
      maskCanvas.width = width;
      maskCanvas.height = height;
    }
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
  if (!ensureOffscreen(cw, ch, true) || !scratchCanvas || !scratchCtx || !deepCanvas || !deepCtx) {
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
 * 横屏沉浸单一合成画布绘制（将中层柔焦与深层光晕反射合二为一，彻底消除双全屏 CSS mask-composite 合成开销）：
 * 1) 按清晰封面真实像素边界做四周/底部/右侧无缝镜像延展；
 * 2) 深模糊反射层（等效 42–55px）：贴紧封面右彩窗单调向右衰减至透明（绝无暗沟或突变亮斑），
 *    同时沿封面中轴向下椭圆形漫射暖金走廊光至播控键与音量条背后，左右底角保持透明露出深邃暗底；
 * 3) 中度暖柔焦层（等效 18–26px，高饱和不通闷）：平滑承接歌名/歌手重叠区（y: 52%→72%）与右缘羽化（x: 41%→56%），
 *    无水平截断边、无发灰暗带，单次 GPU 双线性拉伸合成即可呈现完整四区层次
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
  ctx ??= canvas.getContext("2d", { alpha: true });
  if (!ctx) return;

  const cw = canvas.width;
  const ch = canvas.height;
  if (
    !ensureOffscreen(cw, ch, true, true) ||
    !scratchCanvas ||
    !scratchCtx ||
    !deepCanvas ||
    !deepCtx ||
    !maskCanvas ||
    !maskCtx
  ) {
    return;
  }

  const coverX = Math.max(0, Math.round(cw * coverRelLeft));
  const coverY = Math.max(0, Math.round(ch * coverRelTop));
  const coverW = Math.max(12, Math.min(cw - coverX, Math.round(cw * coverRelW)));
  const coverH = Math.max(12, Math.min(ch - coverY, Math.round(ch * coverRelH)));
  const rightX = coverX + coverW;
  const bottomY = coverY + coverH;
  const extRight = Math.max(0, cw - rightX);
  const extBottom = Math.max(0, ch - bottomY);
  const { sx, sy, sw, sh } = computeCoverCrop(srcW, srcH, coverW, coverH);

  scratchCtx.save();
  scratchCtx.imageSmoothingEnabled = true;
  scratchCtx.imageSmoothingQuality = "medium";

  // 1) 主体区域与清晰封面逐像素对齐
  scratchCtx.drawImage(source, sx, sy, sw, sh, coverX, coverY, coverW, coverH);

  // 2) 若顶部存在微留白，向上镜像补齐顶部边缘
  if (coverY > 0) {
    const topSliceH = sh * 0.25;
    scratchCtx.save();
    scratchCtx.translate(0, coverY);
    scratchCtx.scale(1, -1);
    scratchCtx.drawImage(source, sx, sy, sw, topSliceH, coverX, 0, coverW, coverY);
    scratchCtx.restore();
  }

  // 3) 底部镜像延展中轴暖光至播控区底端
  if (extBottom > 0) {
    const bottomSliceH = sh * 0.56;
    const bottomSrcY = sy + sh - bottomSliceH;
    scratchCtx.save();
    scratchCtx.translate(0, bottomY + extBottom);
    scratchCtx.scale(1, -1);
    scratchCtx.drawImage(source, sx, bottomSrcY, sw, bottomSliceH, coverX, 0, coverW, extBottom);
    scratchCtx.restore();
  }

  // 4) 左侧极窄缩进带水平镜像补齐，保证左缘饱满温暖无黑边或发灰空隙
  if (coverX > 0) {
    const leftSampleW = Math.max(2, Math.round(coverW * 0.26));
    scratchCtx.save();
    scratchCtx.translate(coverX, 0);
    scratchCtx.scale(-1, 1);
    scratchCtx.drawImage(scratchCanvas, coverX, 0, leftSampleW, ch, 0, 0, coverX, ch);
    scratchCtx.restore();
  }

  // 5) 右侧水平镜像延展封面右缘彩窗光源至整个漫射反射区
  if (extRight > 0) {
    const rightSampleW = Math.max(4, Math.round(coverW * 0.42));
    scratchCtx.save();
    scratchCtx.translate(rightX + extRight, 0);
    scratchCtx.scale(-1, 1);
    scratchCtx.drawImage(
      scratchCanvas,
      Math.max(0, rightX - rightSampleW),
      0,
      rightSampleW,
      ch,
      0,
      0,
      extRight,
      ch,
    );
    scratchCtx.restore();
  }
  scratchCtx.restore();

  const leftRatio = Math.min(0.2, Math.max(0, coverX / cw));
  const rightRatio = Math.min(0.92, Math.max(0.3, rightX / cw));
  const bottomRatio = Math.min(0.92, Math.max(0.45, bottomY / ch));
  const coverCenterX = coverX + coverW * 0.5;

  // ========== 阶段 A：深模糊反射层（等效 45–56px CSS：右彩窗单调向外衰减光晕 + 下半屏中轴暖金走廊光柱） ==========
  const deepBlur = Math.max(3.4, props.blurPx);
  const deepBleed = Math.ceil(deepBlur * 2.1) + 2;
  deepCtx.save();
  deepCtx.globalCompositeOperation = "source-over";
  deepCtx.clearRect(0, 0, cw, ch);
  deepCtx.imageSmoothingEnabled = true;
  deepCtx.imageSmoothingQuality = "medium";
  deepCtx.filter = `blur(${deepBlur.toFixed(2)}px) saturate(1.14) brightness(0.96)`;
  deepCtx.drawImage(
    scratchCanvas,
    0,
    0,
    cw,
    ch,
    -deepBleed,
    -deepBleed,
    cw + deepBleed * 2,
    ch + deepBleed * 2,
  );
  deepCtx.restore();

  // 构造深模糊层透明蒙版：右上半从右彩窗平滑向右单调归零（不渗入右下形成浊雾），中轴椭圆暖光向下伸展至播控与音量条背后
  maskCtx.save();
  maskCtx.globalCompositeOperation = "source-over";
  maskCtx.clearRect(0, 0, cw, ch);
  const rightGlowH = maskCtx.createLinearGradient(0, 0, cw, 0);
  rightGlowH.addColorStop(0, "rgba(255, 255, 255, 0.42)");
  rightGlowH.addColorStop(Math.min(0.14, leftRatio + 0.04), "rgba(255, 255, 255, 0.90)");
  rightGlowH.addColorStop(rightRatio, "rgba(255, 255, 255, 0.86)");
  rightGlowH.addColorStop(
    Math.min(1, rightRatio + (1 - rightRatio) * 0.24),
    "rgba(255, 255, 255, 0.56)",
  );
  rightGlowH.addColorStop(
    Math.min(1, rightRatio + (1 - rightRatio) * 0.5),
    "rgba(255, 255, 255, 0.24)",
  );
  rightGlowH.addColorStop(
    Math.min(1, rightRatio + (1 - rightRatio) * 0.76),
    "rgba(255, 255, 255, 0.06)",
  );
  rightGlowH.addColorStop(1, "rgba(255, 255, 255, 0)");
  maskCtx.fillStyle = rightGlowH;
  maskCtx.fillRect(0, 0, cw, ch);

  maskCtx.globalCompositeOperation = "destination-in";
  const rightGlowV = maskCtx.createLinearGradient(0, 0, 0, ch);
  rightGlowV.addColorStop(0, "rgba(255, 255, 255, 0.94)");
  rightGlowV.addColorStop(bottomRatio * 0.82, "rgba(255, 255, 255, 1)");
  rightGlowV.addColorStop(Math.min(1, bottomRatio * 1.04), "rgba(255, 255, 255, 0.36)");
  rightGlowV.addColorStop(Math.min(1, bottomRatio * 1.24), "rgba(255, 255, 255, 0.06)");
  rightGlowV.addColorStop(1, "rgba(255, 255, 255, 0)");
  maskCtx.fillStyle = rightGlowV;
  maskCtx.fillRect(0, 0, cw, ch);

  // 中轴向下延伸的暖金走廊光柱（仅柔和照亮播控键与音量条背后，左右底角留给深邃暗琥珀底色）
  maskCtx.globalCompositeOperation = "source-over";
  const aisleCy = bottomY + extBottom * 0.2;
  const aisleRx = Math.max(8, coverW * 0.52);
  const aisleRy = Math.max(10, ch * 0.44);
  maskCtx.save();
  maskCtx.translate(coverCenterX, aisleCy);
  maskCtx.scale(aisleRx, aisleRy);
  const aisleGrad = maskCtx.createRadialGradient(0, 0, 0, 0, 0, 1);
  aisleGrad.addColorStop(0, "rgba(255, 255, 255, 0.56)");
  aisleGrad.addColorStop(0.45, "rgba(255, 255, 255, 0.34)");
  aisleGrad.addColorStop(0.78, "rgba(255, 255, 255, 0.10)");
  aisleGrad.addColorStop(1, "rgba(255, 255, 255, 0)");
  maskCtx.fillStyle = aisleGrad;
  maskCtx.fillRect(-1, -1, 2, 2);
  maskCtx.restore();
  maskCtx.restore();

  deepCtx.save();
  deepCtx.globalCompositeOperation = "destination-in";
  deepCtx.drawImage(maskCanvas, 0, 0);
  deepCtx.restore();

  ctx.save();
  ctx.globalCompositeOperation = "source-over";
  ctx.clearRect(0, 0, cw, ch);
  ctx.drawImage(deepCanvas, 0, 0);
  ctx.restore();

  // ========== 阶段 B：中度暖柔焦重叠层（等效 20–24px CSS：承接歌名/歌手 y: 52%→72% 与右彩窗羽化 x: 41%→56%，高饱和通透不发灰） ==========
  const midBlur = 1.6;
  const midBleed = Math.ceil(midBlur * 2.2) + 2;
  deepCtx.save();
  deepCtx.globalCompositeOperation = "source-over";
  deepCtx.clearRect(0, 0, cw, ch);
  deepCtx.imageSmoothingEnabled = true;
  deepCtx.imageSmoothingQuality = "medium";
  deepCtx.filter = `blur(${midBlur.toFixed(2)}px) saturate(1.08) brightness(0.99)`;
  deepCtx.drawImage(
    scratchCanvas,
    0,
    0,
    cw,
    ch,
    -midBleed,
    -midBleed,
    cw + midBleed * 2,
    ch + midBleed * 2,
  );
  deepCtx.filter = "none";
  deepCtx.globalCompositeOperation = "destination-in";

  const midMaskH = deepCtx.createLinearGradient(0, 0, cw, 0);
  midMaskH.addColorStop(0, "rgba(255, 255, 255, 0.56)");
  midMaskH.addColorStop(Math.min(0.14, leftRatio + 0.04), "rgba(255, 255, 255, 1)");
  midMaskH.addColorStop(Math.max(0.2, rightRatio * 0.94), "rgba(255, 255, 255, 1)");
  midMaskH.addColorStop(Math.min(1, rightRatio + 0.05), "rgba(255, 255, 255, 0.80)");
  midMaskH.addColorStop(Math.min(1, rightRatio + 0.12), "rgba(255, 255, 255, 0.44)");
  midMaskH.addColorStop(Math.min(1, rightRatio + 0.19), "rgba(255, 255, 255, 0.14)");
  midMaskH.addColorStop(Math.min(1, rightRatio + 0.25), "rgba(255, 255, 255, 0)");
  midMaskH.addColorStop(1, "rgba(255, 255, 255, 0)");
  deepCtx.fillStyle = midMaskH;
  deepCtx.fillRect(0, 0, cw, ch);

  const midMaskV = deepCtx.createLinearGradient(0, 0, 0, ch);
  midMaskV.addColorStop(0, "rgba(255, 255, 255, 0.92)");
  midMaskV.addColorStop(bottomRatio * 0.9, "rgba(255, 255, 255, 1)");
  midMaskV.addColorStop(Math.min(1, bottomRatio * 1.02), "rgba(255, 255, 255, 0.56)");
  midMaskV.addColorStop(Math.min(1, bottomRatio * 1.13), "rgba(255, 255, 255, 0.16)");
  midMaskV.addColorStop(Math.min(1, bottomRatio * 1.24), "rgba(255, 255, 255, 0)");
  midMaskV.addColorStop(1, "rgba(255, 255, 255, 0)");
  deepCtx.fillStyle = midMaskV;
  deepCtx.fillRect(0, 0, cw, ch);
  deepCtx.restore();

  ctx.save();
  ctx.globalCompositeOperation = "source-over";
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
  bindCoverElementObserver();
  syncCanvasSize();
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
    for (const entry of entries) {
      if (entry.target === canvas) {
        const cr = entry.contentRect;
        if (cr.width > 0 && cr.height > 0) {
          boxWidth = cr.width;
          boxHeight = cr.height;
        }
      }
    }
    syncCanvasSize();
    drawOnce();
  });
  resizeObserver.observe(canvas);
  bindCoverElementObserver();
  syncCanvasSize();
  syncPlayback();
});

onBeforeUnmount(() => {
  loadToken++;
  stopLoop();
  coverTransitionCleanup?.();
  coverTransitionCleanup = null;
  observedCoverEl = null;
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
  if (maskCanvas) {
    maskCanvas.width = 0;
    maskCanvas.height = 0;
    maskCanvas = null;
    maskCtx = null;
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
