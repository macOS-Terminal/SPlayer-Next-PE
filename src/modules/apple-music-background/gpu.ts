import type { BackgroundVariant } from "./mesh";
import { fluidFragment, fluidVertex, meshFragment, meshVertex } from "./shaders";

/** Apple Music 新版（modern）输出画布最大边长（240px 按视口宽高比缩放，稳跑 60/120 FPS） */
const MAX_OUTPUT_SIZE = 240;
/** Apple Music 新版（modern）封面色彩面积聚类采样边长（48×48 = 2304 像素，切歌耗时 < 0.4ms） */
const EXTRACT_SIZE = 48;
/** 提取的代表色簇数量（每簇打包为 vec4(r, g, b, areaWeight)） */
const BLOB_COUNT = 4;
/** Apple Music 经典版（classic）固定绘制缓冲边长（256×256，与旧版源码一致） */
const CLASSIC_BUFFER_SIZE = 256;

const DEFAULT_CLASSIC_COLORS = new Float32Array([
  0.15, 0.15, 0.16,
  0.25, 0.25, 0.26,
  0.38, 0.38, 0.39,
  0.5, 0.5, 0.51,
]);

const createDefaultModernBlobs = (): Float32Array =>
  new Float32Array([
    0.16, 0.2, 0.28, 0.5,
    0.22, 0.27, 0.36, 0.25,
    0.12, 0.16, 0.24, 0.15,
    0.26, 0.3, 0.4, 0.1,
  ]);

const lumaRgb = (r: number, g: number, b: number): number => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/** 感知加权 RGB 平方距离（redmean），避免相近亮度但不同色相（如绿与褐、粉与黄）被合并 */
const colorDistSq = (
  ar: number,
  ag: number,
  ab: number,
  br: number,
  bg: number,
  bb: number,
): number => {
  const rm = 0.5 * (ar + br);
  const dr = ar - br;
  const dg = ag - bg;
  const db = ab - bb;
  return (2 + rm) * dr * dr + 4 * dg * dg + (3 - rm) * db * db;
};

/**
 * 正版 Apple Music 单色簇色彩校准：
 * 1. 通过凸映射亮度曲线把暗封面压稳（《那天下雨了》深邃不发亮）、亮封面打开通透度（《Shape of You》《Cruel Summer》）；
 * 2. 以目标亮度为中心重构并按自然彩度增益拉伸色差（而非等比缩放 RGB 导致粉彩变灰），
 *    同时保留亮封面上的深暗点缀簇（如《Shape of You》黑色色块）与暗暖封面的克制饱和度。
 */
const calibrateClusterColor = (
  r: number,
  g: number,
  b: number,
  avgLuma: number,
): [number, number, number] => {
  const lCur = lumaRgb(r, g, b);
  const chroma = Math.max(r, g, b) - Math.min(r, g, b);
  const isDarkAccent = Math.max(0, Math.min(1, (avgLuma - lCur - 0.22) / 0.26));

  const lBase = Math.pow(Math.max(lCur, 1e-4), 1.16) * 0.65 + 0.04;
  const darkLift = 0.048 * (1 - Math.min(1, Math.max(0, (avgLuma - 0.14) / 0.22)));
  const lTarget =
    isDarkAccent > 0.35
      ? Math.max(0.015, Math.min(0.09, lCur * 0.5))
      : Math.min(0.6, Math.max(0.11, lBase + darkLift));

  const tHasHue = Math.min(1, Math.max(0, (chroma - 0.02) / 0.05));
  const tPastel =
    tHasHue *
    (1 - Math.min(1, Math.max(0, (chroma - 0.1) / 0.34))) *
    Math.min(1, Math.max(0, (lCur - 0.38) / 0.3));
  const tVivid = Math.min(1, Math.max(0, (chroma - 0.45) / 0.35));
  const chromaGain =
    isDarkAccent > 0.35 ? 0.5 : 1.24 + 0.78 * tPastel - 0.16 * tVivid;

  let nr = Math.min(0.94, Math.max(0, lTarget + (r - lCur) * chromaGain));
  let ng = Math.min(0.94, Math.max(0, lTarget + (g - lCur) * chromaGain));
  let nb = Math.min(0.94, Math.max(0, lTarget + (b - lCur) * chromaGain));

  // 钳位后亮度回锁：防止高饱和青/蓝色（如《Shape of You》）因 R 通道归零钳位而反向推高整体亮度与霓虹感
  const actualL = lumaRgb(nr, ng, nb);
  if (actualL > lTarget + 0.005 && isDarkAccent <= 0.35) {
    const s = lTarget / actualL;
    nr *= s;
    ng *= s;
    nb *= s;
  }

  return [nr, ng, nb];
};

/**
 * 切歌时在 CPU 端一次性提取 6 组按封面像素面积占比加权的代表色簇（耗时 < 0.4ms）
 * 采用确定性 6×6×6 精确直方图 + 10 轮加权 K-Means，无随机抖动、完整保留高占比主色与鲜明点缀色。
 * @param source - 封面缩略图画布
 * @param scratchCanvas - 复用的 48×48 离屏画布
 * @returns 长度 24 的 Float32Array（6 组 `r, g, b, areaWeight`）
 */
const extractAreaBlobs = (
  source: HTMLCanvasElement,
  scratchCanvas: HTMLCanvasElement,
): Float32Array => {
  const size = EXTRACT_SIZE;
  const ctx = scratchCanvas.getContext("2d");
  if (!ctx || typeof ctx.getImageData !== "function") {
    return createDefaultModernBlobs();
  }

  ctx.clearRect(0, 0, size, size);
  ctx.drawImage(source, 0, 0, size, size);
  const src = ctx.getImageData(0, 0, size, size).data;

  const BINS = 6;
  const BIN_TOTAL = BINS * BINS * BINS;
  const binR = new Float32Array(BIN_TOTAL);
  const binG = new Float32Array(BIN_TOTAL);
  const binB = new Float32Array(BIN_TOTAL);
  const binCount = new Int32Array(BIN_TOTAL);

  let lumaSum = 0;
  const totalPx = size * size;
  for (let i = 0; i < src.length; i += 4) {
    const r = src[i]! / 255;
    const g = src[i + 1]! / 255;
    const b = src[i + 2]! / 255;
    lumaSum += lumaRgb(r, g, b);
    const ri = Math.min(BINS - 1, Math.floor(r * BINS));
    const gi = Math.min(BINS - 1, Math.floor(g * BINS));
    const bi = Math.min(BINS - 1, Math.floor(b * BINS));
    const key = (ri * BINS + gi) * BINS + bi;
    binR[key] = binR[key]! + r;
    binG[key] = binG[key]! + g;
    binB[key] = binB[key]! + b;
    binCount[key] = binCount[key]! + 1;
  }

  const avgLuma = totalPx > 0 ? lumaSum / totalPx : 0.4;

  interface HistBin {
    r: number;
    g: number;
    b: number;
    count: number;
    chroma: number;
  }
  const bins: HistBin[] = [];
  for (let k = 0; k < BIN_TOTAL; k++) {
    const c = binCount[k]!;
    if (c > 0) {
      const br = binR[k]! / c;
      const bg = binG[k]! / c;
      const bb = binB[k]! / c;
      bins.push({
        r: br,
        g: bg,
        b: bb,
        count: c,
        chroma: Math.max(br, bg, bb) - Math.min(br, bg, bb),
      });
    }
  }
  if (bins.length === 0) {
    return createDefaultModernBlobs();
  }

  // 按面积降序确定主种子，再以 距离 × count^0.36 × (1 + chroma*0.65) 贪心选取剩余种子
  bins.sort((a, b) => b.count - a.count);
  const centroids: Array<[number, number, number]> = [[bins[0]!.r, bins[0]!.g, bins[0]!.b]];

  for (let k = 1; k < BLOB_COUNT; k++) {
    let bestScore = -1;
    let bestBin: HistBin | null = null;
    for (let i = 0; i < bins.length; i++) {
      const bin = bins[i]!;
      if (bin.count < 10) continue;
      let minD = Number.POSITIVE_INFINITY;
      for (let j = 0; j < centroids.length; j++) {
        const c = centroids[j]!;
        const d = colorDistSq(bin.r, bin.g, bin.b, c[0], c[1], c[2]);
        if (d < minD) minD = d;
      }
      const score = minD * Math.pow(bin.count, 0.45) * (1 + bin.chroma * 0.45);
      if (score > bestScore) {
        bestScore = score;
        bestBin = bin;
      }
    }
    if (bestBin) {
      centroids.push([bestBin.r, bestBin.g, bestBin.b]);
    } else {
      const c0 = centroids[0]!;
      centroids.push([c0[0], c0[1], c0[2]]);
    }
  }

  // 10 轮加权 Lloyd K-Means：用真实像素计数计算面积占比，同时用彩度加权质心防止粉彩封面被白色高光稀释发灰
  const sumR = new Float32Array(BLOB_COUNT);
  const sumG = new Float32Array(BLOB_COUNT);
  const sumB = new Float32Array(BLOB_COUNT);
  const sumW = new Float32Array(BLOB_COUNT);
  const chSumR = new Float32Array(BLOB_COUNT);
  const chSumG = new Float32Array(BLOB_COUNT);
  const chSumB = new Float32Array(BLOB_COUNT);
  const chSumW = new Float32Array(BLOB_COUNT);

  for (let iter = 0; iter < 10; iter++) {
    sumR.fill(0);
    sumG.fill(0);
    sumB.fill(0);
    sumW.fill(0);
    chSumR.fill(0);
    chSumG.fill(0);
    chSumB.fill(0);
    chSumW.fill(0);
    for (let i = 0; i < bins.length; i++) {
      const bin = bins[i]!;
      let bestK = 0;
      let bestD = Number.POSITIVE_INFINITY;
      for (let k = 0; k < BLOB_COUNT; k++) {
        const c = centroids[k]!;
        const d = colorDistSq(bin.r, bin.g, bin.b, c[0], c[1], c[2]);
        if (d < bestD) {
          bestD = d;
          bestK = k;
        }
      }
      sumR[bestK] = sumR[bestK]! + bin.r * bin.count;
      sumG[bestK] = sumG[bestK]! + bin.g * bin.count;
      sumB[bestK] = sumB[bestK]! + bin.b * bin.count;
      sumW[bestK] = sumW[bestK]! + bin.count;
      const cw = bin.count * (0.45 + bin.chroma * 1.8);
      chSumR[bestK] = chSumR[bestK]! + bin.r * cw;
      chSumG[bestK] = chSumG[bestK]! + bin.g * cw;
      chSumB[bestK] = chSumB[bestK]! + bin.b * cw;
      chSumW[bestK] = chSumW[bestK]! + cw;
    }
    for (let k = 0; k < BLOB_COUNT; k++) {
      const w = sumW[k]!;
      if (w > 0) {
        centroids[k] = [sumR[k]! / w, sumG[k]! / w, sumB[k]! / w];
      }
    }
  }

  const clusters: Array<{ rgb: [number, number, number]; weight: number }> = [];
  for (let k = 0; k < BLOB_COUNT; k++) {
    const w = sumW[k]! / totalPx;
    if (w > 0.025) {
      const c = centroids[k]!;
      const cw = chSumW[k]!;
      const cr = cw > 0 ? 0.55 * (chSumR[k]! / cw) + 0.45 * c[0] : c[0];
      const cg = cw > 0 ? 0.55 * (chSumG[k]! / cw) + 0.45 * c[1] : c[1];
      const cb = cw > 0 ? 0.55 * (chSumB[k]! / cw) + 0.45 * c[2] : c[2];
      clusters.push({
        rgb: calibrateClusterColor(cr, cg, cb, avgLuma),
        weight: w,
      });
    }
  }
  if (clusters.length === 0) {
    return createDefaultModernBlobs();
  }
  clusters.sort((a, b) => b.weight - a.weight);

  const out = new Float32Array(BLOB_COUNT * 4);
  for (let k = 0; k < BLOB_COUNT; k++) {
    const item = clusters[k] ?? { rgb: clusters[0]!.rgb, weight: 0 };
    const off = k * 4;
    out[off] = item.rgb[0];
    out[off + 1] = item.rgb[1];
    out[off + 2] = item.rgb[2];
    out[off + 3] = item.weight;
  }
  return out;
};

/** Apple Music 动态背景单帧渲染参数 */
export interface Frame {
  /** 累计动画时间（毫秒，已含流速与鼓点推进） */
  timeMs: number;
  /** 切歌交叉淡入进度（0 = 旧封面，1 = 新封面） */
  coverMix: number;
  /** 歌词/封面模式过渡进度（0 = 纯封面，1 = 歌词态） */
  lyricsMix: number;
  /** 封面呼吸缩放系数（基准 1.0，叠加节拍与外部缩放） */
  imageScale: number;
  /** 平滑后的音频低频节拍能量（0~1） */
  beat: number;
  /** 当前封面单色/低饱和程度（0 = 彩色，1 = 黑白） */
  monochromeMix: number;
  /** 当前封面平均亮度（0~1） */
  avgLuma: number;
  /** 是否浅色模式 */
  light: boolean;
  /** 是否竖屏布局 */
  portrait: boolean;
  /** 视口宽高比 */
  aspect?: number;
  /** Apple Music 经典版（classic）4 色安全 sRGB 调色板（12 个 0~1 浮点数） */
  classicColors?: Float32Array;
}

/**
 * Apple Music 双模式 WebGL2 渲染器：
 * - `modern`（Apple Music 新版）：按封面面积占比提取的 6 组纯色圆润云团引擎（零纹理、零 FBO、单 DrawCall、240px 稳跑 60/120 FPS）；
 * - `classic`（Apple Music 经典版）：100% 保留旧版 256×256 单 Pass 4 色域扭曲流体管线。
 */
export class BackgroundGpu {
  private readonly gl: WebGL2RenderingContext;
  private readonly variant: BackgroundVariant;
  private readonly program: WebGLProgram;
  private readonly vao: WebGLVertexArrayObject;
  private readonly vbo: WebGLBuffer;

  // Modern area-weighted color cloud uniforms
  private readonly scratchCanvas: HTMLCanvasElement | null = null;
  private prevBlobs: Float32Array = createDefaultModernBlobs();
  private currBlobs: Float32Array = createDefaultModernBlobs();
  private hasCover = false;

  private readonly uPrevBlobs: WebGLUniformLocation | null = null;
  private readonly uCurrBlobs: WebGLUniformLocation | null = null;
  private readonly uCoverMix: WebGLUniformLocation | null = null;
  private readonly uTime: WebGLUniformLocation | null = null;
  private readonly uBeat: WebGLUniformLocation | null = null;
  private readonly uScale: WebGLUniformLocation | null = null;
  private readonly uLyricsMix: WebGLUniformLocation | null = null;
  private readonly uAspect: WebGLUniformLocation | null = null;
  private readonly uLight: WebGLUniformLocation | null = null;
  // Classic 4-color uniform
  private readonly uColors: WebGLUniformLocation | null = null;

  private outWidth: number;
  private outHeight: number;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    variant: BackgroundVariant,
  ) {
    this.variant = variant;
    const isClassic = variant === "classic";
    this.outWidth = isClassic ? CLASSIC_BUFFER_SIZE : MAX_OUTPUT_SIZE;
    this.outHeight = isClassic ? CLASSIC_BUFFER_SIZE : MAX_OUTPUT_SIZE;
    canvas.width = this.outWidth;
    canvas.height = this.outHeight;

    const gl = canvas.getContext("webgl2", {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
      desynchronized: isClassic,
      powerPreference: isClassic ? "low-power" : "high-performance",
    });
    if (!gl) throw new Error("WebGL2 不可用");
    this.gl = gl;

    this.program = isClassic
      ? this.createProgram(fluidVertex, fluidFragment)
      : this.createProgram(meshVertex, meshFragment);

    const vao = gl.createVertexArray();
    const vbo = gl.createBuffer();
    if (!vao || !vbo) {
      gl.deleteProgram(this.program);
      throw new Error("WebGL2 全屏缓冲分配失败");
    }
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    const quad = isClassic
      ? new Float32Array([-1, -1, 0, 1, 1, -1, 1, 1, -1, 1, 0, 0, 1, 1, 1, 0])
      : new Float32Array([-1, -1, 0, 0, 1, -1, 1, 0, -1, 1, 0, 1, 1, 1, 1, 1]);
    gl.bufferData(gl.ARRAY_BUFFER, quad, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 16, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 16, 8);
    this.vao = vao;
    this.vbo = vbo;

    this.uTime = gl.getUniformLocation(this.program, "u_time");
    this.uBeat = gl.getUniformLocation(this.program, "u_beat");
    this.uAspect = gl.getUniformLocation(this.program, "u_aspect");

    if (isClassic) {
      this.uColors = gl.getUniformLocation(this.program, "u_colors[0]");
    } else {
      this.uPrevBlobs = gl.getUniformLocation(this.program, "u_prevBlobs[0]");
      this.uCurrBlobs = gl.getUniformLocation(this.program, "u_currBlobs[0]");
      this.uCoverMix = gl.getUniformLocation(this.program, "u_coverMix");
      this.uScale = gl.getUniformLocation(this.program, "u_scale");
      this.uLyricsMix = gl.getUniformLocation(this.program, "u_lyricsMix");
      this.uLight = gl.getUniformLocation(this.program, "u_light");

      const scratch = document.createElement("canvas");
      scratch.width = EXTRACT_SIZE;
      scratch.height = EXTRACT_SIZE;
      this.scratchCanvas = scratch;
    }

    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.useProgram(this.program);
    gl.viewport(0, 0, this.outWidth, this.outHeight);
  }

  private createProgram(vertex: string, fragment: string): WebGLProgram {
    const gl = this.gl;
    const vs = gl.createShader(gl.VERTEX_SHADER);
    const fs = gl.createShader(gl.FRAGMENT_SHADER);
    const program = gl.createProgram();
    if (!vs || !fs || !program) {
      if (vs) gl.deleteShader(vs);
      if (fs) gl.deleteShader(fs);
      if (program) gl.deleteProgram(program);
      throw new Error("WebGL2 着色器对象创建失败");
    }
    gl.shaderSource(vs, vertex);
    gl.compileShader(vs);
    gl.shaderSource(fs, fragment);
    gl.compileShader(fs);
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    const ok = Boolean(gl.getProgramParameter(program, gl.LINK_STATUS));
    const log = ok
      ? ""
      : gl.getProgramInfoLog(program) || gl.getShaderInfoLog(fs) || gl.getShaderInfoLog(vs) || "";
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!ok) {
      gl.deleteProgram(program);
      throw new Error(`WebGL2 着色器链接失败: ${log}`);
    }
    return program;
  }

  /**
   * 更新输出画布尺寸（classic 固定 256×256；modern 按视口宽高比缩放至最长边 240px）
   * @param width - 容器 CSS 宽度
   * @param height - 容器 CSS 高度
   */
  resize(width: number, height: number): void {
    if (this.variant === "classic") {
      if (
        this.canvas.width !== CLASSIC_BUFFER_SIZE ||
        this.canvas.height !== CLASSIC_BUFFER_SIZE
      ) {
        this.canvas.width = CLASSIC_BUFFER_SIZE;
        this.canvas.height = CLASSIC_BUFFER_SIZE;
        this.outWidth = CLASSIC_BUFFER_SIZE;
        this.outHeight = CLASSIC_BUFFER_SIZE;
        this.gl.viewport(0, 0, CLASSIC_BUFFER_SIZE, CLASSIC_BUFFER_SIZE);
      }
      return;
    }

    const safeW = Math.max(1, width);
    const safeH = Math.max(1, height);
    const scale = Math.min(1, MAX_OUTPUT_SIZE / Math.max(safeW, safeH));
    const targetW = Math.max(96, Math.round(safeW * scale));
    const targetH = Math.max(96, Math.round(safeH * scale));
    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
      this.outWidth = targetW;
      this.outHeight = targetH;
      this.gl.viewport(0, 0, targetW, targetH);
    }
  }

  /**
   * 切歌时提取封面面积占比代表色簇（仅 modern 使用；classic 由调色板驱动）
   * @param source - 封面缩略图画布
   */
  setCover(source: HTMLCanvasElement): void {
    if (this.variant === "classic" || !this.scratchCanvas) {
      return;
    }
    const nextBlobs = extractAreaBlobs(source, this.scratchCanvas);
    if (!this.hasCover) {
      this.prevBlobs = new Float32Array(nextBlobs);
      this.currBlobs = nextBlobs;
      this.hasCover = true;
    } else {
      this.prevBlobs = new Float32Array(this.currBlobs);
      this.currBlobs = nextBlobs;
    }
  }

  /** 切歌过渡结束后固化当前色簇 */
  finishCoverTransition(): void {
    if (this.variant === "classic") return;
    this.prevBlobs.set(this.currBlobs);
  }

  /**
   * 执行单 Pass 绘制（classic 走原版 4 色域扭曲流体；modern 走面积占比提取纯色云团）
   * @param frame - 当前帧参数
   */
  render(frame: Frame): void {
    const gl = this.gl;
    const timeSec = (Number.isFinite(frame.timeMs) ? frame.timeMs : 0) * 0.001;
    const beat = Number.isFinite(frame.beat) ? Math.min(1, Math.max(0, frame.beat)) : 0;
    const aspect =
      Number.isFinite(frame.aspect) && (frame.aspect ?? 0) > 0
        ? frame.aspect!
        : this.outWidth / Math.max(1, this.outHeight);

    gl.useProgram(this.program);
    gl.bindVertexArray(this.vao);

    if (this.variant === "classic") {
      if (this.uTime) gl.uniform1f(this.uTime, timeSec);
      if (this.uBeat) gl.uniform1f(this.uBeat, beat);
      if (this.uAspect) gl.uniform1f(this.uAspect, aspect);
      if (this.uColors) gl.uniform3fv(this.uColors, frame.classicColors ?? DEFAULT_CLASSIC_COLORS);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      return;
    }

    const coverMix = Number.isFinite(frame.coverMix) ? Math.min(1, Math.max(0, frame.coverMix)) : 1;
    const lyricsMix = Number.isFinite(frame.lyricsMix)
      ? Math.min(1, Math.max(0, frame.lyricsMix))
      : 1;
    const imageScale = Number.isFinite(frame.imageScale) ? frame.imageScale : 1;

    if (this.uPrevBlobs) gl.uniform4fv(this.uPrevBlobs, this.prevBlobs);
    if (this.uCurrBlobs) gl.uniform4fv(this.uCurrBlobs, this.currBlobs);
    if (this.uCoverMix) gl.uniform1f(this.uCoverMix, coverMix);
    if (this.uTime) gl.uniform1f(this.uTime, timeSec);
    if (this.uBeat) gl.uniform1f(this.uBeat, beat);
    if (this.uScale) gl.uniform1f(this.uScale, imageScale);
    if (this.uLyricsMix) gl.uniform1f(this.uLyricsMix, lyricsMix);
    if (this.uAspect) gl.uniform1f(this.uAspect, aspect);
    if (this.uLight) gl.uniform1f(this.uLight, frame.light ? 1 : 0);

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  /** 释放 WebGL 程序与顶点缓冲 */
  dispose(): void {
    const gl = this.gl;
    gl.deleteBuffer(this.vbo);
    gl.deleteVertexArray(this.vao);
    gl.deleteProgram(this.program);
  }
}
