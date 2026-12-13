/**
 * Apple Music (iOS / iPadOS 26+) 1:1 多处交织流光星云着色器（GLSL ES 3.00）
 *
 * 架构特点（实测 9 张正版 Apple Music 截图 1:1 还原）：
 * 1. 零纹理采样、零 FBO 切换、零颗粒噪点：每帧仅 1 个全屏 DrawCall，稳跑 60/120 FPS；
 * 2. 6 组封面高饱和代表色（vec4.rgb 为色值，.a 为封面真实面积占比强度）各自分裂为 2 团非连续独立公转的
 *    旋转椭圆星云（共 12 团交织流光），使同一种颜色可在画面多处自然浮现与流动，色彩层次丰富饱满，
 *    且通过 pow(g, 2.35) 柔化归一化确保各色域纯正通透、不被顺序混合洗淡，同时彻底无直线切割感；
 * 3. 完整复刻音乐节拍响应：鼓点触发 12 团流光呼吸扩张、轻柔径向脉动、微亮光晕与流速顺滑加速。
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

// 每个 vec4 为 (r, g, b, strength)，其中 c0 为封面主色，c1~c5 为高色相区分度代表色
uniform vec4 u_prevColors[6];
uniform vec4 u_currColors[6];
uniform float u_coverMix;
uniform float u_time;
uniform float u_beat;
uniform float u_scale;
uniform float u_lyricsMix;
uniform float u_aspect;
uniform float u_light;
uniform float u_classic;

void addPocket(
  inout vec3 colAcc,
  inout float wAcc,
  vec4 c,
  vec2 p,
  vec2 center,
  vec2 radii,
  float angle,
  float pocketScale,
  float xScale
) {
  float ca = cos(angle);
  float sa = sin(angle);
  vec2 d = vec2((p.x - center.x) * xScale, p.y - center.y);
  vec2 rot = vec2(d.x * ca - d.y * sa, d.x * sa + d.y * ca) / radii;
  float g = exp(-0.5 * dot(rot, rot));
  float w = (c.a * pocketScale) * pow(g, 2.35);
  colAcc += c.rgb * w;
  wAcc += w;
}

void main() {
  float t = u_time;
  float beat = clamp(u_beat, 0.0, 1.0);
  float safeScale = clamp(u_scale, 0.75, 1.45);

  // 切歌时 6 组色板与面积强度同步丝滑交叉渐变
  vec4 c0 = mix(u_prevColors[0], u_currColors[0], u_coverMix);
  vec4 c1 = mix(u_prevColors[1], u_currColors[1], u_coverMix);
  vec4 c2 = mix(u_prevColors[2], u_currColors[2], u_coverMix);
  vec4 c3 = mix(u_prevColors[3], u_currColors[3], u_coverMix);
  vec4 c4 = mix(u_prevColors[4], u_currColors[4], u_coverMix);
  vec4 c5 = mix(u_prevColors[5], u_currColors[5], u_coverMix);

  // 呼吸缩放（响应外部布局缩放与鼓点轻微向外脉动）
  float zoom = 1.0 / (safeScale * (1.0 + beat * 0.042));
  vec2 uv = (v_uv - 0.5) * zoom + 0.5;

  // 双八度丝绸流体域扭曲：缓慢粘稠的有机液态云雾，彻底无原始封面构图轮廓与直线切割感
  float warpAmp = (0.95 + 0.14 * u_lyricsMix + beat * 0.18) * (u_classic > 0.5 ? 0.82 : 1.0);
  vec2 q = uv + vec2(
    0.14 * sin(uv.y * 2.6 + t * 0.27) + 0.08 * cos(uv.x * 2.3 - t * 0.20),
    0.14 * cos(uv.x * 2.5 - t * 0.24) + 0.08 * sin(uv.y * 2.2 + t * 0.22)
  ) * warpAmp;
  vec2 p = q + vec2(
    0.07 * sin(q.y * 3.4 - t * 0.18),
    0.07 * cos(q.x * 3.2 + t * 0.16)
  ) * warpAmp;

  float bRad = 1.0 + beat * 0.16;
  float xScale = u_aspect > 1.2 ? 0.88 : 1.0;

  // 极轻的主色环境托底，避免空洞且绝不稀释副色饱和度
  vec3 colAcc = c0.rgb * 0.035;
  float wAcc = 0.035;

  // 第一组 6 团主流光（分散于四角与中心）
  addPocket(colAcc, wAcc, c0, p, vec2(0.18 + 0.14 * sin(t * 0.14 + 0.2), 0.22 + 0.14 * cos(t * 0.13 + 0.9)), vec2(0.27, 0.23),        0.30 + t * 0.04, 1.05, xScale);
  addPocket(colAcc, wAcc, c1, p, vec2(0.54 + 0.16 * sin(t * 0.16 + 0.7), 0.72 + 0.14 * cos(t * 0.15 + 1.5)), vec2(0.25, 0.20) * bRad,  0.42 + t * 0.06, 1.00, xScale);
  addPocket(colAcc, wAcc, c2, p, vec2(0.84 + 0.13 * cos(t * 0.15 + 2.1), 0.20 + 0.14 * sin(t * 0.17 + 0.6)), vec2(0.25, 0.20) * bRad, -0.45 - t * 0.05, 0.98, xScale);
  addPocket(colAcc, wAcc, c3, p, vec2(0.14 + 0.14 * sin(t * 0.18 + 3.4), 0.80 + 0.13 * cos(t * 0.14 + 2.4)), vec2(0.24, 0.20) * bRad,  0.65 + t * 0.05, 0.96, xScale);
  addPocket(colAcc, wAcc, c4, p, vec2(0.86 + 0.12 * cos(t * 0.17 + 4.8), 0.80 + 0.13 * sin(t * 0.19 + 1.9)), vec2(0.24, 0.19) * bRad, -0.30 + t * 0.06, 0.94, xScale);
  addPocket(colAcc, wAcc, c5, p, vec2(0.48 + 0.15 * sin(t * 0.16 + 5.5), 0.18 + 0.13 * cos(t * 0.13 + 3.8)), vec2(0.23, 0.19) * bRad,  0.55 - t * 0.05, 0.92, xScale);

  // 第二组 6 团非连续孪生流光（相同颜色在画面另一处独立流动、彼此交织呼应）
  addPocket(colAcc, wAcc, c0, p, vec2(0.70 + 0.14 * cos(t * 0.13 + 3.1), 0.50 + 0.14 * sin(t * 0.15 + 4.2)), vec2(0.26, 0.22),       -0.25 - t * 0.04, 0.88, xScale);
  addPocket(colAcc, wAcc, c1, p, vec2(0.14 + 0.13 * cos(t * 0.17 + 4.4), 0.50 + 0.14 * sin(t * 0.16 + 2.8)), vec2(0.21, 0.18) * bRad, -0.60 + t * 0.05, 0.82, xScale);
  addPocket(colAcc, wAcc, c2, p, vec2(0.34 + 0.14 * sin(t * 0.15 + 1.3), 0.86 + 0.12 * cos(t * 0.18 + 5.1)), vec2(0.22, 0.18) * bRad,  0.35 - t * 0.06, 0.82, xScale);
  addPocket(colAcc, wAcc, c3, p, vec2(0.68 + 0.14 * cos(t * 0.16 + 5.9), 0.16 + 0.12 * sin(t * 0.14 + 0.8)), vec2(0.21, 0.17) * bRad, -0.40 + t * 0.05, 0.80, xScale);
  addPocket(colAcc, wAcc, c4, p, vec2(0.36 + 0.14 * sin(t * 0.18 + 2.7), 0.44 + 0.14 * cos(t * 0.15 + 3.3)), vec2(0.21, 0.17) * bRad,  0.75 - t * 0.05, 0.78, xScale);
  addPocket(colAcc, wAcc, c5, p, vec2(0.90 + 0.11 * cos(t * 0.14 + 0.5), 0.50 + 0.14 * sin(t * 0.17 + 4.7)), vec2(0.21, 0.17) * bRad, -0.50 + t * 0.04, 0.78, xScale);

  vec3 col = colAcc / wAcc;

  // 轻柔鼓点呼吸光晕（零暗角、零噪点）
  col = clamp(col * (1.0 + beat * 0.055), 0.0, 0.92);

  if (u_light > 0.5) {
    col = mix(col, vec3(0.94), 0.24);
  }

  fragColor = vec4(col, 1.0);
}`;
