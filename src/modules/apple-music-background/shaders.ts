/**
 * Apple Music (iOS / iPadOS 26+) 1:1 真色保真 8 色多色相液态网格着色器（GLSL ES 3.00）
 *
 * 架构特点：
 * 1. 零纹理采样、零 FBO 切换、零颗粒噪点：每帧仅 1 个全屏 DrawCall，稳跑 60/120 FPS；
 * 2. 以 CPU 提取的 8 个封面真实代表色（覆盖封面全部主要色相与明暗层次，不凭空捏造灰黑、不洗白深色封面）
 *    驱动 8 团空间均匀分布的紧致锐化高斯液态云团（r = 0.25~0.26，pow 1.85），
 *    让封面中的每种颜色都在画面中清晰呈现并实现丝绒般无痕渐变过渡，绝不糅合成单一浑浊色；
 * 3. 完整复刻音乐节拍响应：鼓点触发云团呼吸扩张、轻柔径向脉动、微亮光晕与流速顺滑加速。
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

uniform vec3 u_prevColors[8];
uniform vec3 u_currColors[8];
uniform float u_coverMix;
uniform float u_time;
uniform float u_beat;
uniform float u_scale;
uniform float u_lyricsMix;
uniform float u_aspect;
uniform float u_light;
uniform float u_classic;

void main() {
  float t = u_time;
  float beat = clamp(u_beat, 0.0, 1.0);
  float safeScale = clamp(u_scale, 0.75, 1.45);

  // 切歌时 8 色液态色板同步丝滑交叉渐变
  vec3 c0 = mix(u_prevColors[0], u_currColors[0], u_coverMix);
  vec3 c1 = mix(u_prevColors[1], u_currColors[1], u_coverMix);
  vec3 c2 = mix(u_prevColors[2], u_currColors[2], u_coverMix);
  vec3 c3 = mix(u_prevColors[3], u_currColors[3], u_coverMix);
  vec3 c4 = mix(u_prevColors[4], u_currColors[4], u_coverMix);
  vec3 c5 = mix(u_prevColors[5], u_currColors[5], u_coverMix);
  vec3 c6 = mix(u_prevColors[6], u_currColors[6], u_coverMix);
  vec3 c7 = mix(u_prevColors[7], u_currColors[7], u_coverMix);

  // 呼吸缩放（响应外部布局缩放与鼓点轻微向外脉动）
  float zoom = 1.0 / (safeScale * (1.0 + beat * 0.042));
  vec2 uv = (v_uv - 0.5) * zoom + 0.5;

  // 双八度丝绸流体域扭曲：缓慢粘稠的有机液态云雾，彻底无原始封面构图轮廓
  float warpAmp = (0.82 + 0.14 * u_lyricsMix + beat * 0.16) * (u_classic > 0.5 ? 0.82 : 1.0);
  vec2 q = uv + vec2(
    0.14 * sin(uv.y * 2.4 + t * 0.28) + 0.08 * cos(uv.x * 2.1 - t * 0.20),
    0.14 * cos(uv.x * 2.3 - t * 0.25) + 0.08 * sin(uv.y * 2.0 + t * 0.22)
  ) * warpAmp;
  vec2 p = q + vec2(
    0.065 * sin(q.y * 3.2 - t * 0.18),
    0.065 * cos(q.x * 3.0 + t * 0.16)
  ) * warpAmp;

  // 8 团 4×2 空间均匀分布的非重复利萨如公转云团，确保封面中每个代表色都有独立展示区
  float bRad = 1.0 + beat * 0.18;
  float xScale = u_aspect > 1.2 ? 0.88 : 1.0;

  vec2 p0 = vec2(0.10 + 0.12 * sin(t * 0.15 + 0.3), 0.16 + 0.12 * cos(t * 0.14 + 1.1));
  vec2 p1 = vec2(0.38 + 0.13 * cos(t * 0.16 + 1.9), 0.14 + 0.12 * sin(t * 0.17 + 0.5));
  vec2 p2 = vec2(0.66 + 0.13 * sin(t * 0.17 + 3.4), 0.18 + 0.12 * cos(t * 0.15 + 2.2));
  vec2 p3 = vec2(0.90 + 0.11 * cos(t * 0.14 + 4.7), 0.24 + 0.13 * sin(t * 0.18 + 1.4));
  vec2 p4 = vec2(0.12 + 0.12 * cos(t * 0.18 + 5.2), 0.82 + 0.12 * sin(t * 0.15 + 3.8));
  vec2 p5 = vec2(0.38 + 0.13 * sin(t * 0.15 + 2.6), 0.84 + 0.12 * cos(t * 0.16 + 4.9));
  vec2 p6 = vec2(0.64 + 0.13 * cos(t * 0.19 + 0.9), 0.78 + 0.13 * sin(t * 0.14 + 2.7));
  vec2 p7 = vec2(0.90 + 0.11 * sin(t * 0.16 + 4.1), 0.80 + 0.12 * cos(t * 0.17 + 5.6));

  vec2 d0 = vec2((p.x - p0.x) * xScale, p.y - p0.y);
  vec2 d1 = vec2((p.x - p1.x) * xScale, p.y - p1.y);
  vec2 d2 = vec2((p.x - p2.x) * xScale, p.y - p2.y);
  vec2 d3 = vec2((p.x - p3.x) * xScale, p.y - p3.y);
  vec2 d4 = vec2((p.x - p4.x) * xScale, p.y - p4.y);
  vec2 d5 = vec2((p.x - p5.x) * xScale, p.y - p5.y);
  vec2 d6 = vec2((p.x - p6.x) * xScale, p.y - p6.y);
  vec2 d7 = vec2((p.x - p7.x) * xScale, p.y - p7.y);

  // 紧致锐化高斯（r = 0.25~0.26, pow 1.85）：每个分区呈现纯正封面原色，相邻色块丝滑无痕渐变
  float r0 = 0.25;
  float r1 = 0.26 * bRad;
  float r2 = 0.25 * bRad;
  float r3 = 0.25;
  float r4 = 0.26;
  float r5 = 0.25 * bRad;
  float r6 = 0.26 * bRad;
  float r7 = 0.25;

  float w0 = pow(exp(-dot(d0, d0) / (2.0 * r0 * r0)), 1.85);
  float w1 = pow(exp(-dot(d1, d1) / (2.0 * r1 * r1)), 1.85);
  float w2 = pow(exp(-dot(d2, d2) / (2.0 * r2 * r2)), 1.85);
  float w3 = pow(exp(-dot(d3, d3) / (2.0 * r3 * r3)), 1.85);
  float w4 = pow(exp(-dot(d4, d4) / (2.0 * r4 * r4)), 1.85);
  float w5 = pow(exp(-dot(d5, d5) / (2.0 * r5 * r5)), 1.85);
  float w6 = pow(exp(-dot(d6, d6) / (2.0 * r6 * r6)), 1.85);
  float w7 = pow(exp(-dot(d7, d7) / (2.0 * r7 * r7)), 1.85);

  float wSum = w0 + w1 + w2 + w3 + w4 + w5 + w6 + w7 + 1e-5;
  vec3 col = (
    c0 * w0 + c1 * w1 + c2 * w2 + c3 * w3 +
    c4 * w4 + c5 * w5 + c6 * w6 + c7 * w7
  ) / wSum;

  // 轻柔鼓点呼吸光晕（不叠加暗角，绝不在浅色/纯白封面边缘凭空压出灰黑）
  col = clamp(col * (1.0 + beat * 0.055), 0.0, 0.92);

  if (u_light > 0.5) {
    col = mix(col, vec3(0.94), 0.24);
  }

  fragColor = vec4(col, 1.0);
}`;
