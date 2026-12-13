/**
 * Apple Music 动态背景着色器集合（GLSL ES 3.00）
 *
 * 1. meshVertex / meshFragment（Apple Music 新版 modern）：
 *    锁色相 HSL 提纯 + 超大羽化宏观色团引擎（V17.1）：
 *    - 切歌时提取 4 组宏观面积占比代表色并在 HSL 空间严格锁定原图色相（H 不漂移），
 *      亮色系去灰提纯如玻璃通透，暗色系保留同色系微弱环境光防止死黑；
 *    - 仅渲染占比 >= 8% 的宏观色区（最多 4 个大尺度超柔羽化云团，`exp(-d2 * 1.20)`），
 *      彻底消除生硬相框暗角与人像小杂斑，并仅在暗部叠加极细微有机噪点防止死黑与 8-bit 色带；
 *    - 零纹理采样、零 FBO、单帧 1 次 DrawCall（240px 内部分辨率）稳跑 60/120 FPS。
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

// vec4(r, g, b, areaWeight)，按封面像素面积占比降序排列（4 组锁色相 HSL 宏观主色簇）
uniform vec4 u_prevBlobs[4];
uniform vec4 u_currBlobs[4];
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

void blendLobe(
  vec2 q,
  vec4 blob,
  vec2 anchor,
  vec2 freq,
  vec2 phase,
  vec2 ellip,
  float baseAng,
  float sizeMult,
  float opacityMult,
  float falloff,
  float t,
  float beat,
  inout vec3 col
) {
  float areaW = blob.a;
  // 仅渲染占比 >= 8% 的宏观色区，彻底过滤人像发丝/肤色阴影/文字等小杂斑
  if (areaW < 0.08) return;

  // 超宽半径 + 无界大羽化（消除四角方形边界感，让光晕如玻璃折射般发散）
  float rad = (0.28 + 0.60 * sqrt(areaW)) * sizeMult * (1.0 + beat * 0.05);

  // 多轴独立非共线曲线轨道（不围绕单一固定直线流动）
  vec2 center = anchor + vec2(
    0.20 * sin(t * freq.x + phase.x) + 0.09 * cos(t * freq.y * 0.7 + phase.y),
    0.18 * cos(t * freq.y + phase.y) + 0.07 * sin(t * freq.x * 0.8 + phase.x)
  );

  vec2 d = q - center;
  float ang = baseAng + t * 0.06;
  float ca = cos(ang);
  float sa = sin(ang);
  vec2 r = vec2(d.x * ca - d.y * sa, d.x * sa + d.y * ca) / (rad * ellip);
  float d2 = dot(r, r);

  float maxAlpha = min(0.84, (0.58 + 0.56 * pow(areaW, 0.36)) * opacityMult);
  float alpha = maxAlpha * exp(-d2 * falloff);
  col = mix(col, blob.rgb, alpha);
}

void main() {
  float t = u_time;
  float beat = clamp(u_beat, 0.0, 1.0);
  float safeScale = clamp(u_scale, 0.75, 1.45);
  float aspect = clamp(u_aspect, 0.45, 2.6);

  vec4 b0 = mix(u_prevBlobs[0], u_currBlobs[0], u_coverMix);
  vec4 b1 = mix(u_prevBlobs[1], u_currBlobs[1], u_coverMix);
  vec4 b2 = mix(u_prevBlobs[2], u_currBlobs[2], u_coverMix);
  vec4 b3 = mix(u_prevBlobs[3], u_currBlobs[3], u_coverMix);

  // 各向同性居中坐标，避免宽屏把圆润椭圆色块拉成细条
  float zoom = 1.0 / (safeScale * (1.0 + beat * 0.04));
  vec2 p = (v_uv - 0.5) * zoom;
  p.x *= max(1.0, aspect / 1.15);

  // 有机低频呼吸域扰动，让无界光晕柔和流动并消除任何几何边界感
  float driftAmp = 1.0 + 0.08 * u_lyricsMix + beat * 0.22;
  vec2 q = p + vec2(
    0.062 * sin(p.y * 2.1 + t * 0.24) + 0.035 * cos(p.x * 1.7 - t * 0.18),
    0.062 * cos(p.x * 1.9 - t * 0.21) + 0.035 * sin(p.y * 1.8 + t * 0.22)
  ) * driftAmp;

  // 分层顺序：先铺次主导大氛围色 b1，再让鲜明副色 b2/b3 轻柔浮于上层（保证《We Don't Talk Anymore》深绿、《Lover》浅紫蓝不被覆盖）
  vec3 col = b0.rgb;

  blendLobe(q, b1, vec2( 0.44, -0.22), vec2(0.14, 0.12), vec2(0.6, 2.2), vec2(1.22, 0.96),  0.4, 1.16, 0.94, 0.98, t, beat, col);
  blendLobe(q, b1, vec2(-0.44,  0.28), vec2(0.12, 0.15), vec2(3.8, 5.4), vec2(0.98, 1.18), -0.5, 1.08, 0.88, 0.98, t, beat, col);
  blendLobe(q, b2, vec2(-0.34, -0.18), vec2(0.14, 0.13), vec2(2.1, 5.2), vec2(1.24, 0.96),  0.2, 1.22, 0.96, 0.92, t, beat, col);
  blendLobe(q, b3, vec2( 0.18,  0.30), vec2(0.13, 0.15), vec2(0.9, 3.4), vec2(1.26, 0.96),  0.6, 1.14, 0.84, 0.92, t, beat, col);

  // 轻度去灰提纯，保留仙气通透感并为白色歌词留出清晰对比度上限（0.92）
  float lum = lumaRgb(col);
  col = clamp((col + (col - vec3(lum)) * 0.08) * (1.0 + beat * 0.05), 0.0, 0.92);

  // 暗色区域极细微有机噪点（±2.75 / 255，仅在暗部生效，防止大面积暗色显得死黑与色带）
  float darkMask = clamp((0.36 - lum) / 0.28, 0.0, 1.0);
  float grain = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - 0.5;
  col = clamp(col + grain * (5.5 / 255.0) * darkMask, 0.0, 0.92);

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
