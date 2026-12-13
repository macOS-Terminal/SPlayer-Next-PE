/**
 * Apple Music 动态背景着色器集合（GLSL ES 3.00）
 *
 * 1. modern（Apple Music 新版）—— 与正版 AM 一致的「封面多层旋转 + 高斯模糊 + 网格扭曲」管线：
 *    依据对正版 AM 背景渲染链路的逆向还原（aadishv.dev 对 Apple Music Web 版 bundle 的反编译、
 *    以及 Sam Henri Gold 对 AM 背景分层的拆解），官方实现并非「取色 → 渐变」，而是：
 *    - 用 3 份「正方体」封面实例叠放：1.4 倍视口宽的底层、两份 0.7 倍宽的实例（其中一份绕底层
 *      圆心公转），每层以不同周期（120s / 70s / 90s）缓慢自旋；
 *    - 每层叠加逐层加深的黑色 scrim（50% + 0.75%/层），并做对比度与「过饱和」处理（关键：AM 的
 *      鲜艳度来自对封面本身 2.4~2.9 倍的饱和度外插，而非另取一套调色板）；
 *    - 合成结果做一次大半径可分离高斯模糊（歌词态 120px、纯封面态 200px，CSS 像素），
 *      因此背景天然继承封面的空间色块分布，只保留大尺度结构；
 *    - 最后用一张平滑网格（Catmull-Clark 细分）对模糊结果做缓慢往复的形变，形成 AM 招牌的
 *      「液态流动」，再叠加白 scrim、色相整平、亮度与有序抖动输出。
 *
 * 2. classic（Apple Music 经典版）：完整保留旧版 4 色单 Pass 域扭曲流体着色器，不做修改。
 */

/**
 * 实例化四边形顶点着色器（modern 图层合成通道）
 *
 * 6 个顶点 / 实例，顶点位置由 gl_VertexID 直接推导，不依赖顶点属性；
 * 每个实例的 2×3 仿射变换（已烘焙宽高比）由 u_models 传入。
 */
export const layerVertex = `#version 300 es
precision highp float;

uniform mat3 u_models[3];      // 每个实例的 clip 空间仿射变换
uniform float u_scrim;         // 底层黑色 scrim 强度
uniform float u_scrimStep;     // 逐层 scrim 增量
uniform float u_alpha[3];      // 逐层不透明度（底层 1，上层渐弱，避免出现方块边界）

out vec2 v_uv;
out float v_scrim;
out float v_alpha;

void main() {
  // 两个三角形：(-1,-1) (-1,1) (1,1) / (-1,-1) (1,1) (1,-1)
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
 * 图层片元着色器：封面 → 黑 scrim → 对比度 → 饱和度外插
 *
 * AM 的「过饱和」是在每层合成时就完成的（scrim 先压暗，再用饱和度外插把彩度拉回来），
 * 这样暗部依然保有高彩度，正是原版背景「深而艳」的来源。
 */
export const layerFragment = `#version 300 es
precision highp float;

in vec2 v_uv;
in float v_scrim;
in float v_alpha;
out vec4 fragColor;

uniform sampler2D u_artPrev;   // 上一首封面（切歌淡出）
uniform sampler2D u_artCurr;   // 当前封面（切歌淡入）
uniform float u_coverMix;      // 0 = 全部旧封面，1 = 全部新封面
uniform float u_contrast;      // 对比度（节拍轻微提升）
uniform float u_saturation;    // 饱和度倍率（AM 2.4 ~ 2.9）
uniform float u_hasCover;      // 是否已有封面（未就绪时用中性底色兜底）

const vec3 LUMA = vec3(0.2126, 0.7152, 0.0722);

void main() {
  vec3 col = mix(texture(u_artPrev, v_uv).rgb, texture(u_artCurr, v_uv).rgb, u_coverMix);
  col = mix(vec3(0.07, 0.07, 0.09), col, clamp(u_hasCover, 0.0, 1.0));

  // 逐层压暗：层号越大越暗，制造层与层之间的可分性
  col = mix(col, vec3(0.0), clamp(v_scrim, 0.0, 1.0));

  // 以 0.5 为轴的对比度
  col = (col - 0.5) * u_contrast + 0.5;

  // 亮度保持的饱和度外插（>1 即 AM 的过饱和）
  float l = dot(col, LUMA);
  col = clamp(l + (col - l) * u_saturation, -1.0, 4.0);

  fragColor = vec4(col, v_alpha);
}`;

/**
 * 无属性全屏三角形顶点着色器（模糊等后处理通道）
 *
 * 直接用 gl_VertexID 生成覆盖整个裁剪空间的大三角形，省掉顶点缓冲与属性绑定。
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
 * 可分离高斯模糊（水平 / 垂直共用，u_dir 切换）
 *
 * 与 AM 一致：在 1/4 分辨率缓冲上做，sigma 按 CSS 像素折算，边界外采样按零权重处理
 * （等于 edge-clamp 之外的干净衰减），保证画面边缘不会出现二次污染。
 */
export const blurFragment = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_src;
uniform vec2 u_texel;    // 1 / 源尺寸
uniform vec2 u_dir;      // (1,0) 或 (0,1)
uniform float u_sigma;   // 高斯 sigma（缓冲像素）
uniform int u_radius;    // 采样半径（= ceil(3 * sigma)）

void main() {
  // 纹理为 CLAMP_TO_EDGE：越界采样会自然取边缘像素，等价于「向外延展」，
  // 全程参与归一化。若把越界样本按零权重剔除，分母仍计入权重，
  // 大半径模糊会整体压暗画面（尤其竖屏窄缓冲），这是必须避免的能量损失。
  float sigma2 = max(u_sigma * u_sigma, 1e-6);
  vec4 sum = texture(u_src, v_uv);
  float total = 1.0;
  for (int i = 1; i <= u_radius; i++) {
    float fi = float(i);
    float w = exp(-0.5 * fi * fi / sigma2);
    vec2 delta = u_dir * u_texel * fi;
    sum += (texture(u_src, v_uv + delta) + texture(u_src, v_uv - delta)) * w;
    total += 2.0 * w;
  }
  fragColor = sum / total;
}`;

/**
 * 形变网格顶点着色器（AM 的「液态流动」）
 *
 * 三套属性：a_uv（未形变的屏幕 uv）、a_from / a_to（两组平滑形变场的位置）。
 * 位置在 base（等比铺满的 1:1 底图）与形变场之间按 u_pinch 插值，
 * u_warp 在两张形变场之间往复，得到 AM 那种缓慢呼吸般的推挤感。
 */
export const warpVertex = `#version 300 es
precision highp float;

layout(location = 0) in vec2 a_from;
layout(location = 1) in vec2 a_to;
layout(location = 2) in vec2 a_uv;

uniform float u_pinch;   // 0 = 无形变（纯封面态），1 = 完全形变（歌词态）
uniform float u_warp;    // 两张形变场之间的插值
uniform float u_pad;     // 网格放大留边，保证形变收缩时四角不露底

out vec2 v_uv;

void main() {
  vec2 base = (a_uv - 0.5) * (2.0 + 0.5 * (1.0 - u_pinch));
  vec2 warped = mix(a_from, a_to, u_warp);
  vec2 pos = mix(base, warped, u_pinch) * u_pad;
  v_uv = a_uv;
  gl_Position = vec4(pos, 0.0, 1.0);
}`;

/**
 * 形变网格片元着色器：模糊结果 → 白 scrim → 色相整平 → 亮度 → 抖动输出
 *
 * grade() 是 AM 对「纯红 / 纯蓝」两段色相做的整平窗：大幅收敛这两段的明度与彩度，
 * 避免大面积正红或正蓝糊开后刺眼，其余色相几乎不动。
 */
export const warpFragment = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_src;
uniform float u_white;     // 白 scrim（AM 0.1）
uniform float u_bright;    // 亮度
uniform float u_grade;     // 是否启用色相整平（0 / 1）
uniform float u_sat;       // 收尾饱和度（1 = 不改动）
uniform float u_zoom;      // 整幅缩放（呼吸 / 背景跳动）
uniform float u_dither;    // 抖动步长

/** 以 centre 为中心、半宽 halfWidth 的余弦窗（跨 0/360 连续） */
float hueWindow(float h, float centre, float halfWidth) {
  float d = abs(h - centre);
  d = mod(d, 360.0);
  d = min(d, 360.0 - d);
  return d < halfWidth ? 0.5 * (1.0 + cos(3.141592653589793 * d / halfWidth)) : 0.0;
}

/** AM 的色相整平：红 / 蓝两段收敛明度与彩度 */
vec3 grade(vec3 c) {
  float mx = max(c.r, max(c.g, c.b));
  float mn = min(c.r, min(c.g, c.b));
  float chroma = mx - mn;
  if (chroma < 1e-4 || mx < 1e-4) return c;

  float s = chroma / mx;
  float h;
  if (mx == c.r) h = mod((c.g - c.b) / chroma + 6.0, 6.0);
  else if (mx == c.g) h = (c.b - c.r) / chroma + 2.0;
  else h = (c.r - c.g) / chroma + 4.0;
  h *= 60.0;

  float wr = hueWindow(h, 0.0, 56.0);
  float wb = hueWindow(h, 241.0, 57.0);

  float value = mx * (1.0 - s * (0.336 * wr + 0.312 * wb));
  float sat = s * (1.0 - (1.0 - 0.828 * s) * (0.473 * wr + 0.397 * wb));

  vec3 t = (c - mn) / chroma;
  return value * (1.0 - sat * (1.0 - t));
}

/** 屏幕空间哈希抖动，消除大面积平滑渐变的 8-bit 色带 */
float dither(vec2 position, float stepSize) {
  uvec2 p = uvec2(position);
  uint h = p.x * 0x8da6b343u ^ p.y * 0xd8163841u;
  h ^= h >> 16;
  h *= 0x7feb352du;
  h ^= h >> 15;
  h *= 0x846ca68bu;
  h ^= h >> 16;
  float a = float(h & 0xffffu) / 65535.0;
  float b = float(h >> 16) / 65535.0;
  return (a + b - 1.0) * stepSize;
}

void main() {
  vec2 uv = (v_uv - 0.5) / max(u_zoom, 0.2) + 0.5;
  vec3 col = texture(u_src, uv).rgb;

  // 白 scrim：AM 用 10% 白把整体推向「奶感」，浅色模式下略加强以托住文字对比度
  col = mix(col, vec3(1.0), clamp(u_white, 0.0, 1.0));

  // 收尾饱和度（亮度保持），用于在模糊之后再做一次整体彩度校正
  float l = dot(col, vec3(0.2126, 0.7152, 0.0722));
  col = clamp(l + (col - l) * u_sat, 0.0, 4.0);

  if (u_grade > 0.5) col = grade(col);

  col *= u_bright;
  col += dither(gl_FragCoord.xy, u_dither);
  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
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
