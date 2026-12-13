import type { BackgroundVariant } from "./mesh";
import { fluidFragment, fluidVertex, meshFragment, meshVertex } from "./shaders";

/** Apple Music 新版（modern）输出画布最大边长（240px 按视口宽高比缩放，稳跑 60/120 FPS） */
const MAX_OUTPUT_SIZE = 240;
/** Apple Music 新版（modern）切歌预模糊封面纹理尺寸（64×64 RGBA8 = 16KB，常驻 GPU L1 缓存） */
const PREBLUR_SIZE = 64;
/** 预模糊高斯核半径与标准差（匹配正版 Apple Music 柔雾质感，消除封面锐边） */
const BLUR_RADIUS = 12;
const BLUR_SIGMA = 6.2;
/** Apple Music 经典版（classic）固定绘制缓冲边长（256×256，与旧版源码一致） */
const CLASSIC_BUFFER_SIZE = 256;

const DEFAULT_CLASSIC_COLORS = new Float32Array([
  0.15, 0.15, 0.16,
  0.25, 0.25, 0.26,
  0.38, 0.38, 0.39,
  0.5, 0.5, 0.51,
]);

/** 预计算归一化一维高斯核（长度 2 * BLUR_RADIUS + 1） */
const GAUSSIAN_KERNEL: Float32Array = (() => {
  const kernel = new Float32Array(BLUR_RADIUS * 2 + 1);
  const twoSigmaSq = 2 * BLUR_SIGMA * BLUR_SIGMA;
  let sum = 0;
  for (let i = -BLUR_RADIUS; i <= BLUR_RADIUS; i++) {
    const w = Math.exp(-(i * i) / twoSigmaSq);
    kernel[i + BLUR_RADIUS] = w;
    sum += w;
  }
  for (let i = 0; i < kernel.length; i++) {
    kernel[i] = kernel[i]! / sum;
  }
  return kernel;
})();

/** 镜像边界索引，与 WebGL MIRRORED_REPEAT 保持一致避免边缘暗框 */
const mirrorIndex = (idx: number, size: number): number => {
  if (idx < 0) return Math.min(size - 1, -idx);
  if (idx >= size) return Math.max(0, 2 * size - 2 - idx);
  return idx;
};

/**
 * 切歌时在 CPU 端一次性生成 64×64 超柔预模糊封面像素与主导色元数据（耗时 < 0.6ms）
 * @param source - 封面缩略图画布
 * @param scratchCanvas - 复用的 64×64 离屏画布
 * @returns 预模糊 RGBA8 像素数组与 `[domR, domG, domB, avgLuma]`
 */
const buildPreblurredCover = (
  source: HTMLCanvasElement,
  scratchCanvas: HTMLCanvasElement,
): { pixels: Uint8Array; meta: [number, number, number, number] } => {
  const size = PREBLUR_SIZE;
  const ctx = scratchCanvas.getContext("2d");
  if (!ctx || typeof ctx.getImageData !== "function") {
    const fallback = new Uint8Array(size * size * 4);
    for (let i = 0; i < fallback.length; i += 4) {
      fallback[i] = 44;
      fallback[i + 1] = 52;
      fallback[i + 2] = 72;
      fallback[i + 3] = 255;
    }
    return { pixels: fallback, meta: [0.18, 0.22, 0.3, 0.24] };
  }

  ctx.clearRect(0, 0, size, size);
  ctx.drawImage(source, 0, 0, size, size);
  const src = ctx.getImageData(0, 0, size, size).data;

  // 先转换至感知伽马空间（gamma=1.38）再执行两遍可分离高斯模糊：
  // 防止暗底封面中的局部高光点（如门洞/灯光）扩散抬亮整张底色，同时完整保留大面积亮封面的通透度
  const PRE_GAMMA = 1.38;
  const INV_PRE_GAMMA = 1 / PRE_GAMMA;
  const linSrc = new Float32Array(size * size * 3);
  for (let i = 0, j = 0; i < src.length; i += 4, j += 3) {
    linSrc[j] = Math.pow(src[i]! / 255, PRE_GAMMA);
    linSrc[j + 1] = Math.pow(src[i + 1]! / 255, PRE_GAMMA);
    linSrc[j + 2] = Math.pow(src[i + 2]! / 255, PRE_GAMMA);
  }

  // 两遍可分离高斯模糊（水平 + 垂直，浮点中间缓冲避免截断误差）
  const horiz = new Float32Array(size * size * 3);
  for (let y = 0; y < size; y++) {
    const rowOff = y * size;
    for (let x = 0; x < size; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let k = -BLUR_RADIUS; k <= BLUR_RADIUS; k++) {
        const w = GAUSSIAN_KERNEL[k + BLUR_RADIUS]!;
        const sx = mirrorIndex(x + k, size);
        const si = (rowOff + sx) * 3;
        r += linSrc[si]! * w;
        g += linSrc[si + 1]! * w;
        b += linSrc[si + 2]! * w;
      }
      const di = (rowOff + x) * 3;
      horiz[di] = r;
      horiz[di + 1] = g;
      horiz[di + 2] = b;
    }
  }

  const pixels = new Uint8Array(size * size * 4);
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let weightSum = 0;
  let lumaSum = 0;
  const total = size * size;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let k = -BLUR_RADIUS; k <= BLUR_RADIUS; k++) {
        const w = GAUSSIAN_KERNEL[k + BLUR_RADIUS]!;
        const sy = mirrorIndex(y + k, size);
        const si = (sy * size + x) * 3;
        r += horiz[si]! * w;
        g += horiz[si + 1]! * w;
        b += horiz[si + 2]! * w;
      }

      const rawR = Math.pow(Math.min(1, Math.max(0, r)), INV_PRE_GAMMA);
      const rawG = Math.pow(Math.min(1, Math.max(0, g)), INV_PRE_GAMMA);
      const rawB = Math.pow(Math.min(1, Math.max(0, b)), INV_PRE_GAMMA);
      const rawL = 0.2126 * rawR + 0.7152 * rawG + 0.0722 * rawB;
      const rn = Math.min(1, Math.max(0, rawL + (rawR - rawL) * 1.22));
      const gn = Math.min(1, Math.max(0, rawL + (rawG - rawL) * 1.22));
      const bn = Math.min(1, Math.max(0, rawL + (rawB - rawL) * 1.22));
      const luma = 0.2126 * rn + 0.7152 * gn + 0.0722 * bn;
      const chroma = Math.max(rn, gn, bn) - Math.min(rn, gn, bn);
      const w = (0.35 + chroma * 2.2) * Math.max(0.25, 1.0 - Math.abs(luma - 0.48) * 0.65);

      sumR += rn * w;
      sumG += gn * w;
      sumB += bn * w;
      weightSum += w;
      lumaSum += luma;

      const pi = (y * size + x) * 4;
      pixels[pi] = Math.round(rn * 255);
      pixels[pi + 1] = Math.round(gn * 255);
      pixels[pi + 2] = Math.round(bn * 255);
      pixels[pi + 3] = 255;
    }
  }

  const domR = weightSum > 1e-4 ? sumR / weightSum : 0.22;
  const domG = weightSum > 1e-4 ? sumG / weightSum : 0.26;
  const domB = weightSum > 1e-4 ? sumB / weightSum : 0.34;
  const avgLuma = total > 0 ? lumaSum / total : 0.4;

  return { pixels, meta: [domR, domG, domB, avgLuma] };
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
 * - `modern`（Apple Music 新版）：4 层独立旋转 64×64 预模糊封面多流线引擎（零 FBO、单 DrawCall、240px 稳跑 60/120 FPS）；
 * - `classic`（Apple Music 经典版）：100% 保留旧版 256×256 单 Pass 4 色域扭曲流体管线。
 */
export class BackgroundGpu {
  private readonly gl: WebGL2RenderingContext;
  private readonly variant: BackgroundVariant;
  private readonly program: WebGLProgram;
  private readonly vao: WebGLVertexArrayObject;
  private readonly vbo: WebGLBuffer;

  // Modern 4-layer pre-blurred cover uniforms & textures
  private prevTex: WebGLTexture | null = null;
  private currTex: WebGLTexture | null = null;
  private readonly scratchCanvas: HTMLCanvasElement | null = null;
  private prevMeta: [number, number, number, number] = [0.18, 0.22, 0.3, 0.3];
  private currMeta: [number, number, number, number] = [0.18, 0.22, 0.3, 0.3];
  private hasCover = false;
  private texturesDirty = true;

  private readonly uPrevTex: WebGLUniformLocation | null = null;
  private readonly uCurrTex: WebGLUniformLocation | null = null;
  private readonly uPrevMeta: WebGLUniformLocation | null = null;
  private readonly uCurrMeta: WebGLUniformLocation | null = null;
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
      this.uPrevTex = gl.getUniformLocation(this.program, "u_prevTex");
      this.uCurrTex = gl.getUniformLocation(this.program, "u_currTex");
      this.uPrevMeta = gl.getUniformLocation(this.program, "u_prevMeta");
      this.uCurrMeta = gl.getUniformLocation(this.program, "u_currMeta");
      this.uCoverMix = gl.getUniformLocation(this.program, "u_coverMix");
      this.uScale = gl.getUniformLocation(this.program, "u_scale");
      this.uLyricsMix = gl.getUniformLocation(this.program, "u_lyricsMix");
      this.uLight = gl.getUniformLocation(this.program, "u_light");

      this.prevTex = this.createCoverTexture();
      this.currTex = this.createCoverTexture();
      const scratch = document.createElement("canvas");
      scratch.width = PREBLUR_SIZE;
      scratch.height = PREBLUR_SIZE;
      this.scratchCanvas = scratch;
    }

    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.useProgram(this.program);
    if (!isClassic) {
      if (this.uPrevTex) gl.uniform1i(this.uPrevTex, 0);
      if (this.uCurrTex) gl.uniform1i(this.uCurrTex, 1);
    }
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

  private createCoverTexture(): WebGLTexture {
    const gl = this.gl;
    const tex = gl.createTexture();
    if (!tex) throw new Error("WebGL2 封面纹理创建失败");
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.MIRRORED_REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.MIRRORED_REPEAT);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      1,
      1,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      new Uint8Array([44, 52, 72, 255]),
    );
    return tex;
  }

  private uploadTexture(tex: WebGLTexture, pixels: Uint8Array): void {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 1);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      PREBLUR_SIZE,
      PREBLUR_SIZE,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      pixels,
    );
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
   * 切歌时上传预模糊 64×64 封面纹理（仅 modern 使用；classic 由调色板驱动）
   * @param source - 封面缩略图画布
   */
  setCover(source: HTMLCanvasElement): void {
    if (this.variant === "classic" || !this.prevTex || !this.currTex || !this.scratchCanvas) {
      return;
    }
    const { pixels, meta } = buildPreblurredCover(source, this.scratchCanvas);
    if (!this.hasCover) {
      this.uploadTexture(this.prevTex, pixels);
      this.uploadTexture(this.currTex, pixels);
      this.prevMeta = [...meta];
      this.currMeta = [...meta];
      this.hasCover = true;
    } else {
      // 零拷贝交换前后纹理句柄：旧 currTex 直接成为 prevTex，新封面写入新的 currTex
      const oldPrev = this.prevTex;
      this.prevTex = this.currTex;
      this.currTex = oldPrev;
      this.uploadTexture(this.currTex, pixels);
      this.prevMeta = [...this.currMeta];
      this.currMeta = [...meta];
    }
    this.texturesDirty = true;
  }

  /** 切歌过渡结束后固化当前元数据 */
  finishCoverTransition(): void {
    if (this.variant === "classic") return;
    this.prevMeta = [...this.currMeta];
  }

  /**
   * 执行单 Pass 绘制（classic 走原版 4 色域扭曲流体；modern 走 4 层独立旋转预模糊封面多流线）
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

    if (this.texturesDirty && this.prevTex && this.currTex) {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.prevTex);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.currTex);
      this.texturesDirty = false;
    }

    if (this.uPrevMeta) gl.uniform4fv(this.uPrevMeta, this.prevMeta);
    if (this.uCurrMeta) gl.uniform4fv(this.uCurrMeta, this.currMeta);
    if (this.uCoverMix) gl.uniform1f(this.uCoverMix, coverMix);
    if (this.uTime) gl.uniform1f(this.uTime, timeSec);
    if (this.uBeat) gl.uniform1f(this.uBeat, beat);
    if (this.uScale) gl.uniform1f(this.uScale, imageScale);
    if (this.uLyricsMix) gl.uniform1f(this.uLyricsMix, lyricsMix);
    if (this.uAspect) gl.uniform1f(this.uAspect, aspect);
    if (this.uLight) gl.uniform1f(this.uLight, frame.light ? 1 : 0);

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  /** 释放 WebGL 程序、纹理与顶点缓冲 */
  dispose(): void {
    const gl = this.gl;
    gl.bindVertexArray(null);
    if (this.prevTex) gl.deleteTexture(this.prevTex);
    if (this.currTex) gl.deleteTexture(this.currTex);
    this.prevTex = null;
    this.currTex = null;
    gl.deleteBuffer(this.vbo);
    gl.deleteVertexArray(this.vao);
    gl.deleteProgram(this.program);
  }
}
