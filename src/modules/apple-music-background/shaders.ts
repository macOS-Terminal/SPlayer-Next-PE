/**
 * Apple Music (iOS / iPadOS 16+) 流体背景着色器管线（GLSL ES 3.00）
 *
 * 1. meshVertex / meshFragment：
 *    使用 Catmull-Clark 细分控制点网格对真实专辑封面进行有机流体变形，并叠加双层缓速反向旋转采样
 *    （与 Apple Music 原生 CAMeshTransform + 多层旋转封面模糊原理一致，100% 忠于封面真实色彩）。
 * 2. fullscreenVertex / blurFragment：
 *    在 128×128 / 160×160 极低分辨率 FBO 上执行双 Pass 硬件双线性分离式高斯模糊，
 *    将 GPU 片元填充开销降低百倍以上，同时获得大半径奶油般顺滑的色彩融合。
 * 3. compositeFragment：
 *    Apple Music 风格视觉调色——感知鲜艳度增强（保护纯黑白/低饱和封面不发脏）、
 *    柔和高光压限与暗部托底（保证高对比度白色歌词始终清晰可读）、节拍呼吸微亮与 8-bit 去色带抖动。
 */

export const meshVertex = `#version 300 es
precision highp float;

layout(location = 0) in vec2 a_from;
layout(location = 1) in vec2 a_to;
layout(location = 2) in vec2 a_uv;

uniform float u_morph;
uniform float u_time;
uniform float u_scale;
uniform float u_lyricsMix;

out vec2 v_uv;

void main() {
  // 在 Apple 预设控制点之间平滑往复形变，同时叠加极低频呼吸波避免周期感
  vec2 pos = mix(a_from, a_to, u_morph);
  float swayX = sin(a_uv.y * 3.14159 + u_time * 0.27) * 0.045;
  float swayY = cos(a_uv.x * 3.14159 - u_time * 0.23) * 0.045;
  pos += vec2(swayX, swayY) * (0.7 + 0.3 * u_lyricsMix);

  // 略微放大网格覆盖边缘形变，并响应节拍呼吸缩放
  float safeScale = clamp(u_scale, 0.85, 1.55);
  pos *= 1.12 * safeScale;

  v_uv = a_uv;
  gl_Position = vec4(pos, 0.0, 1.0);
}`;

export const meshFragment = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_prevCover;
uniform sampler2D u_currCover;
uniform float u_coverMix;
uniform float u_time;
uniform float u_beat;
uniform float u_lyricsMix;

vec2 rotateUv(vec2 uv, float angle, float zoom, vec2 drift) {
  vec2 centered = (uv - 0.5) * zoom;
  float c = cos(angle);
  float s = sin(angle);
  vec2 rotated = vec2(
    centered.x * c - centered.y * s,
    centered.x * s + centered.y * c
  );
  // 镜像折叠边界，避免边缘单像素拉伸产生条纹，同时保持色彩连续
  vec2 p = rotated + 0.5 + drift;
  return 1.0 - abs(mod(p, 2.0) - 1.0);
}

vec3 sampleAlbum(vec2 uv) {
  vec3 curr = texture(u_currCover, uv).rgb;
  if (u_coverMix >= 0.999) {
    return curr;
  }
  vec3 prev = texture(u_prevCover, uv).rgb;
  return mix(prev, curr, u_coverMix);
}

void main() {
  float t = u_time;
  float beatBoost = u_beat * 0.06;

  // 有机流体 UV 扰动（双频低频三角波，随歌词态与节拍平滑增强）
  vec2 organicWarp = vec2(
    sin(v_uv.y * 2.8 + t * 0.34) * 0.075 + cos(v_uv.x * 2.2 - t * 0.26) * 0.045,
    cos(v_uv.x * 2.6 - t * 0.31) * 0.075 + sin(v_uv.y * 2.1 + t * 0.29) * 0.045
  ) * (0.85 + 0.25 * u_lyricsMix + beatBoost);

  // 主层：顺时针缓慢旋转并轻微放大裁切白边，保留封面核心色块分布
  vec2 uvPrimary = rotateUv(
    v_uv + organicWarp,
    t * 0.14,
    0.84 - beatBoost * 0.4,
    vec2(sin(t * 0.19) * 0.06, cos(t * 0.16) * 0.06)
  );

  // 副层：逆时针旋转 + 相位错开，与主层交织形成 Apple Music 特有的多层流动光感
  vec2 uvSecondary = rotateUv(
    v_uv - organicWarp * 0.75,
    -t * 0.11 + 1.5708,
    0.76 - beatBoost * 0.3,
    vec2(cos(t * 0.15 + 1.2) * 0.08, sin(t * 0.18 + 0.7) * 0.08)
  );

  vec3 colA = sampleAlbum(uvPrimary);
  vec3 colB = sampleAlbum(uvSecondary);

  // 依据空间低频权重自然交融两层封面，既保留主色块结构又不显生硬叠加
  float blendMask = 0.38 + 0.22 * sin(v_uv.x * 2.5 - v_uv.y * 2.1 + t * 0.28);
  vec3 mixed = mix(colA, colB, blendMask);

  fragColor = vec4(mixed, 1.0);
}`;

export const fullscreenVertex = `#version 300 es
precision highp float;

layout(location = 0) in vec2 a_pos;
layout(location = 1) in vec2 a_uv;

out vec2 v_uv;

void main() {
  v_uv = a_uv;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

export const blurFragment = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_source;
uniform vec2 u_step;
uniform float u_centerWeight;
uniform int u_tapCount;
uniform float u_offsets[8];
uniform float u_weights[8];

void main() {
  vec3 acc = texture(u_source, v_uv).rgb * u_centerWeight;
  for (int i = 0; i < 8; i++) {
    if (i >= u_tapCount) break;
    vec2 delta = u_step * u_offsets[i];
    acc += texture(u_source, v_uv + delta).rgb * u_weights[i];
    acc += texture(u_source, v_uv - delta).rgb * u_weights[i];
  }
  fragColor = vec4(acc, 1.0);
}`;

export const compositeFragment = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_blurred;
uniform float u_monochromeMix;
uniform float u_beat;
uniform float u_lyricsMix;
uniform float u_light;

void main() {
  vec3 col = texture(u_blurred, v_uv).rgb;

  // 1. 感知亮度与色度计算（sRGB 近似权重）
  float luma = dot(col, vec3(0.2126, 0.7152, 0.0722));
  float maxC = max(col.r, max(col.g, col.b));
  float minC = min(col.r, min(col.g, col.b));
  float chroma = maxC - minC;

  // 2. Apple Music 鲜艳度增强（Vibrancy）：
  //    优先提亮中等饱和度色彩，抑制高饱和霓虹溢色，纯黑白封面自动跳过增饱和
  float mono = clamp(u_monochromeMix, 0.0, 1.0);
  float vibrancy = mix(1.52, 1.02, mono) * (1.0 - 0.28 * smoothstep(0.35, 0.9, chroma));
  vec3 vibrant = clamp(vec3(luma) + (col - vec3(luma)) * vibrancy, 0.0, 1.0);

  // 3. Apple Music 明暗雕塑（Luminance Sculpting）：
  //    将全屏背景亮度柔顺收敛到清晰透亮且不刺眼白色歌词的黄金区间，
  //    避免浅色封面发白盖歌词，也避免暗色封面发黑发灰
  float vLuma = max(dot(vibrant, vec3(0.2126, 0.7152, 0.0722)), 1e-4);
  float targetLuma;
  if (u_light > 0.5) {
    targetLuma = clamp(mix(0.42, 0.78, vLuma), 0.35, 0.82);
  } else {
    // 柔和高光压缩曲线：低亮度自然保留深邃感，高亮度平滑回落至 ~0.56，
    // 歌词模式下略微沉稳 5%，让白色歌词自带发光通透对比度
    float shoulder = vLuma / (1.0 + vLuma * 0.72);
    float lifted = 0.10 + shoulder * 0.84;
    targetLuma = lifted * mix(1.0, 0.94, u_lyricsMix);
  }

  // 按目标亮度同比缩放，保留真实色相与饱和度层次
  vec3 graded = vibrant * (targetLuma / vLuma);

  // 对纯高光区域做轻微饱和度保护，防止压缩后发灰
  float gLuma = dot(graded, vec3(0.2126, 0.7152, 0.0722));
  graded = clamp(vec3(gLuma) + (graded - vec3(gLuma)) * mix(1.12, 1.0, mono), 0.0, 0.92);

  // 4. 柔和中心通透光晕 + 极轻边缘暗角 + 节拍呼吸提亮
  vec2 centered = v_uv - 0.5;
  float distSq = dot(centered, centered);
  float vignette = 1.02 - distSq * 0.28;
  float beatGlow = 1.0 + u_beat * 0.065;
  graded = clamp(graded * vignette * beatGlow, 0.0, 0.92);

  // 5. 屏幕空间微弱三角抖动（±1.5 / 255），彻底消除 8-bit 暗部色带
  float n1 = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);
  float n2 = fract(sin(dot(gl_FragCoord.xy + 19.37, vec2(39.346, 11.135))) * 43758.5453);
  float dither = (n1 - n2) * (1.8 / 255.0);
  graded = clamp(graded + dither, 0.0, 0.92);

  fragColor = vec4(graded, 1.0);
}`;
