/**
 * 所有 GLSL ES 3.00 着色器均逐行对照 iOS 27.3 MediaCoreUI metallib LLVM IR 翻译
 * 坐标约定（经 Chromium WebGL2 四象限像素实测验证正立）：
 * 源封面上传开启 UNPACK_FLIP_Y_WEBGL，使 sourceTex 的 GL 纹理坐标 t=1 对应封面顶部
 * Pass 1 与 Pass 2 的静态 quad 在屏幕顶部（NDC y=+1）对应 vUv.y=0，用 toGlUv 采样后写入 FBO 顶部，
 * 因此中间 FBO（blendOutput 与 blurred）的 GL 纹理坐标 t=1 同样对应图像顶部
 * Pass 3 网格 aUv 等于网格坐标 cg，cg.y=1 位于屏幕上方，故 Pass 3 直接以 vUv 采样 blurred 即为正立
 */

const COMMON_UV_HELPERS = /* glsl */ `
vec2 toGlUv(vec2 metalUv) {
  return vec2(metalUv.x, 1.0 - metalUv.y);
}
`;

/** 静态全屏 quad 与 identity_vertex（直通 position 与 textureCoordinates=uv） */
export const IDENTITY_VERTEX_SHADER = /* glsl */ `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPosition;
layout(location = 1) in vec2 aUv;
out vec2 vUv;
void main() {
  gl_Position = vec4(aPosition.xy, 0.0, 1.0);
  vUv = aUv;
}
`;

/** Pass 1 blended_fragment：mix(textureD=dest, textureS=source, textureTransitionMix) */
export const BLENDED_FRAGMENT_SHADER = /* glsl */ `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uSource;
uniform sampler2D uDest;
uniform float uTextureTransitionMix;
out vec4 fragColor;
${COMMON_UV_HELPERS}
void main() {
  vec4 s = texture(uSource, toGlUv(vUv));
  vec4 d = texture(uDest, toGlUv(vUv));
  fragColor = mix(d, s, uTextureTransitionMix);
}
`;

/**
 * 通用拷贝/下采样着色器：输入输出都是 FBO（GL 纹理坐标一致，无需翻转）
 * 用于 outputTexture -> destTexture 快照复制、2x2 box 预降采样与双线性放大
 */
export const COPY_VERTEX_SHADER = /* glsl */ `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPosition;
out vec2 vGlUv;
void main() {
  gl_Position = vec4(aPosition.xy, 0.0, 1.0);
  vGlUv = aPosition.xy * 0.5 + 0.5;
}
`;

export const COPY_FRAGMENT_SHADER = /* glsl */ `#version 300 es
precision highp float;
in vec2 vGlUv;
uniform sampler2D uTexture;
out vec4 fragColor;
void main() {
  fragColor = texture(uTexture, vGlUv);
}
`;

/** 显式 2x2 box 均值降采样（对源 FBO 精确求 4 邻域均值，避免半像素偏移歧义） */
export const BOX_DOWNSAMPLE_FRAGMENT_SHADER = /* glsl */ `#version 300 es
precision highp float;
in vec2 vGlUv;
uniform sampler2D uTexture;
uniform vec2 uSrcTexelSize;
out vec4 fragColor;
void main() {
  vec2 base = vGlUv - 0.5 * uSrcTexelSize;
  vec4 a = texture(uTexture, base);
  vec4 b = texture(uTexture, base + vec2(uSrcTexelSize.x, 0.0));
  vec4 c = texture(uTexture, base + vec2(0.0, uSrcTexelSize.y));
  vec4 d = texture(uTexture, base + uSrcTexelSize);
  fragColor = 0.25 * (a + b + c + d);
}
`;

/**
 * 分离高斯模糊片元着色器（对称核、权重和归一化为 1，支撑半径至 192 约 4σ 不截断）
 * uDirection 为 (stepU, 0) 或 (0, stepV)，uWeights[0] 为中心权重，uWeights[i] 为第 i 对对称权重。
 * 利用双线性纹理过滤把相邻整数位置 (2j-1, 2j) 合并为一次线性采样：
 * 采样位置落在两相邻整数中心之间时，插值比例恰等于两权重之比，数学上与逐点离散高斯完全等价，
 * 而纹理采样次数减半（无需金字塔预降采样，避免低分辨率网格双线性和差折线产生曲边割裂）。
 */
export const GAUSSIAN_BLUR_FRAGMENT_SHADER = /* glsl */ `#version 300 es
precision highp float;
in vec2 vGlUv;
uniform sampler2D uTexture;
uniform vec2 uDirection;
uniform float uWeights[193];
uniform int uRadius;
out vec4 fragColor;
void main() {
  vec4 sum = texture(uTexture, vGlUv) * uWeights[0];
  for (int i = 1; i <= 192; i += 2) {
    if (i > uRadius) break;
    float w1 = uWeights[i];
    float w2 = (i + 1 <= uRadius) ? uWeights[i + 1] : 0.0;
    float wsum = w1 + w2;
    float pos = (float(i) * w1 + float(i + 1) * w2) / max(wsum, 1e-8);
    vec2 delta = uDirection * pos;
    sum += texture(uTexture, vGlUv + delta) * wsum;
    sum += texture(uTexture, vGlUv - delta) * wsum;
  }
  fragColor = sum;
}
`;

/** Pass 2 rotation_vertex（3 实例矩阵闭式翻译自 rotation_vertex.ll） */
export const ROTATION_VERTEX_SHADER = /* glsl */ `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPosition;
layout(location = 1) in vec2 aUv;
uniform float uTime;
uniform mat4 uViewMatrix;
uniform mat4 uModelMatrix[3];
uniform float uModelTimeScale[3];
uniform vec4 uSpectrumPower;
out vec2 vUv;
flat out int vInstanceId;

void main() {
  int idx = gl_InstanceID;
  float specX = uSpectrumPower.x;
  float specY = uSpectrumPower.y;
  float mixSpec = mix(specX, specY, 0.1);
  float scaleAudio = 1.0 + 0.33 * (mixSpec * mixSpec);

  vec4 vc0 = uViewMatrix[0];
  vec4 vc1 = uViewMatrix[1];
  vec4 vc2 = uViewMatrix[2];
  vec4 vc3 = uViewMatrix[3];

  vec4 v0 = vc0;
  vec4 v1 = vc1;
  int parent = (idx == 2) ? 0 : -1;
  if (parent != -1) {
    float ap = (uTime * 6.2831855) / uModelTimeScale[parent];
    float cp = cos(ap);
    float sp = sin(ap);
    v0 = cp * vc0 - sp * vc1;
    v1 = sp * vc0 + cp * vc1;
  }

  mat4 baseView = mat4(v0, v1, vc2, vc3);
  mat4 scaleM = mat4(
    vec4(scaleAudio, 0.0, 0.0, 0.0),
    vec4(0.0, scaleAudio, 0.0, 0.0),
    vec4(0.0, 0.0, 1.0, 0.0),
    vec4(0.0, 0.0, 0.0, 1.0)
  );
  mat4 B = (scaleM * baseView) * uModelMatrix[idx];

  float a = (uTime * 6.2831855) / uModelTimeScale[idx];
  float ca = cos(a);
  float sa = sin(a);
  vec4 C0r = ca * B[0] - sa * B[1];
  vec4 C1r = sa * B[0] + ca * B[1];

  vec4 position = vec4(aPosition, 1.0);
  vec4 posFinal = position.x * C0r + position.y * C1r + position.z * B[2] + position.w * B[3];
  gl_Position = vec4(posFinal.xy, float(idx) / 3.0, posFinal.w);
  vUv = aUv;
  vInstanceId = idx;
}
`;

/** Pass 2 rotation_fragment（Rec.709 饱和度矩阵以列为 GLSL mat3 构造，与 IR 中 v.r*col0+v.g*col1+v.b*col2 完全一致） */
export const ROTATION_FRAGMENT_SHADER = /* glsl */ `#version 300 es
precision highp float;
in vec2 vUv;
flat in int vInstanceId;
uniform sampler2D uSource;
uniform float uSaturation;
uniform float uBlackScrimAlpha;
uniform vec4 uSpectrumPower;
out vec4 fragColor;
${COMMON_UV_HELPERS}

void main() {
  vec3 c0 = texture(uSource, toGlUv(vUv)).rgb;
  float bAlpha = uBlackScrimAlpha + float(vInstanceId) * 0.0075;
  vec3 c1 = mix(c0, vec3(0.0), bAlpha);
  float gain = 1.0 + 0.076 * uSpectrumPower.x;
  vec3 c2 = (c1 - 0.5) * gain + 0.5;
  float s = uSaturation + 0.166 * uSpectrumPower.z;
  mat3 satMatrix = mat3(
    vec3(0.2126 + 0.7873 * s, 0.2126 - 0.2126 * s, 0.2126 - 0.2126 * s),
    vec3(0.7152 - 0.7152 * s, 0.7152 + 0.2848 * s, 0.7152 - 0.7152 * s),
    vec3(0.0722 - 0.0722 * s, 0.0722 - 0.0722 * s, 0.0722 + 0.9278 * s)
  );
  vec3 outRgb = satMatrix * c2;
  fragColor = vec4(outRgb, 1.0);
}
`;

/** Pass 3 pinch_vertex（字段 warpMix @324、pinchMix @328 严格按 pinch_vertex.ll） */
export const PINCH_VERTEX_SHADER = /* glsl */ `#version 300 es
precision highp float;
layout(location = 0) in vec3 aPosition;
layout(location = 1) in vec2 aUv;
layout(location = 2) in vec3 aFromPosition;
layout(location = 3) in vec2 aToPosition;
uniform float uWarpMix;
uniform float uPinchMix;
uniform float uWarpStrength;
out vec2 vUv;
out vec2 vMaskCoordinates;

void main() {
  vec2 fromXY = aFromPosition.xy;
  vec2 toXY = aToPosition.xy;
  vec2 warped = mix(fromXY, toXY, uWarpMix);
  vec2 base = (aPosition.xy - 0.5) * (2.5 - 0.5 * uPinchMix);
  vec2 outXY = mix(base, warped, uPinchMix);
  if (uWarpStrength != 1.0) {
    vec2 undeformed = (aPosition.xy - 0.5) * 2.0;
    vec2 deformed = undeformed + (warped - undeformed) * uWarpStrength;
    outXY = mix(base, deformed, uPinchMix);
  }
  gl_Position = vec4(outXY, 0.0, 1.0);
  vUv = aUv;
  vMaskCoordinates = fromXY;
}
`;

/**
 * Pass 3 pinch_fragment（useMask=false 主路径）
 * 去预乘 c.rgb/c.a -> 与 whiteScrimAlpha 混白 -> 32³ 3D LUT 采样
 * LUT 采样器地址模式 rawValue=1 为 MTLSamplerAddressModeMirrorClampToEdge（MTLSampler.h），
 * 数学等价于 min(abs(coord), 1.0)，在 shader 内精确实现无需 WebGL 扩展
 */
export const PINCH_FRAGMENT_SHADER = /* glsl */ `#version 300 es
precision highp float;
precision highp sampler3D;
in vec2 vUv;
in vec2 vMaskCoordinates;
uniform sampler2D uBlurred;
uniform sampler3D uLut;
uniform float uWhiteScrimAlpha;
uniform float uColorGradingStrength;
out vec4 fragColor;
${COMMON_UV_HELPERS}

vec3 mirrorClampToEdge(vec3 c) {
  return min(abs(c), vec3(1.0));
}

void main() {
  vec4 c = texture(uBlurred, vUv);
  vec3 unpremul = c.a != 0.0 ? c.rgb * (1.0 / c.a) : vec3(0.0);
  vec3 colWhite = mix(unpremul, vec3(1.0), uWhiteScrimAlpha);
  vec3 lutColor = texture(uLut, mirrorClampToEdge(colWhite)).rgb;
  vec3 result = lutColor;
  if (uColorGradingStrength < 0.9999) {
    result = mix(clamp(colWhite, 0.0, 1.0), lutColor, uColorGradingStrength);
  }
  fragColor = vec4(result, 1.0);
}
`;

/** 共享静态 quad 顶点与索引（0x1cf40b544，stride 64B，索引 0,1,2,2,0,3） */
export const STATIC_QUAD_VERTICES = new Float32Array([
  // position.x, position.y, position.z, padding, uv.x, uv.y, pad, pad（共 8 float 的紧凑视图由渲染器映射 64B stride）
  -1,
  -1, 0, 0, 0, 1, 0, 0, -1, 1, 0, 0, 0, 0, 0, 0, 1, 1, 0, 0, 1, 0, 0, 0, 1, -1, 0, 0, 1, 1, 0, 0,
]);

export const STATIC_QUAD_INDICES = new Uint16Array([0, 1, 2, 2, 0, 3]);
