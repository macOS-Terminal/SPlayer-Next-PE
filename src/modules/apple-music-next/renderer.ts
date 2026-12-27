import { decodeBackdropLut } from "./lut-data";
import { getCachedPinchMesh, PINCH_VERTEX_OFFSETS, PINCH_VERTEX_STRIDE_FLOATS } from "./mesh";
import {
  BLENDED_FRAGMENT_SHADER,
  BOX_DOWNSAMPLE_FRAGMENT_SHADER,
  COPY_FRAGMENT_SHADER,
  COPY_VERTEX_SHADER,
  GAUSSIAN_BLUR_FRAGMENT_SHADER,
  IDENTITY_VERTEX_SHADER,
  PINCH_FRAGMENT_SHADER,
  PINCH_VERTEX_SHADER,
  ROTATION_FRAGMENT_SHADER,
  ROTATION_VERTEX_SHADER,
  STATIC_QUAD_INDICES,
  STATIC_QUAD_VERTICES,
} from "./shaders";
import type { ComputedUniforms } from "./transition";
import type { AppleMusicNextDetailLevel } from "./types";

interface FboTarget {
  tex: WebGLTexture;
  fbo: WebGLFramebuffer;
  w: number;
  h: number;
}

interface ProgramInfo {
  program: WebGLProgram;
  uniforms: Map<string, WebGLUniformLocation | null>;
}

interface MeshBuffers {
  vao: WebGLVertexArrayObject;
  vbo: WebGLBuffer;
  ibo: WebGLBuffer;
  indexCount: number;
}

/** 原生 TextureBlender 固定输出尺寸 128×128 rgba16Float */
const BLEND_SIZE = 128;

/** 占位灰（对应原生宿主 placeholderColor = systemGrayColor #8e8e93） */
const PLACEHOLDER_GRAY = 0x8e8e93;

/**
 * WebGL2 四阶段 GPU 管线（128 混合 -> 3 实例旋转 -> 1/4 大半径高斯 -> Pinch 形变 + 32³ LUT）
 * 所有 GL 对象统一登记，支持完整销毁与 context 恢复重建
 */
export class AppleMusicNextGpuPipeline {
  readonly gl: WebGL2RenderingContext;

  private programs: Record<string, ProgramInfo> = {};
  private textures: WebGLTexture[] = [];
  private framebuffers: WebGLFramebuffer[] = [];
  private buffers: WebGLBuffer[] = [];
  private vaos: WebGLVertexArrayObject[] = [];

  private quadVao: WebGLVertexArrayObject | null = null;
  private boundVao: WebGLVertexArrayObject | null = null;
  private boundProgram: WebGLProgram | null = null;
  private sourceTex: WebGLTexture | null = null;
  private lutTex: WebGLTexture | null = null;

  private blendOutput: FboTarget | null = null;
  private blendDest: FboTarget | null = null;
  private rotSource: FboTarget | null = null;
  private blurred: FboTarget | null = null;

  private pyramidFbos: FboTarget[] = [];
  private blurTmpH: FboTarget | null = null;

  private meshBuffers: Partial<Record<"compact" | "wide", MeshBuffers>> = {};
  private uploadedMeshKey: Record<"compact" | "wide", string> = { compact: "", wide: "" };

  private estimatedBytes = 0;
  private placeholderCanvas: HTMLCanvasElement;

  constructor(
    gl: WebGL2RenderingContext,
    private floatExt: unknown,
  ) {
    this.gl = gl;
    void this.floatExt;
    this.placeholderCanvas = document.createElement("canvas");
    this.placeholderCanvas.width = 1;
    this.placeholderCanvas.height = 1;
    const ctx = this.placeholderCanvas.getContext("2d", { alpha: false });
    if (ctx) {
      ctx.fillStyle = `#${PLACEHOLDER_GRAY.toString(16).padStart(6, "0")}`;
      ctx.fillRect(0, 0, 1, 1);
    }
    this.initResources();
  }

  private compile(type: number, source: string): WebGLShader {
    const gl = this.gl;
    const shader = gl.createShader(type);
    if (!shader) throw new Error("无法创建 WebGL 着色器");
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(shader) ?? "未知编译错误";
      gl.deleteShader(shader);
      throw new Error(`Shader 编译失败: ${log}`);
    }
    return shader;
  }

  private createProgram(name: string, vsSource: string, fsSource: string): ProgramInfo {
    const gl = this.gl;
    const vs = this.compile(gl.VERTEX_SHADER, vsSource);
    const fs = this.compile(gl.FRAGMENT_SHADER, fsSource);
    const program = gl.createProgram();
    if (!program) throw new Error("无法创建 WebGL 程序");
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(program) ?? "未知链接错误";
      gl.deleteProgram(program);
      throw new Error(`Program 链接失败: ${log}`);
    }
    this.programs[name] = { program, uniforms: new Map() };
    return this.programs[name];
  }

  private loc(progName: string, uniformName: string): WebGLUniformLocation | null {
    const info = this.programs[progName];
    if (!info) return null;
    if (info.uniforms.has(uniformName)) return info.uniforms.get(uniformName)!;
    const l = this.gl.getUniformLocation(info.program, uniformName);
    info.uniforms.set(uniformName, l);
    return l;
  }

  private trackBuffer(buf: WebGLBuffer): WebGLBuffer {
    this.buffers.push(buf);
    return buf;
  }

  private trackVao(vao: WebGLVertexArrayObject): WebGLVertexArrayObject {
    this.vaos.push(vao);
    return vao;
  }

  private trackTex(tex: WebGLTexture): WebGLTexture {
    this.textures.push(tex);
    return tex;
  }

  private createFbo(w: number, h: number, bytePerPixel = 8): FboTarget {
    const gl = this.gl;
    const tex = this.trackTex(gl.createTexture()!);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null);

    const fbo = gl.createFramebuffer()!;
    this.framebuffers.push(fbo);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindTexture(gl.TEXTURE_2D, null);
    if (status !== gl.FRAMEBUFFER_COMPLETE) {
      throw new Error(`FBO 不完整 (0x${status.toString(16)})，尺寸 ${w}x${h}`);
    }
    this.estimatedBytes += w * h * bytePerPixel;
    return { tex, fbo, w, h };
  }

  private deleteFbo(target: FboTarget | null): void {
    if (!target) return;
    const gl = this.gl;
    const ti = this.textures.indexOf(target.tex);
    if (ti >= 0) this.textures.splice(ti, 1);
    const fi = this.framebuffers.indexOf(target.fbo);
    if (fi >= 0) this.framebuffers.splice(fi, 1);
    gl.deleteTexture(target.tex);
    gl.deleteFramebuffer(target.fbo);
    this.estimatedBytes = Math.max(0, this.estimatedBytes - target.w * target.h * 8);
    target.tex = null as unknown as WebGLTexture;
  }

  private initResources(): void {
    const gl = this.gl;
    this.estimatedBytes = 0;
    this.createProgram("blend", IDENTITY_VERTEX_SHADER, BLENDED_FRAGMENT_SHADER);
    this.createProgram("copy", COPY_VERTEX_SHADER, COPY_FRAGMENT_SHADER);
    this.createProgram("box", COPY_VERTEX_SHADER, BOX_DOWNSAMPLE_FRAGMENT_SHADER);
    this.createProgram("gauss", COPY_VERTEX_SHADER, GAUSSIAN_BLUR_FRAGMENT_SHADER);
    this.createProgram("rotation", ROTATION_VERTEX_SHADER, ROTATION_FRAGMENT_SHADER);
    this.createProgram("pinch", PINCH_VERTEX_SHADER, PINCH_FRAGMENT_SHADER);

    this.quadVao = this.trackVao(gl.createVertexArray()!);
    const quadVbo = this.trackBuffer(gl.createBuffer()!);
    const quadIbo = this.trackBuffer(gl.createBuffer()!);
    this.bindVao(this.quadVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, quadVbo);
    gl.bufferData(gl.ARRAY_BUFFER, STATIC_QUAD_VERTICES, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 32, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 32, 16);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, quadIbo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, STATIC_QUAD_INDICES, gl.STATIC_DRAW);
    this.bindVao(null);

    this.sourceTex = this.trackTex(gl.createTexture()!);
    gl.bindTexture(gl.TEXTURE_2D, this.sourceTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    this.estimatedBytes += 128 * 128 * 4;

    this.lutTex = this.trackTex(gl.createTexture()!);
    gl.bindTexture(gl.TEXTURE_3D, this.lutTex);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage3D(
      gl.TEXTURE_3D,
      0,
      gl.RGBA8,
      32,
      32,
      32,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      decodeBackdropLut(),
    );
    gl.bindTexture(gl.TEXTURE_3D, null);
    this.estimatedBytes += 32 * 32 * 32 * 4;

    this.blendOutput = this.createFbo(BLEND_SIZE, BLEND_SIZE);
    this.blendDest = this.createFbo(BLEND_SIZE, BLEND_SIZE);
    this.clearFbo(this.blendOutput);
    this.clearFbo(this.blendDest);
  }

  private clearFbo(target: FboTarget): void {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
    gl.viewport(0, 0, target.w, target.h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  /** 释放所有已创建的 GL 资源（不触碰外部传入的 canvas） */
  dispose(): void {
    const gl = this.gl;
    for (const t of this.textures) gl.deleteTexture(t);
    for (const f of this.framebuffers) gl.deleteFramebuffer(f);
    for (const b of this.buffers) gl.deleteBuffer(b);
    for (const v of this.vaos) gl.deleteVertexArray(v);
    for (const key of Object.keys(this.programs)) {
      gl.deleteProgram(this.programs[key].program);
    }
    this.textures = [];
    this.framebuffers = [];
    this.buffers = [];
    this.vaos = [];
    this.programs = {};
    this.quadVao = null;
    this.boundVao = null;
    this.boundProgram = null;
    this.sourceTex = null;
    this.lutTex = null;
    this.blendOutput = null;
    this.blendDest = null;
    this.rotSource = null;
    this.blurred = null;
    this.pyramidFbos = [];
    this.blurTmpH = null;
    this.meshBuffers = {};
    this.uploadedMeshKey = { compact: "", wide: "" };
    this.estimatedBytes = 0;
  }

  /** 上传原生 128×128 内缩略图画布到封面源纹理（调用方已按 min(cgW,128) 绘制且 alpha 不透明） */
  uploadCoverCanvas(canvas: HTMLCanvasElement): void {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.sourceTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.bindTexture(gl.TEXTURE_2D, null);
  }

  /** 无封面时的原生 systemGrayColor 1×1 占位纹理 */
  uploadPlaceholderCover(): void {
    this.uploadCoverCanvas(this.placeholderCanvas);
  }

  /** 按 drawable 尺寸与细节档位重建 1/4（或档位对应）离屏纹理 */
  resizeOffscreen(
    drawableWidth: number,
    drawableHeight: number,
    detail: AppleMusicNextDetailLevel,
  ): void {
    const gl = this.gl;
    void detail; // 仅原生 1/4 离屏规格
    const divisor = 4;
    const w =
      drawableWidth >= 4 && drawableHeight >= 4
        ? Math.max(1, Math.trunc(drawableWidth / divisor))
        : 0;
    const h =
      drawableWidth >= 4 && drawableHeight >= 4
        ? Math.max(1, Math.trunc(drawableHeight / divisor))
        : 0;

    if ((this.rotSource?.w ?? 0) !== w || (this.rotSource?.h ?? 0) !== h) {
      this.deleteFbo(this.rotSource);
      this.deleteFbo(this.blurred);
      this.rotSource = null;
      this.blurred = null;
      if (w > 0 && h > 0) {
        this.rotSource = this.createFbo(w, h);
        this.blurred = this.createFbo(w, h);
        this.clearFbo(this.rotSource);
        this.clearFbo(this.blurred);
      }
      gl.bindTexture(gl.TEXTURE_2D, null);
    }
  }

  getOffscreenSize(): { w: number; h: number } {
    return { w: this.rotSource?.w ?? 0, h: this.rotSource?.h ?? 0 };
  }

  getEstimatedGpuMemoryMb(): number {
    return this.estimatedBytes / (1024 * 1024);
  }

  private bindFboDraw(target: FboTarget | null, width: number, height: number): void {
    const gl = this.gl;
    if (target) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
      gl.viewport(0, 0, target.w, target.h);
    } else {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, width, height);
    }
  }

  private useProgram(name: string): void {
    const program = this.programs[name].program;
    if (this.boundProgram === program) return;
    this.gl.useProgram(program);
    this.boundProgram = program;
  }

  private bindVao(vao: WebGLVertexArrayObject | null): void {
    if (this.boundVao === vao) return;
    this.gl.bindVertexArray(vao);
    this.boundVao = vao;
  }

  private drawQuad(): void {
    const gl = this.gl;
    this.bindVao(this.quadVao);
    gl.drawElements(gl.TRIANGLES, 6, gl.UNSIGNED_SHORT, 0);
  }

  private bindTex2d(unit: number, tex: WebGLTexture | null): void {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, tex);
  }

  private ensurePyramidFbo(index: number, w: number, h: number): FboTarget {
    const existing = this.pyramidFbos[index];
    if (existing && existing.w === w && existing.h === h) return existing;
    if (existing) this.deleteFbo(existing);
    const next = this.createFbo(w, h);
    this.pyramidFbos[index] = next;
    return next;
  }

  private ensureSmallFbo(w: number, h: number): FboTarget {
    const cur = this.blurTmpH;
    if (cur && cur.w === w && cur.h === h) return cur;
    const next = this.createFbo(w, h);
    this.blurTmpH = next;
    if (cur) {
      const gl = this.gl;
      const ti = this.textures.indexOf(cur.tex);
      if (ti >= 0) this.textures.splice(ti, 1);
      const fi = this.framebuffers.indexOf(cur.fbo);
      if (fi >= 0) this.framebuffers.splice(fi, 1);
      this.estimatedBytes = Math.max(0, this.estimatedBytes - cur.w * cur.h * 8);
      gl.deleteTexture(cur.tex);
      gl.deleteFramebuffer(cur.fbo);
    }
    return next;
  }

  private gaussianWeightCache = new Map<string, { weights: Float32Array; radius: number }>();

  private computeGaussianWeights(sigma: number): { weights: Float32Array; radius: number } {
    const effectiveSigma = Math.max(0.01, sigma);
    const key = effectiveSigma.toFixed(3);
    const cached = this.gaussianWeightCache.get(key);
    if (cached) return cached;
    const radius = Math.min(32, Math.max(1, Math.ceil(effectiveSigma * 3)));
    const weights = new Float32Array(33);
    let total = 0;
    for (let i = 0; i <= radius; i++) {
      const w = Math.exp(-0.5 * ((i / effectiveSigma) * (i / effectiveSigma)));
      weights[i] = w;
      total += i === 0 ? w : 2 * w;
    }
    for (let i = 0; i <= radius; i++) weights[i] /= total;
    const result = { weights, radius };
    if (this.gaussianWeightCache.size >= 64) this.gaussianWeightCache.clear();
    this.gaussianWeightCache.set(key, result);
    return result;
  }

  /**
   * 大半径高斯模糊（等效 MPSImageGaussianBlur，DC 增益恒为 1，边缘 CLAMP_TO_EDGE）
   * 原生 sigma_off = blurRadius * displayScale / 4（1/4 离屏纹素）等价于屏幕空间 sigma = blurRadius（pt）
   * 这里按实际离屏尺寸与 CSS 尺寸比换算各轴离屏 sigma，并用多尺度 2×2 box 预滤波 + 精确离散高斯保证大方差下恒定低开销
   * @param cssWidth - 布局 CSS 宽度
   * @param cssHeight - 布局 CSS 高度
   * @param sigmaPt - 目标屏幕空间高斯标准差（pt，默认 blurStrength=1 时等于当前 rotation.blurRadius）
   */
  private drawGaussian(cssWidth: number, cssHeight: number, sigmaPt: number): void {
    const gl = this.gl;
    const src = this.rotSource;
    const dst = this.blurred;
    if (!src || !dst || src.w <= 0 || src.h <= 0) return;

    const safeCssW = Math.max(1, cssWidth);
    const safeCssH = Math.max(1, cssHeight);
    const sigmaXOff = Math.max(0.01, sigmaPt * (src.w / safeCssW));
    const sigmaYOff = Math.max(0.01, sigmaPt * (src.h / safeCssH));

    let levels = 0;
    for (; levels < 4; levels++) {
      const scale = 1 << levels;
      const smallX = sigmaXOff / scale;
      const smallY = sigmaYOff / scale;
      const wSmall = Math.max(1, Math.floor(src.w / scale));
      const hSmall = Math.max(1, Math.floor(src.h / scale));
      const preVar = (2 * Math.pow(4, levels) - 1) / 12;
      const okVariance =
        preVar < 0.5 * sigmaXOff * sigmaXOff && preVar < 0.5 * sigmaYOff * sigmaYOff;
      if (smallX <= 8 && smallY <= 8 && okVariance && wSmall >= 2 && hSmall >= 2) {
        break;
      }
    }

    let currentTex = src.tex;
    let curW = src.w;
    let curH = src.h;
    if (levels > 0) {
      gl.disable(gl.BLEND);
      this.useProgram("box");
      for (let l = 0; l < levels; l++) {
        const nextW = Math.max(1, Math.floor(curW / 2));
        const nextH = Math.max(1, Math.floor(curH / 2));
        const target = this.ensurePyramidFbo(l, nextW, nextH);
        this.bindFboDraw(target, nextW, nextH);
        this.bindTex2d(0, currentTex);
        gl.uniform1i(this.loc("box", "uTexture"), 0);
        gl.uniform2f(this.loc("box", "uSrcTexelSize"), 1 / curW, 1 / curH);
        this.drawQuad();
        currentTex = target.tex;
        curW = nextW;
        curH = nextH;
      }
    }

    const tmpH = this.ensureSmallFbo(curW, curH);

    const preVar = (2 * Math.pow(4, levels) - 1) / 12;
    const scaleFactor = 1 << levels;
    const sigmaGaussXSmall =
      Math.sqrt(Math.max(0.0004, sigmaXOff * sigmaXOff - preVar)) / scaleFactor;
    const sigmaGaussYSmall =
      Math.sqrt(Math.max(0.0004, sigmaYOff * sigmaYOff - preVar)) / scaleFactor;
    const gx = this.computeGaussianWeights(sigmaGaussXSmall);
    const gy = this.computeGaussianWeights(sigmaGaussYSmall);

    this.useProgram("gauss");
    this.bindTex2d(0, currentTex);
    gl.uniform1i(this.loc("gauss", "uTexture"), 0);

    this.bindFboDraw(tmpH, curW, curH);
    gl.uniform2f(this.loc("gauss", "uDirection"), 1 / curW, 0);
    gl.uniform1fv(this.loc("gauss", "uWeights[0]"), gx.weights);
    gl.uniform1i(this.loc("gauss", "uRadius"), gx.radius);
    this.drawQuad();

    // 垂直高斯直接写入目标 FBO（vGlUv 归一化 0..1，下采样级差由线性采样隐式上采样），省去一次全屏拷贝通道
    this.bindFboDraw(dst, dst.w, dst.h);
    this.bindTex2d(0, tmpH.tex);
    gl.uniform2f(this.loc("gauss", "uDirection"), 0, 1 / curH);
    gl.uniform1fv(this.loc("gauss", "uWeights[0]"), gy.weights);
    gl.uniform1i(this.loc("gauss", "uRadius"), gy.radius);
    this.drawQuad();
    this.bindVao(null);
  }

  private ensurePinchMesh(kind: "compact" | "wide", presetIndex: number): MeshBuffers {
    const gl = this.gl;
    const key = `${kind}:${presetIndex}`;
    const existing = this.meshBuffers[kind];
    if (existing && this.uploadedMeshKey[kind] === key) return existing;

    const data = getCachedPinchMesh(presetIndex, kind);
    let mb = existing;
    if (!mb) {
      const vao = this.trackVao(gl.createVertexArray()!);
      const vbo = this.trackBuffer(gl.createBuffer()!);
      const ibo = this.trackBuffer(gl.createBuffer()!);
      mb = { vao, vbo, ibo, indexCount: data.indexCount };
      this.meshBuffers[kind] = mb;
    }
    mb.indexCount = data.indexCount;
    this.uploadedMeshKey[kind] = key;

    this.bindVao(mb.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, mb.vbo);
    gl.bufferData(gl.ARRAY_BUFFER, data.vertices, gl.STATIC_DRAW);
    const stride = PINCH_VERTEX_STRIDE_FLOATS * 4;
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, stride, PINCH_VERTEX_OFFSETS.position);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, stride, PINCH_VERTEX_OFFSETS.uv);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 3, gl.FLOAT, false, stride, PINCH_VERTEX_OFFSETS.fromPosition);
    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 2, gl.FLOAT, false, stride, PINCH_VERTEX_OFFSETS.toPosition);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, mb.ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, data.indices, gl.STATIC_DRAW);
    this.bindVao(null);
    return mb;
  }

  /**
   * 执行完整一帧原生渲染（单一命令流，禁止混合，顺序严格为 Pass 1 -> Pass 2 -> 高斯 -> Pass 3）
   * @param u - CPU 计算得到的本帧 uniform 快照
   * @param drawableWidth - 输出 drawable 像素宽度
   * @param drawableHeight - 输出 drawable 像素高度
   * @param cssWidth - 容器 CSS 宽度
   * @param cssHeight - 容器 CSS 高度
   * @param compactPreset - compact 网格预设索引
   * @param widePreset - wide 网格预设索引
   * @param warpStrength - 扭曲强度倍率（1.0 为原生）
   * @param colorGradingStrength - LUT 色彩分级强度（1.0 为原生）
   * @param blurStrength - 模糊强度倍率（1.0 为原生）
   */
  renderFrame(
    u: ComputedUniforms,
    drawableWidth: number,
    drawableHeight: number,
    cssWidth: number,
    cssHeight: number,
    compactPreset: number,
    widePreset: number,
    warpStrength: number,
    colorGradingStrength: number,
    blurStrength: number,
    shouldBlit = false,
  ): void {
    const gl = this.gl;
    if (!this.quadVao || !this.blendOutput || !this.blendDest || !this.sourceTex) return;

    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);

    // 稳态（无切歌交叉淡化）直接把源纹理送入 Pass 2，省去每帧 128×128 混合通道
    const steadySource = !shouldBlit && u.textureTransitionMix >= 0.9999;
    if (!steadySource) {
      // 原生 TextureBlender.draw：blitToDest 时先快照 outputTexture 到 destTexture，再渲染 mix(dest, source, mix)
      if (shouldBlit) {
        this.useProgram("copy");
        this.bindFboDraw(this.blendDest, BLEND_SIZE, BLEND_SIZE);
        this.bindTex2d(0, this.blendOutput.tex);
        gl.uniform1i(this.loc("copy", "uTexture"), 0);
        this.drawQuad();
      }
      // Pass 1: 128x128 交叉淡化混合
      this.useProgram("blend");
      this.bindFboDraw(this.blendOutput, BLEND_SIZE, BLEND_SIZE);
      this.bindTex2d(0, this.sourceTex);
      this.bindTex2d(1, this.blendDest.tex);
      gl.uniform1i(this.loc("blend", "uSource"), 0);
      gl.uniform1i(this.loc("blend", "uDest"), 1);
      gl.uniform1f(this.loc("blend", "uTextureTransitionMix"), u.textureTransitionMix);
      this.drawQuad();
    }

    if (!this.rotSource || !this.blurred) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      return;
    }

    // Pass 2: 3 实例旋转合成到 1/4 离屏 +0xa0（渲染前清屏 (0,0,0,0)，loadAction=2）
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.rotSource.fbo);
    gl.viewport(0, 0, this.rotSource.w, this.rotSource.h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    this.useProgram("rotation");
    this.bindVao(this.quadVao);
    gl.uniform1f(this.loc("rotation", "uTime"), u.time);
    gl.uniformMatrix4fv(this.loc("rotation", "uViewMatrix"), false, u.viewMatrix);
    gl.uniformMatrix4fv(this.loc("rotation", "uModelMatrix[0]"), false, u.modelMatrices);
    gl.uniform1fv(this.loc("rotation", "uModelTimeScale[0]"), u.modelTimeScales);
    gl.uniform4fv(this.loc("rotation", "uSpectrumPower"), u.spectrumPower);
    gl.uniform1f(this.loc("rotation", "uSaturation"), u.saturation);
    gl.uniform1f(this.loc("rotation", "uBlackScrimAlpha"), u.blackScrimAlpha);
    this.bindTex2d(0, steadySource ? this.sourceTex : this.blendOutput.tex);
    gl.uniform1i(this.loc("rotation", "uSource"), 0);
    gl.drawElementsInstanced(gl.TRIANGLES, 6, gl.UNSIGNED_SHORT, 0, 3);

    // MPS 高斯等效：+0xa0 -> +0xa8 blurredTexture
    this.drawGaussian(cssWidth, cssHeight, this.blurSigmaPt(u, blurStrength));

    // Pass 3: Pinch 网格 + 去预乘 + 白 scrim + 32³ 原生 LUT，输出至 drawable
    const pinchIsWide = u.env.isWide;
    const kind: "compact" | "wide" = pinchIsWide ? "wide" : "compact";
    const mesh = this.ensurePinchMesh(kind, pinchIsWide ? widePreset : compactPreset);

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, drawableWidth, drawableHeight);
    this.useProgram("pinch");
    this.bindVao(mesh.vao);
    this.bindTex2d(0, this.blurred.tex);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_3D, this.lutTex);
    gl.uniform1i(this.loc("pinch", "uBlurred"), 0);
    gl.uniform1i(this.loc("pinch", "uLut"), 1);
    gl.uniform1f(this.loc("pinch", "uWarpMix"), u.warpMix);
    gl.uniform1f(this.loc("pinch", "uPinchMix"), u.pinchMix);
    gl.uniform1f(this.loc("pinch", "uWhiteScrimAlpha"), u.whiteScrimAlpha);
    gl.uniform1f(this.loc("pinch", "uWarpStrength"), warpStrength);
    gl.uniform4fv(this.loc("pinch", "uSpectrumPower"), u.spectrumPower);
    gl.uniform1f(this.loc("pinch", "uColorGradingStrength"), colorGradingStrength);
    gl.drawElements(gl.TRIANGLES, mesh.indexCount, gl.UNSIGNED_SHORT, 0);
    this.bindVao(null);
    gl.activeTexture(gl.TEXTURE0);
  }

  private blurSigmaPt(u: ComputedUniforms, blurStrength: number): number {
    return u.blurRadiusCurrent * blurStrength;
  }
}
