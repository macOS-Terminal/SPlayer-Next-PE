/**
 * 参考 Lyricify-Backgrounds bdd31b5 的 WinUI Renderer 帧管线，改写为 WebGL2 降采样金字塔管线。
 * 原作采用 Apache-2.0；许可证与变更说明见根目录 apple-music-background.md。
 */
import { computeBilinearGaussianKernel } from "./blur-kernel";
import { createMesh, type BackgroundVariant } from "./mesh";
import * as shaders from "./shaders";

interface Program {
  handle: WebGLProgram;
  uniforms: Record<string, WebGLUniformLocation>;
}
interface Surface {
  texture: WebGLTexture;
  framebuffer: WebGLFramebuffer;
  width: number;
  height: number;
}
export interface Frame {
  timeMs: number;
  coverMix: number;
  lyricsMix: number;
  rotationScale: number;
  imageScale: number;
  light: boolean;
  renderScale: number;
}

/** 金字塔基础表面长边上限（保持容器宽高比） */
const BASE_MAX_SIDE = 256;

/** 管理固定数量的 GPU 对象；使用 2 级降采样金字塔（base -> half -> quarter）执行低开销高斯模糊。 */
export class BackgroundGpu {
  private readonly gl: WebGL2RenderingContext;
  private readonly programs: Program[] = [];
  private readonly buffers: WebGLBuffer[] = [];
  private readonly vaos: WebGLVertexArrayObject[] = [];
  private readonly surfaces: Surface[] = [];
  private readonly covers: WebGLTexture[] = [];
  private readonly portraitSlot = Math.floor(Math.random() * 5);
  private readonly landscapeSlot = Math.floor(Math.random() * 5);
  private portrait: boolean | undefined;
  private indexCount = 0;
  private width = 0;
  private height = 0;
  private readonly floatSurfaceSupported: boolean;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly variant: BackgroundVariant,
  ) {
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
    this.floatSurfaceSupported = Boolean(gl.getExtension("EXT_color_buffer_float"));
    try {
      for (const [vertex, fragment] of [
        [shaders.artworkVertex, shaders.artworkFragment],
        [shaders.quadVertex, shaders.downsampleFragment],
        [shaders.quadVertex, shaders.blurFragment],
        [shaders.quadVertex, shaders.materialFragment],
        [shaders.pinchVertex, shaders.materialFragment],
      ])
        this.programs.push(this.createProgram(vertex, fragment));
      for (let i = 0; i < 2; i++) {
        const vao = gl.createVertexArray();
        this.vaos.push(vao);
        gl.bindVertexArray(vao);
        const buffer = gl.createBuffer();
        this.buffers.push(buffer);
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
        if (i === 0) {
          gl.bufferData(
            gl.ARRAY_BUFFER,
            new Float32Array([-1, -1, 0, 1, 1, -1, 1, 1, -1, 1, 0, 0, 1, 1, 1, 0]),
            gl.STATIC_DRAW,
          );
          for (let attribute = 0; attribute < 2; attribute++) {
            gl.enableVertexAttribArray(attribute);
            gl.vertexAttribPointer(attribute, 2, gl.FLOAT, false, 16, attribute * 8);
          }
        } else {
          for (let attribute = 0; attribute < 3; attribute++) {
            gl.enableVertexAttribArray(attribute);
            gl.vertexAttribPointer(attribute, 2, gl.FLOAT, false, 24, attribute * 8);
          }
          const indices = gl.createBuffer();
          this.buffers.push(indices);
          gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indices);
        }
      }
      // 0: base, 1: half, 2: quarter, 3: blur-H scratch, 4: blurred primary, 5: blurred secondary
      for (let i = 0; i < 6; i++) {
        const texture = this.createTexture();
        const framebuffer = gl.createFramebuffer();
        this.surfaces.push({ texture, framebuffer, width: 0, height: 0 });
        gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
      }
      gl.disable(gl.BLEND);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.CULL_FACE);
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  /**
   * 编译并反射固定着色程序，失败时同步回收中间对象。
   * @param vertex - 顶点着色器
   * @param fragment - 片元着色器
   * @returns 程序及其活动 uniform
   */
  private createProgram(vertex: string, fragment: string): Program {
    const gl = this.gl;
    const handle = gl.createProgram();
    const compiled: WebGLShader[] = [];
    try {
      for (const [type, source] of [
        [gl.VERTEX_SHADER, vertex],
        [gl.FRAGMENT_SHADER, fragment],
      ] as const) {
        const shader = gl.createShader(type)!;
        compiled.push(shader);
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS))
          throw new Error(gl.getShaderInfoLog(shader) || "背景着色器编译失败");
        gl.attachShader(handle, shader);
      }
      gl.linkProgram(handle);
      if (!gl.getProgramParameter(handle, gl.LINK_STATUS))
        throw new Error(gl.getProgramInfoLog(handle) || "背景着色器链接失败");
      const uniforms: Program["uniforms"] = {};
      for (let i = 0; i < gl.getProgramParameter(handle, gl.ACTIVE_UNIFORMS); i++) {
        const name = gl.getActiveUniform(handle, i)!.name;
        const baseName = name.replace(/\[0\]$/, "");
        const loc = gl.getUniformLocation(handle, name)!;
        uniforms[name] = loc;
        uniforms[baseName] = loc;
      }
      return { handle, uniforms };
    } catch (error) {
      gl.deleteProgram(handle);
      throw error;
    } finally {
      for (const shader of compiled) gl.deleteShader(shader);
    }
  }

  /** @returns 使用线性过滤和边缘钳制、由调用者拥有的纹理 */
  private createTexture(): WebGLTexture {
    const gl = this.gl;
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return texture;
  }

  /**
   * 分配或调整指定 FBO 表面尺寸
   * @param surface - 目标离屏表面
   * @param w - 纹理宽度
   * @param h - 纹理高度
   */
  private resizeSurface(surface: Surface, w: number, h: number): void {
    const gl = this.gl;
    if (surface.width === w && surface.height === h) return;
    surface.width = w;
    surface.height = h;
    const internalFormat = this.floatSurfaceSupported ? gl.RGBA16F : gl.RGBA8;
    const pixelType = this.floatSurfaceSupported ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE;
    gl.bindTexture(gl.TEXTURE_2D, surface.texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, w, h, 0, gl.RGBA, pixelType, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, surface.framebuffer);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE)
      throw new Error("背景浮点帧缓冲不完整");
  }

  /**
   * 上传已缩小的封面，仅保留当前与上一张。
   * @param image - 最大边不超过 300px 的封面
   */
  setCover(image: HTMLCanvasElement): void {
    const gl = this.gl;
    const texture = this.createTexture();
    try {
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
    } catch (error) {
      gl.deleteTexture(texture);
      throw error;
    }
    if (this.covers.length === 2) gl.deleteTexture(this.covers.shift()!);
    this.covers.push(texture);
  }

  /** 封面过渡结束后立即释放旧纹理。 */
  finishCoverTransition(): void {
    if (this.covers.length === 2) this.gl.deleteTexture(this.covers.shift()!);
  }

  /**
   * 更新输出与等比例 2 级降采样金字塔表面；不改变屏幕几何纵横比。
   * @param width - 输出像素宽度
   * @param height - 输出像素高度
   */
  resize(width: number, height: number): void {
    if (width === this.width && height === this.height) return;
    const gl = this.gl;
    this.width = this.canvas.width = width;
    this.height = this.canvas.height = height;

    const maxSide = Math.max(width, height, 1);
    const scaleDown = Math.min(1, BASE_MAX_SIDE / maxSide);
    const baseW = Math.max(32, Math.round(width * scaleDown));
    const baseH = Math.max(32, Math.round(height * scaleDown));
    const halfW = Math.max(16, Math.ceil(baseW / 2));
    const halfH = Math.max(16, Math.ceil(baseH / 2));
    const quarterW = Math.max(16, Math.ceil(halfW / 2));
    const quarterH = Math.max(16, Math.ceil(halfH / 2));

    this.resizeSurface(this.surfaces[0], baseW, baseH);
    this.resizeSurface(this.surfaces[1], halfW, halfH);
    this.resizeSurface(this.surfaces[2], quarterW, quarterH);
    this.resizeSurface(this.surfaces[3], quarterW, quarterH);
    this.resizeSurface(this.surfaces[4], quarterW, quarterH);
    this.resizeSurface(this.surfaces[5], quarterW, quarterH);

    const portrait = height > width;
    if (portrait !== this.portrait) {
      this.portrait = portrait;
      const mesh = createMesh(
        this.variant,
        portrait,
        portrait ? this.portraitSlot : this.landscapeSlot,
      );
      gl.bindVertexArray(this.vaos[1]);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buffers[1]);
      gl.bufferData(gl.ARRAY_BUFFER, mesh.vertices, gl.STATIC_DRAW);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.buffers[2]);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW);
      this.indexCount = mesh.indices.length;
    }
  }

  /**
   * 按 2 级金字塔依次合成封面底图、盒滤镜降采样、quarter 空间双线性高斯模糊，再渲染最终材质。
   * @param frame - 毫秒时钟与本帧材质状态
   */
  render(frame: Frame): void {
    if (!this.covers.length || !this.width || !this.height) return;
    const gl = this.gl;
    const classic = this.variant === "classic";
    const aspect = this.width / this.height;
    const view = classic
      ? aspect >= 1
        ? [-1, aspect]
        : [-1 / aspect, 1]
      : aspect >= 1
        ? [1, aspect]
        : [1 / aspect, 1];
    const base = this.surfaces[0];
    const half = this.surfaces[1];
    const quarter = this.surfaces[2];
    const scratch = this.surfaces[3];

    const renderBlurredBackdrop = (target: Surface, sigma: number) => {
      // 1. 绘制旋转封面层到 base 表面
      gl.viewport(0, 0, base.width, base.height);
      gl.bindFramebuffer(gl.FRAMEBUFFER, base.framebuffer);
      gl.bindVertexArray(this.vaos[0]);
      const artwork = this.programs[0];
      gl.useProgram(artwork.handle);
      const u = artwork.uniforms;
      gl.uniform1i(u.classic, Number(classic));
      gl.uniform1f(u.timeMs, frame.timeMs);
      gl.uniform1f(u.rotationScale, frame.rotationScale);
      gl.uniform2f(u.viewScale, view[0], view[1]);
      gl.uniform1f(u.imageScale, frame.imageScale);
      gl.uniform1f(u.coverMix, frame.coverMix);
      this.bindTexture(artwork, "currentCover", this.covers[this.covers.length - 1], 0);
      this.bindTexture(artwork, "previousCover", this.covers[0], 1);
      for (let layer = -1; layer < 3; layer++) {
        if (layer >= 1) {
          gl.enable(gl.BLEND);
          gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        } else {
          gl.disable(gl.BLEND);
        }
        gl.uniform1i(u.layer, layer);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      }
      gl.disable(gl.BLEND);

      // 2. 两级 4-tap 降采样：base -> half -> quarter
      const down = this.programs[1];
      gl.useProgram(down.handle);
      gl.viewport(0, 0, half.width, half.height);
      gl.bindFramebuffer(gl.FRAMEBUFFER, half.framebuffer);
      this.bindTexture(down, "source", base.texture, 0);
      gl.uniform2f(down.uniforms.texelSize, 1 / base.width, 1 / base.height);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      gl.viewport(0, 0, quarter.width, quarter.height);
      gl.bindFramebuffer(gl.FRAMEBUFFER, quarter.framebuffer);
      this.bindTexture(down, "source", half.texture, 0);
      gl.uniform2f(down.uniforms.texelSize, 1 / half.width, 1 / half.height);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      // 3. 在 quarter 纹理空间按等效短边收敛连续双线性高斯核，避免竖屏窄窗口下横向过糊成网状渐变
      const scaleRatio = Math.max(0.25, frame.renderScale / 0.5);
      const sigmaTex = Math.min(
        (sigma / 42.5) * 4.6 * scaleRatio,
        Math.max(1.5, Math.min(quarter.width, quarter.height) * 0.26),
      );
      const kernelX = computeBilinearGaussianKernel(sigmaTex, 8);
      const kernelY = computeBilinearGaussianKernel(sigmaTex, 8);

      const blur = this.programs[2];
      gl.useProgram(blur.handle);
      const bu = blur.uniforms;

      gl.bindFramebuffer(gl.FRAMEBUFFER, scratch.framebuffer);
      this.bindTexture(blur, "source", quarter.texture, 0);
      gl.uniform2f(bu.direction, 1 / quarter.width, 0);
      gl.uniform1i(bu.normalizeOutput, 0);
      gl.uniform1i(bu.tapCount, kernelX.tapCount);
      gl.uniform1f(bu.centerWeight, kernelX.centerWeight);
      gl.uniform1fv(bu.offsets, kernelX.offsets);
      gl.uniform1fv(bu.weights, kernelX.weights);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
      this.bindTexture(blur, "source", scratch.texture, 0);
      gl.uniform2f(bu.direction, 0, 1 / quarter.height);
      gl.uniform1i(bu.normalizeOutput, 1);
      gl.uniform1i(bu.tapCount, kernelY.tapCount);
      gl.uniform1f(bu.centerWeight, kernelY.centerWeight);
      gl.uniform1fv(bu.offsets, kernelY.offsets);
      gl.uniform1fv(bu.weights, kernelY.weights);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    };

    const lyricSurface = this.surfaces[4];
    const ordinarySurface = this.surfaces[5];
    const transitioning = frame.lyricsMix > 0 && frame.lyricsMix < 1;

    if (classic) {
      renderBlurredBackdrop(lyricSurface, 40);
    } else if (transitioning) {
      renderBlurredBackdrop(ordinarySurface, 80);
      renderBlurredBackdrop(lyricSurface, 80 + (42.5 - 80) * frame.lyricsMix);
    } else {
      const sigma = 80 + (42.5 - 80) * frame.lyricsMix;
      renderBlurredBackdrop(lyricSurface, sigma);
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.width, this.height);

    // 歌词模式（lyricsMix >= 0.999）下普通全屏通道对输出毫无贡献，仅绘制 Pinch 网格通道
    const renderOrdinaryPass = frame.lyricsMix < 0.999;
    const renderLyricMeshPass = frame.lyricsMix > 0;
    const passIndices: number[] = [];
    if (renderOrdinaryPass) passIndices.push(0);
    if (renderLyricMeshPass) passIndices.push(1);

    for (const pass of passIndices) {
      const program = this.programs[pass + 3];
      gl.useProgram(program.handle);
      const u = program.uniforms;
      gl.uniform1i(u.classic, Number(classic));
      gl.uniform1f(u.lyricsMix, frame.lyricsMix);
      gl.uniform1f(u.darkMix, Number(!frame.light));
      gl.uniform1f(u.scrimAlpha, frame.light ? 1 / 3 : 0.62);
      gl.uniform1f(u.ditherStrength, 1);
      this.bindTexture(program, "lyricSource", lyricSurface.texture, 0);
      this.bindTexture(
        program,
        "ordinarySource",
        (transitioning ? ordinarySurface : lyricSurface).texture,
        1,
      );
      gl.bindVertexArray(this.vaos[pass]);
      if (pass === 0) {
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      } else {
        gl.uniform1f(u.timeMs, frame.timeMs);
        gl.uniform1f(u.uvScale, classic || !this.portrait ? 0.8 : 1);
        gl.drawElements(gl.TRIANGLES, this.indexCount, gl.UNSIGNED_SHORT, 0);
      }
    }
  }

  /**
   * 绑定固定纹理槽，避免各渲染阶段继承错误的活动单元。
   * @param program - 当前着色程序
   * @param name - 采样器名称
   * @param texture - 输入纹理
   * @param unit - 纹理单元
   */
  private bindTexture(program: Program, name: string, texture: WebGLTexture, unit: number): void {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.uniform1i(program.uniforms[name], unit);
  }

  /** 释放固定对象集合；上下文丢失时调用同样安全。 */
  dispose(): void {
    const gl = this.gl;
    for (const program of this.programs) gl.deleteProgram(program.handle);
    for (const buffer of this.buffers) gl.deleteBuffer(buffer);
    for (const vao of this.vaos) gl.deleteVertexArray(vao);
    for (const texture of this.covers) gl.deleteTexture(texture);
    for (const surface of this.surfaces) {
      gl.deleteTexture(surface.texture);
      gl.deleteFramebuffer(surface.framebuffer);
    }
    this.programs.length =
      this.buffers.length =
      this.vaos.length =
      this.covers.length =
      this.surfaces.length =
        0;
  }
}
