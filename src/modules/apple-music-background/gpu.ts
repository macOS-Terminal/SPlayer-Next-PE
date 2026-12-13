import { computeBilinearGaussianKernel } from "./blur-kernel";
import { createMesh, type BackgroundVariant } from "./mesh";
import {
  blurFragment,
  compositeFragment,
  fullscreenVertex,
  meshFragment,
  meshVertex,
} from "./shaders";

/** 低分辨率模糊 FBO 边长（仅 16K~25K 像素，GPU 耗时 < 0.15ms/帧） */
const MODERN_FBO_SIZE = 128;
const CLASSIC_FBO_SIZE = 160;
/** 默认输出画布最大边长（不乘 devicePixelRatio，依赖 CSS 硬件双线性平滑放大） */
const MAX_OUTPUT_SIZE = 256;

/** Apple Music 流体背景单帧渲染参数 */
export interface Frame {
  /** 累计动画时间（毫秒，已含流速与节拍推进） */
  timeMs: number;
  /** 切歌封面交叉淡入进度（0 = 旧封面，1 = 新封面） */
  coverMix: number;
  /** 歌词/封面模式过渡进度（0 = 纯封面，1 = 歌词态） */
  lyricsMix: number;
  /** 封面网格呼吸缩放系数（基准 1.0，叠加节拍与外部缩放） */
  imageScale: number;
  /** 平滑后的音频低频节拍能量（0~1） */
  beat: number;
  /** 当前封面单色/低饱和程度（0 = 彩色，1 = 黑白） */
  monochromeMix: number;
  /** 是否浅色模式 */
  light: boolean;
  /** 是否竖屏布局 */
  portrait: boolean;
}

interface MeshGpu {
  vao: WebGLVertexArrayObject;
  vbo: WebGLBuffer;
  ebo: WebGLBuffer;
  indexCount: number;
  portrait: boolean;
}

interface FboTarget {
  fbo: WebGLFramebuffer;
  tex: WebGLTexture;
}

/**
 * Apple Music 真实封面流体网格 + 低分辨率分离高斯模糊 WebGL2 渲染器
 * - Pass 1：Catmull-Clark 变形网格渲染双层反向旋转真实封面至 128×128 / 160×160 FBO
 * - Pass 2 & 3：硬件双线性合并核水平 + 垂直高斯模糊
 * - Pass 4：Apple Music 鲜艳度与可读性明暗雕塑输出到轻量化画布
 */
export class BackgroundGpu {
  private readonly gl: WebGL2RenderingContext;
  private readonly variant: BackgroundVariant;
  private readonly fboSize: number;
  private readonly slot: number;

  private readonly meshProgram: WebGLProgram;
  private readonly blurProgram: WebGLProgram;
  private readonly compositeProgram: WebGLProgram;

  private readonly quadVao: WebGLVertexArrayObject;
  private readonly quadVbo: WebGLBuffer;
  private mesh: MeshGpu;

  private readonly fboA: FboTarget;
  private readonly fboB: FboTarget;
  private prevCoverTex: WebGLTexture;
  private currCoverTex: WebGLTexture;
  private hasCover = false;

  // Mesh program uniforms
  private readonly uMeshMorph: WebGLUniformLocation | null;
  private readonly uMeshTime: WebGLUniformLocation | null;
  private readonly uMeshScale: WebGLUniformLocation | null;
  private readonly uMeshLyricsMix: WebGLUniformLocation | null;
  private readonly uMeshPrevCover: WebGLUniformLocation | null;
  private readonly uMeshCurrCover: WebGLUniformLocation | null;
  private readonly uMeshCoverMix: WebGLUniformLocation | null;
  private readonly uMeshBeat: WebGLUniformLocation | null;

  // Blur program uniforms
  private readonly uBlurSource: WebGLUniformLocation | null;
  private readonly uBlurStep: WebGLUniformLocation | null;
  private readonly uBlurCenterWeight: WebGLUniformLocation | null;
  private readonly uBlurTapCount: WebGLUniformLocation | null;
  private readonly uBlurOffsets: WebGLUniformLocation | null;
  private readonly uBlurWeights: WebGLUniformLocation | null;

  // Composite program uniforms
  private readonly uCompBlurred: WebGLUniformLocation | null;
  private readonly uCompMono: WebGLUniformLocation | null;
  private readonly uCompBeat: WebGLUniformLocation | null;
  private readonly uCompLyricsMix: WebGLUniformLocation | null;
  private readonly uCompLight: WebGLUniformLocation | null;

  private readonly blurKernel: ReturnType<typeof computeBilinearGaussianKernel>;
  private outWidth = MAX_OUTPUT_SIZE;
  private outHeight = MAX_OUTPUT_SIZE;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    variant: BackgroundVariant,
  ) {
    this.variant = variant;
    this.fboSize = variant === "classic" ? CLASSIC_FBO_SIZE : MODERN_FBO_SIZE;
    this.slot = variant === "classic" ? 2 : 0;

    canvas.width = MAX_OUTPUT_SIZE;
    canvas.height = MAX_OUTPUT_SIZE;

    const gl = canvas.getContext("webgl2", {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      desynchronized: true,
      powerPreference: "low-power",
    });
    if (!gl) throw new Error("WebGL2 不可用");
    this.gl = gl;

    this.meshProgram = this.createProgram(meshVertex, meshFragment);
    this.blurProgram = this.createProgram(fullscreenVertex, blurFragment);
    this.compositeProgram = this.createProgram(fullscreenVertex, compositeFragment);

    // 全屏四边形 VAO
    const quadVao = gl.createVertexArray();
    const quadVbo = gl.createBuffer();
    if (!quadVao || !quadVbo) throw new Error("WebGL2 全屏缓冲分配失败");
    gl.bindVertexArray(quadVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, quadVbo);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 0, 0, 1, -1, 1, 0, -1, 1, 0, 1, 1, 1, 1, 1]),
      gl.STATIC_DRAW,
    );
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 16, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 16, 8);
    gl.bindVertexArray(null);
    this.quadVao = quadVao;
    this.quadVbo = quadVbo;

    // Catmull-Clark 流体网格（默认横屏，按帧动态切换）
    this.mesh = this.buildMesh(false);

    // 两个低分辨率乒乓 FBO（RGBA8 + LINEAR 硬件双线性采样）
    this.fboA = this.createFboTarget(this.fboSize);
    this.fboB = this.createFboTarget(this.fboSize);

    // 双封面纹理（支持平滑切歌交叉淡入）
    this.prevCoverTex = this.createCoverTexture();
    this.currCoverTex = this.createCoverTexture();

    // 预计算分离高斯模糊核（在 128/160 纹理空间内 sigma ≈ 10~11 texel 等效全屏大半径柔化）
    const sigmaTex = variant === "classic" ? 11.5 : 9.8;
    this.blurKernel = computeBilinearGaussianKernel(sigmaTex, 8);

    // 缓存所有 uniform 位置，渲染热路径零字符串查找
    this.uMeshMorph = gl.getUniformLocation(this.meshProgram, "u_morph");
    this.uMeshTime = gl.getUniformLocation(this.meshProgram, "u_time");
    this.uMeshScale = gl.getUniformLocation(this.meshProgram, "u_scale");
    this.uMeshLyricsMix = gl.getUniformLocation(this.meshProgram, "u_lyricsMix");
    this.uMeshPrevCover = gl.getUniformLocation(this.meshProgram, "u_prevCover");
    this.uMeshCurrCover = gl.getUniformLocation(this.meshProgram, "u_currCover");
    this.uMeshCoverMix = gl.getUniformLocation(this.meshProgram, "u_coverMix");
    this.uMeshBeat = gl.getUniformLocation(this.meshProgram, "u_beat");

    this.uBlurSource = gl.getUniformLocation(this.blurProgram, "u_source");
    this.uBlurStep = gl.getUniformLocation(this.blurProgram, "u_step");
    this.uBlurCenterWeight = gl.getUniformLocation(this.blurProgram, "u_centerWeight");
    this.uBlurTapCount = gl.getUniformLocation(this.blurProgram, "u_tapCount");
    this.uBlurOffsets = gl.getUniformLocation(this.blurProgram, "u_offsets[0]");
    this.uBlurWeights = gl.getUniformLocation(this.blurProgram, "u_weights[0]");

    this.uCompBlurred = gl.getUniformLocation(this.compositeProgram, "u_blurred");
    this.uCompMono = gl.getUniformLocation(this.compositeProgram, "u_monochromeMix");
    this.uCompBeat = gl.getUniformLocation(this.compositeProgram, "u_beat");
    this.uCompLyricsMix = gl.getUniformLocation(this.compositeProgram, "u_lyricsMix");
    this.uCompLight = gl.getUniformLocation(this.compositeProgram, "u_light");

    // 一次性绑定静态模糊核 uniform
    gl.useProgram(this.blurProgram);
    if (this.uBlurSource) gl.uniform1i(this.uBlurSource, 0);
    if (this.uBlurCenterWeight) gl.uniform1f(this.uBlurCenterWeight, this.blurKernel.centerWeight);
    if (this.uBlurTapCount) gl.uniform1i(this.uBlurTapCount, this.blurKernel.tapCount);
    if (this.uBlurOffsets) gl.uniform1fv(this.uBlurOffsets, this.blurKernel.offsets);
    if (this.uBlurWeights) gl.uniform1fv(this.uBlurWeights, this.blurKernel.weights);

    gl.useProgram(this.meshProgram);
    if (this.uMeshPrevCover) gl.uniform1i(this.uMeshPrevCover, 0);
    if (this.uMeshCurrCover) gl.uniform1i(this.uMeshCurrCover, 1);

    gl.useProgram(this.compositeProgram);
    if (this.uCompBlurred) gl.uniform1i(this.uCompBlurred, 0);

    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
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
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      1,
      1,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      new Uint8Array([28, 30, 36, 255]),
    );
    return tex;
  }

  private createFboTarget(size: number): FboTarget {
    const gl = this.gl;
    const tex = gl.createTexture();
    const fbo = gl.createFramebuffer();
    if (!tex || !fbo) throw new Error("WebGL2 离屏帧缓冲创建失败");
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, size, size, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);

    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { fbo, tex };
  }

  private buildMesh(portrait: boolean): MeshGpu {
    const gl = this.gl;
    const { vertices, indices } = createMesh(this.variant, portrait, this.slot);
    const vao = gl.createVertexArray();
    const vbo = gl.createBuffer();
    const ebo = gl.createBuffer();
    if (!vao || !vbo || !ebo) throw new Error("WebGL2 流体网格缓冲分配失败");

    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ebo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);

    // 交错布局：(from.xy, to.xy, uv.xy) -> stride = 24 bytes
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 24, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 24, 8);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 24, 16);
    gl.bindVertexArray(null);

    return { vao, vbo, ebo, indexCount: indices.length, portrait };
  }

  private disposeMesh(mesh: MeshGpu): void {
    const gl = this.gl;
    gl.deleteBuffer(mesh.vbo);
    gl.deleteBuffer(mesh.ebo);
    gl.deleteVertexArray(mesh.vao);
  }

  /**
   * 按视口宽高比更新轻量化输出画布尺寸（最长边上限 256px，确保稳跑 60/120 FPS）
   * @param width - 容器 CSS 宽度
   * @param height - 容器 CSS 高度
   */
  resize(width: number, height: number): void {
    const safeW = Math.max(1, width);
    const safeH = Math.max(1, height);
    const scale = Math.min(1, MAX_OUTPUT_SIZE / Math.max(safeW, safeH));
    const targetW = Math.max(64, Math.round(safeW * scale));
    const targetH = Math.max(64, Math.round(safeH * scale));
    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
      this.outWidth = targetW;
      this.outHeight = targetH;
    }
  }

  /**
   * 上传新封面缩略图至 GPU，并与上一张封面保留双纹理供交叉淡入
   * @param source - 经色彩谐和后的封面缩略图画布
   */
  setCover(source: HTMLCanvasElement): void {
    const gl = this.gl;
    if (this.hasCover) {
      // 交换双缓冲纹理，避免整张纹理拷贝开销
      const tmp = this.prevCoverTex;
      this.prevCoverTex = this.currCoverTex;
      this.currCoverTex = tmp;
    }
    gl.bindTexture(gl.TEXTURE_2D, this.currCoverTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    if (!this.hasCover) {
      gl.bindTexture(gl.TEXTURE_2D, this.prevCoverTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
      this.hasCover = true;
    }
  }

  /** 切歌过渡结束后无需继续采样旧封面，直接保持单纹理采样路径 */
  finishCoverTransition(): void {}

  /**
   * 执行 4-Pass 极轻量级 Apple Music 流体背景渲染
   * @param frame - 当前帧参数
   */
  render(frame: Frame): void {
    const gl = this.gl;
    if (this.mesh.portrait !== frame.portrait) {
      const nextMesh = this.buildMesh(frame.portrait);
      this.disposeMesh(this.mesh);
      this.mesh = nextMesh;
    }

    const timeSec = (Number.isFinite(frame.timeMs) ? frame.timeMs : 0) * 0.001;
    const coverMix = Number.isFinite(frame.coverMix) ? Math.min(1, Math.max(0, frame.coverMix)) : 1;
    const lyricsMix = Number.isFinite(frame.lyricsMix)
      ? Math.min(1, Math.max(0, frame.lyricsMix))
      : 1;
    const beat = Number.isFinite(frame.beat) ? Math.min(1, Math.max(0, frame.beat)) : 0;
    const imageScale = Number.isFinite(frame.imageScale) ? frame.imageScale : 1;
    const morph = 0.5 - 0.5 * Math.cos(timeSec * 0.24);

    // Pass 1: Catmull-Clark 流体网格 -> FBO A (128×128 或 160×160)
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fboA.fbo);
    gl.viewport(0, 0, this.fboSize, this.fboSize);
    gl.useProgram(this.meshProgram);
    gl.bindVertexArray(this.mesh.vao);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.prevCoverTex);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.currCoverTex);

    if (this.uMeshMorph) gl.uniform1f(this.uMeshMorph, morph);
    if (this.uMeshTime) gl.uniform1f(this.uMeshTime, timeSec);
    if (this.uMeshScale) gl.uniform1f(this.uMeshScale, imageScale * (1.0 + beat * 0.045));
    if (this.uMeshLyricsMix) gl.uniform1f(this.uMeshLyricsMix, lyricsMix);
    if (this.uMeshCoverMix) gl.uniform1f(this.uMeshCoverMix, coverMix);
    if (this.uMeshBeat) gl.uniform1f(this.uMeshBeat, beat);

    gl.drawElements(gl.TRIANGLES, this.mesh.indexCount, gl.UNSIGNED_SHORT, 0);

    // Pass 2: 水平分离高斯模糊 (FBO A -> FBO B)
    const texelStep = 1.0 / this.fboSize;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fboB.fbo);
    gl.useProgram(this.blurProgram);
    gl.bindVertexArray(this.quadVao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.fboA.tex);
    if (this.uBlurStep) gl.uniform2f(this.uBlurStep, texelStep, 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    // Pass 3: 垂直分离高斯模糊 (FBO B -> FBO A)
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fboA.fbo);
    gl.bindTexture(gl.TEXTURE_2D, this.fboB.tex);
    if (this.uBlurStep) gl.uniform2f(this.uBlurStep, 0, texelStep);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    // Pass 4: Apple Music 鲜艳度与明暗雕塑输出到默认画布
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.outWidth, this.outHeight);
    gl.useProgram(this.compositeProgram);
    gl.bindTexture(gl.TEXTURE_2D, this.fboA.tex);
    if (this.uCompMono) gl.uniform1f(this.uCompMono, frame.monochromeMix);
    if (this.uCompBeat) gl.uniform1f(this.uCompBeat, beat);
    if (this.uCompLyricsMix) gl.uniform1f(this.uCompLyricsMix, lyricsMix);
    if (this.uCompLight) gl.uniform1f(this.uCompLight, frame.light ? 1 : 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  /** 释放所有 WebGL 程序、帧缓冲、网格与纹理资源 */
  dispose(): void {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindVertexArray(null);
    this.disposeMesh(this.mesh);
    gl.deleteBuffer(this.quadVbo);
    gl.deleteVertexArray(this.quadVao);
    gl.deleteFramebuffer(this.fboA.fbo);
    gl.deleteTexture(this.fboA.tex);
    gl.deleteFramebuffer(this.fboB.fbo);
    gl.deleteTexture(this.fboB.tex);
    gl.deleteTexture(this.prevCoverTex);
    gl.deleteTexture(this.currCoverTex);
    gl.deleteProgram(this.meshProgram);
    gl.deleteProgram(this.blurProgram);
    gl.deleteProgram(this.compositeProgram);
  }
}
