import { describe, expect, it, vi } from "vitest";
import { AppleMusicNextGpuPipeline } from "./renderer";
import { BackdropStateModel } from "./transition";
import { DEFAULT_PARAMS } from "./config";

const createFakeGl = () => {
  const draws: { fbo: WebGLFramebuffer | null; instanced: boolean }[] = [];
  let boundFbo: WebGLFramebuffer | null = null;
  const noop = vi.fn();
  const gl = {
    FRAMEBUFFER_COMPLETE: 0x8cd5,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    TRIANGLES: 4,
    UNSIGNED_SHORT: 0x1403,
    UNSIGNED_BYTE: 0x1401,
    HALF_FLOAT: 0x140b,
    RGBA: 0x1908,
    RGBA16F: 0x881a,
    RGBA8: 0x8058,
    TEXTURE_2D: 0x0de1,
    TEXTURE_3D: 0x806f,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    TEXTURE_WRAP_R: 0x8072,
    LINEAR: 0x2601,
    CLAMP_TO_EDGE: 0x812f,
    UNPACK_FLIP_Y_WEBGL: 0x9240,
    UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
    ARRAY_BUFFER: 0x8892,
    ELEMENT_ARRAY_BUFFER: 0x8893,
    STATIC_DRAW: 0x88e4,
    FLOAT: 0x1406,
    COLOR_BUFFER_BIT: 0x4000,
    BLEND: 0x0be2,
    DEPTH_TEST: 0x0b71,
    CULL_FACE: 0x0b44,
    ONE: 1,
    TEXTURE0: 0x84c0,
    TEXTURE1: 0x84c1,
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    createShader: () => ({}),
    shaderSource: noop,
    compileShader: noop,
    getShaderParameter: () => true,
    getShaderInfoLog: () => "",
    deleteShader: noop,
    createProgram: () => ({}),
    attachShader: noop,
    linkProgram: noop,
    getProgramParameter: () => true,
    getProgramInfoLog: () => "",
    deleteProgram: noop,
    createVertexArray: () => ({}),
    bindVertexArray: noop,
    createBuffer: () => ({}),
    bindBuffer: noop,
    bufferData: noop,
    enableVertexAttribArray: noop,
    vertexAttribPointer: noop,
    createTexture: () => ({}),
    deleteTexture: noop,
    bindTexture: noop,
    texParameteri: noop,
    texImage2D: noop,
    texImage3D: noop,
    pixelStorei: noop,
    createFramebuffer: () => ({}),
    deleteFramebuffer: noop,
    bindFramebuffer: (target: unknown, fbo: WebGLFramebuffer | null) => {
      void target;
      boundFbo = fbo;
    },
    framebufferTexture2D: noop,
    checkFramebufferStatus: () => 0x8cd5,
    viewport: noop,
    clearColor: noop,
    clear: noop,
    getUniformLocation: () => ({}),
    activeTexture: noop,
    uniform1i: noop,
    uniform2f: noop,
    uniform1f: noop,
    uniform1fv: noop,
    uniform4fv: noop,
    uniformMatrix4fv: noop,
    enable: noop,
    disable: noop,
    blendFunc: noop,
    drawElements: () => draws.push({ fbo: boundFbo, instanced: false }),
    drawElementsInstanced: () => draws.push({ fbo: boundFbo, instanced: true }),
    useProgram: noop,
  } as unknown as WebGL2RenderingContext;
  return { gl, draws };
};

const documentStub = (original: typeof document) => {
  const canvasStub = {
    width: 1,
    height: 1,
    getContext: () => ({ fillStyle: "", fillRect: vi.fn() }),
  };
  const createElementStub = ((tag: string) => {
    if (tag === "canvas") return canvasStub as unknown as HTMLCanvasElement;
    return original.createElement(tag);
  }) as typeof document.createElement;
  vi.spyOn(document, "createElement").mockImplementation(createElementStub);
};

describe("Apple Music Next 切歌黑屏回归防护", () => {
  it("稳态（textureTransitionMix=1 且无需 blit）也持续渲染 Pass 1 到 blendOutput", () => {
    const { gl, draws } = createFakeGl();
    const origCreate = document.createElement.bind(document);
    documentStub(document);
    try {
      const pipeline = new AppleMusicNextGpuPipeline(gl, {});
      pipeline.resizeOffscreen(1280, 720, "native");
      const state = new BackdropStateModel(1.0);
      const u = state.advance(1 / 60, true, 1280, 720, DEFAULT_PARAMS);
      expect(u.textureTransitionMix).toBeCloseTo(1, 4);
      draws.length = 0;
      pipeline.renderFrame(u, 1280, 720, 1280, 720, 1, 1, 1, 1, 1, false);
      const blendFbo = (pipeline as unknown as { blendOutput: { fbo: WebGLFramebuffer } })
        .blendOutput.fbo;
      expect(draws.some((d) => d.fbo === blendFbo && !d.instanced)).toBe(true);
    } finally {
      vi.restoreAllMocks();
      void origCreate;
    }
  });

  it("stepCoverTransition 在冻结态只推进封面淡入直至完成，不动时间/模糊/扭曲进度", () => {
    const state = new BackdropStateModel(1.0);
    state.blurRadius = 120;
    state.advance(1 / 60, true, 1280, 720, { ...DEFAULT_PARAMS, crossfadeDuration: 2.6 });
    const timeBefore = state.time;
    const blurBefore = state.blurRadius;
    const fieldAcBefore = state.fieldAc;

    state.beginImageTransition(true);
    expect(state.rawTexMix).toBe(0);
    state.stepCoverTransition(0.05);
    expect(state.rawTexMix).toBeGreaterThan(0);
    expect(state.rawTexMix).toBeLessThan(1);

    for (let i = 0; i < 100; i++) state.stepCoverTransition(0.05);
    expect(state.rawTexMix).toBe(1);
    expect(state.time).toBe(timeBefore);
    expect(state.blurRadius).toBe(blurBefore);
    expect(state.fieldAc).toBe(fieldAcBefore);
  });
});
