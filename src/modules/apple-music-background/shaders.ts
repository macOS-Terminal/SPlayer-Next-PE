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

/** 逆向版与网页版共用的 σ=42.5 77 对双线性高斯核常量及零边框采样工具 */
const AM_REVERSE_BLUR_KERNEL = `
const float BLUR_CENTER_WEIGHT = 0.009389731878;

const float BLUR_OFFSETS[77] = float[77](
  1.499792388, 3.499515571, 5.499238755, 7.498961939,
  9.498685124, 11.49840831, 13.498131497, 15.497854684,
  17.497577874, 19.497301064, 21.497024257, 23.496747451,
  25.496470647, 27.496193845, 29.495917046, 31.495640249,
  33.495363455, 35.495086663, 37.494809875, 39.49453309,
  41.494256308, 43.49397953, 45.493702755, 47.493425984,
  49.493149218, 51.492872455, 53.492595697, 55.492318943,
  57.492042195, 59.49176545, 61.491488712, 63.491211978,
  65.490935249, 67.490658527, 69.490381809, 71.490105098,
  73.489828393, 75.489551694, 77.489275002, 79.488998316,
  81.488721637, 83.488444964, 85.488168299, 87.487891641,
  89.487614991, 91.487338348, 93.487061713, 95.486785085,
  97.486508466, 99.486231855, 101.485955253, 103.485678659,
  105.485402074, 107.485125498, 109.484848931, 111.484572373,
  113.484295824, 115.484019286, 117.483742757, 119.483466238,
  121.483189729, 123.482913231, 125.482636742, 127.482360265,
  129.482083798, 131.481807343, 133.481530898, 135.481254465,
  137.480978043, 139.480701633, 141.480425235, 143.480148848,
  145.479872474, 147.479596112, 149.479319763, 151.479043426,
  153.0
);

const float BLUR_WEIGHTS[77] = float[77](
  0.0187664737, 0.01871460399, 0.01862159953, 0.01848807512,
  0.01831490985, 0.01810323743, 0.01785443382, 0.01757010239,
  0.01725205665, 0.01690230103, 0.01652300989, 0.01611650499,
  0.01568523193, 0.01523173574, 0.01475863601, 0.01426860189,
  0.01376432738, 0.01324850701, 0.01272381248, 0.01219287029,
  0.0116582408, 0.01112239879, 0.01058771585, 0.01005644461,
  0.00953070502, 0.00901247274, 0.00850356966, 0.0080056566,
  0.00752022811, 0.0070486094, 0.00659195523, 0.00615125069,
  0.0057273138, 0.00532079962, 0.00493220595, 0.0045618802,
  0.0042100274, 0.00387671917, 0.00356190339, 0.00326541439,
  0.00298698364, 0.0027262505, 0.00248277319, 0.00225603955,
  0.00204547767, 0.00185046618, 0.00167034405, 0.00150441998,
  0.0013519811, 0.00121230117, 0.00108464796, 0.00096829001,
  0.00086250273, 0.00076657363, 0.00067980702, 0.00060152792,
  0.00053108534, 0.00046785492, 0.00041124106, 0.00036067838,
  0.0003156328, 0.00027560209, 0.00024011609, 0.0002087365,
  0.00018105641, 0.00015669956, 0.00013531939, 0.00011659788,
  0.0001002443, 0.00008599378, 0.00007360593, 0.00006286326,
  0.00005356972, 0.00004554915, 0.00003864377, 0.00003271276,
  0.00001440207
);

vec4 sampleZeroBorder(sampler2D tex, vec2 uv) {
  vec2 inside = step(vec2(0.0), uv) * step(uv, vec2(1.0));
  return texture(tex, clamp(uv, 0.0, 1.0)) * (inside.x * inside.y);
}
`;

/** 逆向版与网页版共用的 Rec.709 饱和度矩阵与二维逆时针旋转函数 */
const AM_REVERSE_COMMON_MATH = `
vec2 rotateCcw(vec2 value, float angle) {
  float s = sin(angle);
  float c = cos(angle);
  return vec2(c * value.x - s * value.y, s * value.x + c * value.y);
}

vec3 applySaturation(vec3 color, float saturation) {
  vec3 redCol = vec3(
    0.2126 + 0.7873 * saturation,
    0.2126 - 0.2126 * saturation,
    0.2126 - 0.2126 * saturation
  );
  vec3 greenCol = vec3(
    0.7152 - 0.7152 * saturation,
    0.7152 + 0.2848 * saturation,
    0.7152 - 0.7152 * saturation
  );
  vec3 blueCol = vec3(
    0.0722 - 0.0722 * saturation,
    0.0722 - 0.0722 * saturation,
    0.0722 + 0.9278 * saturation
  );
  return redCol * color.r + greenCol * color.g + blueCol * color.b;
}
`;

/** Apple Music(逆向) 底层满视口铺底顶点着色器 */
export const reverseArtworkFillVertex = `#version 300 es
precision highp float;

uniform vec2 u_viewScale;

out vec2 v_uv;

void main() {
  int id = gl_VertexID;
  float fx = (id == 2 || id == 4 || id == 5) ? 1.0 : -1.0;
  float fy = (id == 1 || id == 2 || id == 4) ? 1.0 : -1.0;
  gl_Position = vec4(fx, fy, 0.0, 1.0);
  vec2 uv = vec2(fx, fy) * 0.5 + 0.5;
  v_uv = (uv - 0.5) / max(u_viewScale, vec2(1e-4)) + 0.5;
}`;

/** Apple Music(逆向) 三层旋转封面实例顶点着色器 */
export const reverseRotationVertex = `#version 300 es
precision highp float;

uniform float u_time;
uniform float u_rotationScale;
uniform vec2 u_viewScale;
uniform float u_imageScale;

out vec2 v_uv;

vec2 rotateCcw(vec2 value, float angle) {
  float s = sin(angle);
  float c = cos(angle);
  return vec2(c * value.x - s * value.y, s * value.x + c * value.y);
}

vec2 modelTranslation(int instanceId) {
  if (instanceId == 1) return vec2(-0.25, 0.15);
  if (instanceId == 2) return vec2(0.7, 0.7);
  return vec2(0.0, 0.0);
}

float modelScale(int instanceId) {
  return instanceId == 0 ? 1.4 : 0.7;
}

float rotationTimeScale(int instanceId) {
  if (instanceId == 1) return 70.0;
  if (instanceId == 2) return 90.0;
  return 120.0;
}

void main() {
  int vid = gl_VertexID;
  float fx = (vid == 2 || vid == 4 || vid == 5) ? 1.0 : -1.0;
  float fy = (vid == 1 || vid == 2 || vid == 4) ? 1.0 : -1.0;
  vec2 quad = vec2(fx, fy);

  int iid = gl_InstanceID;
  float twoPi = 6.283185307179586;
  float angle = u_time * u_rotationScale * twoPi / rotationTimeScale(iid);

  vec2 pos = rotateCcw(quad, angle);
  pos *= modelScale(iid);
  pos += modelTranslation(iid);
  pos *= u_viewScale;
  if (iid == 2) {
    float parentAngle = u_time * u_rotationScale * twoPi / 120.0;
    pos = rotateCcw(pos, parentAngle);
  }
  pos *= u_imageScale;

  gl_Position = vec4(pos, 0.0, 1.0);
  v_uv = quad * 0.5 + 0.5;
}`;

/** Apple Music(逆向) 与 Apple Music网页版 共用的封面双缓冲交叉淡入片元着色器 */
export const reverseRotationFragment = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_artCurr;
uniform sampler2D u_artPrev;
uniform float u_coverMix;
uniform float u_hasCover;

void main() {
  vec3 curr = texture(u_artCurr, v_uv).rgb;
  vec3 prev = texture(u_artPrev, v_uv).rgb;
  vec3 col = mix(prev, curr, clamp(u_coverMix, 0.0, 1.0));
  col = mix(vec3(0.07, 0.07, 0.09), col, clamp(u_hasCover, 0.0, 1.0));
  fragColor = vec4(col, 1.0);
}`;

/** Apple Music(逆向) 可分离高斯模糊（支持水平/垂直切换与覆盖率归一化） */
export const reverseBlurFragment = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_src;
uniform vec2 u_dir;
uniform vec2 u_blurScale;
uniform float u_normalize;
${AM_REVERSE_BLUR_KERNEL}
void main() {
  vec2 dims = max(vec2(textureSize(u_src, 0)), vec2(1.0));
  vec2 stepDir = (u_blurScale / dims) * u_dir;
  vec4 color = sampleZeroBorder(u_src, v_uv) * BLUR_CENTER_WEIGHT;
  for (int i = 0; i < 77; i++) {
    vec2 offset = stepDir * BLUR_OFFSETS[i];
    color += (
      sampleZeroBorder(u_src, v_uv + offset) +
      sampleZeroBorder(u_src, v_uv - offset)
    ) * BLUR_WEIGHTS[i];
  }
  if (u_normalize > 0.5) {
    color = vec4(color.rgb / max(color.a, 1.0 / 65535.0), 1.0);
  }
  fragColor = color;
}`;

/** Apple Music(逆向) Catmull-Clark 形变网格顶点着色器 */
export const reversePinchVertex = `#version 300 es
precision highp float;

layout(location = 0) in vec2 a_from;
layout(location = 1) in vec2 a_to;
layout(location = 2) in vec2 a_uv;

uniform float u_time;
uniform vec4 u_pinchTexTransform;

out vec2 v_uv;
out vec2 v_screenUv;

void main() {
  float pi = 3.141592653589793;
  float phase = acos(clamp(sin(u_time * pi / 5.0), -1.0, 1.0)) / pi;
  float mixValue = phase * phase * (3.0 - 2.0 * phase);
  vec2 warpedPos = mix(a_from, a_to, mixValue);

  gl_Position = vec4(warpedPos, 0.0, 1.0);
  vec2 glUv = vec2(a_uv.x, 1.0 - a_uv.y);
  v_uv = glUv * u_pinchTexTransform.xy + u_pinchTexTransform.zw;
  v_screenUv = warpedPos * 0.5 + 0.5;
}`;

/** Apple Music(逆向) 全屏基底材质输出片元着色器 */
export const reverseMaterialFragment = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_src;
uniform float u_blackScrimAlpha;
uniform float u_ditherStrength;
${AM_REVERSE_COMMON_MATH}
vec3 applyTreatedMaterial(vec3 color) {
  vec3 c = applySaturation(color, 1.4);
  c = clamp(c, vec3(-0.752941), vec3(1.25098));
  c = applySaturation(c, 0.70);
  return mix(c, vec3(0.0), u_blackScrimAlpha);
}

vec4 finishMaterial(vec3 color, vec2 pixelPos) {
  float dither = fract(
    52.9829189 * fract(dot(pixelPos, vec2(0.06711056, 0.00583715)))
  ) - 0.5;
  vec3 c = color + dither * (u_ditherStrength / 255.0);
  return vec4(clamp(c, vec3(0.07), vec3(0.97)), 1.0);
}

void main() {
  vec4 s = texture(u_src, v_uv);
  vec3 col = applyTreatedMaterial(s.rgb / max(s.a, 1.0 / 65535.0));
  fragColor = finishMaterial(col, gl_FragCoord.xy);
}`;

/** Apple Music(逆向) 形变网格合成输出片元着色器（支持 250ms 普通/歌词态平滑过渡） */
export const reversePinchFragment = `#version 300 es
precision highp float;

in vec2 v_uv;
in vec2 v_screenUv;
out vec4 fragColor;

uniform sampler2D u_src;
uniform float u_blackScrimAlpha;
uniform float u_ditherStrength;
uniform float u_lyricsMix;
${AM_REVERSE_COMMON_MATH}
vec3 applyTreatedMaterial(vec3 color) {
  vec3 c = applySaturation(color, 1.4);
  c = clamp(c, vec3(-0.752941), vec3(1.25098));
  c = applySaturation(c, 0.70);
  return mix(c, vec3(0.0), u_blackScrimAlpha);
}

vec3 sampleTreated(vec2 uv) {
  vec4 s = texture(u_src, uv);
  return applyTreatedMaterial(s.rgb / max(s.a, 1.0 / 65535.0));
}

vec4 finishMaterial(vec3 color, vec2 pixelPos) {
  float dither = fract(
    52.9829189 * fract(dot(pixelPos, vec2(0.06711056, 0.00583715)))
  ) - 0.5;
  vec3 c = color + dither * (u_ditherStrength / 255.0);
  return vec4(clamp(c, vec3(0.07), vec3(0.97)), 1.0);
}

void main() {
  vec3 lyricCol = sampleTreated(v_uv);
  vec3 finalCol = u_lyricsMix < 0.999
    ? mix(sampleTreated(v_screenUv), lyricCol, clamp(u_lyricsMix, 0.0, 1.0))
    : lyricCol;
  fragColor = finishMaterial(finalCol, gl_FragCoord.xy);
}`;

/** Apple Music网页版 四图层旋转与绕转顶点着色器 */
export const webRotationVertex = `#version 300 es
precision highp float;

uniform float u_time;
uniform float u_rotationScale;
uniform vec2 u_logicalSize;
uniform float u_imageScale;

out vec2 v_uv;

vec2 rotateCcw(vec2 value, float angle) {
  float s = sin(angle);
  float c = cos(angle);
  return vec2(c * value.x - s * value.y, s * value.x + c * value.y);
}

float webSpriteSize(int idx) {
  if (idx == 0) return 1.25;
  if (idx == 1) return 0.80;
  if (idx == 2) return 0.50;
  return 0.25;
}

float webSpriteAngularSpeed(int idx) {
  if (idx == 0) return 0.09;
  if (idx == 1) return -0.24;
  if (idx == 2) return -0.18;
  return 0.12;
}

float webSpriteAngle(int idx) {
  return u_time * u_rotationScale * webSpriteAngularSpeed(idx);
}

vec2 webSpriteCenter(int idx, float w, float h) {
  vec2 center = vec2(w * 0.5, h * 0.5);
  if (idx == 1) return vec2(w / 2.5, h / 2.5);
  if (idx == 2 || idx == 3) {
    float angle = webSpriteAngle(idx);
    vec2 orbit = vec2(
      (w * 0.25) * cos(angle * 0.75),
      (w * 0.25) * sin(angle * 0.75)
    );
    if (idx == 3) return center + vec2(w * 0.1, w * 0.1) + orbit;
    return center + orbit;
  }
  return center;
}

void main() {
  int vid = gl_VertexID;
  float fx = (vid == 2 || vid == 4 || vid == 5) ? 1.0 : -1.0;
  float fy = (vid == 1 || vid == 2 || vid == 4) ? 1.0 : -1.0;
  vec2 quad = vec2(fx, fy);

  int iid = gl_InstanceID;
  float w = max(u_logicalSize.x, 1.0);
  float h = max(u_logicalSize.y, 1.0);
  float halfSize = webSpriteSize(iid) * w * 0.5;

  vec2 pixel = rotateCcw(quad * halfSize, webSpriteAngle(iid));
  pixel += webSpriteCenter(iid, w, h);

  vec2 clip = vec2(pixel.x / w * 2.0 - 1.0, 1.0 - pixel.y / h * 2.0) * u_imageScale;
  gl_Position = vec4(clip, 0.0, 1.0);
  v_uv = vec2(fx * 0.5 + 0.5, 0.5 - fy * 0.5);
}`;

/** Apple Music网页版 Twist 扭曲 + 水平高斯模糊片元着色器 */
export const webBlurHFragment = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_src;
uniform vec2 u_blurScale;
uniform vec2 u_logicalSize;
${AM_REVERSE_BLUR_KERNEL}
vec2 rotateCcw(vec2 value, float angle) {
  float s = sin(angle);
  float c = cos(angle);
  return vec2(c * value.x - s * value.y, s * value.x + c * value.y);
}

vec4 webTwistedSample(vec2 uv) {
  float w = max(u_logicalSize.x, 1.0);
  float h = max(u_logicalSize.y, 1.0);
  vec2 pixel = vec2(uv.x * w, (1.0 - uv.y) * h);
  vec2 center = vec2(w * 0.5, h * 0.5);
  vec2 delta = pixel - center;
  float dist = length(delta);
  float percent = clamp((900.0 - dist) / 900.0, 0.0, 1.0);
  vec2 twisted = rotateCcw(delta, percent * -3.25) + center;
  vec2 twistedUv = clamp(vec2(twisted.x / w, 1.0 - twisted.y / h), 0.0, 1.0);
  return texture(u_src, twistedUv);
}

void main() {
  vec2 dims = max(vec2(textureSize(u_src, 0)), vec2(1.0));
  float stepX = u_blurScale.x / dims.x;
  vec4 color = webTwistedSample(v_uv) * BLUR_CENTER_WEIGHT;
  for (int i = 0; i < 77; i++) {
    vec2 offset = vec2(stepX * BLUR_OFFSETS[i], 0.0);
    color += (
      webTwistedSample(v_uv + offset) +
      webTwistedSample(v_uv - offset)
    ) * BLUR_WEIGHTS[i];
  }
  fragColor = color;
}`;

/** Apple Music网页版 饱和度 2.75 + 半 LSB 抖动输出片元着色器 */
export const webOutputFragment = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_src;
uniform float u_ditherStrength;
${AM_REVERSE_COMMON_MATH}
void main() {
  vec4 s = texture(u_src, v_uv);
  vec3 col = s.rgb / max(s.a, 1.0 / 65535.0);
  vec3 saturated = applySaturation(col, 2.75);
  float dither = fract(
    52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715)))
  ) - 0.5;
  vec3 finalCol = saturated + dither * (u_ditherStrength / 255.0);
  fragColor = vec4(clamp(finalCol, vec3(0.0), vec3(1.0)), 1.0);
}`;

/** Apple Music(真机向) 预计算双线性高斯模糊片元着色器（零片元 exp，适配 RGBA16F 与核显高性能运行） */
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
    vec2 delta = u_dir * u_texel * u_offsets[i];
    sum += (texture(u_src, v_uv + delta) + texture(u_src, v_uv - delta)) * u_weights[i];
  }
  fragColor = sum;
}`;
