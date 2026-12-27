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
    /** 获取当前清晰封面舞台 DOM，用于按真实像素边界对齐横屏底层渐进柔焦画布 */
    getCoverElement?: () => HTMLElement | null;
    /** 获取横屏左侧播控栏 DOM，用于将底部柔焦过渡精确锚定到歌名/歌手行 */
    getControlsElement?: () => HTMLElement | null;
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
    getControlsElement: undefined,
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
/** 竖屏延展迷雾画布最长边像素 */
const MAX_MIST_SIDE = 96;
/** 横屏全屏三层渐进柔焦画布最长边像素（96px 全屏低分辨率仅 ~7.5k 像素，兼顾丝绒散景与 48–60 FPS） */
const MAX_LANDSCAPE_EDGE_SIDE = 96;
/** 动态封面边缘模糊层刷新间隔（~6fps 柔焦过渡与肉眼 60fps 无差，进一步降低视频帧回读开销） */
const VIDEO_REDRAW_INTERVAL_MS = 160;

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
let observedCoverEl: HTMLElement | null = null;
let coverTransitionCleanup: (() => void) | null = null;
let boxWidth = 88;
let boxHeight = 88;
let coverRelLeft = 0;
let coverRelTop = 0;
let coverRelW = 0;
let coverRelH = 0;
/** 播控栏顶缘相对全屏画布高度的归一化位置，用于将中度毛玻璃柔焦峰值精确锚定在歌名/歌手行背后 */
let controlsTopRel = 0.6;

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
  const maxSide = props.extendMist
    ? MAX_MIST_SIDE
    : props.landscapeExtend
      ? MAX_LANDSCAPE_EDGE_SIDE
      : MAX_CANVAS_SIDE;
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
    const cRect = canvas.getBoundingClientRect();
    const coverEl = props.getCoverElement?.();
    const controlsEl = props.getControlsElement?.();
    if (cRect.width > 0 && cRect.height > 0) {
      if (controlsEl) {
        const ctrlRect = controlsEl.getBoundingClientRect();
        if (ctrlRect.width > 0 && ctrlRect.height > 0) {
          controlsTopRel = Math.min(
            0.78,
            Math.max(0.46, (ctrlRect.top - cRect.top) / cRect.height),
          );
        }
      }
      if (coverEl) {
        const sRect = coverEl.getBoundingClientRect();
        if (sRect.width > 0 && sRect.height > 0) {
          coverRelLeft = (sRect.left - cRect.left) / cRect.width;
          coverRelTop = (sRect.top - cRect.top) / cRect.height;
          coverRelW = sRect.width / cRect.width;
          coverRelH = sRect.height / cRect.height;
          return;
        }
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
 * @param posY - 垂直取景锚点（0~1），未传时回落至 props.objectPosY
 * @returns 源裁切矩形 { sx, sy, sw, sh }
 */
const computeCoverCrop = (
  srcW: number,
  srcH: number,
  destW: number,
  destH: number,
  posY = props.objectPosY,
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
    sy = (srcH - sh) * posY;
  }
  return { sx, sy, sw, sh };
};

/**
 * 确保离屏复用画布存在且尺寸与主画布同步（零每帧分配）
 * @param width - 目标宽度
 * @param height - 目标高度
 * @param needDeep - 是否需要第二离屏缓冲（竖屏双段迷雾需要）
 * @returns 离屏上下文是否就绪
 */
const ensureOffscreen = (width: number, height: number, needDeep: boolean): boolean => {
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
 * 横屏沉浸全屏双级渐进柔焦绘制（位于清晰封面之下、铺满全屏 inset: 0 彻底消除任何容器硬边）：
 * 配合上层清晰封面（y≈47%→62% 平滑归 0）组成三层渐进毛玻璃交叉融合：
 * - 重度柔化溶底层（blur≈4.6px 等效 36–48px，saturate 1.15）：跨 x≈0.5%→64%、y≈0%→84% 长缓动淡出融入流体底，
 *   所有渐变在到达全屏边界前提前 15%–35% 归零，杜绝任何 x≈55% 竖杠或 y≈68% 横杠；
 * - 中度毛玻璃散景层（blur≈2.0px 等效 15–20px，saturate 1.22）：在歌名/歌手行（y≈46%→72%，峰值 56%–62%）
 *   将木椅竖条与白衬衫褶皱化为通透饱和的光学柔焦，不压灰不发脏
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
  if (coverRelW <= 0 || coverRelH <= 0) syncCanvasSize();
  ctx ??= canvas.getContext("2d", { alpha: true });
  if (!ctx) return;

  const cw = canvas.width;
  const ch = canvas.height;
  if (!ensureOffscreen(cw, ch, true) || !scratchCanvas || !scratchCtx || !deepCanvas || !deepCtx) {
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

  const { sx, sy, sw, sh } = computeCoverCrop(srcW, srcH, coverW, coverH, props.objectPosY);

  scratchCtx.save();
  scratchCtx.imageSmoothingEnabled = true;
  scratchCtx.imageSmoothingQuality = "medium";

  // 主体与清晰封面像素对齐
  scratchCtx.drawImage(source, sx, sy, sw, sh, coverX, coverY, coverW, coverH);

  // 向右、向下与向左延展近缘像素供大半径模糊核采样，避免边界黑边或整幅镜像光柱
  if (extRight > 0) {
    const sampleW = Math.max(3, Math.round(coverW * 0.18));
    scratchCtx.drawImage(
      scratchCanvas,
      Math.max(0, rightX - sampleW),
      coverY,
      sampleW,
      coverH,
      rightX,
      coverY,
      extRight,
      coverH,
    );
  }
  if (extBottom > 0) {
    const sampleH = Math.max(3, Math.round(coverH * 0.24));
    scratchCtx.drawImage(
      scratchCanvas,
      0,
      Math.max(0, bottomY - sampleH),
      cw,
      sampleH,
      0,
      bottomY,
      cw,
      extBottom,
    );
  }
  if (coverX > 0) {
    const sampleW = Math.max(2, Math.round(coverW * 0.1));
    scratchCtx.drawImage(scratchCanvas, coverX, 0, sampleW, ch, 0, 0, coverX, ch);
  }
  scratchCtx.restore();

  // 计算全屏归一化锚点，所有水平与垂直缓动遮罩均在画布边界内大幅提前归零
  const leftRel = Math.min(0.12, Math.max(0, coverX / cw));
  const rightRel = Math.min(0.56, Math.max(0.36, rightX / cw));
  const titleY = Math.min(0.7, Math.max(0.54, controlsTopRel));

  // 第一级：重度柔化溶底层（等效 36–48px 柔雾，跨 x≈0.5%→64%、y≈0%→84% 平滑融进全局流体背景）
  const deepBlur = Math.max(4.4, props.blurPx * 2.2);
  const deepBleed = Math.ceil(deepBlur * 1.9) + 3;
  ctx.save();
  ctx.globalCompositeOperation = "source-over";
  ctx.clearRect(0, 0, cw, ch);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "medium";
  ctx.filter = `blur(${deepBlur.toFixed(2)}px) saturate(1.15) brightness(0.98)`;
  ctx.drawImage(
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
  ctx.filter = "none";
  ctx.globalCompositeOperation = "destination-in";

  // 重度层水平 8 段三次缓动（左缘从 0 柔和升起，右缘从 x≈36% 起跨 28vw 平滑衰减至 x≈64% 完全归零）
  const deepLeftFull = Math.max(0.068, leftRel + 0.056);
  const deepRightHold = Math.min(rightRel - 0.04, Math.max(deepLeftFull + 0.04, rightRel - 0.12));
  const deepRightSoft = Math.min(rightRel - 0.015, Math.max(deepRightHold + 0.02, rightRel - 0.06));
  const deepH = ctx.createLinearGradient(0, 0, cw, 0);
  deepH.addColorStop(0, "rgba(255, 255, 255, 0)");
  deepH.addColorStop(Math.max(0.012, leftRel * 0.6), "rgba(255, 255, 255, 0.08)");
  deepH.addColorStop(Math.max(0.032, leftRel + 0.022), "rgba(255, 255, 255, 0.45)");
  deepH.addColorStop(deepLeftFull, "rgba(255, 255, 255, 1)");
  deepH.addColorStop(deepRightHold, "rgba(255, 255, 255, 1)");
  deepH.addColorStop(deepRightSoft, "rgba(255, 255, 255, 0.86)");
  deepH.addColorStop(rightRel, "rgba(255, 255, 255, 0.56)");
  deepH.addColorStop(Math.min(0.68, rightRel + 0.055), "rgba(255, 255, 255, 0.28)");
  deepH.addColorStop(Math.min(0.75, rightRel + 0.11), "rgba(255, 255, 255, 0.10)");
  deepH.addColorStop(Math.min(0.82, rightRel + 0.165), "rgba(255, 255, 255, 0.02)");
  deepH.addColorStop(Math.min(0.88, rightRel + 0.21), "rgba(255, 255, 255, 0)");
  deepH.addColorStop(1, "rgba(255, 255, 255, 0)");
  ctx.fillStyle = deepH;
  ctx.fillRect(0, 0, cw, ch);

  // 重度层垂直 8 段三次缓动（覆盖 y≈50%→84% 跨过进度条丝滑融进流体底，彻底消除 y≈68% 横杠）
  const deepV = ctx.createLinearGradient(0, 0, 0, ch);
  deepV.addColorStop(0, "rgba(255, 255, 255, 0.88)");
  deepV.addColorStop(0.035, "rgba(255, 255, 255, 1)");
  deepV.addColorStop(Math.max(0.46, titleY - 0.06), "rgba(255, 255, 255, 1)");
  deepV.addColorStop(Math.min(0.72, titleY + 0.03), "rgba(255, 255, 255, 0.84)");
  deepV.addColorStop(Math.min(0.78, titleY + 0.09), "rgba(255, 255, 255, 0.52)");
  deepV.addColorStop(Math.min(0.84, titleY + 0.15), "rgba(255, 255, 255, 0.22)");
  deepV.addColorStop(Math.min(0.9, titleY + 0.21), "rgba(255, 255, 255, 0.05)");
  deepV.addColorStop(Math.min(0.94, titleY + 0.25), "rgba(255, 255, 255, 0)");
  deepV.addColorStop(1, "rgba(255, 255, 255, 0)");
  ctx.fillStyle = deepV;
  ctx.fillRect(0, 0, cw, ch);
  ctx.restore();

  // 第二级：中度毛玻璃散景层（等效 15–20px，saturate 1.22），聚焦歌名/歌手行化开木椅与衬衫纹理同时保住光色
  const midBlur = Math.max(1.8, props.blurPx);
  const midBleed = Math.ceil(midBlur * 2.2) + 2;
  deepCtx.save();
  deepCtx.globalCompositeOperation = "source-over";
  deepCtx.clearRect(0, 0, cw, ch);
  deepCtx.imageSmoothingEnabled = true;
  deepCtx.imageSmoothingQuality = "medium";
  deepCtx.filter = `blur(${midBlur.toFixed(2)}px) saturate(1.22) brightness(1)`;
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

  // 中度层水平平滑羽化（紧贴清晰封面内外边缘，于 x≈57% 提前归零）
  const midLeftFull = Math.max(0.075, leftRel + 0.065);
  const midRightHold = Math.min(rightRel - 0.04, Math.max(midLeftFull + 0.04, rightRel - 0.11));
  const midRightSoft = Math.min(rightRel - 0.015, Math.max(midRightHold + 0.02, rightRel - 0.05));
  const midH = deepCtx.createLinearGradient(0, 0, cw, 0);
  midH.addColorStop(0, "rgba(255, 255, 255, 0)");
  midH.addColorStop(Math.max(0.015, leftRel * 0.8), "rgba(255, 255, 255, 0.05)");
  midH.addColorStop(Math.max(0.04, leftRel + 0.03), "rgba(255, 255, 255, 0.42)");
  midH.addColorStop(midLeftFull, "rgba(255, 255, 255, 1)");
  midH.addColorStop(midRightHold, "rgba(255, 255, 255, 1)");
  midH.addColorStop(midRightSoft, "rgba(255, 255, 255, 0.8)");
  midH.addColorStop(rightRel, "rgba(255, 255, 255, 0.44)");
  midH.addColorStop(Math.min(0.64, rightRel + 0.05), "rgba(255, 255, 255, 0.15)");
  midH.addColorStop(Math.min(0.7, rightRel + 0.1), "rgba(255, 255, 255, 0)");
  midH.addColorStop(1, "rgba(255, 255, 255, 0)");
  deepCtx.fillStyle = midH;
  deepCtx.fillRect(0, 0, cw, ch);

  // 中度层垂直 8 段缓动：在 y≈44% 起稳步承接清晰层淡出，于 y≈56%–62%（歌名/歌手行）达峰，再于 y≈74% 丝滑淡出
  const midV = deepCtx.createLinearGradient(0, 0, 0, ch);
  midV.addColorStop(0, "rgba(255, 255, 255, 0.88)");
  midV.addColorStop(0.035, "rgba(255, 255, 255, 1)");
  midV.addColorStop(Math.max(0.46, titleY - 0.06), "rgba(255, 255, 255, 1)");
  midV.addColorStop(Math.min(0.66, titleY + 0.02), "rgba(255, 255, 255, 0.94)");
  midV.addColorStop(Math.min(0.71, titleY + 0.06), "rgba(255, 255, 255, 0.62)");
  midV.addColorStop(Math.min(0.76, titleY + 0.1), "rgba(255, 255, 255, 0.26)");
  midV.addColorStop(Math.min(0.81, titleY + 0.14), "rgba(255, 255, 255, 0.05)");
  midV.addColorStop(Math.min(0.85, titleY + 0.18), "rgba(255, 255, 255, 0)");
  midV.addColorStop(1, "rgba(255, 255, 255, 0)");
  deepCtx.fillStyle = midV;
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
