/**
 * Apple Music 动态背景着色器集合（GLSL ES 3.00）
 *
 * 1. meshVertex / meshFragment（Apple Music 新版 modern）：
 *    1:1 复刻正版 Apple Music 4 层独立旋转预模糊封面多流线引擎（V11.3 实拍取色校准版）：
 *    - 切歌时 CPU 一次性生成 64×64 柔雾高斯预模糊封面纹理（仅 16KB，常驻 GPU L1 纹理缓存，保留暗饱和点缀色不糊成灰）；
 *    - 零 FBO、单帧 1 次 DrawCall（240px 内部分辨率）稳跑 60/120 FPS，零颗粒噪点；
 *    - 4 层四象限分离锚定 + 反向公转缩放 + 多根随时间演变流体波浪，使暗部团块与点缀色自然分布于全屏多处而非集中单角；
 *    - 基于 HSV 饱和度与主色色相距的局部权重提升，确保《We Don't Talk Anymore》暗绿外套等暗饱和区域清晰呈现；
 *    - 相对封面均亮度的多区域暗部保留 + 实拍取色校准的深邃亮度曲线，兼顾高对比白色歌词与正版通透玻璃质感。
 *
 * 2. fluidVertex / fluidFragment（Apple Music 经典 classic）：
 *    完整保留旧版源码（SPlayer-Next-PE-source.zip）的 4 色单 Pass 域扭曲流体着色器，不做修改。
 */

export const meshVertex = `#version 300 es
precision highp float;

layout(location = 0) in vec2 a_pos;
layout(location = 1) in vec2 a_uv;

out vec2 v_uv;

void main() {
  v_uv = a_uv;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

export const meshFragment = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_prevTex;
uniform sampler2D u_currTex;
// vec4(domR, domG, domB, avgLuma)
uniform vec4 u_prevMeta;
uniform vec4 u_currMeta;
uniform float u_coverMix;
uniform float u_time;
uniform float u_beat;
uniform float u_scale;
uniform float u_lyricsMix;
uniform float u_aspect;
uniform float u_light;

float lumaRgb(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

float hsvSat(vec3 c) {
  float mx = max(c.r, max(c.g, c.b));
  float mn = min(c.r, min(c.g, c.b));
  return (mx - mn) / max(mx, 0.08);
}

vec3 normDir(vec3 c) {
  vec3 v = c + vec3(0.04);
  return v / max(length(v), 1e-4);
}

float accentBoost(vec3 c, vec3 domDir) {
  float s = hsvSat(c);
  float hd = length(normDir(c) - domDir);
  return 1.0 + 1.55 * s + 3.4 * hd * smoothstep(0.08, 0.32, s);
}

vec2 rotUv(vec2 p, float angle, float scale, vec2 offset) {
  float ca = cos(angle);
  float sa = sin(angle);
  vec2 r = vec2(p.x * ca - p.y * sa, p.x * sa + p.y * ca) / scale;
  return r + 0.5 + offset;
}

vec3 sampleCover(vec2 uv) {
  vec3 prevC = texture(u_prevTex, uv).rgb;
  vec3 currC = texture(u_currTex, uv).rgb;
  return mix(prevC, currC, u_coverMix);
}

void main() {
  float t = u_time;
  float beat = clamp(u_beat, 0.0, 1.0);
  float safeScale = clamp(u_scale, 0.75, 1.45);

  vec4 meta = mix(u_prevMeta, u_currMeta, u_coverMix);
  vec3 domRgb = meta.rgb;
  float avgLuma = meta.a;
  vec3 domDir = normDir(domRgb);

  // 呼吸缩放（响应外部布局缩放与鼓点轻微向外脉动）
  float zoom = 1.0 / (safeScale * (1.0 + beat * 0.04));
  vec2 p = (v_uv - 0.5) * zoom;
  p.x *= max(0.75, u_aspect / 1.45);

  // 多根随时间不断演变的双向流体波浪（非单一固定线条，节拍实时增强流动振幅）
  float warpAmp = 1.0 + 0.10 * u_lyricsMix + beat * 0.22;
  vec2 w1 = vec2(
    0.13 * sin(p.y * 2.8 + t * 0.34) + 0.08 * cos((p.x + p.y) * 2.2 - t * 0.23),
    0.13 * cos(p.x * 2.6 - t * 0.29) + 0.08 * sin((p.x - p.y) * 2.4 + t * 0.26)
  );
  vec2 w2 = vec2(
    0.07 * sin(p.y * 3.8 - p.x * 1.7 - t * 0.21),
    0.07 * cos(p.x * 3.6 + p.y * 1.9 + t * 0.19)
  );
  vec2 wp = p + (w1 + w2) * warpAmp;

  // 4 层四象限分离锚定 + 反向独立旋转缩放：让暗部团块与点缀色分布到全屏多处而非集中单角
  vec2 uv0 = rotUv(wp,  0.35 + t * 0.11, 1.12 * (1.0 + beat * 0.05), vec2(-0.34 + 0.15 * sin(t * 0.13),       -0.22 + 0.13 * cos(t * 0.11)));
  vec2 uv1 = rotUv(wp, -1.25 - t * 0.09, 1.24 * (1.0 + beat * 0.06), vec2( 0.38 + 0.16 * cos(t * 0.15 + 1.2),  0.24 + 0.14 * sin(t * 0.14 + 0.7)));
  vec2 uv2 = rotUv(wp,  2.10 + t * 0.14, 1.36,                        vec2( 0.30 + 0.15 * sin(t * 0.12 + 2.5), -0.30 + 0.14 * cos(t * 0.16 + 1.9)));
  vec2 uv3 = rotUv(wp, -2.60 - t * 0.07, 1.18,                        vec2(-0.32 + 0.14 * cos(t * 0.17 + 3.8),  0.28 + 0.15 * sin(t * 0.13 + 3.1)));

  vec3 c0 = sampleCover(uv0);
  vec3 c1 = sampleCover(uv1);
  vec3 c2 = sampleCover(uv2);
  vec3 c3 = sampleCover(uv3);

  // 随时间演变的有机空间主导场 + HSV 饱和度/色相距提权（暗饱和点缀色如绿外套不再被平均吞没）
  float f0 = 1.05 * sin(wp.x * 2.1 - wp.y * 1.6 + t * 0.25) + 0.45 * cos(wp.y * 2.8 - t * 0.18);
  float f1 = 1.05 * cos(wp.x * 1.9 + wp.y * 2.2 - t * 0.22) + 0.45 * sin(wp.x * 2.5 + t * 0.16);
  float f2 = 1.05 * sin(-wp.x * 1.8 + wp.y * 2.4 + t * 0.27) + 0.45 * cos((wp.x + wp.y) * 2.0 - t * 0.20);
  float f3 = 1.05 * cos(-wp.x * 2.3 - wp.y * 1.7 - t * 0.21) + 0.45 * sin((wp.x - wp.y) * 2.2 + t * 0.19);

  float w0 = exp(f0 * 1.15) * accentBoost(c0, domDir);
  float w1 = exp(f1 * 1.15) * accentBoost(c1, domDir);
  float w2 = exp(f2 * 1.15) * accentBoost(c2, domDir);
  float w3 = exp(f3 * 1.15) * accentBoost(c3, domDir);
  float wSum = max(w0 + w1 + w2 + w3, 1e-4);

  vec3 col = (c0 * w0 + c1 * w1 + c2 * w2 + c3 * w3) / wSum;

  // 相对封面均亮度的多区域暗部团块保留：
  // 亮封面（如《Divide》）在多处呈现清晰暗坨坨；暗封面（如《那天雨下了》）不误压死黑
  float darkPool = min(min(lumaRgb(c0), lumaRgb(c1)), min(lumaRgb(c2), lumaRgb(c3)));
  float relDark = darkPool / max(avgLuma, 0.24);
  float darkBlobDepth = 0.46 + 0.54 * smoothstep(0.14, 0.64, relDark);
  col *= darkBlobDepth;

  // 轻柔半透明主色玻璃遮罩，保留暗部层次与通透氛围
  col = mix(col, domRgb, 0.10);

  // 感知色彩深度与饱满度（贴近正版 Apple Music 深邃通透色阶）
  col = pow(clamp(col, 0.0, 1.0), vec3(1.12));
  float lSat = lumaRgb(col);
  col = clamp(vec3(lSat) + (col - vec3(lSat)) * 1.44, 0.0, 1.0);

  // 实拍取色校准的 Apple Music 深邃亮度曲线：
  // 整体比旧版更沉稳深邃（L 上限 0.46），暗封面保持温润可读，纯白封面呈现柔和中灰托底白色歌词
  float lCur = max(lumaRgb(col), 1e-4);
  float lBase = pow(lCur, 0.88) * 0.46 + 0.055;
  float whiteLift = 0.04 * smoothstep(0.70, 0.92, avgLuma);
  float lTarget = clamp(lBase + whiteLift, 0.075, 0.46);

  col = clamp(col * (lTarget / lCur) * (1.0 + beat * 0.05), 0.0, 0.74);

  if (u_light > 0.5) {
    col = mix(col, vec3(0.92), 0.24);
  }

  fragColor = vec4(col, 1.0);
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
