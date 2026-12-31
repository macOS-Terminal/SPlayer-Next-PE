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
/** 横屏全屏光学渐进毛玻璃画布最长边像素（224px 仅 ~38k 像素，静态 0ms/帧、动态 <0.25ms，保住真实光学质感与 55–60 FPS） */
const MAX_LANDSCAPE_EDGE_SIDE = 224;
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
    scratchCtx = scratchCanvas.getContext("2d");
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
 * 1:1 对齐 iPadOS Apple Music（Oasis *The Turning* / 周杰伦 *那天下雨了*）左、下、右三边自然光学融合：
 * - 左缘（x≈0%→5.5%）：补齐真实向外扩展的高斯柔焦，让亮天色/彩窗柔和化入底层流体背景，彻底消除硬切感；
 * - 下缘（y≈55%→73%）：中度光学毛玻璃（blur≈16–18px，高保真保留红苹果/金色走廊色相）紧贴歌名与歌手背后柔化，
 *   再经重度柔焦在进度条下方丝滑溶入动态流体背景；
 * - 右缘（x≈38%→58%）：使用原画右侧镜像延拓缓冲生成宽幅渐变大气散景光晕（blur≈42–50px），
 *   自然越过间奏三点溶入 AMLL v12 动态背景，无拉伸条纹、无竖向断层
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
  const edgePad = 14;
  const swBuf = cw + edgePad;
  const shBuf = ch + edgePad;
  if (!ensureOffscreen(swBuf, shBuf, false) || !scratchCanvas || !scratchCtx) {
    return;
  }
  if (!deepCanvas) {
    deepCanvas = document.createElement("canvas");
    deepCtx = deepCanvas.getContext("2d");
  }
  if (!deepCtx) return;
  if (deepCanvas.width !== cw || deepCanvas.height !== ch) {
    deepCanvas.width = cw;
    deepCanvas.height = ch;
  }

  const coverX = Math.max(0, Math.round(cw * coverRelLeft));
  const coverY = Math.max(0, Math.round(ch * coverRelTop));
  const coverW = Math.max(12, Math.min(cw - coverX, Math.round(cw * coverRelW)));
  const coverH = Math.max(12, Math.min(ch - coverY, Math.round(ch * coverRelH)));
  const rightX = coverX + coverW;
  const bottomY = coverY + coverH;
  const bufCoverX = coverX + edgePad;
  const bufCoverY = coverY + edgePad;
  const bufRightX = rightX + edgePad;
  const bufBottomY = bottomY + edgePad;

  const { sx, sy, sw, sh } = computeCoverCrop(srcW, srcH, coverW, coverH, props.objectPosY);

  // 离屏拼装带左/顶 14px 镜像扩边的完整光学模糊源：
  // 即使 coverX=0 贴齐左缘，左/顶两侧仍有真实原画镜像像素供高斯核采样，杜绝边缘采到透明黑发暗发灰
  scratchCtx.save();
  scratchCtx.clearRect(0, 0, swBuf, shBuf);
  scratchCtx.imageSmoothingEnabled = true;
  scratchCtx.imageSmoothingQuality = "medium";

  // 1. 主体与清晰封面 1:1 对齐（整体偏移 edgePad 以保留左/顶扩边）
  scratchCtx.drawImage(source, sx, sy, sw, sh, bufCoverX, bufCoverY, coverW, coverH);

  // 2. 左缘水平镜像延拓至 bufX = 0（含左侧 14px 高斯防黑边扩区）
  if (bufCoverX > 0) {
    const sampleL = Math.min(coverW, Math.max(6, Math.round(coverW * 0.16)));
    scratchCtx.save();
    scratchCtx.translate(bufCoverX, 0);
    scratchCtx.scale(-1, 1);
    scratchCtx.drawImage(
      scratchCanvas,
      bufCoverX,
      bufCoverY,
      sampleL,
      coverH,
      0,
      bufCoverY,
      bufCoverX,
      coverH,
    );
    scratchCtx.restore();
  }

  // 3. 右缘水平镜像延拓约 16% 视口宽，为右缘宽幅散景光晕提供丰满同源色彩
  const edgePadR = Math.min(swBuf - bufRightX, Math.max(14, Math.round(cw * 0.16)));
  if (edgePadR > 0) {
    const sampleR = Math.min(coverW, Math.max(8, Math.round(coverW * 0.24)));
    scratchCtx.save();
    scratchCtx.translate(bufRightX + edgePadR, 0);
    scratchCtx.scale(-1, 1);
    scratchCtx.drawImage(
      scratchCanvas,
      Math.max(0, bufRightX - sampleR),
      bufCoverY,
      sampleR,
      coverH,
      0,
      bufCoverY,
      edgePadR,
      coverH,
    );
    scratchCtx.restore();
  }

  // 4. 顶缘垂直镜像延拓至 bufY = 0，消除顶部边界高斯采样发暗
  const spanW = Math.min(swBuf, bufRightX + edgePadR);
  if (bufCoverY > 0) {
    const sampleT = Math.min(coverH, Math.max(6, Math.round(coverH * 0.14)));
    scratchCtx.save();
    scratchCtx.translate(0, bufCoverY);
    scratchCtx.scale(1, -1);
    scratchCtx.drawImage(scratchCanvas, 0, bufCoverY, spanW, sampleT, 0, 0, spanW, bufCoverY);
    scratchCtx.restore();
  }

  // 5. 底缘垂直镜像延拓约 10% 视口高，保证歌名/歌手至进度条背后光学散景延展自然不发黑
  const edgePadB = Math.min(shBuf - bufBottomY, Math.max(10, Math.round(ch * 0.1)));
  if (edgePadB > 0) {
    const sampleB = Math.min(coverH, Math.max(6, Math.round(coverH * 0.2)));
    scratchCtx.save();
    scratchCtx.translate(0, bufBottomY + edgePadB);
    scratchCtx.scale(1, -1);
    scratchCtx.drawImage(
      scratchCanvas,
      0,
      Math.max(0, bufBottomY - sampleB),
      spanW,
      sampleB,
      0,
      0,
      spanW,
      edgePadB,
    );
    scratchCtx.restore();
  }
  scratchCtx.restore();

  // 全屏归一化锚点
  const leftRel = Math.min(0.1, Math.max(0, coverX / cw));
  const rightRel = Math.min(0.54, Math.max(0.36, rightX / cw));
  const titleY = Math.min(0.65, Math.max(0.55, controlsTopRel));

  // 第一级：宽幅大气柔焦溶底层（224px 画布下 blur 9.6px ≈ 54px 光学散景），
  // 承担左缘满幅暖光、底缘向进度条以下过渡以及右缘跨过间奏三点融入 AMLL 背景的无缝融合
  const deepBlur = Math.max(9.6, props.blurPx * 4.8);
  ctx.save();
  ctx.globalCompositeOperation = "source-over";
  ctx.clearRect(0, 0, cw, ch);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "medium";
  ctx.filter = `blur(${deepBlur.toFixed(2)}px) saturate(1.12) brightness(0.92)`;
  ctx.drawImage(scratchCanvas, -edgePad, -edgePad, swBuf, shBuf);
  ctx.filter = "none";
  ctx.globalCompositeOperation = "destination-in";

  // 水平柔出：左缘彻底让出最左侧实时动态流体背景（x=0 仅留极轻暖晕衔接，清晰展现左侧流体流动感），右缘紧凑缓出溶入背景
  const deepH = ctx.createLinearGradient(0, 0, cw, 0);
  deepH.addColorStop(0, "rgba(255, 255, 255, 0.06)");
  deepH.addColorStop(Math.max(0.016, leftRel * 0.65), "rgba(255, 255, 255, 0.32)");
  deepH.addColorStop(Math.min(0.12, leftRel + 0.025), "rgba(255, 255, 255, 0.78)");
  deepH.addColorStop(Math.min(0.16, leftRel + 0.065), "rgba(255, 255, 255, 1)");
  deepH.addColorStop(Math.max(0.28, rightRel - 0.1), "rgba(255, 255, 255, 1)");
  deepH.addColorStop(Math.min(0.51, rightRel - 0.035), "rgba(255, 255, 255, 0.72)");
  deepH.addColorStop(Math.min(0.555, rightRel + 0.015), "rgba(255, 255, 255, 0.34)");
  deepH.addColorStop(Math.min(0.6, rightRel + 0.06), "rgba(255, 255, 255, 0.11)");
  deepH.addColorStop(Math.min(0.645, rightRel + 0.105), "rgba(255, 255, 255, 0.02)");
  deepH.addColorStop(Math.min(0.685, rightRel + 0.14), "rgba(255, 255, 255, 0)");
  deepH.addColorStop(1, "rgba(255, 255, 255, 0)");
  ctx.fillStyle = deepH;
  ctx.fillRect(0, 0, cw, ch);

  // 垂直柔出：顶部满不透明度衔接，下方跨歌名/歌手/进度条长缓动消融（y≈58%→78%），消除浅亮封面的底部光坎
  const deepV = ctx.createLinearGradient(0, 0, 0, ch);
  deepV.addColorStop(0, "rgba(255, 255, 255, 0.98)");
  deepV.addColorStop(Math.min(0.62, titleY + 0.005), "rgba(255, 255, 255, 0.92)");
  deepV.addColorStop(Math.min(0.68, titleY + 0.055), "rgba(255, 255, 255, 0.52)");
  deepV.addColorStop(Math.min(0.735, titleY + 0.105), "rgba(255, 255, 255, 0.18)");
  deepV.addColorStop(Math.min(0.785, titleY + 0.15), "rgba(255, 255, 255, 0.04)");
  deepV.addColorStop(Math.min(0.83, titleY + 0.19), "rgba(255, 255, 255, 0)");
  deepV.addColorStop(1, "rgba(255, 255, 255, 0)");
  ctx.fillStyle = deepV;
  ctx.fillRect(0, 0, cw, ch);

  // 柔和椭圆角部柔化：居中对齐封面中轴，消除左右下角水平×垂直梯度相交的方角感
  ctx.save();
  const ellCx = coverX + coverW * 0.46;
  const ellCy = coverY + coverH * 0.36;
  const ellRx = Math.max(coverW * 0.94, cw * 0.42);
  const ellRy = Math.max(coverH * 0.92, ch * 0.62);
  ctx.translate(ellCx, ellCy);
  ctx.scale(ellRx, ellRy);
  const cornerMask = ctx.createRadialGradient(0, 0, 0.68, 0, 0, 1.12);
  cornerMask.addColorStop(0, "rgba(255, 255, 255, 1)");
  cornerMask.addColorStop(0.64, "rgba(255, 255, 255, 0.9)");
  cornerMask.addColorStop(0.88, "rgba(255, 255, 255, 0.36)");
  cornerMask.addColorStop(1, "rgba(255, 255, 255, 0)");
  ctx.fillStyle = cornerMask;
  ctx.fillRect(-3, -3, 6, 6);
  ctx.restore();
  ctx.restore();

  // 第二级：真实光学毛玻璃层（224px 画布下 blur 3.1px ≈ 17–19px Apple Music 渐进模糊），
  // 紧贴左缘、歌名/歌手背后（y≈54%→67%）与右缘过渡带（x≈37%→50%）保留饱满通透的原画色彩结构
  const midBlur = Math.max(3.1, props.blurPx * 1.55);
  deepCtx.save();
  deepCtx.globalCompositeOperation = "source-over";
  deepCtx.clearRect(0, 0, cw, ch);
  deepCtx.imageSmoothingEnabled = true;
  deepCtx.imageSmoothingQuality = "medium";
  deepCtx.filter = `blur(${midBlur.toFixed(2)}px) saturate(1.16) brightness(0.97)`;
  deepCtx.drawImage(scratchCanvas, -edgePad, -edgePad, swBuf, shBuf);
  deepCtx.filter = "none";
  deepCtx.globalCompositeOperation = "destination-in";

  // 中度毛玻璃水平柔出：左缘从 x=0 彻底归零露出实时流体背景，经封面左缘平滑渐强至饱满光学柔焦，右缘衔接宽幅溶底层
  const midH = deepCtx.createLinearGradient(0, 0, cw, 0);
  midH.addColorStop(0, "rgba(255, 255, 255, 0)");
  midH.addColorStop(Math.max(0.008, leftRel * 0.55), "rgba(255, 255, 255, 0.16)");
  midH.addColorStop(Math.min(0.1, leftRel + 0.018), "rgba(255, 255, 255, 0.64)");
  midH.addColorStop(Math.min(0.14, leftRel + 0.058), "rgba(255, 255, 255, 1)");
  midH.addColorStop(Math.max(0.3, rightRel - 0.085), "rgba(255, 255, 255, 1)");
  midH.addColorStop(Math.min(0.51, rightRel - 0.025), "rgba(255, 255, 255, 0.68)");
  midH.addColorStop(Math.min(0.545, rightRel + 0.01), "rgba(255, 255, 255, 0.24)");
  midH.addColorStop(Math.min(0.58, rightRel + 0.04), "rgba(255, 255, 255, 0.04)");
  midH.addColorStop(Math.min(0.605, rightRel + 0.06), "rgba(255, 255, 255, 0)");
  midH.addColorStop(1, "rgba(255, 255, 255, 0)");
  deepCtx.fillStyle = midH;
  deepCtx.fillRect(0, 0, cw, ch);

  // 中度毛玻璃垂直柔出：完整覆盖歌名与歌手名区（y≈54%→67%），抵达进度条时平缓让位给底层重度柔焦
  const midV = deepCtx.createLinearGradient(0, 0, 0, ch);
  midV.addColorStop(0, "rgba(255, 255, 255, 1)");
  midV.addColorStop(Math.min(0.64, titleY + 0.025), "rgba(255, 255, 255, 0.96)");
  midV.addColorStop(Math.min(0.68, titleY + 0.06), "rgba(255, 255, 255, 0.52)");
  midV.addColorStop(Math.min(0.72, titleY + 0.095), "rgba(255, 255, 255, 0.14)");
  midV.addColorStop(Math.min(0.76, titleY + 0.125), "rgba(255, 255, 255, 0)");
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
