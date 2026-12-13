/**
 * Apple Music 动态背景着色器集合（GLSL ES 3.00）
 *
 * 1. meshVertex / meshFragment（Apple Music 新版 modern）：
 *    1:1 复刻正版 Apple Music 极简圆润多云团预模糊封面引擎（V12.1 正版实拍并排校准版）：
 *    - 切歌时 CPU 一次性生成 64×64 超柔各向同性高斯预模糊封面纹理（sigma=6.2，16KB 常驻 GPU L1 缓存），
 *      将封面内的文字、横杠、木纹等细长结构彻底融化为纯粹的圆润/椭圆色团（杜绝“成条/斜纹”与杂乱感）；
 *    - 零 FBO、单帧 1 次 DrawCall（240px 内部分辨率）稳跑 60/120 FPS，零颗粒噪点；
 *    - 取消高频波浪剪切，仅保留极低频呼吸流动 + 3 层大尺度错位慢转叠加，使《Shape of You》黑坨坨呈圆润椭圆多区分布、
 *      《We Don't Talk Anymore》大片深绿云团自然呈现、所有封面纯净通透且色彩随时间缓慢演变。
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
  float avgLuma = meta.a;

  // 保持各向同性圆润比例，避免宽屏把圆形云团拉扁成细条
  float zoom = 1.0 / (safeScale * (1.0 + beat * 0.04));
  vec2 p = (v_uv - 0.5) * zoom;
  p.x *= max(0.85, u_aspect / 1.35);

  // 极低频轻柔呼吸漂移（彻底去除高频波浪剪切，杜绝斜条纹与杂乱感，同时随节拍微幅律动）
  float driftAmp = 1.0 + 0.08 * u_lyricsMix + beat * 0.18;
  vec2 wp = p + vec2(
    0.055 * sin(p.y * 1.4 + t * 0.22) + 0.03 * cos(p.x * 1.2 - t * 0.17),
    0.055 * cos(p.x * 1.3 - t * 0.19) + 0.03 * sin(p.y * 1.5 + t * 0.21)
  ) * driftAmp;

  // 3 层大尺度错位慢转预模糊封面（对角象限错开，形成 2~3 个干净圆润/椭圆大云团并随时间缓慢演变）
  vec2 uv0 = rotUv(wp,  0.18 + t * 0.09, 1.32 * (1.0 + beat * 0.04), vec2(-0.20 + 0.14 * sin(t * 0.12),       0.10 + 0.12 * cos(t * 0.10)));
  vec2 uv1 = rotUv(wp, -1.65 - t * 0.08, 1.26 * (1.0 + beat * 0.05), vec2( 0.34 + 0.15 * cos(t * 0.14 + 1.1), -0.22 + 0.13 * sin(t * 0.13 + 0.8)));
  vec2 uv2 = rotUv(wp,  2.35 + t * 0.11, 1.48,                        vec2( 0.12 + 0.18 * sin(t * 0.11 + 2.4),  0.28 + 0.15 * cos(t * 0.15 + 1.7)));

  vec3 c0 = sampleCover(uv0);
  vec3 c1 = sampleCover(uv1);
  vec3 c2 = sampleCover(uv2);

  // 大尺度平滑区域主导权重：保留每个圆润色团自身的纯净色相（防止多色平均发灰，也不产生杂乱边界）
  float m1 = smoothstep(0.12, 0.88, 0.5 + 0.5 * sin(p.x * 1.45 - p.y * 1.10 + t * 0.20));
  float m2 = smoothstep(0.15, 0.85, 0.5 + 0.5 * cos(p.x * 1.20 + p.y * 1.45 - t * 0.17));

  float w0 = 0.20 + 0.62 * m1;
  float w1 = 0.20 + 0.62 * (1.0 - m1);
  float w2 = 0.08 + 0.22 * m2;
  vec3 col = (c0 * w0 + c1 * w1 + c2 * w2) / (w0 + w1 + w2);

  // 圆润椭圆暗部团块保留（相对封面均亮度）：
  // 亮封面（如《Shape of You》）在屏幕多处自然浮现 2 处圆润深暗团块；暗封面保持温润不死黑
  float darkPool = min(lumaRgb(c0), lumaRgb(c1));
  float relDark = darkPool / max(avgLuma, 0.24);
  float darkDepth = 0.60 + 0.40 * smoothstep(0.28, 0.82, relDark);
  col *= darkDepth;

  // 正版 Apple Music 自然饱和度（Vibrance）色彩科学：
  // 低彩度粉彩封面（如《Cruel Summer》）自动提纯不发灰，高彩度暗暖封面（如《那天下雨了》）克制不过曝成亮橙
  col = pow(clamp(col, 0.0, 1.0), vec3(1.03));
  float lSat = lumaRgb(col);
  float chroma = max(col.r, max(col.g, col.b)) - min(col.r, min(col.g, col.b));
  float vibrance = 1.20 + 0.50 * (1.0 - smoothstep(0.12, 0.52, chroma));
  col = clamp(vec3(lSat) + (col - vec3(lSat)) * vibrance, 0.0, 1.0);

  // 凸映射动态范围亮度曲线（gamma=1.22，低底噪 + 自然高光余量）：
  // 暗调封面沉稳深邃（不抬亮），中间调封面保持准确，亮色/粉彩封面通透明亮（不压暗），同时保证白色歌词清晰可读
  float lCur = max(lumaRgb(col), 1e-4);
  float lBase = pow(lCur, 1.22) * 0.72 + 0.042;
  float darkLift = 0.048 * (1.0 - smoothstep(0.15, 0.34, avgLuma));
  float lTarget = clamp(lBase + darkLift, 0.12, 0.62);

  col = clamp(col * (lTarget / lCur) * (1.0 + beat * 0.05), 0.0, 0.92);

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
