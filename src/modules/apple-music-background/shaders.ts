/**
 * Apple Music 动态背景着色器集合（GLSL ES 3.00）
 *
 * 1. meshVertex / meshFragment（Apple Music 新版 modern）：
 *    按封面颜色面积占比提取的纯色圆润云团引擎（V14.1）：
 *    - 不直接模糊封面图像，而是在切歌时从封面提取 6 组按真实像素面积占比加权的代表色（`vec4(r, g, b, areaWeight)`），
 *      杜绝互补色模糊发灰与封面几何形状（如《Shape of You》÷ 号）直接印在背景上的违和感；
 *    - 每组提取色按 `sqrt(areaWeight)` 比例化作 1~2 个独立的圆润/椭圆柔雾色块，在多条非共线曲线轨道上缓慢流动，
 *      同色可在画面多处自然浮现并随时间柔和演变；
 *    - 零纹理采样、零 FBO、单帧 1 次 DrawCall（240px 内部分辨率）稳跑 60/120 FPS，零颗粒噪点。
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

// vec4(r, g, b, areaWeight)，按封面像素面积占比降序排列
uniform vec4 u_prevBlobs[6];
uniform vec4 u_currBlobs[6];
uniform float u_coverMix;
uniform float u_time;
uniform float u_beat;
uniform float u_scale;
uniform float u_lyricsMix;
uniform float u_aspect;
uniform float u_light;

void addLobe(
  vec2 q,
  vec4 blob,
  bool isSecondary,
  vec2 anchor,
  vec2 freq,
  vec2 phase,
  vec2 ellip,
  float baseAng,
  float sizeMult,
  float t,
  float beat,
  inout vec3 cSum,
  inout float wSum
) {
  float areaW = blob.a;
  if (areaW < 0.015) return;

  // 色块半径严格按封面面积占比 sqrt(areaWeight) 缩放，叠加微幅节拍呼吸
  float rad = (0.19 + 0.56 * sqrt(areaW)) * sizeMult * (1.0 + beat * 0.05);

  // 多轴独立非共线曲线轨道（不围绕单一固定直线流动）
  vec2 center = anchor + vec2(
    0.24 * sin(t * freq.x + phase.x) + 0.10 * cos(t * freq.y * 0.7 + phase.y),
    0.20 * cos(t * freq.y + phase.y) + 0.08 * sin(t * freq.x * 0.8 + phase.x)
  );

  vec2 d = q - center;
  float ang = baseAng + t * 0.06;
  float ca = cos(ang);
  float sa = sin(ang);
  vec2 r = vec2(d.x * ca - d.y * sa, d.x * sa + d.y * ca) / (rad * ellip);
  float d2 = dot(r, r);

  // 次主导色与点缀色保持清晰核心纯度（如《Shape of You》黑色圆椭团、《We Don't Talk Anymore》翠绿云团）
  float peak = isSecondary
    ? (0.68 + 1.55 * pow(areaW, 0.48))
    : (0.45 + 1.10 * pow(areaW, 0.55));
  float strength = peak * exp(-d2 * 1.85);

  cSum += blob.rgb * strength;
  wSum += strength;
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
  vec4 b4 = mix(u_prevBlobs[4], u_currBlobs[4], u_coverMix);
  vec4 b5 = mix(u_prevBlobs[5], u_currBlobs[5], u_coverMix);

  // 各向同性居中坐标，避免宽屏把圆润椭圆色块拉成细条
  float zoom = 1.0 / (safeScale * (1.0 + beat * 0.04));
  vec2 p = (v_uv - 0.5) * zoom;
  p.x *= max(1.0, aspect / 1.15);

  // 极低频轻柔有机呼吸扰动（保持色块圆润不拉丝，随歌词态与鼓点微幅增强）
  float driftAmp = 1.0 + 0.08 * u_lyricsMix + beat * 0.22;
  vec2 q = p + vec2(
    0.045 * sin(p.y * 2.2 + t * 0.25) + 0.025 * cos(p.x * 1.9 - t * 0.19),
    0.045 * cos(p.x * 2.1 - t * 0.22) + 0.025 * sin(p.y * 2.0 + t * 0.23)
  ) * driftAmp;

  // 主导色打底，再叠加 10 个按面积占比生成的圆润/椭圆独立流动云团
  float wSum = 0.34;
  vec3 cSum = b0.rgb * 0.34;

  addLobe(q, b0, false, vec2(-0.35, -0.15), vec2(0.13, 0.11), vec2(0.4, 1.2), vec2(1.25, 0.95),  0.3, 1.10, t, beat, cSum, wSum);
  addLobe(q, b0, false, vec2( 0.38,  0.20), vec2(0.11, 0.14), vec2(2.8, 4.1), vec2(1.15, 0.90), -0.4, 1.02, t, beat, cSum, wSum);

  addLobe(q, b1, true,  vec2( 0.18, -0.20), vec2(0.15, 0.12), vec2(1.1, 2.5), vec2(1.18, 0.85),  0.5, 1.02, t, beat, cSum, wSum);
  addLobe(q, b1, true,  vec2(-0.32,  0.24), vec2(0.12, 0.16), vec2(3.9, 0.7), vec2(0.92, 1.15), -0.6, 0.94, t, beat, cSum, wSum);

  addLobe(q, b2, true,  vec2(-0.42, -0.16), vec2(0.14, 0.13), vec2(2.1, 5.2), vec2(1.12, 0.88),  0.2, 1.02, t, beat, cSum, wSum);
  addLobe(q, b2, true,  vec2( 0.40,  0.12), vec2(0.16, 0.11), vec2(4.8, 1.9), vec2(0.90, 1.10), -0.3, 0.92, t, beat, cSum, wSum);

  addLobe(q, b3, true,  vec2( 0.06,  0.28), vec2(0.13, 0.15), vec2(0.9, 3.4), vec2(1.20, 0.88),  0.7, 1.00, t, beat, cSum, wSum);
  addLobe(q, b3, true,  vec2(-0.12, -0.30), vec2(0.17, 0.12), vec2(5.1, 2.2), vec2(0.95, 1.12), -0.5, 0.90, t, beat, cSum, wSum);

  addLobe(q, b4, true,  vec2( 0.34, -0.26), vec2(0.14, 0.16), vec2(3.2, 4.8), vec2(1.10, 0.92),  0.4, 0.98, t, beat, cSum, wSum);
  addLobe(q, b5, true,  vec2(-0.28,  0.06), vec2(0.15, 0.13), vec2(1.7, 5.9), vec2(1.08, 0.94), -0.2, 0.95, t, beat, cSum, wSum);

  vec3 col = clamp((cSum / max(wSum, 1e-4)) * (1.0 + beat * 0.05), 0.0, 0.96);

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
