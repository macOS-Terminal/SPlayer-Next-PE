/**
 * Apple Music 动态背景着色器集合（GLSL ES 3.00）
 *
 * 1. device-modern（Apple Music 新版）：iOS 27.3 统一渲染管线
 *    3 层全屏旋转封面叠放（RGBA16F）→ 预计算双线性高斯模糊 → Catmull-Clark 网格形变 / 平铺
 *    + 白 scrim → 32³ ArtworkLUT →（可选 ColorMonochrome，默认关闭）→ 底部/顶部/径向遮罩 → 1/255 抖动
 * 2. classic（Apple Music 经典版）：完整保留原有 4 色单 Pass 域扭曲流体着色器
 */

/**
 * 实例化四边形顶点着色器（新版图层合成通道）
 *
 * 6 个顶点 / 实例，顶点位置由 gl_VertexID 直接推导，不依赖顶点属性
 */
export const layerVertex = `#version 300 es
precision highp float;

uniform mat3 u_models[3];      // 每个实例的 clip 空间仿射变换（已烘焙宽高比、父层继承与节拍脉冲）
uniform float u_scrim;         // 底层黑色 scrim 强度
uniform float u_scrimStep;     // 逐层 scrim 增量（0.0075）
uniform float u_alpha[3];      // 逐层不透明度（1.0 / 0.55 / 0.45）

out vec2 v_uv;
out float v_scrim;
out float v_alpha;

void main() {
  int id = gl_VertexID;
  float fx = (id == 2 || id == 4 || id == 5) ? 1.0 : -1.0;
  float fy = (id == 1 || id == 2 || id == 4) ? 1.0 : -1.0;
  vec2 quad = vec2(fx, fy);

  vec3 clip = u_models[gl_InstanceID] * vec3(quad, 1.0);
  gl_Position = vec4(clip.xy, 0.0, 1.0);
  v_uv = quad * 0.5 + 0.5;
  v_scrim = u_scrim + float(gl_InstanceID) * u_scrimStep;
  v_alpha = u_alpha[gl_InstanceID];
}`;

/**
 * 图层片元着色器：封面等比裁切 → 线性切歌淡入 → 逐层压黑 → 对比度 → 饱和度外插
 */
export const layerFragment = `#version 300 es
precision highp float;

in vec2 v_uv;
in float v_scrim;
in float v_alpha;
out vec4 fragColor;

uniform sampler2D u_artPrev;   // 上一首封面（切歌淡出）
uniform sampler2D u_artCurr;   // 当前封面（切歌淡入）
uniform float u_coverMix;      // 0 = 旧封面，1 = 新封面（稳态跳过旧纹理采样）
uniform float u_contrast;      // 对比度（1 + sp.x * 0.076）
uniform float u_saturation;    // 饱和度外插倍率（tone.saturation * scale + sp.z * 0.166）
uniform float u_hasCover;      // 是否已有封面

const vec3 LUMA = vec3(0.2126, 0.7152, 0.0722);

void main() {
  // 仅按封面自身宽高比裁成正方形，避免与屏幕宽高比重复拉伸
  vec2 uv = v_uv;
  vec2 dims = vec2(textureSize(u_artCurr, 0));
  if (dims.x > dims.y) {
    uv.y = (uv.y - 0.5) * (dims.y / dims.x) + 0.5;
  } else if (dims.y > dims.x) {
    uv.x = (uv.x - 0.5) * (dims.x / dims.y) + 0.5;
  }

  vec3 col = texture(u_artCurr, uv).rgb;
  if (u_coverMix < 0.999) {
    vec3 prevCol = texture(u_artPrev, uv).rgb;
    col = mix(prevCol, col, clamp(u_coverMix, 0.0, 1.0));
  }
  col = mix(vec3(0.07, 0.07, 0.09), col, clamp(u_hasCover, 0.0, 1.0));

  // 逐层压黑：blackScrimAlpha + iid * 0.0075
  col = mix(col, vec3(0.0), clamp(v_scrim, 0.0, 1.0));

  // 以 0.5 为轴的对比度增强
  col = (col - vec3(0.5)) * u_contrast + vec3(0.5);

  // 亮度保持的过饱和外插
  float l = dot(col, LUMA);
  col = vec3(l) + (col - vec3(l)) * u_saturation;

  fragColor = vec4(col, clamp(v_alpha, 0.0, 1.0));
}`;

/**
 * 无属性全屏三角形顶点着色器（模糊与纯封面输出通道）
 */
export const screenVertex = `#version 300 es
precision highp float;

out vec2 v_uv;

void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  v_uv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

/**
 * 预计算双线性可分离高斯模糊片元着色器（最多 48 对对称采样，零片元 exp）
 */
export const deviceModernBlurFragment = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_src;
uniform vec2 u_texel;
uniform vec2 u_dir;
uniform float u_centerWeight;
uniform int u_tapCount;
uniform float u_offsets[48];
uniform float u_weights[48];

void main() {
  vec4 sum = texture(u_src, v_uv) * u_centerWeight;
  for (int i = 0; i < 48; i++) {
    if (i >= u_tapCount) break;
    vec2 delta = u_offsets[i] * u_dir * u_texel;
    sum += (texture(u_src, v_uv + delta) + texture(u_src, v_uv - delta)) * u_weights[i];
  }
  fragColor = sum;
}`;

/**
 * Catmull-Clark 形变网格顶点着色器（对齐 iOS 27.3 pinch_vertex，pad 恒为 1.0）
 */
export const warpVertex = `#version 300 es
precision highp float;

layout(location = 0) in vec2 a_from;
layout(location = 1) in vec2 a_to;
layout(location = 2) in vec2 a_uv;

uniform float u_pinch;   // 0 = 无形变（纯封面态），1 = 完全形变（歌词态）
uniform float u_warp;    // 两张形变场之间的往复插值

out vec2 v_uv;

void main() {
  float pinch = clamp(u_pinch, 0.0, 1.0);
  vec2 base = (a_uv - vec2(0.5)) * (2.0 + 0.5 * (1.0 - pinch));
  vec2 warped = mix(a_from, a_to, u_warp);
  vec2 pos = mix(base, warped, pinch);
  v_uv = a_uv;
  gl_Position = vec4(pos, 0.0, 1.0);
}`;

/**
 * 新版输出片元着色器（1:1 复刻 finish_pixel）
 * 反预乘 → 白 scrim → 32³ ArtworkLUT →（可选 ColorMonochrome，默认关闭）→ 底部/顶部/径向遮罩 → 1/255 抖动
 */
export const warpFragment = `#version 300 es
precision highp float;
precision highp sampler3D;

in vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_src;
uniform sampler3D u_lut;
uniform vec2 u_viewport;
uniform float u_zoom;
uniform float u_white;
uniform float u_monoMix;
uniform vec3 u_tint;
uniform float u_lutMix;
uniform float u_bottomScrim;
uniform float u_bottomScrimStart;
uniform vec3 u_topGain;
uniform float u_topEnd;
uniform float u_radialScrim;
uniform float u_dither;

const vec3 LUMA = vec3(0.2126, 0.7152, 0.0722);

/** 屏幕空间哈希抖动，消除大面积平滑渐变的 8-bit 色带 */
float screenDither(vec2 position, float stepSize) {
  uvec2 p = uvec2(max(position, vec2(0.0)));
  uint h = p.x * 0x8da6b343u ^ p.y * 0xd8163841u;
  h ^= h >> 16u;
  h *= 0x7feb352du;
  h ^= h >> 15u;
  h *= 0x846ca68bu;
  h ^= h >> 16u;
  float a = float(h & 0xffffu) / 65535.0;
  float b = float(h >> 16u) / 65535.0;
  return (a + b - 1.0) * stepSize;
}

void main() {
  vec2 uv = (v_uv - vec2(0.5)) / max(u_zoom, 0.2) + vec2(0.5);
  vec4 sampleRgba = texture(u_src, uv);

  // 反预乘恢复颜色
  float a = max(sampleRgba.a, 1e-4);
  vec3 col = sampleRgba.rgb / a;

  // 白 scrim
  col = mix(col, vec3(1.0), clamp(u_white, 0.0, 1.0));

  // 内置 32³ ArtworkLUT 调色（只作用于有彩度的像素；纯白/中性灰色度≈0 时跳过，避免中性灰偏品红把白底封面染粉）
  if (u_lutMix > 0.001) {
    vec3 uvw = clamp(col, vec3(0.0), vec3(1.0));
    float chroma = max(max(uvw.r, uvw.g), uvw.b) - min(min(uvw.r, uvw.g), uvw.b);
    float lutW = clamp(chroma * 6.0, 0.0, 1.0);
    vec3 graded = texture(u_lut, uvw).rgb;
    col = mix(col, graded, clamp(u_lutMix, 0.0, 1.0) * lutW);
  }

  // 可选 ColorMonochrome 单色化（真机 pinch_fragment 反汇编确认无此阶段；默认 monoMix=0 关闭，
  // 仅保留接口用于兼容旧参数；若开启须位于 ArtworkLUT 之后）
  float mono = clamp(u_monoMix, 0.0, 1.0);
  if (mono > 0.001) {
    float gray = dot(col, LUMA);
    col = mix(col, clamp(vec3(gray) * u_tint, vec3(0.0), vec3(1.0)), mono);
  }

  // WebGL gl_FragCoord 原点在左下角，翻转为与 Metal/WGSL 一致的上原点像素坐标
  vec2 vp = max(u_viewport, vec2(1.0));
  vec2 pixel = vec2(gl_FragCoord.x, vp.y - gl_FragCoord.y);
  float y = clamp(pixel.y / vp.y, 0.0, 1.0);

  // BlurOpacityAxialMask：画面底部 smoothstep 压暗
  float amount = clamp(u_bottomScrim, 0.0, 1.0);
  if (amount > 0.001) {
    float startY = clamp(u_bottomScrimStart, 0.0, 0.999);
    float s = clamp((y - startY) / (1.0 - startY), 0.0, 1.0);
    col *= 1.0 - amount * s * s * (3.0 - 2.0 * s);
  }

  // TopBlurOpacityMask：顶部逐通道增益渐变
  if (abs(u_topGain.r) + abs(u_topGain.g) + abs(u_topGain.b) > 0.001) {
    float topEnd = clamp(u_topEnd, 0.01, 0.995);
    float u = clamp(y / topEnd, 0.0, 1.0);
    float w = 1.0 - u * u * (3.0 - 2.0 * u);
    col *= clamp(vec3(1.0) + u_topGain * w, vec3(0.0), vec3(2.0));
  }

  // BlurOpacityRadialMask：四角径向压暗
  float radial = clamp(u_radialScrim, 0.0, 1.0);
  if (radial > 0.001) {
    float aspect = vp.x / vp.y;
    vec2 d = (pixel / vp - vec2(0.5)) * 2.0;
    vec2 d2 = aspect >= 1.0 ? vec2(d.x / max(aspect, 1e-3), d.y) : d;
    float r = length(d2);
    float t = clamp((r - 0.5) / 0.914, 0.0, 1.0);
    col *= 1.0 - radial * t * t * (3.0 - 2.0 * t);
  }

  if (u_dither > 0.001) {
    col += vec3(screenDither(pixel, u_dither));
  }

  fragColor = vec4(clamp(col, vec3(0.0), vec3(1.0)), 1.0);
}`;

/** Apple Music 经典版（classic）原始单 Pass 域扭曲流体顶点着色器（完整保留旧版实现） */
export const fluidVertex = `#version 300 es
precision highp float;
layout(location = 0) in vec2 position;
layout(location = 1) in vec2 texCoord;
out vec2 uv;
void main() {
  uv = texCoord;
  gl_Position = vec4(position, 0.0, 1.0);
}`;

/** Apple Music 经典版（classic）原始单 Pass 域扭曲流体片元着色器（完整保留旧版实现） */
export const fluidFragment = `#version 300 es
precision highp float;
in vec2 uv;
out vec4 fragColor;

uniform float u_time;
uniform float u_beat;
uniform float u_aspect;
uniform vec3 u_colors[4];

void main() {
  float aspect = clamp(u_aspect, 0.45, 2.6);
  vec2 p = uv * 2.0 - 1.0;
  p.x *= aspect;

  // 双层低频三角函数流体域扭曲（零噪声函数开销，随节拍微幅增强流动张力）
  float t = u_time * 0.18;
  vec2 warp = vec2(
    sin(p.y * 1.6 + t * 1.1) * 0.35 + cos(p.x * 1.2 - t * 0.8) * 0.25,
    cos(p.x * 1.5 - t * 0.9) * 0.35 + sin(p.y * 1.3 + t * 1.2) * 0.25
  );
  vec2 q = p + warp * (0.65 + u_beat * 0.25);

  // 深底色打底
  vec3 col = u_colors[0];

  // 3 个彼此错开相位的椭圆公转大光团，确保屏幕始终呈现清晰多色层次
  float orbitX = mix(0.55, 0.72, clamp((aspect - 0.6) / 1.2, 0.0, 1.0)) * aspect;
  vec2 c1 = vec2(cos(t * 0.72 + 0.35) * orbitX * 0.82, sin(t * 0.58 + 1.15) * 0.55);
  vec2 c2 = vec2(cos(t * 0.54 + 2.45) * orbitX * 0.92, sin(t * 0.67 + 3.35) * 0.62);
  vec2 c3 = vec2(cos(t * 0.63 + 4.55) * orbitX * 0.76, sin(t * 0.49 + 5.25) * 0.58);

  float beatScale = 1.0 + u_beat * 0.18;
  float r1 = 1.22 * beatScale;
  float r2 = 1.12 * beatScale;
  float r3 = 0.98 * beatScale;

  float m1 = smoothstep(r1, 0.0, length(q - c1));
  m1 = m1 * m1 * (3.0 - 2.0 * m1);
  col = mix(col, u_colors[1], m1 * 0.88);

  float m2 = smoothstep(r2, 0.0, length(q - c2));
  m2 = m2 * m2 * (3.0 - 2.0 * m2);
  col = mix(col, u_colors[2], m2 * 0.84);

  float m3 = smoothstep(r3, 0.0, length(q - c3));
  m3 = m3 * m3 * (3.0 - 2.0 * m3);
  col = mix(col, u_colors[3], m3 * 0.82);

  // 克制的节拍微提亮并钳位上限 0.92 防止过曝
  col = clamp(col * (1.0 + u_beat * 0.08), 0.0, 0.92);

  // 极微弱屏幕空间抖动（±1.5 / 255），消除低分辨率暗部 8-bit 色带
  float noise = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - 0.5;
  col = clamp(col + noise * (3.0 / 255.0), 0.0, 0.92);

  fragColor = vec4(col, 1.0);
}`;
