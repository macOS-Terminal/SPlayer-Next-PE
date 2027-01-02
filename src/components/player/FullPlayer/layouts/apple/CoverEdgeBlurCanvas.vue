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
    /** 响应式传入的当前激活动态封面视频元素（优先于 getVideo，确保切歌与变体切换即时绑定） */
    video?: HTMLVideoElement;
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
    video: undefined,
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
/** 竖屏延展迷雾画布最长边像素（128px 保持丝滑渐进柔焦层次，单帧 <0.15ms 稳住 60 FPS） */
const MAX_MIST_SIDE = 128;
/** 横屏全屏光学渐进毛玻璃画布最长边像素（240px 仅 ~40k 像素，静态 0ms/帧、动态 <0.25ms，保住深厚光学模糊与 55–60 FPS） */
const MAX_LANDSCAPE_EDGE_SIDE = 240;
/** 动态封面边缘模糊层刷新间隔（~30fps 紧跟动态视频逐帧起伏，224px 微画布单帧 <0.25ms，暂停/隐藏零回调） */
const VIDEO_REDRAW_INTERVAL_MS = 33;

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
let vfcId: number | undefined;
let vfcVideo: HTMLVideoElement | null = null;
let hasDrawnVideoFrame = false;
let lastVideoDraw = 0;
let resizeObserver: ResizeObserver | null = null;
let observedCoverEl: HTMLElement | null = null;
let observedControlsEl: HTMLElement | null = null;
let coverTransitionCleanup: (() => void) | null = null;
let viewportResizeCleanup: (() => void) | null = null;
let observedVideoEl: HTMLVideoElement | null = null;
let videoListenersCleanup: (() => void) | null = null;
let boxWidth = 88;
let boxHeight = 88;
let coverRelLeft = 0;
let coverRelTop = 0;
let coverRelW = 0;
let coverRelH = 0;
/** 播控栏顶缘相对全屏画布高度的归一化位置，用于将中度毛玻璃柔焦峰值精确锚定在歌名/歌手行背后 */
let controlsTopRel = 0.6;

/** 解析当前激活的动态封面视频元素 */
const resolveActiveVideo = (): HTMLVideoElement | undefined => props.video ?? props.getVideo?.();

/** 绑定或更新清晰封面舞台与播控栏 DOM 的尺寸及过渡监听，确保横屏模糊层在窗口缩放、高 DPI 与播控栏高度变化后始终像素对齐 */
const bindCoverElementObserver = (): void => {
  const nextEl = props.landscapeExtend ? (props.getCoverElement?.() ?? null) : null;
  if (nextEl !== observedCoverEl) {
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
  }
  const nextControls = props.landscapeExtend ? (props.getControlsElement?.() ?? null) : null;
  if (nextControls !== observedControlsEl) {
    if (observedControlsEl && resizeObserver) {
      resizeObserver.unobserve(observedControlsEl);
    }
    observedControlsEl = nextControls;
    if (nextControls) {
      resizeObserver?.observe(nextControls);
    }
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
 * 竖屏全高原画渐进模糊迷雾绘制（对齐 iOS 26 AM：如 Cruel World / NOKIA 沉浸封面）：
 * - 上方与清晰封面 1:1 像素对齐，竖版封面优先延展原画真实下半像素再平滑镜像补足；
 * - 47%→60%（歌名与歌手区）由中度光学柔焦（~22px CSS）迅速递进至深厚奶油高斯模糊（~58px CSS），
 *   彻底融化锐利衣褶/桌椅边缘同时保留原画左右明暗色韵；
 * - 64%→100% 将深厚柔焦迷雾顺滑延展至播控区后方，底部适度柔化透出实时流体背景，不死黑、不断层
 * @param source - 图片或视频元素
 * @param srcW - 源固有宽度
 * @param srcH - 源固有高度
 */
const drawExtendedMistFrame = (source: CanvasImageSource, srcW: number, srcH: number): void => {
  const canvas = canvasRef.value;
  if (!canvas || srcW <= 0 || srcH <= 0) return;
  ctx ??= canvas.getContext("2d", { alpha: true });
  if (!ctx) return;

  const cw = canvas.width;
  const ch = canvas.height;
  const edgePad = 12;
  const swBuf = cw + edgePad * 2;
  const shBuf = ch + edgePad * 2;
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

  const widthRatio = Math.min(1, Math.max(0.45, props.coverWidthRatio || 1));
  const coverW = Math.max(12, Math.round(cw * widthRatio));
  const coverX = Math.round((cw - coverW) * 0.5);
  const coverH = Math.max(12, Math.round(ch * props.coverHeightRatio));
  const bufX = coverX + edgePad;
  const bufY = edgePad;
  const { sx, sy, sw, sh } = computeCoverCrop(srcW, srcH, coverW, coverH, props.objectPosY);

  // 拼出带四周扩边的无接缝全高底图：优先读取 3:4 竖版原图在 coverH 之下的真实底部像素，余量平滑垂直镜像延展
  scratchCtx.save();
  scratchCtx.clearRect(0, 0, swBuf, shBuf);
  scratchCtx.imageSmoothingEnabled = true;
  scratchCtx.imageSmoothingQuality = "medium";
  scratchCtx.drawImage(source, sx, sy, sw, sh, bufX, bufY, coverW, coverH);

  const remainDestH = shBuf - (bufY + coverH);
  const remainSrcH = Math.max(0, srcH - (sy + sh));
  const realExtH =
    remainDestH > 0 && remainSrcH > 0.5 && sh > 0
      ? Math.min(remainDestH, Math.max(1, Math.round(remainSrcH * (coverH / sh))))
      : 0;
  if (realExtH > 0) {
    const usedSrcH = Math.min(remainSrcH, realExtH * (sh / coverH));
    scratchCtx.drawImage(source, sx, sy + sh, sw, usedSrcH, bufX, bufY + coverH, coverW, realExtH);
  }
  const filledH = coverH + realExtH;
  const mirrorExtH = shBuf - (bufY + filledH);
  if (mirrorExtH > 0) {
    const sampleH = Math.min(filledH, Math.max(8, Math.round(filledH * 0.42)));
    const baseY = bufY + filledH;
    scratchCtx.save();
    scratchCtx.translate(0, baseY + mirrorExtH);
    scratchCtx.scale(1, -1);
    scratchCtx.drawImage(
      scratchCanvas,
      bufX,
      Math.max(bufY, baseY - sampleH),
      coverW,
      sampleH,
      bufX,
      0,
      coverW,
      mirrorExtH,
    );
    scratchCtx.restore();
  }
  // 顶部与左右镜像扩边，杜绝高斯模糊采样边界外透明像素导致暗边
  const sampleT = Math.min(coverH, Math.max(6, Math.round(coverH * 0.14)));
  scratchCtx.save();
  scratchCtx.translate(0, bufY);
  scratchCtx.scale(1, -1);
  scratchCtx.drawImage(scratchCanvas, bufX, bufY, coverW, sampleT, bufX, 0, coverW, bufY);
  scratchCtx.restore();

  if (bufX > 0) {
    const sampleL = Math.min(coverW, Math.max(6, Math.round(coverW * 0.18)));
    scratchCtx.save();
    scratchCtx.translate(bufX, 0);
    scratchCtx.scale(-1, 1);
    scratchCtx.drawImage(scratchCanvas, bufX, 0, sampleL, shBuf, 0, 0, bufX, shBuf);
    scratchCtx.restore();
  }
  const rightMargin = swBuf - (bufX + coverW);
  if (rightMargin > 0) {
    const sampleR = Math.min(coverW, Math.max(6, Math.round(coverW * 0.18)));
    scratchCtx.save();
    scratchCtx.translate(bufX + coverW + rightMargin, 0);
    scratchCtx.scale(-1, 1);
    scratchCtx.drawImage(
      scratchCanvas,
      bufX + coverW - sampleR,
      0,
      sampleR,
      shBuf,
      0,
      0,
      rightMargin,
      shBuf,
    );
    scratchCtx.restore();
  }
  scratchCtx.restore();

  // 第一级：深厚奶油高斯柔焦底层（128px 画布下 blur ~8.8px ≈ 59px CSS），保留原画饱和通透色韵，承接歌手行、进度条与播控后方迷雾
  const deepBlur = Math.max(8.6, props.blurPx * 2.45);
  ctx.save();
  ctx.globalCompositeOperation = "source-over";
  ctx.clearRect(0, 0, cw, ch);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "medium";
  ctx.filter = `blur(${deepBlur.toFixed(2)}px) saturate(1.08) brightness(0.94)`;
  ctx.drawImage(scratchCanvas, -edgePad, -edgePad, swBuf, shBuf);
  ctx.filter = "none";
  ctx.globalCompositeOperation = "destination-in";
  // 43% 以上不抢清晰封面，49%→58% 迅速升至 100% 托住歌名与进度条，80%→100% 顺滑衰减让底层实时流体自然呼吸
  const deepV = ctx.createLinearGradient(0, 0, 0, ch);
  deepV.addColorStop(0, "rgba(255, 255, 255, 0)");
  deepV.addColorStop(0.43, "rgba(255, 255, 255, 0)");
  deepV.addColorStop(0.51, "rgba(255, 255, 255, 0.72)");
  deepV.addColorStop(0.58, "rgba(255, 255, 255, 1)");
  deepV.addColorStop(0.81, "rgba(255, 255, 255, 0.94)");
  deepV.addColorStop(0.92, "rgba(255, 255, 255, 0.62)");
  deepV.addColorStop(1, "rgba(255, 255, 255, 0.24)");
  ctx.fillStyle = deepV;
  ctx.fillRect(0, 0, cw, ch);

  if (widthRatio < 0.99) {
    const leftEdge = coverX / cw;
    const rightEdge = (coverX + coverW) / cw;
    const sideH = ctx.createLinearGradient(0, 0, cw, 0);
    sideH.addColorStop(0, "rgba(255, 255, 255, 0)");
    sideH.addColorStop(Math.max(0.01, leftEdge - 0.04), "rgba(255, 255, 255, 0.15)");
    sideH.addColorStop(Math.min(0.45, leftEdge + 0.04), "rgba(255, 255, 255, 1)");
    sideH.addColorStop(Math.max(0.55, rightEdge - 0.04), "rgba(255, 255, 255, 1)");
    sideH.addColorStop(Math.min(0.99, rightEdge + 0.04), "rgba(255, 255, 255, 0.15)");
    sideH.addColorStop(1, "rgba(255, 255, 255, 0)");
    ctx.fillStyle = sideH;
    ctx.fillRect(0, 0, cw, ch);
  }
  ctx.restore();

  // 第二级：中度光学柔焦过渡带（128px 画布下 blur ~3.6px ≈ 24px CSS），精确架桥 47%→59%（歌名上缘与文字行），消除清晰到深雾的断层
  const midBlur = Math.max(3.4, props.blurPx);
  deepCtx.save();
  deepCtx.globalCompositeOperation = "source-over";
  deepCtx.clearRect(0, 0, cw, ch);
  deepCtx.imageSmoothingEnabled = true;
  deepCtx.imageSmoothingQuality = "medium";
  deepCtx.filter = `blur(${midBlur.toFixed(2)}px) saturate(1.06) brightness(0.98)`;
  deepCtx.drawImage(scratchCanvas, -edgePad, -edgePad, swBuf, shBuf);
  deepCtx.filter = "none";
  deepCtx.globalCompositeOperation = "destination-in";
  const midV = deepCtx.createLinearGradient(0, 0, 0, ch);
  midV.addColorStop(0, "rgba(255, 255, 255, 0)");
  midV.addColorStop(0.44, "rgba(255, 255, 255, 0)");
  midV.addColorStop(0.495, "rgba(255, 255, 255, 0.86)");
  midV.addColorStop(0.55, "rgba(255, 255, 255, 0.96)");
  midV.addColorStop(0.61, "rgba(255, 255, 255, 0.42)");
  midV.addColorStop(0.67, "rgba(255, 255, 255, 0)");
  midV.addColorStop(1, "rgba(255, 255, 255, 0)");
  deepCtx.fillStyle = midV;
  deepCtx.fillRect(0, 0, cw, ch);
  if (widthRatio < 0.99) {
    const leftEdge = coverX / cw;
    const rightEdge = (coverX + coverW) / cw;
    const sideH = deepCtx.createLinearGradient(0, 0, cw, 0);
    sideH.addColorStop(0, "rgba(255, 255, 255, 0)");
    sideH.addColorStop(Math.max(0.01, leftEdge), "rgba(255, 255, 255, 0.25)");
    sideH.addColorStop(Math.min(0.45, leftEdge + 0.05), "rgba(255, 255, 255, 1)");
    sideH.addColorStop(Math.max(0.55, rightEdge - 0.05), "rgba(255, 255, 255, 1)");
    sideH.addColorStop(Math.min(0.99, rightEdge), "rgba(255, 255, 255, 0.25)");
    sideH.addColorStop(1, "rgba(255, 255, 255, 0)");
    deepCtx.fillStyle = sideH;
    deepCtx.fillRect(0, 0, cw, ch);
  }
  deepCtx.restore();

  ctx.save();
  ctx.globalCompositeOperation = "source-over";
  ctx.drawImage(deepCanvas, 0, 0);
  // 极克制底部收敛护字（浅亮封面另由 portraitBrightScrimStyle 独立自适应托底），保持深色与中亮封面的通透色韵
  const bottomScrim = ctx.createLinearGradient(0, ch * 0.52, 0, ch);
  bottomScrim.addColorStop(0, "rgba(0, 0, 0, 0)");
  bottomScrim.addColorStop(0.32, "rgba(0, 0, 0, 0.03)");
  bottomScrim.addColorStop(0.72, "rgba(0, 0, 0, 0.09)");
  bottomScrim.addColorStop(1, "rgba(0, 0, 0, 0.15)");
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

  // 2. 优先直接取用 3:4 竖版动态封面/原图在 coverH 之下的真实底部像素，彻底替代提前截断与假镜像
  const edgePadB = Math.min(shBuf - bufBottomY, Math.max(28, Math.round(ch * 0.28)));
  const remainSrcH = Math.max(0, srcH - (sy + sh));
  const realExtH =
    edgePadB > 0 && remainSrcH > 0.5 && sh > 0
      ? Math.min(edgePadB, Math.max(1, Math.round(remainSrcH * (coverH / sh))))
      : 0;
  if (realExtH > 0) {
    const usedSrcH = Math.min(remainSrcH, realExtH * (sh / coverH));
    scratchCtx.drawImage(
      source,
      sx,
      sy + sh,
      sw,
      usedSrcH,
      bufCoverX,
      bufBottomY,
      coverW,
      realExtH,
    );
  }
  const coverFullH = coverH + realExtH;

  // 3. 左缘水平镜像延拓至 bufX = 0（同步覆盖真实延展底部行，确保左下角同样源自动态封面本身）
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
      coverFullH,
      0,
      bufCoverY,
      bufCoverX,
      coverFullH,
    );
    scratchCtx.restore();
  }

  // 4. 右缘水平镜像延拓约 16% 视口宽，为右缘宽幅散景光晕提供丰满同源色彩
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
      coverFullH,
      0,
      bufCoverY,
      edgePadR,
      coverFullH,
    );
    scratchCtx.restore();
  }

  // 5. 顶缘垂直镜像延拓至 bufY = 0，消除顶部边界高斯采样发暗
  const spanW = Math.min(swBuf, bufRightX + edgePadR);
  if (bufCoverY > 0) {
    const sampleT = Math.min(coverH, Math.max(6, Math.round(coverH * 0.14)));
    scratchCtx.save();
    scratchCtx.translate(0, bufCoverY);
    scratchCtx.scale(1, -1);
    scratchCtx.drawImage(scratchCanvas, 0, bufCoverY, spanW, sampleT, 0, 0, spanW, bufCoverY);
    scratchCtx.restore();
  }

  // 6. 仅对 1:1 方形封面等底部超出原图高度的余量做平滑镜像扩边，保证高斯核底缘持续采样真实封面色泽
  const mirrorExtH = edgePadB - realExtH;
  if (mirrorExtH > 0) {
    const mirrorBaseY = bufCoverY + coverFullH;
    const sampleB = Math.min(coverFullH, Math.max(6, Math.round(coverFullH * 0.22)));
    scratchCtx.save();
    scratchCtx.translate(0, mirrorBaseY + mirrorExtH);
    scratchCtx.scale(1, -1);
    scratchCtx.drawImage(
      scratchCanvas,
      0,
      Math.max(0, mirrorBaseY - sampleB),
      spanW,
      sampleB,
      0,
      0,
      spanW,
      mirrorExtH,
    );
    scratchCtx.restore();
  }
  scratchCtx.restore();

  // 全屏归一化锚点（真实跟踪播控栏顶缘 controlsTopRel，适配任意分辨率与 Windows 100% 缩放）
  const leftRel = Math.min(0.12, Math.max(0, coverX / cw));
  const rightRel = Math.min(0.56, Math.max(0.32, rightX / cw));
  const titleY = Math.min(0.74, Math.max(0.5, controlsTopRel));

  // 第一级：深厚奶油光学渐进模糊（240px 画布下 blur ~10.4px ≈ 60px CSS），覆盖歌名、歌手与进度条上沿并彻底融化锐利边缘，右缘紧凑收敛于居中分界前
  const deepBlur = Math.max(10.4, props.blurPx * 4.35);
  ctx.save();
  ctx.globalCompositeOperation = "source-over";
  ctx.clearRect(0, 0, cw, ch);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "medium";
  ctx.filter = `blur(${deepBlur.toFixed(2)}px) saturate(1.10) brightness(0.90)`;
  ctx.drawImage(scratchCanvas, -edgePad, -edgePad, swBuf, shBuf);
  ctx.filter = "none";
  ctx.globalCompositeOperation = "destination-in";

  // 水平柔出：左缘 0→4.6% 从纯流体背景丝滑过渡到原画柔焦（零暗带零硬边），右缘紧凑收束于 rightRel + 0.076 内（不向歌词区拖出浑浊长尾）
  const deepH = ctx.createLinearGradient(0, 0, cw, 0);
  const l1 = Math.max(0.007, leftRel * 0.4);
  const l2 = Math.max(l1 + 0.008, leftRel * 1.05);
  const l3 = Math.max(l2 + 0.014, leftRel + 0.018);
  const l4 = Math.min(0.14, Math.max(l3 + 0.016, leftRel + 0.036));
  deepH.addColorStop(0, "rgba(255, 255, 255, 0)");
  deepH.addColorStop(l1, "rgba(255, 255, 255, 0.22)");
  deepH.addColorStop(l2, "rgba(255, 255, 255, 0.64)");
  deepH.addColorStop(l3, "rgba(255, 255, 255, 0.94)");
  deepH.addColorStop(l4, "rgba(255, 255, 255, 1)");
  deepH.addColorStop(Math.max(0.24, rightRel - 0.05), "rgba(255, 255, 255, 1)");
  deepH.addColorStop(Math.min(0.525, rightRel - 0.012), "rgba(255, 255, 255, 0.72)");
  deepH.addColorStop(Math.min(0.555, rightRel + 0.018), "rgba(255, 255, 255, 0.32)");
  deepH.addColorStop(Math.min(0.585, rightRel + 0.048), "rgba(255, 255, 255, 0.09)");
  deepH.addColorStop(Math.min(0.615, rightRel + 0.076), "rgba(255, 255, 255, 0)");
  deepH.addColorStop(1, "rgba(255, 255, 255, 0)");
  ctx.fillStyle = deepH;
  ctx.fillRect(0, 0, cw, ch);

  // 垂直柔出：歌名与歌手全程保持 100% 深厚模糊覆盖，至进度条（titleY+0.076）柔和衰减，在播控按钮上方彻底溶回流体背景
  const deepV = ctx.createLinearGradient(0, 0, 0, ch);
  deepV.addColorStop(0, "rgba(255, 255, 255, 1)");
  deepV.addColorStop(Math.min(0.76, titleY + 0.052), "rgba(255, 255, 255, 1)");
  deepV.addColorStop(Math.min(0.79, titleY + 0.076), "rgba(255, 255, 255, 0.74)");
  deepV.addColorStop(Math.min(0.82, titleY + 0.1), "rgba(255, 255, 255, 0.38)");
  deepV.addColorStop(Math.min(0.85, titleY + 0.125), "rgba(255, 255, 255, 0.12)");
  deepV.addColorStop(Math.min(0.885, titleY + 0.15), "rgba(255, 255, 255, 0)");
  deepV.addColorStop(1, "rgba(255, 255, 255, 0)");
  ctx.fillStyle = deepV;
  ctx.fillRect(0, 0, cw, ch);

  // 左右底角柔和椭圆收敛：保住歌名/歌手/进度条全宽覆盖同时圆润融回背景
  ctx.save();
  const ellCx = coverX + coverW * 0.48;
  const ellCy = coverY + coverH * 0.36;
  const ellRx = Math.max(coverW * 0.76, cw * 0.28);
  const ellRy = Math.max(coverH * 1.08, ch * 0.72);
  ctx.translate(ellCx, ellCy);
  ctx.scale(ellRx, ellRy);
  const cornerMask = ctx.createRadialGradient(0, 0, 0.8, 0, 0, 1.16);
  cornerMask.addColorStop(0, "rgba(255, 255, 255, 1)");
  cornerMask.addColorStop(0.76, "rgba(255, 255, 255, 0.92)");
  cornerMask.addColorStop(0.93, "rgba(255, 255, 255, 0.38)");
  cornerMask.addColorStop(1, "rgba(255, 255, 255, 0)");
  ctx.fillStyle = cornerMask;
  ctx.fillRect(-3, -3, 6, 6);
  ctx.restore();
  ctx.restore();

  // 第二级：中度光学毛玻璃桥接层（240px 画布下 blur ~3.9px ≈ 22px CSS），精确衔接歌名上缘清晰退场与歌手行深厚模糊，消除锐利透底
  const midBlur = Math.max(3.9, props.blurPx * 1.62);
  deepCtx.save();
  deepCtx.globalCompositeOperation = "source-over";
  deepCtx.clearRect(0, 0, cw, ch);
  deepCtx.imageSmoothingEnabled = true;
  deepCtx.imageSmoothingQuality = "medium";
  deepCtx.filter = `blur(${midBlur.toFixed(2)}px) saturate(1.10) brightness(0.95)`;
  deepCtx.drawImage(scratchCanvas, -edgePad, -edgePad, swBuf, shBuf);
  deepCtx.filter = "none";
  deepCtx.globalCompositeOperation = "destination-in";

  // 中度毛玻璃水平柔出：左缘紧贴清晰封面外沿，右缘比深层更紧凑
  const midH = deepCtx.createLinearGradient(0, 0, cw, 0);
  const ml1 = Math.max(0.008, leftRel * 0.55);
  const ml2 = Math.max(ml1 + 0.009, leftRel + 0.006);
  const ml3 = Math.max(ml2 + 0.012, leftRel + 0.02);
  const ml4 = Math.min(0.15, Math.max(ml3 + 0.014, leftRel + 0.036));
  midH.addColorStop(0, "rgba(255, 255, 255, 0)");
  midH.addColorStop(ml1, "rgba(255, 255, 255, 0)");
  midH.addColorStop(ml2, "rgba(255, 255, 255, 0.52)");
  midH.addColorStop(ml3, "rgba(255, 255, 255, 0.92)");
  midH.addColorStop(ml4, "rgba(255, 255, 255, 1)");
  midH.addColorStop(Math.max(0.25, rightRel - 0.05), "rgba(255, 255, 255, 1)");
  midH.addColorStop(Math.min(0.515, rightRel - 0.012), "rgba(255, 255, 255, 0.62)");
  midH.addColorStop(Math.min(0.545, rightRel + 0.016), "rgba(255, 255, 255, 0.18)");
  midH.addColorStop(Math.min(0.575, rightRel + 0.042), "rgba(255, 255, 255, 0)");
  midH.addColorStop(1, "rgba(255, 255, 255, 0)");
  deepCtx.fillStyle = midH;
  deepCtx.fillRect(0, 0, cw, ch);

  // 中度毛玻璃垂直柔出：在歌名行中部起平滑交接给深厚奶油模糊（titleY+0.01 → titleY+0.068），保证歌手行 100% 呈现深厚柔焦
  const midV = deepCtx.createLinearGradient(0, 0, 0, ch);
  midV.addColorStop(0, "rgba(255, 255, 255, 1)");
  midV.addColorStop(Math.min(0.7, titleY + 0.01), "rgba(255, 255, 255, 1)");
  midV.addColorStop(Math.min(0.73, titleY + 0.032), "rgba(255, 255, 255, 0.50)");
  midV.addColorStop(Math.min(0.755, titleY + 0.052), "rgba(255, 255, 255, 0.14)");
  midV.addColorStop(Math.min(0.78, titleY + 0.072), "rgba(255, 255, 255, 0)");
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
 * 尝试绘制一帧当前画面（动态封面优先取视频帧，已渲染动态帧期间不因短暂缓冲倒退回静态缩略图）
 * @returns 是否成功绘制
 */
const drawOnce = (): boolean => {
  if (props.motionReady) {
    const video = resolveActiveVideo();
    if (video && video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
      try {
        drawCoverFrame(video, video.videoWidth, video.videoHeight);
        hasDrawnVideoFrame = true;
        return true;
      } catch {
        // 跨域或解码瞬时异常时安全回退静态封面
      }
    }
    if (hasDrawnVideoFrame) return false;
  }
  if (loadedImage && loadedImage.complete && loadedImage.naturalWidth > 0) {
    drawCoverFrame(loadedImage, loadedImage.naturalWidth, loadedImage.naturalHeight);
    return true;
  }
  return false;
};

/** 停止动态封面节流重绘循环与视频帧回调 */
const stopLoop = (): void => {
  if (rafId) {
    cancelAnimationFrame(rafId);
    rafId = 0;
  }
  if (vfcId !== undefined && vfcVideo && typeof vfcVideo.cancelVideoFrameCallback === "function") {
    vfcVideo.cancelVideoFrameCallback(vfcId);
  }
  vfcId = undefined;
  vfcVideo = null;
};

/** 绑定当前激活视频元素的就绪与帧变更事件，确保冷启暂停、切歌与 seek 即时采样真实动态封面帧 */
const bindVideoListeners = (): void => {
  const nextVideo = props.motionReady ? (resolveActiveVideo() ?? null) : null;
  if (nextVideo === observedVideoEl) return;
  videoListenersCleanup?.();
  videoListenersCleanup = null;
  observedVideoEl = nextVideo;
  hasDrawnVideoFrame = false;
  if (!nextVideo) return;
  const onVideoReady = () => {
    if (!props.active) return;
    syncCanvasSize();
    if (drawOnce()) {
      lastVideoDraw = performance.now();
    }
  };
  const onVideoEmptied = () => {
    hasDrawnVideoFrame = false;
    lastVideoDraw = 0;
  };
  nextVideo.addEventListener("loadeddata", onVideoReady);
  nextVideo.addEventListener("canplay", onVideoReady);
  nextVideo.addEventListener("playing", onVideoReady);
  nextVideo.addEventListener("seeked", onVideoReady);
  nextVideo.addEventListener("resize", onVideoReady);
  nextVideo.addEventListener("emptied", onVideoEmptied);
  videoListenersCleanup = () => {
    nextVideo.removeEventListener("loadeddata", onVideoReady);
    nextVideo.removeEventListener("canplay", onVideoReady);
    nextVideo.removeEventListener("playing", onVideoReady);
    nextVideo.removeEventListener("seeked", onVideoReady);
    nextVideo.removeEventListener("resize", onVideoReady);
    nextVideo.removeEventListener("emptied", onVideoEmptied);
  };
};

/**
 * 动态封面节流重绘循环（requestVideoFrameCallback 不可用时的兜底 RAF 循环）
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

/**
 * 基于视频真实呈帧回调的精准重绘（仅在解码出新帧且到达节流间隔时绘制，冷启暂停也可捕获首帧）
 * @param video - 目标动态封面视频元素
 */
const scheduleVideoFrame = (video: HTMLVideoElement): void => {
  if (typeof video.requestVideoFrameCallback !== "function") {
    if (props.playing) {
      rafId = requestAnimationFrame(tick);
    }
    return;
  }
  const onFrame: VideoFrameRequestCallback = (now) => {
    vfcId = undefined;
    if (!props.active || !props.motionReady || visibility.value !== "visible") {
      vfcVideo = null;
      return;
    }
    if (resolveActiveVideo() !== video) {
      vfcVideo = null;
      syncPlayback();
      return;
    }
    if (!hasDrawnVideoFrame || now - lastVideoDraw >= VIDEO_REDRAW_INTERVAL_MS) {
      if (drawOnce()) {
        lastVideoDraw = now;
      }
    }
    if (props.playing || !hasDrawnVideoFrame) {
      vfcVideo = video;
      vfcId = video.requestVideoFrameCallback(onFrame);
    } else {
      vfcVideo = null;
    }
  };
  vfcVideo = video;
  vfcId = video.requestVideoFrameCallback(onFrame);
};

/** 根据当前状态决定执行一次性绘制或启动动态封面低频循环 */
const syncPlayback = (): void => {
  stopLoop();
  if (!props.active) return;
  bindCoverElementObserver();
  bindVideoListeners();
  syncCanvasSize();
  drawOnce();
  if (props.motionReady && visibility.value === "visible") {
    const video = resolveActiveVideo();
    if (video && (props.playing || !hasDrawnVideoFrame)) {
      lastVideoDraw = 0;
      scheduleVideoFrame(video);
    } else if (props.playing) {
      lastVideoDraw = 0;
      rafId = requestAnimationFrame(tick);
    }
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
    props.video,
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
  const onViewportResize = () => {
    const r = canvas.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      boxWidth = r.width;
      boxHeight = r.height;
    }
    syncCanvasSize();
    drawOnce();
  };
  window.addEventListener("resize", onViewportResize);
  window.visualViewport?.addEventListener("resize", onViewportResize);
  viewportResizeCleanup = () => {
    window.removeEventListener("resize", onViewportResize);
    window.visualViewport?.removeEventListener("resize", onViewportResize);
  };
  syncCanvasSize();
  syncPlayback();
});

onBeforeUnmount(() => {
  loadToken++;
  stopLoop();
  viewportResizeCleanup?.();
  viewportResizeCleanup = null;
  videoListenersCleanup?.();
  videoListenersCleanup = null;
  observedVideoEl = null;
  coverTransitionCleanup?.();
  coverTransitionCleanup = null;
  observedCoverEl = null;
  observedControlsEl = null;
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
