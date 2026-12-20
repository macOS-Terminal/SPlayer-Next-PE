import ARTWORK_LUT_URL from "./artwork-lut.png";
import { computeBilinearGaussianKernel, type BilinearGaussianKernel } from "./blur-kernel";
import type { BackgroundVariant } from "./mesh";
import { createMesh } from "./mesh";
import {
  layerFragment,
  layerVertex,
  warpFragment,
  warpVertex,
  screenVertex,
  fluidVertex,
  fluidFragment,
  deviceModernBlurFragment,
} from "./shaders";

/** Apple Music 新版输出画布最长边上限（低频模糊背景 480px 双线性放大观感等价，横屏显著降填像素） */
const MAX_OPTIMIZED_OUTPUT_SIZE = 480;
/** 输出画布最短边下限 */
const MIN_OUTPUT_SIZE = 160;
/** classic 固定 256×256 缓冲区 */
const CLASSIC_BUFFER_SIZE = 256;

/** 预计算双线性高斯核单侧最大采样对数（96px 模糊缓冲下 28 对已覆盖全幅） */
const MAX_DEVICE_MODERN_BLUR_PAIRS = 28;
/** 模糊缓冲相对输出画布的下采样倍数（1/4） */
const BLUR_DOWNSAMPLE = 4;
/** RGBA16F 模糊离屏缓冲最长边上限（等比保持 tone.blurRatio 物理模糊宽度，大幅降低横屏核显带宽） */
const MAX_BLUR_BUFFER_DIM = 96;
/** 3D ArtworkLUT 维度（32³） */
const LUT_SIZE = 32;

/** 无色 tint 兜底（复用常量，避免每帧数组分配） */
const WHITE_TINT = [1, 1, 1] as const;

/** 逐层递增 scrim 步长（iid * 0.0075） */
const LAYER_SCRIM_STEP = 0.0075;
/** 逐层不透明度（底层 1.0，副本层 0.55 / 0.45） */
const LAYER_OPACITY = [1, 0.55, 0.45] as const;

/** 低频节拍对图层缩放的贡献（1 + 0.33 * mix(sp.x, sp.y, 0.1)^2） */
const BEAT_SCALE = 0.33;
/** 基础对比度 */
const BASE_CONTRAST = 1;
/** 频谱主通道对对比度的贡献（0.076） */
const BEAT_CONTRAST = 0.076;
/** 频谱混合通道对饱和度的贡献（0.166） */
const BEAT_SATURATION = 0.166;

/** 网格形变往复周期（毫秒，26s） */
const WARP_PERIOD_MS = 26000;
/** 形变往复下限 */
const MESH_PINCH_MIN = 0.45;
/** 形变往复上限 */
const MESH_PINCH_MAX = 1;

/** 三层全屏封面几何（统一 iOS 27.3 管线：size 1.55 + 小漂移 + 父层角度继承） */
const LAYERS = [
  { size: 1.55, x: 0, y: 0, period: 120, parent: -1 },
  { size: 1.55, x: -0.1, y: 0.08, period: 70, parent: -1 },
  { size: 1.55, x: 0.12, y: -0.1, period: 90, parent: 0 },
] as const;

/** 新版图层程序 uniform 表（构造时一次性解析，热路径不再调用 getUniformLocation） */
const LAYER_UNIFORM_NAMES = {
  models: "u_models[0]",
  scrim: "u_scrim",
  scrimStep: "u_scrimStep",
  contrast: "u_contrast",
  saturation: "u_saturation",
  alpha: "u_alpha[0]",
  coverMix: "u_coverMix",
  hasCover: "u_hasCover",
  artPrev: "u_artPrev",
  artCurr: "u_artCurr",
} as const;

/** 高斯模糊程序 uniform 表 */
const BLUR_UNIFORM_NAMES = {
  src: "u_src",
  texel: "u_texel",
  dir: "u_dir",
  centerWeight: "u_centerWeight",
  tapCount: "u_tapCount",
  offsets: "u_offsets[0]",
  weights: "u_weights[0]",
} as const;

/** 输出程序（warpFragment）uniform 表 */
const OUTPUT_UNIFORM_NAMES = {
  src: "u_src",
  lut: "u_lut",
  viewport: "u_viewport",
  zoom: "u_zoom",
  white: "u_white",
  monoMix: "u_monoMix",
  tint: "u_tint",
  lutMix: "u_lutMix",
  bottomScrim: "u_bottomScrim",
  bottomScrimStart: "u_bottomScrimStart",
  topGain: "u_topGain",
  topEnd: "u_topEnd",
  radialScrim: "u_radialScrim",
  dither: "u_dither",
} as const;

/** 网格形变输出程序额外 uniform（warpVertex） */
const WARP_EXTRA_UNIFORM_NAMES = {
  pinch: "u_pinch",
  warp: "u_warp",
} as const;

/** 由字符串常量表推导出的 uniform 位置表类型 */
type UniformTable<T extends Record<string, string>> = {
  [K in keyof T]: WebGLUniformLocation | null;
};
type OutputUniforms = UniformTable<typeof OUTPUT_UNIFORM_NAMES>;
type WarpUniforms = OutputUniforms & UniformTable<typeof WARP_EXTRA_UNIFORM_NAMES>;

/** 色调档位预设：auto 由画面形态推断，其余可显式指定（用于按界面布局而非窗口比例选档） */
export type TonePreset = "auto" | "portrait" | "landscape" | "immersive";

/** 按播放形态自动匹配的色调配置（对应竖屏歌词 / 横屏歌词 / 横屏沉浸封面） */
interface ToneConfig {
  saturation: number;
  blackScrim: number;
  whiteScrim: number;
  lutMix: number;
  monoMix: number;
  tintGain: number;
  bottomScrim: number;
  bottomScrimStart: number;
  blurRatio: number;
  replicaZoom: number;
  /** 顶部中性提亮（等量作用于 RGB） */
  topLift: number;
  /** 顶部色度强度（按封面顶部色带的色度比施加，中性封面≈0） */
  topAmp: number;
  topEnd: number;
  radialScrim: number;
  layerAngles: readonly [number, number, number];
}

/** 竖屏歌词（iPhone 18 Pro Max）：大模糊 + 底部压暗 + 顶部按封面顶部色度提亮；无主色单色化 */
const TONE_PORTRAIT: ToneConfig = {
  saturation: 2.0356,
  blackScrim: 0.5723,
  whiteScrim: 0.2153,
  lutMix: 0.0144,
  monoMix: 0,
  tintGain: 1.0,
  bottomScrim: 0.4369,
  bottomScrimStart: 0.3505,
  blurRatio: 0.572,
  replicaZoom: 1.0,
  topLift: 0.013,
  topAmp: 0.39,
  topEnd: 0.95,
  radialScrim: 0.0,
  layerAngles: [0, 0, 0],
};

/** 横屏歌词（iPad Pro M5）：强压黑 + 半强度 ArtworkLUT（中性灰跳过）+ 中性顶部提亮 */
const TONE_LANDSCAPE: ToneConfig = {
  saturation: 1.6292,
  blackScrim: 0.6739,
  whiteScrim: 0.1604,
  lutMix: 0.5,
  monoMix: 0,
  tintGain: 1.0,
  bottomScrim: 0.1462,
  bottomScrimStart: 0.0077,
  blurRatio: 0.3653,
  replicaZoom: 1.0,
  topLift: 0.0765,
  topAmp: 0,
  topEnd: 0.95,
  radialScrim: 0.0,
  layerAngles: [0, 0, 0],
};

/** 横屏沉浸封面（iPhone Duo）：小模糊（保封面构图）+ 底部压暗 + 顶部轻压暗 */
const TONE_IMMERSIVE: ToneConfig = {
  saturation: 1.4122,
  blackScrim: 0.7291,
  whiteScrim: 0.0718,
  lutMix: 0.8099,
  monoMix: 0,
  tintGain: 1.0,
  bottomScrim: 0.5423,
  bottomScrimStart: 0.1056,
  blurRatio: 0.1266,
  replicaZoom: 1.0,
  topLift: -0.1982,
  topAmp: 0,
  topEnd: 0.3501,
  radialScrim: 0.0,
  layerAngles: [0, 0, 0],
};

const TAU = Math.PI * 2;

/** classic 变体在无封面时的兜底 4 色 */
const DEFAULT_CLASSIC_COLORS = new Float32Array([
  0.09, 0.09, 0.13, 0.42, 0.36, 0.58, 0.16, 0.5, 0.53, 0.72, 0.46, 0.32,
]);

/** 模块级单份 32³ ArtworkLUT 解码缓存（128 KB，复用免重复解码） */
let cachedLutBytes: Uint8Array | null = null;
let lutLoadPromise: Promise<Uint8Array | null> | null = null;

/**
 * 构造 32³ 恒等 3D LUT 像素数据，作为 ArtworkLUT 异步解码就绪前的零闪烁兜底
 * @returns 长度为 32×32×32×4 的 RGBA8 数组
 */
const buildIdentityLutBytes = (): Uint8Array => {
  const bytes = new Uint8Array(LUT_SIZE * LUT_SIZE * LUT_SIZE * 4);
  const denom = LUT_SIZE - 1;
  for (let b = 0; b < LUT_SIZE; b++) {
    for (let g = 0; g < LUT_SIZE; g++) {
      for (let r = 0; r < LUT_SIZE; r++) {
        const idx = ((b * LUT_SIZE + g) * LUT_SIZE + r) * 4;
        bytes[idx] = Math.round((r / denom) * 255);
        bytes[idx + 1] = Math.round((g / denom) * 255);
        bytes[idx + 2] = Math.round((b / denom) * 255);
        bytes[idx + 3] = 255;
      }
    }
  }
  return bytes;
};

/**
 * 异步解码内置 32×1024 ArtworkLUT.png 为 32³ RGBA8 体素数据
 * @returns 解码后的 RGBA8 数据，不可用时返回 null
 */
const loadDeviceLutBytes = (): Promise<Uint8Array | null> => {
  if (cachedLutBytes) return Promise.resolve(cachedLutBytes);
  if (lutLoadPromise) return lutLoadPromise;
  if (typeof Image === "undefined" || typeof document === "undefined") {
    return Promise.resolve(null);
  }
  lutLoadPromise = new Promise<Uint8Array | null>((resolve) => {
    const img = new Image();
    img.decoding = "async";
    img.onload = () => {
      try {
        const expectedW = LUT_SIZE;
        const expectedH = LUT_SIZE * LUT_SIZE;
        const canvas = document.createElement("canvas");
        canvas.width = expectedW;
        canvas.height = expectedH;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          resolve(null);
          return;
        }
        ctx.drawImage(img, 0, 0, expectedW, expectedH);
        const { data } = ctx.getImageData(0, 0, expectedW, expectedH);
        if (data.length === expectedW * expectedH * 4) {
          cachedLutBytes = new Uint8Array(data.buffer.slice(0));
          resolve(cachedLutBytes);
        } else {
          resolve(null);
        }
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = ARTWORK_LUT_URL;
  });
  return lutLoadPromise;
};

export interface Frame {
  /** 累计动画时间（毫秒） */
  timeMs: number;
  /** 切歌交叉淡入进度（0 = 旧封面，1 = 新封面） */
  coverMix: number;
  /** 歌词/封面模式过渡进度（0 = 纯封面，1 = 歌词态） */
  lyricsMix: number;
  /** 封面呼吸缩放系数（基准 1.0） */
  imageScale: number;
  /** 平滑后的音频低频节拍能量（0~1） */
  beat: number;
  /** 频谱主/次/混合三通道能量（可选，默认由 beat 推导） */
  spectrum?: readonly [number, number, number];
  /** 当前封面饱和度加权主色（RGB 0~1，ColorMonochrome 使用） */
  artworkTint?: readonly [number, number, number];
  /** 封面顶部 30% 色带平均色的色度比（亮度归一化，中性=1） */
  artworkTopChroma?: readonly [number, number, number];
  /** 是否处于横屏沉浸封面形态（匹配 iPhone Duo 色调） */
  immersive?: boolean;
  /** 色调档位显式指定（默认 auto：竖屏/歌词态用竖屏档，沉浸或纯封面用沉浸档） */
  tonePreset?: TonePreset;
  /** 模糊强度倍率（默认 1.0） */
  blurStrength?: number;
  /** 3D ArtworkLUT 取色混合强度（0~1，默认 1.0） */
  colorExtraction?: number;
  /** 饱和度外插倍率（默认 1.0） */
  saturationScale?: number;
  /** 当前封面单色/低饱和程度（0 = 彩色，1 = 黑白），classic 使用 */
  monochromeMix: number;
  /** 当前封面平均亮度（0~1），classic 使用 */
  avgLuma: number;
  /** 是否浅色模式 */
  light: boolean;
  /** 是否竖屏布局 */
  portrait: boolean;
  /** 视口宽高比 */
  aspect?: number;
  /** 逻辑 CSS 宽度 */
  logicalWidth?: number;
  /** 逻辑 CSS 高度 */
  logicalHeight?: number;
  /** 流速倍率 */
  rotationScale?: number;
  /** Apple Music 经典版（classic）4 色安全 sRGB 调色板（12 个 0~1 浮点数） */
  classicColors?: Float32Array;
}

/** 离屏渲染目标 */
interface RenderTarget {
  framebuffer: WebGLFramebuffer;
  texture: WebGLTexture;
  width: number;
  height: number;
  isFloat: boolean;
}

/**
 * Apple Music 双模式 WebGL2 渲染器：
 * - `device-modern`：Apple Music 新版（iOS 27.3 统一管线：RGBA16F 3 层旋转叠放 + 48 对双线性高斯模糊 + Catmull-Clark 网格 + 32³ ArtworkLUT + ColorMonochrome + 轴向/顶部/径向遮罩）
 * - `classic`：Apple Music 经典版（256×256 单 Pass 4 色域扭曲流体）
 */
export class BackgroundGpu {
  private readonly gl: WebGL2RenderingContext;
  private readonly variant: BackgroundVariant;
  private disposed = false;

  /** 全屏矩形 VAO / VBO（classic 与通用通道） */
  private readonly vao: WebGLVertexArrayObject;
  private readonly vbo: WebGLBuffer;

  private layerProgram: WebGLProgram | undefined;
  private warpProgram: WebGLProgram | undefined;
  private deviceModernBlurProgram: WebGLProgram | undefined;
  private deviceModernFlatProgram: WebGLProgram | undefined;
  private classicProgram: WebGLProgram | undefined;

  // 封面双缓冲纹理与 32³ ArtworkLUT 纹理
  private readonly artTextures: Array<WebGLTexture | undefined> = [undefined, undefined];
  private lutTexture: WebGLTexture | undefined;
  private frontIndex = 0;
  private hasCover = false;

  // 形变网格（随横竖屏与曲目切换重建）
  private meshVao: WebGLVertexArrayObject | undefined;
  private meshVbo: WebGLBuffer | undefined;
  private meshIbo: WebGLBuffer | undefined;
  private meshIndexCount = 0;
  private meshPortrait: boolean | undefined;
  private meshBuiltSlot = -1;
  private meshSlot = 0;
  private coverSerial = 0;

  // 离屏目标：0 = 旋转图层合成，1 = 水平模糊，2 = 垂直模糊
  private readonly targets: RenderTarget[] = [];
  private useFloatTargets = false;

  private outWidth = 0;
  private outHeight = 0;

  /** 复用的 3 层仿射矩阵缓冲，避免每帧堆分配 */
  private readonly layerMatrices = new Float32Array(27);
  /** 复用的顶部三通道增益缓冲，避免每帧堆分配 */
  private readonly topGainScratch: [number, number, number] = [0, 0, 0];
  /** 预计算双线性高斯核缓存 */
  private deviceModernBlurSigma = -1;
  private deviceModernBlurKernel: BilinearGaussianKernel | undefined;

  /** uniform 位置缓存（classic 通道按需使用） */
  private readonly uniformCache = new WeakMap<
    WebGLProgram,
    Map<string, WebGLUniformLocation | null>
  >();

  /** 新版四个程序的预解析 uniform 表（每帧直接属性访问） */
  private layerU?: UniformTable<typeof LAYER_UNIFORM_NAMES>;
  private blurU?: UniformTable<typeof BLUR_UNIFORM_NAMES>;
  private warpU?: WarpUniforms;
  private flatU?: OutputUniforms;

  /** 上一次 resize 的输入，尺寸未变时直接早退 */
  private resizeW = -1;
  private resizeH = -1;
  private resizeScale = -1;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    variant: BackgroundVariant,
    onLutLoaded?: () => void,
  ) {
    this.variant = variant;
    const isClassic = variant === "classic";
    this.outWidth = isClassic ? CLASSIC_BUFFER_SIZE : MIN_OUTPUT_SIZE;
    this.outHeight = isClassic ? CLASSIC_BUFFER_SIZE : MIN_OUTPUT_SIZE;
    canvas.width = this.outWidth;
    canvas.height = this.outHeight;

    const gl = canvas.getContext("webgl2", {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
      desynchronized: isClassic,
      powerPreference: "low-power",
    });
    if (!gl) throw new Error("WebGL2 不可用");
    this.gl = gl;

    if (!isClassic) {
      this.useFloatTargets = Boolean(
        gl.getExtension("EXT_color_buffer_float") || gl.getExtension("EXT_color_buffer_half_float"),
      );
    }

    const vao = gl.createVertexArray();
    const vbo = gl.createBuffer();
    if (!vao || !vbo) throw new Error("WebGL2 全屏缓冲分配失败");
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    const quad = isClassic
      ? new Float32Array([-1, -1, 0, 1, 1, -1, 1, 1, -1, 1, 0, 0, 1, 1, 1, 0])
      : new Float32Array([-1, -1, 0, 0, 1, -1, 1, 0, -1, 1, 0, 1, 1, 1, 1, 1]);
    gl.bufferData(gl.ARRAY_BUFFER, quad, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 16, 0);
    if (isClassic) {
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 16, 8);
    }
    this.vao = vao;
    this.vbo = vbo;

    if (isClassic) {
      this.classicProgram = this.createProgram(fluidVertex, fluidFragment);
    } else {
      this.layerProgram = this.createProgram(layerVertex, layerFragment);
      this.deviceModernBlurProgram = this.createProgram(screenVertex, deviceModernBlurFragment);
      this.warpProgram = this.createProgram(warpVertex, warpFragment);
      this.deviceModernFlatProgram = this.createProgram(screenVertex, warpFragment);
      this.layerU = this.resolveUniforms(this.layerProgram, LAYER_UNIFORM_NAMES);
      this.blurU = this.resolveUniforms(this.deviceModernBlurProgram, BLUR_UNIFORM_NAMES);
      this.warpU = this.resolveUniforms(this.warpProgram, {
        ...OUTPUT_UNIFORM_NAMES,
        ...WARP_EXTRA_UNIFORM_NAMES,
      });
      this.flatU = this.resolveUniforms(this.deviceModernFlatProgram, OUTPUT_UNIFORM_NAMES);
      for (let i = 0; i < 2; i++) {
        this.artTextures[i] = this.createArtTexture();
      }
      this.lutTexture = this.createLutTexture();
      void loadDeviceLutBytes().then((bytes) => {
        if (!bytes || this.disposed || !this.lutTexture) return;
        this.uploadLutBytes(bytes);
        onLutLoaded?.();
      });
    }

    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.viewport(0, 0, this.outWidth, this.outHeight);
  }

  /**
   * 编译并链接一对顶点/片元着色器程序
   * @param vertex - 顶点着色器源码
   * @param fragment - 片元着色器源码
   * @returns 链接成功的 WebGLProgram
   */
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
   * 一次性解析整张 uniform 位置表（仅在创建程序时调用）
   * @param program - 目标着色器程序
   * @param spec - 字段名 → GLSL uniform 名映射
   * @returns 与 spec 同形的 uniform 位置表
   */
  private resolveUniforms<T extends Record<string, string>>(
    program: WebGLProgram,
    spec: T,
  ): UniformTable<T> {
    const out = {} as Record<string, WebGLUniformLocation | null>;
    for (const key in spec) {
      out[key] = this.gl.getUniformLocation(program, spec[key]!);
    }
    return out as UniformTable<T>;
  }

  /**
   * 取得并缓存 uniform 位置
   * @param program - 目标着色器程序
   * @param name - uniform 名称
   * @returns uniform 位置
   */
  private loc(program: WebGLProgram, name: string): WebGLUniformLocation | null {
    let table = this.uniformCache.get(program);
    if (!table) {
      table = new Map<string, WebGLUniformLocation | null>();
      this.uniformCache.set(program, table);
    }
    let cached = table.get(name);
    if (cached === undefined) {
      cached = this.gl.getUniformLocation(program, name);
      table.set(name, cached);
    }
    return cached;
  }

  /**
   * 创建封面纹理（线性过滤 + 边缘钳制）
   * @returns 分配的 WebGLTexture
   */
  private createArtTexture(): WebGLTexture | undefined {
    const gl = this.gl;
    const texture = gl.createTexture();
    if (!texture) return undefined;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return texture;
  }

  /**
   * 创建 32³ 3D ArtworkLUT 纹理（优先使用已缓存真机 LUT，否则填充恒等 LUT 兜底）
   * @returns 分配的 3D WebGLTexture
   */
  private createLutTexture(): WebGLTexture | undefined {
    const gl = this.gl;
    const texture = gl.createTexture();
    if (!texture) return undefined;
    gl.bindTexture(gl.TEXTURE_3D, texture);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    const initialBytes = cachedLutBytes ?? buildIdentityLutBytes();
    gl.texImage3D(
      gl.TEXTURE_3D,
      0,
      gl.RGBA8,
      LUT_SIZE,
      LUT_SIZE,
      LUT_SIZE,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      initialBytes,
    );
    gl.bindTexture(gl.TEXTURE_3D, null);
    return texture;
  }

  /**
   * 将已解码的 32³ ArtworkLUT RGBA8 体素数据写入 3D 纹理
   * @param bytes - 长度 32×32×32×4 的 RGBA8 数据
   */
  private uploadLutBytes(bytes: Uint8Array): void {
    if (!this.lutTexture) return;
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_3D, this.lutTexture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texSubImage3D(
      gl.TEXTURE_3D,
      0,
      0,
      0,
      0,
      LUT_SIZE,
      LUT_SIZE,
      LUT_SIZE,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      bytes,
    );
    gl.bindTexture(gl.TEXTURE_3D, null);
  }

  /**
   * 创建或复用离屏渲染目标，支持 RGBA16F 与 RGBA8 自动回退
   * @param index - 离屏目标槽位
   * @param width - 目标宽度
   * @param height - 目标高度
   * @param preferFloat - 是否优先使用 RGBA16F 浮点缓冲
   * @returns 离屏渲染目标
   */
  private ensureTarget(
    index: number,
    width: number,
    height: number,
    preferFloat = false,
  ): RenderTarget | undefined {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0);
    const safeWidth = Math.max(2, Math.round(width));
    const safeHeight = Math.max(2, Math.round(height));
    const wantFloat = preferFloat && this.useFloatTargets;
    let target = this.targets[index];
    if (
      target &&
      target.width === safeWidth &&
      target.height === safeHeight &&
      target.isFloat === wantFloat
    ) {
      return target;
    }

    if (!target) {
      const framebuffer = gl.createFramebuffer();
      const texture = gl.createTexture();
      if (!framebuffer || !texture) return undefined;
      target = { framebuffer, texture, width: 0, height: 0, isFloat: false };
      this.targets[index] = target;
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    }

    const allocateStorage = (asFloat: boolean): boolean => {
      gl.bindTexture(gl.TEXTURE_2D, target!.texture);
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        asFloat ? gl.RGBA16F : gl.RGBA8,
        safeWidth,
        safeHeight,
        0,
        gl.RGBA,
        asFloat ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE,
        null,
      );
      gl.bindFramebuffer(gl.FRAMEBUFFER, target!.framebuffer);
      gl.framebufferTexture2D(
        gl.FRAMEBUFFER,
        gl.COLOR_ATTACHMENT0,
        gl.TEXTURE_2D,
        target!.texture,
        0,
      );
      const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      return status === gl.FRAMEBUFFER_COMPLETE;
    };

    let allocatedFloat = wantFloat;
    if (!allocateStorage(wantFloat)) {
      if (wantFloat) {
        this.useFloatTargets = false;
        allocatedFloat = false;
        if (!allocateStorage(false)) return undefined;
      } else {
        return undefined;
      }
    }

    target.width = safeWidth;
    target.height = safeHeight;
    target.isFloat = allocatedFloat;
    return target;
  }

  /** 释放全部离屏目标 */
  private disposeTargets(): void {
    const gl = this.gl;
    for (const target of this.targets) {
      if (!target) continue;
      gl.deleteFramebuffer(target.framebuffer);
      gl.deleteTexture(target.texture);
    }
    this.targets.length = 0;
  }

  /**
   * 更新输出画布尺寸（classic 固定 256×256；新版按核显性能上限 480px 降采样）
   * @param width - 容器 CSS 宽度
   * @param height - 容器 CSS 高度
   * @param renderScale - 渲染缩放倍率，默认 1
   */
  resize(width: number, height: number, renderScale = 1): void {
    const gl = this.gl;
    if (this.variant === "classic") {
      if (this.canvas.width === CLASSIC_BUFFER_SIZE && this.canvas.height === CLASSIC_BUFFER_SIZE) {
        return;
      }
      this.canvas.width = CLASSIC_BUFFER_SIZE;
      this.canvas.height = CLASSIC_BUFFER_SIZE;
      this.outWidth = CLASSIC_BUFFER_SIZE;
      this.outHeight = CLASSIC_BUFFER_SIZE;
      gl.viewport(0, 0, CLASSIC_BUFFER_SIZE, CLASSIC_BUFFER_SIZE);
      return;
    }

    if (width === this.resizeW && height === this.resizeH && renderScale === this.resizeScale) {
      return;
    }
    this.resizeW = width;
    this.resizeH = height;
    this.resizeScale = renderScale;

    const safeW = Math.max(1, width);
    const safeH = Math.max(1, height);
    const maxSize = MAX_OPTIMIZED_OUTPUT_SIZE;
    const effectiveScale = Math.min(0.5, Math.max(0.125, renderScale));
    const scaleFactor = Math.min(1, maxSize / (Math.max(safeW, safeH) * effectiveScale));
    const targetW = Math.max(
      MIN_OUTPUT_SIZE,
      Math.min(maxSize, Math.round(safeW * effectiveScale * scaleFactor)),
    );
    const targetH = Math.max(
      MIN_OUTPUT_SIZE,
      Math.min(maxSize, Math.round(safeH * effectiveScale * scaleFactor)),
    );
    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
      this.outWidth = targetW;
      this.outHeight = targetH;
      gl.viewport(0, 0, targetW, targetH);
      this.disposeTargets();
    }
  }

  /**
   * 上传新封面并切换双缓冲：旧封面留在另一张纹理上供交叉淡入
   * @param source - 封面缩略图画布
   */
  setCover(source: HTMLCanvasElement): void {
    if (this.variant === "classic") return;
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0);
    const nextIndex = this.hasCover ? 1 - this.frontIndex : this.frontIndex;
    const texture = this.artTextures[nextIndex];
    if (!texture) return;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, source);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    this.frontIndex = nextIndex;
    this.hasCover = true;
    this.coverSerial = (this.coverSerial + 1) % 5;
    this.meshSlot = this.coverSerial;
  }

  /** 切歌过渡结束后固化当前封面 */
  finishCoverTransition(): void {
    // 双缓冲下无需额外处理：过渡结束后 u_coverMix 恒为 1，着色器跳过旧纹理采样
  }

  /**
   * 重建形变网格（横竖屏各一套细分密度）
   * @param portrait - 是否竖屏
   */
  private ensureMesh(portrait: boolean): void {
    if (this.meshVao && this.meshPortrait === portrait && this.meshBuiltSlot === this.meshSlot) {
      return;
    }
    const gl = this.gl;
    const { vertices, indices } = createMesh(this.variant, portrait, this.meshSlot);

    if (!this.meshVao) {
      const vao = gl.createVertexArray();
      const vbo = gl.createBuffer();
      const ibo = gl.createBuffer();
      if (!vao || !vbo || !ibo) return;
      this.meshVao = vao;
      this.meshVbo = vbo;
      this.meshIbo = ibo;
    }
    gl.bindVertexArray(this.meshVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.meshVbo ?? null);
    gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 24, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 24, 8);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 24, 16);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.meshIbo ?? null);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.DYNAMIC_DRAW);
    gl.bindVertexArray(null);

    this.meshIndexCount = indices.length;
    this.meshPortrait = portrait;
    this.meshBuiltSlot = this.meshSlot;
  }

  /**
   * 按播放形态选择对应的 iOS 27.3 色调配置
   *
   * 桌面向宽屏窗口沿用 Apple Music 手机版歌词页的竖屏档（TONE_PORTRAIT）：
   * iPad 横屏档（TONE_LANDSCAPE）的白 scrim + 近满 LUT 会把背景压成一片灰褐，
   * 与用户看到的 iPhone 焦点歌词页暖金主视觉差距过大；仅在显式 `tonePreset="landscape"` 时才使用。
   * @param portrait - 是否竖屏
   * @param hasLyrics - 是否处于歌词态
   * @param immersive - 是否处于横屏沉浸封面态
   * @param preset - 可选的显式档位（默认 auto）
   * @returns 对应的 ToneConfig
   */
  private resolveToneConfig(
    portrait: boolean,
    hasLyrics: boolean,
    immersive: boolean,
    preset: TonePreset = "auto",
  ): ToneConfig {
    if (preset === "portrait") return TONE_PORTRAIT;
    if (preset === "landscape") return TONE_LANDSCAPE;
    if (preset === "immersive") return TONE_IMMERSIVE;
    if (portrait) return TONE_PORTRAIT;
    if (hasLyrics && !immersive) return TONE_PORTRAIT;
    return TONE_IMMERSIVE;
  }

  /**
   * 计算 3 个封面实例的 clip 空间仿射矩阵（含父层角度继承、初始角与真机几何脉冲）
   * @param timeSec - 累计动画时间（秒）
   * @param aspect - 视口宽高比
   * @param pulseSrc - 频谱主/次通道混合值 mix(sp.x, sp.y, 0.1)
   * @param layerAngles - 三层初始旋转角（弧度）
   * @returns 长度 27 的 mat3 数组（3 × 9，列主序）
   */
  private computeLayerMatrices(
    timeSec: number,
    aspect: number,
    pulseSrc: number,
    layerAngles: readonly [number, number, number],
  ): Float32Array {
    const out = this.layerMatrices;
    const safeAspect = Math.max(0.0001, aspect);
    const ax = safeAspect >= 1 ? 1 : 1 / safeAspect;
    const ay = safeAspect >= 1 ? safeAspect : 1;
    const pulse = 1 + BEAT_SCALE * pulseSrc * pulseSrc;
    const base = TAU * timeSec;
    for (let i = 0; i < LAYERS.length; i++) {
      const layer = LAYERS[i]!;
      const parentIndex = layer.parent;
      const parentAngle = parentIndex >= 0 ? base / LAYERS[parentIndex as 0].period : 0;
      const angle = parentAngle + base / layer.period + layerAngles[i]!;
      const cosP = parentIndex >= 0 ? Math.cos(parentAngle) : 1;
      const sinP = parentIndex >= 0 ? Math.sin(parentAngle) : 0;
      const px = layer.x * cosP - layer.y * sinP;
      const py = layer.x * sinP + layer.y * cosP;
      const size = layer.size * pulse;
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      const o = i * 9;
      out[o] = ax * size * cos;
      out[o + 1] = ay * size * sin;
      out[o + 2] = 0;
      out[o + 3] = -ax * size * sin;
      out[o + 4] = ay * size * cos;
      out[o + 5] = 0;
      out[o + 6] = ax * px;
      out[o + 7] = ay * py;
      out[o + 8] = 1;
    }
    return out;
  }

  /**
   * 绑定输出通道全部 uniform（预解析表 + 显式参数，无每帧闭包分配）
   */
  private bindOutputUniforms(
    u: OutputUniforms,
    zoom: number,
    white: number,
    monoMix: number,
    tintR: number,
    tintG: number,
    tintB: number,
    lutMix: number,
    topGain: readonly [number, number, number],
    tone: ToneConfig,
  ): void {
    const gl = this.gl;
    if (u.src) gl.uniform1i(u.src, 0);
    if (u.lut) gl.uniform1i(u.lut, 1);
    if (u.viewport) gl.uniform2f(u.viewport, this.outWidth, this.outHeight);
    if (u.zoom) gl.uniform1f(u.zoom, zoom);
    if (u.white) gl.uniform1f(u.white, white);
    if (u.monoMix) gl.uniform1f(u.monoMix, monoMix);
    if (u.tint) gl.uniform3f(u.tint, tintR, tintG, tintB);
    if (u.lutMix) gl.uniform1f(u.lutMix, lutMix);
    if (u.bottomScrim) gl.uniform1f(u.bottomScrim, tone.bottomScrim);
    if (u.bottomScrimStart) gl.uniform1f(u.bottomScrimStart, tone.bottomScrimStart);
    if (u.topGain) gl.uniform3f(u.topGain, topGain[0], topGain[1], topGain[2]);
    if (u.topEnd) gl.uniform1f(u.topEnd, tone.topEnd);
    if (u.radialScrim) gl.uniform1f(u.radialScrim, tone.radialScrim);
    if (u.dither) gl.uniform1f(u.dither, 1 / 255);
  }

  /**
   * 执行单帧绘制
   * @param frame - 当前帧参数
   */
  render(frame: Frame): void {
    if (this.variant === "classic") {
      this.renderClassic(frame);
      return;
    }
    this.renderDeviceModern(frame);
  }

  /**
   * 绘制 Apple Music 新版统一管线：
   * RGBA16F 3 层旋转叠放 → 48 对预计算双线性高斯模糊 → Catmull-Clark 网格 / 平铺 + 白 scrim + ColorMonochrome + 32³ ArtworkLUT + 遮罩与抖动
   * @param frame - 当前帧参数
   */
  private renderDeviceModern(frame: Frame): void {
    const gl = this.gl;
    if (
      !this.layerProgram ||
      !this.deviceModernBlurProgram ||
      !this.warpProgram ||
      !this.deviceModernFlatProgram ||
      !this.layerU ||
      !this.blurU ||
      !this.warpU ||
      !this.flatU
    ) {
      return;
    }

    const timeSec = (Number.isFinite(frame.timeMs) ? frame.timeMs : 0) * 0.001;
    const beat = Number.isFinite(frame.beat) ? Math.min(1, Math.max(0, frame.beat)) : 0;
    const spX = frame.spectrum ? Math.min(1, Math.max(0, frame.spectrum[0])) : beat;
    const spY = frame.spectrum ? Math.min(1, Math.max(0, frame.spectrum[1])) : beat * 0.85;
    const spZ = frame.spectrum ? Math.min(1, Math.max(0, frame.spectrum[2])) : beat;
    const pulseSrc = spX * 0.9 + spY * 0.1;

    const lyrics = Number.isFinite(frame.lyricsMix) ? Math.min(1, Math.max(0, frame.lyricsMix)) : 1;
    const aspect =
      Number.isFinite(frame.aspect) && (frame.aspect ?? 0) > 0
        ? frame.aspect!
        : this.outWidth / Math.max(1, this.outHeight);
    const portrait = frame.portrait;
    const immersive = Boolean(frame.immersive);
    const tone = this.resolveToneConfig(portrait, lyrics > 0.5, immersive, frame.tonePreset);

    const blurStrength = Math.min(
      10,
      Math.max(0.05, Number.isFinite(frame.blurStrength) ? frame.blurStrength! : 1),
    );
    const colorExtraction = Math.min(
      1,
      Math.max(0, Number.isFinite(frame.colorExtraction) ? frame.colorExtraction! : 1),
    );
    const saturationScale = Math.min(
      3,
      Math.max(0, Number.isFinite(frame.saturationScale) ? frame.saturationScale! : 1),
    );

    const rawBufW = Math.max(2, Math.floor(this.outWidth / BLUR_DOWNSAMPLE));
    const rawBufH = Math.max(2, Math.floor(this.outHeight / BLUR_DOWNSAMPLE));
    const bufCapScale = Math.min(1, MAX_BLUR_BUFFER_DIM / Math.max(rawBufW, rawBufH));
    const bufferW = Math.max(2, Math.round(rawBufW * bufCapScale));
    const bufferH = Math.max(2, Math.round(rawBufH * bufCapScale));
    const layerTarget = this.ensureTarget(0, bufferW, bufferH, true);
    const blurA = this.ensureTarget(1, bufferW, bufferH, true);
    const blurB = this.ensureTarget(2, bufferW, bufferH, true);
    if (!layerTarget || !blurA || !blurB) return;

    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.bindVertexArray(null);

    // 阶段 1：3 层全屏旋转封面在 RGBA16F 上做覆盖率守恒混合（alpha 使用 ONE / ONE_MINUS_SRC_ALPHA 防反预乘过亮）
    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.bindFramebuffer(gl.FRAMEBUFFER, layerTarget.framebuffer);
    gl.viewport(0, 0, layerTarget.width, layerTarget.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(this.layerProgram);
    const lu = this.layerU;
    if (lu.models) {
      gl.uniformMatrix3fv(
        lu.models,
        false,
        this.computeLayerMatrices(timeSec, aspect, pulseSrc, tone.layerAngles),
      );
    }
    if (lu.scrim) gl.uniform1f(lu.scrim, tone.blackScrim);
    if (lu.scrimStep) gl.uniform1f(lu.scrimStep, LAYER_SCRIM_STEP);
    if (lu.alpha) gl.uniform1fv(lu.alpha, LAYER_OPACITY);
    if (lu.contrast) gl.uniform1f(lu.contrast, BASE_CONTRAST + spX * BEAT_CONTRAST);
    if (lu.saturation) {
      gl.uniform1f(lu.saturation, tone.saturation * saturationScale + spZ * BEAT_SATURATION);
    }
    if (lu.hasCover) gl.uniform1f(lu.hasCover, this.hasCover ? 1 : 0);
    if (lu.coverMix) {
      gl.uniform1f(
        lu.coverMix,
        this.hasCover && Number.isFinite(frame.coverMix)
          ? Math.min(1, Math.max(0, frame.coverMix))
          : 1,
      );
    }
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.artTextures[1 - this.frontIndex] ?? null);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.artTextures[this.frontIndex] ?? null);
    if (lu.artPrev) gl.uniform1i(lu.artPrev, 0);
    if (lu.artCurr) gl.uniform1i(lu.artCurr, 1);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, LAYERS.length);

    // 阶段 2：1/4 分辨率 RGBA16F 预计算双线性可分离高斯模糊（核按 σ 缓存）
    gl.disable(gl.BLEND);
    const sigmaBuffer = Math.max(0.3, tone.blurRatio * bufferW * blurStrength);
    if (
      !this.deviceModernBlurKernel ||
      Math.abs(sigmaBuffer - this.deviceModernBlurSigma) >= 0.15
    ) {
      this.deviceModernBlurSigma = sigmaBuffer;
      this.deviceModernBlurKernel = computeBilinearGaussianKernel(
        sigmaBuffer,
        MAX_DEVICE_MODERN_BLUR_PAIRS,
      );
    }
    const kernel = this.deviceModernBlurKernel;

    gl.useProgram(this.deviceModernBlurProgram);
    const bu = this.blurU;
    if (bu.src) gl.uniform1i(bu.src, 0);
    if (bu.texel) gl.uniform2f(bu.texel, 1 / layerTarget.width, 1 / layerTarget.height);
    if (bu.centerWeight) gl.uniform1f(bu.centerWeight, kernel.centerWeight);
    if (bu.tapCount) gl.uniform1i(bu.tapCount, kernel.tapCount);
    if (bu.offsets) gl.uniform1fv(bu.offsets, kernel.offsets);
    if (bu.weights) gl.uniform1fv(bu.weights, kernel.weights);

    gl.bindFramebuffer(gl.FRAMEBUFFER, blurA.framebuffer);
    gl.viewport(0, 0, blurA.width, blurA.height);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, layerTarget.texture);
    if (bu.dir) gl.uniform2f(bu.dir, 1, 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    gl.bindFramebuffer(gl.FRAMEBUFFER, blurB.framebuffer);
    gl.viewport(0, 0, blurB.width, blurB.height);
    gl.bindTexture(gl.TEXTURE_2D, blurA.texture);
    if (bu.dir) gl.uniform2f(bu.dir, 0, 1);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // 阶段 3：纯封面态平铺 / 歌词态 Catmull-Clark 网格 + 反预乘 + 白 scrim + ColorMonochrome + 3D ArtworkLUT + 遮罩 + 抖动
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.outWidth, this.outHeight);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, blurB.texture);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_3D, this.lutTexture ?? null);

    const basePulse = 1 + BEAT_SCALE * spZ * spZ;
    const imageScale = Number.isFinite(frame.imageScale) ? frame.imageScale : 1;
    const zoom = Math.min(6, Math.max(0.5, imageScale * basePulse * tone.replicaZoom));
    const rawTint = frame.artworkTint ?? WHITE_TINT;
    const tintR = Math.min(2, Math.max(0, rawTint[0] * tone.tintGain));
    const tintG = Math.min(2, Math.max(0, rawTint[1] * tone.tintGain));
    const tintB = Math.min(2, Math.max(0, rawTint[2] * tone.tintGain));
    const lutMix = Math.min(1, Math.max(0, tone.lutMix * colorExtraction));
    // 顶部增益：中性提亮 + 按封面顶部色带色度比施加（白色/中性封面≈0，不产生色偏）
    const topChroma = frame.artworkTopChroma ?? WHITE_TINT;
    const d0 = topChroma[0] - 1;
    const d1 = topChroma[1] - 1;
    const d2 = topChroma[2] - 1;
    const devMax = Math.max(Math.abs(d0), Math.abs(d1), Math.abs(d2));
    const soft = Math.min(1, Math.max(0, (devMax - 0.03) / 0.12));
    const factor = devMax > 1e-4 ? (tone.topAmp * soft) / devMax : 0;
    const topGain = this.topGainScratch;
    topGain[0] = Math.min(0.45, Math.max(-0.2, tone.topLift + factor * d0));
    topGain[1] = Math.min(0.45, Math.max(-0.2, tone.topLift + factor * d1));
    topGain[2] = Math.min(0.45, Math.max(-0.2, tone.topLift + factor * d2));

    if (lyrics <= 0.001) {
      gl.useProgram(this.deviceModernFlatProgram);
      this.bindOutputUniforms(
        this.flatU,
        zoom,
        tone.whiteScrim,
        tone.monoMix,
        tintR,
        tintG,
        tintB,
        lutMix,
        topGain,
        tone,
      );
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    } else {
      this.ensureMesh(portrait);
      gl.useProgram(this.warpProgram);
      const wu = this.warpU;
      const phase = ((frame.timeMs % WARP_PERIOD_MS) + WARP_PERIOD_MS) % WARP_PERIOD_MS;
      const wave = Math.sin((phase / WARP_PERIOD_MS) * TAU) * 0.5 + 0.5;
      const warpValue = MESH_PINCH_MIN + (MESH_PINCH_MAX - MESH_PINCH_MIN) * wave;
      if (wu.pinch) gl.uniform1f(wu.pinch, lyrics);
      if (wu.warp) gl.uniform1f(wu.warp, warpValue);
      this.bindOutputUniforms(
        wu,
        zoom,
        tone.whiteScrim,
        tone.monoMix,
        tintR,
        tintG,
        tintB,
        lutMix,
        topGain,
        tone,
      );
      gl.bindVertexArray(this.meshVao ?? null);
      gl.drawElements(gl.TRIANGLES, this.meshIndexCount, gl.UNSIGNED_SHORT, 0);
      gl.bindVertexArray(null);
    }
  }

  /**
   * 绘制 Apple Music 经典版（classic）：完整保留原有 256×256 单 Pass 域扭曲流体实现
   * @param frame - 当前帧参数
   */
  private renderClassic(frame: Frame): void {
    const gl = this.gl;
    const program = this.classicProgram;
    if (!program) return;

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.outWidth, this.outHeight);
    gl.disable(gl.BLEND);
    gl.useProgram(program);

    const timeSec = (Number.isFinite(frame.timeMs) ? frame.timeMs : 0) * 0.001;
    const beat = Number.isFinite(frame.beat) ? Math.min(1, Math.max(0, frame.beat)) : 0;
    const aspect =
      Number.isFinite(frame.aspect) && (frame.aspect ?? 0) > 0 ? frame.aspect! : 1.6;
    const colors =
      frame.classicColors && frame.classicColors.length === 12
        ? frame.classicColors
        : DEFAULT_CLASSIC_COLORS;

    const uTime = this.loc(program, "u_time");
    const uBeat = this.loc(program, "u_beat");
    const uAspect = this.loc(program, "u_aspect");
    const uColors = this.loc(program, "u_colors[0]");
    if (uTime) gl.uniform1f(uTime, timeSec);
    if (uBeat) gl.uniform1f(uBeat, beat);
    if (uAspect) gl.uniform1f(uAspect, aspect);
    if (uColors) gl.uniform3fv(uColors, colors);

    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindVertexArray(null);
  }

  /** 释放全部 GPU 程序、缓冲区与纹理资源 */
  dispose(): void {
    this.disposed = true;
    const gl = this.gl;
    this.disposeTargets();
    for (let i = 0; i < this.artTextures.length; i++) {
      if (this.artTextures[i]) {
        gl.deleteTexture(this.artTextures[i]!);
        this.artTextures[i] = undefined;
      }
    }
    if (this.lutTexture) {
      gl.deleteTexture(this.lutTexture);
      this.lutTexture = undefined;
    }
    if (this.meshVao) gl.deleteVertexArray(this.meshVao);
    if (this.meshVbo) gl.deleteBuffer(this.meshVbo);
    if (this.meshIbo) gl.deleteBuffer(this.meshIbo);
    this.meshVao = undefined;
    this.meshVbo = undefined;
    this.meshIbo = undefined;

    for (const program of [
      this.layerProgram,
      this.warpProgram,
      this.deviceModernBlurProgram,
      this.deviceModernFlatProgram,
      this.classicProgram,
    ]) {
      if (program) gl.deleteProgram(program);
    }
    gl.deleteBuffer(this.vbo);
    gl.deleteVertexArray(this.vao);
  }
}
