import { computeBilinearGaussianKernel } from "./blur-kernel";
import { createMesh, type BackgroundVariant } from "./mesh";
import { meshFragment, meshVertex, preblurFragment, preblurVertex } from "./shaders";

/** 封面预模糊纹理边长（仅切歌时执行一次 2-Pass 高斯模糊，每帧零模糊开销） */
const PREBLUR_SIZE = 128;
/** 默认输出画布最大边长（128px 仅 16K 像素，经 CSS 硬件双线性平滑放大，稳跑 60/120 FPS） */
const MAX_OUTPUT_SIZE = 128;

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
  /** 当前封面平均亮度（0~1，用于自适应深邃压暗，防止浅色封面发白） */
  avgLuma: number;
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
 * Apple Music 极致性能 WebGL2 渲染器（切歌预模糊 + 每帧单 Pass 直出）：
 * - 切歌时（setCover）：仅执行 1 次裁切白边 + 2-Pass 分离高斯模糊，缓存至 128×128 纹理；
 * - 每帧渲染（render）：0 次 FBO 切换、0 次模糊采样，仅 1 次 Catmull-Clark 流体网格 DrawCall 直出默认帧缓冲。
 */
export class BackgroundGpu {
  private readonly gl: WebGL2RenderingContext;
  private readonly variant: BackgroundVariant;
  private readonly slot: number;

  private readonly preblurProgram: WebGLProgram;
  private readonly meshProgram: WebGLProgram;

  private readonly quadVao: WebGLVertexArrayObject;
  private readonly quadVbo: WebGLBuffer;
  private mesh: MeshGpu;

  // 切歌预模糊专用临时资源 + 双缓冲已模糊封面纹理
  private readonly rawCoverTex: WebGLTexture;
  private readonly scratchFbo: FboTarget;
  private prevBlurred: FboTarget;
  private currBlurred: FboTarget;
  private hasCover = false;

  // Preblur uniforms
  private readonly uPreSource: WebGLUniformLocation | null;
  private readonly uPreStep: WebGLUniformLocation | null;
  private readonly uPreCrop: WebGLUniformLocation | null;
  private readonly uPreCenterWeight: WebGLUniformLocation | null;
  private readonly uPreTapCount: WebGLUniformLocation | null;
  private readonly uPreOffsets: WebGLUniformLocation | null;
  private readonly uPreWeights: WebGLUniformLocation | null;

  // Single-pass mesh uniforms
  private readonly uMeshMorph: WebGLUniformLocation | null;
  private readonly uMeshTime: WebGLUniformLocation | null;
  private readonly uMeshScale: WebGLUniformLocation | null;
  private readonly uMeshLyricsMix: WebGLUniformLocation | null;
  private readonly uMeshPrevCover: WebGLUniformLocation | null;
  private readonly uMeshCurrCover: WebGLUniformLocation | null;
  private readonly uMeshCoverMix: WebGLUniformLocation | null;
  private readonly uMeshBeat: WebGLUniformLocation | null;
  private readonly uMeshMono: WebGLUniformLocation | null;
  private readonly uMeshAvgLuma: WebGLUniformLocation | null;
  private readonly uMeshLight: WebGLUniformLocation | null;

  private outWidth = MAX_OUTPUT_SIZE;
  private outHeight = MAX_OUTPUT_SIZE;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    variant: BackgroundVariant,
  ) {
    this.variant = variant;
    this.slot = variant === "classic" ? 2 : 0;

    canvas.width = MAX_OUTPUT_SIZE;
    canvas.height = MAX_OUTPUT_SIZE;

    // 禁用 desynchronized 与 low-power，避免 Electron/Chromium 透明歌词叠加层同步掉帧至 25~35 FPS
    const gl = canvas.getContext("webgl2", {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
    });
    if (!gl) throw new Error("WebGL2 不可用");
    this.gl = gl;

    this.preblurProgram = this.createProgram(preblurVertex, preblurFragment);
    this.meshProgram = this.createProgram(meshVertex, meshFragment);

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

    this.mesh = this.buildMesh(false);

    this.rawCoverTex = this.createTexture();
    this.scratchFbo = this.createFboTarget(PREBLUR_SIZE);
    this.prevBlurred = this.createFboTarget(PREBLUR_SIZE);
    this.currBlurred = this.createFboTarget(PREBLUR_SIZE);

    // 预计算分离高斯模糊核（在 128×128 空间内 sigma = 11.2 等效大半径丝滑融合）
    const sigmaTex = variant === "classic" ? 12.0 : 10.8;
    const kernel = computeBilinearGaussianKernel(sigmaTex, 8);

    this.uPreSource = gl.getUniformLocation(this.preblurProgram, "u_source");
    this.uPreStep = gl.getUniformLocation(this.preblurProgram, "u_step");
    this.uPreCrop = gl.getUniformLocation(this.preblurProgram, "u_crop");
    this.uPreCenterWeight = gl.getUniformLocation(this.preblurProgram, "u_centerWeight");
    this.uPreTapCount = gl.getUniformLocation(this.preblurProgram, "u_tapCount");
    this.uPreOffsets = gl.getUniformLocation(this.preblurProgram, "u_offsets[0]");
    this.uPreWeights = gl.getUniformLocation(this.preblurProgram, "u_weights[0]");

    this.uMeshMorph = gl.getUniformLocation(this.meshProgram, "u_morph");
    this.uMeshTime = gl.getUniformLocation(this.meshProgram, "u_time");
    this.uMeshScale = gl.getUniformLocation(this.meshProgram, "u_scale");
    this.uMeshLyricsMix = gl.getUniformLocation(this.meshProgram, "u_lyricsMix");
    this.uMeshPrevCover = gl.getUniformLocation(this.meshProgram, "u_prevCover");
    this.uMeshCurrCover = gl.getUniformLocation(this.meshProgram, "u_currCover");
    this.uMeshCoverMix = gl.getUniformLocation(this.meshProgram, "u_coverMix");
    this.uMeshBeat = gl.getUniformLocation(this.meshProgram, "u_beat");
    this.uMeshMono = gl.getUniformLocation(this.meshProgram, "u_monochromeMix");
    this.uMeshAvgLuma = gl.getUniformLocation(this.meshProgram, "u_avgLuma");
    this.uMeshLight = gl.getUniformLocation(this.meshProgram, "u_light");

    // 一次性绑定静态 uniform
    gl.useProgram(this.preblurProgram);
    if (this.uPreSource) gl.uniform1i(this.uPreSource, 0);
    if (this.uPreCenterWeight) gl.uniform1f(this.uPreCenterWeight, kernel.centerWeight);
    if (this.uPreTapCount) gl.uniform1i(this.uPreTapCount, kernel.tapCount);
    if (this.uPreOffsets) gl.uniform1fv(this.uPreOffsets, kernel.offsets);
    if (this.uPreWeights) gl.uniform1fv(this.uPreWeights, kernel.weights);

    gl.useProgram(this.meshProgram);
    if (this.uMeshPrevCover) gl.uniform1i(this.uMeshPrevCover, 0);
    if (this.uMeshCurrCover) gl.uniform1i(this.uMeshCurrCover, 1);

    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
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

  private createTexture(): WebGLTexture {
    const gl = this.gl;
    const tex = gl.createTexture();
    if (!tex) throw new Error("WebGL2 纹理创建失败");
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
      new Uint8Array([24, 26, 32, 255]),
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

  /** 对刚上传的原始封面执行一次性 2-Pass 分离高斯模糊并缓存至目标 FBO */
  private bakeBlurredCover(target: FboTarget): void {
    const gl = this.gl;
    const step = 1.0 / PREBLUR_SIZE;

    gl.useProgram(this.preblurProgram);
    gl.bindVertexArray(this.quadVao);
    gl.viewport(0, 0, PREBLUR_SIZE, PREBLUR_SIZE);
    gl.activeTexture(gl.TEXTURE0);

    // Pass H: 裁切 8% 白边（crop = 0.84）+ 水平模糊 -> scratchFbo
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.scratchFbo.fbo);
    gl.bindTexture(gl.TEXTURE_2D, this.rawCoverTex);
    if (this.uPreCrop) gl.uniform1f(this.uPreCrop, 0.84);
    if (this.uPreStep) gl.uniform2f(this.uPreStep, step, 0);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    // Pass V: 垂直模糊 -> target（已模糊完成，后续每帧直接零开销采样）
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
    gl.bindTexture(gl.TEXTURE_2D, this.scratchFbo.tex);
    if (this.uPreCrop) gl.uniform1f(this.uPreCrop, 1.0);
    if (this.uPreStep) gl.uniform2f(this.uPreStep, 0, step);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    // 恢复默认帧缓冲与视口
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.outWidth, this.outHeight);
  }

  /**
   * 按视口宽高比更新极轻量级输出画布尺寸（最长边上限 128px，不乘 DPR）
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
      this.gl.viewport(0, 0, targetW, targetH);
    }
  }

  /**
   * 上传新封面缩略图并一次性烘焙高斯模糊缓存纹理
   * @param source - 经色彩谐和后的封面缩略图画布
   */
  setCover(source: HTMLCanvasElement): void {
    const gl = this.gl;
    if (this.hasCover) {
      const tmp = this.prevBlurred;
      this.prevBlurred = this.currBlurred;
      this.currBlurred = tmp;
    }
    gl.bindTexture(gl.TEXTURE_2D, this.rawCoverTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    this.bakeBlurredCover(this.currBlurred);
    if (!this.hasCover) {
      this.bakeBlurredCover(this.prevBlurred);
      this.hasCover = true;
    }
  }

  /** 切歌过渡结束后无需继续采样旧封面 */
  finishCoverTransition(): void {}

  /**
   * 每帧仅 1 个 DrawCall、0 次 FBO 切换的 Apple Music 流体渲染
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
    const morph = 0.5 - 0.5 * Math.cos(timeSec * 0.22);

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.useProgram(this.meshProgram);
    gl.bindVertexArray(this.mesh.vao);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.prevBlurred.tex);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.currBlurred.tex);

    if (this.uMeshMorph) gl.uniform1f(this.uMeshMorph, morph);
    if (this.uMeshTime) gl.uniform1f(this.uMeshTime, timeSec);
    if (this.uMeshScale) gl.uniform1f(this.uMeshScale, imageScale * (1.0 + beat * 0.04));
    if (this.uMeshLyricsMix) gl.uniform1f(this.uMeshLyricsMix, lyricsMix);
    if (this.uMeshCoverMix) gl.uniform1f(this.uMeshCoverMix, coverMix);
    if (this.uMeshBeat) gl.uniform1f(this.uMeshBeat, beat);
    if (this.uMeshMono) gl.uniform1f(this.uMeshMono, frame.monochromeMix);
    if (this.uMeshAvgLuma) gl.uniform1f(this.uMeshAvgLuma, frame.avgLuma);
    if (this.uMeshLight) gl.uniform1f(this.uMeshLight, frame.light ? 1 : 0);

    gl.drawElements(gl.TRIANGLES, this.mesh.indexCount, gl.UNSIGNED_SHORT, 0);
  }

  /** 释放所有 WebGL 程序、帧缓冲、网格与纹理资源 */
  dispose(): void {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindVertexArray(null);
    this.disposeMesh(this.mesh);
    gl.deleteBuffer(this.quadVbo);
    gl.deleteVertexArray(this.quadVao);
    gl.deleteTexture(this.rawCoverTex);
    gl.deleteFramebuffer(this.scratchFbo.fbo);
    gl.deleteTexture(this.scratchFbo.tex);
    gl.deleteFramebuffer(this.prevBlurred.fbo);
    gl.deleteTexture(this.prevBlurred.tex);
    gl.deleteFramebuffer(this.currBlurred.fbo);
    gl.deleteTexture(this.currBlurred.tex);
    gl.deleteProgram(this.preblurProgram);
    gl.deleteProgram(this.meshProgram);
  }
}
