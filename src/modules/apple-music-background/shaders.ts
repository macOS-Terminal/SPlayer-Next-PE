/**
 * Apple Music 动态背景着色器集合（GLSL ES 3.00）
 *
 * 1. meshVertex / meshFragment（Apple Music 新版 modern）：
 *    精简宏观面积占比纯色云团引擎（V16.1）：
 *    - 不直接模糊封面，而是在切歌时提取 4 组宏观面积占比代表色（`vec4(r, g, b, areaWeight)`），
 *      仅保留占比 >= 8% 的宏观色区，彻底过滤人像皮肤/发丝/文字等小面积杂色（杜绝《Cruel Summer》出现棕斑）；
 *    - 仅渲染 4 个大尺度超柔圆润/椭圆云团（`exp(-d2 * 1.45)`），以纯净主色打底并分层 Alpha 叠加，
 *      确保非主色核心纯粹鲜明（如《Shape of You》两处深黑圆椭团），画面大气克制不杂乱；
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

// vec4(r, g, b, areaWeight)，按封面像素面积占比降序排列（4 组宏观主色簇）
uniform vec4 u_prevBlobs[4];
uniform vec4 u_currBlobs[4];
uniform float u_coverMix;
uniform float u_time;
uniform float u_beat;
uniform float u_scale;
uniform float u_lyricsMix;
uniform float u_aspect;
uniform float u_light;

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
  float t,
  float beat,
  inout vec3 col
) {
  float areaW = blob.a;
  // 仅渲染占比 >= 8% 的宏观色区，彻底避免小面积人像/阴影/文字在背景中形成杂色斑点
  if (areaW < 0.08) return;

  // 色块半径严格按封面面积占比 sqrt(areaWeight) 缩放，叠加微幅节拍呼吸
  float rad = (0.18 + 0.56 * sqrt(areaW)) * sizeMult * (1.0 + beat * 0.05);

  // 多轴独立非共线曲线轨道（不围绕单一固定直线流动，配对色块始终彼此清晰分离）
  vec2 center = anchor + vec2(
    0.18 * sin(t * freq.x + phase.x) + 0.08 * cos(t * freq.y * 0.7 + phase.y),
    0.16 * cos(t * freq.y + phase.y) + 0.06 * sin(t * freq.x * 0.8 + phase.x)
  );

  vec2 d = q - center;
  float ang = baseAng + t * 0.06;
  float ca = cos(ang);
  float sa = sin(ang);
  vec2 r = vec2(d.x * ca - d.y * sa, d.x * sa + d.y * ca) / (rad * ellip);
  float d2 = dot(r, r);

  // 大尺度超柔高斯分层 Alpha 叠加：中心纯粹显色不被主色冲淡，边缘柔和大气无斑点感
  float maxAlpha = min(0.84, (0.54 + 0.58 * pow(areaW, 0.36)) * opacityMult);
  float alpha = maxAlpha * exp(-d2 * 1.45);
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

  // 极低频轻柔有机呼吸扰动（保持云团圆润舒展，随歌词态与鼓点微幅增强）
  float driftAmp = 1.0 + 0.08 * u_lyricsMix + beat * 0.22;
  vec2 q = p + vec2(
    0.042 * sin(p.y * 2.1 + t * 0.24) + 0.022 * cos(p.x * 1.8 - t * 0.18),
    0.042 * cos(p.x * 2.0 - t * 0.21) + 0.022 * sin(p.y * 1.9 + t * 0.22)
  ) * driftAmp;

  // 纯净主色打底，仅叠加至多 4 个大尺度超柔宏观云团，复刻正版 Apple Music 极简大气的渐变质感
  vec3 col = b0.rgb;

  blendLobe(q, b3, vec2( 0.10,  0.32), vec2(0.13, 0.15), vec2(0.9, 3.4), vec2(1.22, 0.92),  0.6, 1.05, 0.88, t, beat, col);
  blendLobe(q, b2, vec2(-0.44, -0.20), vec2(0.14, 0.13), vec2(2.1, 5.2), vec2(1.18, 0.92),  0.2, 1.12, 0.94, t, beat, col);
  blendLobe(q, b1, vec2( 0.42, -0.24), vec2(0.14, 0.12), vec2(0.6, 2.2), vec2(1.15, 0.92),  0.4, 1.08, 1.00, t, beat, col);
  blendLobe(q, b1, vec2(-0.42,  0.28), vec2(0.12, 0.15), vec2(3.8, 5.4), vec2(0.94, 1.14), -0.5, 1.00, 0.94, t, beat, col);

  col = clamp(col * (1.0 + beat * 0.05), 0.0, 0.94);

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
