import type { BackgroundVariant } from "./mesh";
import { meshFragment, meshVertex } from "./shaders";

/** 输出画布最大边长（240px 按视口宽高比缩放，仅 ~36K 像素：零颗粒、零带宽瓶颈、稳跑 60/120 FPS） */
const MAX_OUTPUT_SIZE = 240;

/** Apple Music 流体背景单帧渲染参数 */
export interface Frame {
  /** 累计动画时间（毫秒，已含流速与鼓点推进） */
  timeMs: number;
  /** 切歌色板交叉淡入进度（0 = 旧色板，1 = 新色板） */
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
  /** 视口宽高比（用于云团各向同性柔和拉伸） */
  aspect?: number;
}

/**
 * Apple Music 极致性能 WebGL2 色板液态渲染器（零纹理、零 FBO、单 DrawCall 直出）：
 * - 每帧 0 次纹理采样、0 次 FBO 切换、0 次冗余状态绑定；
 * - 仅向 GPU 同步 5 色前后色板与时间/节拍标量，单次全屏三角带直出 240px 丝滑液态极光云团。
 */
export class BackgroundGpu {
  private readonly gl: WebGL2RenderingContext;
  private readonly variant: BackgroundVariant;
  private readonly program: WebGLProgram;
  private readonly vao: WebGLVertexArrayObject;
  private readonly vbo: WebGLBuffer;

  private readonly uPrevColors: WebGLUniformLocation | null;
  private readonly uCurrColors: WebGLUniformLocation | null;
  private readonly uCoverMix: WebGLUniformLocation | null;
  private readonly uTime: WebGLUniformLocation | null;
  private readonly uBeat: WebGLUniformLocation | null;
  private readonly uScale: WebGLUniformLocation | null;
  private readonly uLyricsMix: WebGLUniformLocation | null;
  private readonly uAspect: WebGLUniformLocation | null;
  private readonly uLight: WebGLUniformLocation | null;
  private readonly uClassic: WebGLUniformLocation | null;

  private prevPalette = new Float32Array([
    0.16, 0.20, 0.28, 1.0,
    0.22, 0.27, 0.36, 0.65,
    0.26, 0.31, 0.42, 0.58,
    0.14, 0.17, 0.24, 0.55,
    0.30, 0.34, 0.44, 0.50,
    0.20, 0.24, 0.34, 0.45,
  ]);
  private currPalette = new Float32Array(this.prevPalette);
  private paletteDirty = true;

  private outWidth = MAX_OUTPUT_SIZE;
  private outHeight = MAX_OUTPUT_SIZE;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    variant: BackgroundVariant,
  ) {
    this.variant = variant;
    canvas.width = MAX_OUTPUT_SIZE;
    canvas.height = MAX_OUTPUT_SIZE;

    const gl = canvas.getContext("webgl2", {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
      powerPreference: "high-performance",
    });
    if (!gl) throw new Error("WebGL2 不可用");
    this.gl = gl;

    this.program = this.createProgram(meshVertex, meshFragment);

    const vao = gl.createVertexArray();
    const vbo = gl.createBuffer();
    if (!vao || !vbo) throw new Error("WebGL2 全屏缓冲分配失败");
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 0, 0, 1, -1, 1, 0, -1, 1, 0, 1, 1, 1, 1, 1]),
      gl.STATIC_DRAW,
    );
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 16, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 16, 8);
    this.vao = vao;
    this.vbo = vbo;

    this.uPrevColors = gl.getUniformLocation(this.program, "u_prevColors[0]");
    this.uCurrColors = gl.getUniformLocation(this.program, "u_currColors[0]");
    this.uCoverMix = gl.getUniformLocation(this.program, "u_coverMix");
    this.uTime = gl.getUniformLocation(this.program, "u_time");
    this.uBeat = gl.getUniformLocation(this.program, "u_beat");
    this.uScale = gl.getUniformLocation(this.program, "u_scale");
    this.uLyricsMix = gl.getUniformLocation(this.program, "u_lyricsMix");
    this.uAspect = gl.getUniformLocation(this.program, "u_aspect");
    this.uLight = gl.getUniformLocation(this.program, "u_light");
    this.uClassic = gl.getUniformLocation(this.program, "u_classic");

    // 一次性绑定静态管线状态，后续每帧零切换
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.useProgram(this.program);
    if (this.uClassic) gl.uniform1f(this.uClassic, variant === "classic" ? 1 : 0);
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
   * 按视口宽高比更新轻量级输出画布尺寸（最长边上限 240px）
   * @param width - 容器 CSS 宽度
   * @param height - 容器 CSS 高度
   */
  resize(width: number, height: number): void {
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
   * 更新前后 6 组面积比例星云色板用于 680ms 切歌平滑过渡
   * @param prev - 旧封面 6 组 RGBA 色板（长度 24）
   * @param curr - 新封面 6 组 RGBA 色板（长度 24）
   */
  setPalette(prev: Float32Array, curr: Float32Array): void {
    this.prevPalette = prev;
    this.currPalette = curr;
    this.paletteDirty = true;
  }

  /**
   * 兼容既有接口（色板已在 CPU 端零开销提取并通过 setPalette 同步，无需上传大纹理）
   * @param _source - 封面缩略图画布
   */
  setCover(_source: HTMLCanvasElement): void {}

  /** 切歌过渡结束后固化当前色板 */
  finishCoverTransition(): void {
    this.prevPalette = this.currPalette;
    this.paletteDirty = true;
  }

  /**
   * 每帧仅 1 个全屏 DrawCall、0 次纹理采样、0 次 FBO 切换的 Apple Music 液态极光渲染
   * @param frame - 当前帧参数
   */
  render(frame: Frame): void {
    const gl = this.gl;
    const timeSec = (Number.isFinite(frame.timeMs) ? frame.timeMs : 0) * 0.001;
    const coverMix = Number.isFinite(frame.coverMix) ? Math.min(1, Math.max(0, frame.coverMix)) : 1;
    const lyricsMix = Number.isFinite(frame.lyricsMix)
      ? Math.min(1, Math.max(0, frame.lyricsMix))
      : 1;
    const beat = Number.isFinite(frame.beat) ? Math.min(1, Math.max(0, frame.beat)) : 0;
    const imageScale = Number.isFinite(frame.imageScale) ? frame.imageScale : 1;
    const aspect =
      Number.isFinite(frame.aspect) && (frame.aspect ?? 0) > 0
        ? frame.aspect!
        : this.outWidth / Math.max(1, this.outHeight);

    if (this.paletteDirty) {
      if (this.uPrevColors) gl.uniform4fv(this.uPrevColors, this.prevPalette);
      if (this.uCurrColors) gl.uniform4fv(this.uCurrColors, this.currPalette);
      this.paletteDirty = false;
    }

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
    gl.bindVertexArray(null);
    gl.deleteBuffer(this.vbo);
    gl.deleteVertexArray(this.vao);
    gl.deleteProgram(this.program);
  }
}
