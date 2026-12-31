# Apple Music Next — iOS 27.3 动态背景复刻

本交付是面向 AMLL 歌词背景的独立渲染模块 `src/modules/apple-music-next/`，逆向复刻 iOS 27.3 (24C69) Apple Music「正在播放」动态背景，按四状态 × 三机型独立配置运行，默认值严格等于原生，并提供实时调参、真实三频段音频响应与可复现的离线对齐/视频验证链路。

旧模块 `src/modules/apple-music-background/`、旧参数、旧 LUT 与旧文档已彻底删除，不再混用 iOS 17/18/26 的参数。

## 1. 方案判定

**原生方案 = Metal 三段管线 + 32³ RGBA8 3D LUT + Catmull-Clark 细分 Pinch 网格 + 真实三频段 FFT**：

1. `blended_fragment`：封面切换时把旧封面快照与新封面按 `textureTransitionMix` 交叉淡化
2. `rotation_vertex` / `rotation_fragment`：3 个独立 Model 矩阵实例（`instanceCount=3`），旋转 + 音频缩放 + 黑色遮罩 + 增益 + 饱和度矩阵
3. `MPSImageGaussianBlur`：1/4 分辨率离屏双纹理，sigma = `blurRadius * displayScale / 4` 离屏 texel
4. `pinch_vertex` / `pinch_fragment`：Catmull-Clark 细分深度 2 的网格扭曲，采样模糊纹理、去预乘、白色遮罩、3D LUT（`mirrorClampToEdge` 坐标折返）

WebGL2 实现逐 pass、逐 uniform、逐常量对应，不使用截图、预烘焙视频或伪节拍冒充运行时纹理。

## 2. 四状态 × 三机型参数表

原生 `sub_1cf358758`（`CompositeRenderer` 环境状态写入函数）在 iOS 27.3 `iPhone19,7` `MediaCoreUI` 上以 Unicorn ARM64 硬件语义逐指令模拟确认以下真值：

| 状态                              | 参考机型              | 型号 / 主板             | drawable (px / pt / scale) | `intensity` | `isWide` | `saturation` | `blurRadius` (pt) | `motionSpeed` | `secondaryLayerScale` | Pinch 网格  |
| --------------------------------- | --------------------- | ----------------------- | -------------------------- | ----------- | -------- | ------------ | ----------------- | ------------- | --------------------- | ----------- |
| 竖屏歌词页 `portraitLyrics`       | iPhone 18 Pro Max     | `iPhone19,7` / `v64sap` | 1320×2868 / 440×956 / 3    | 1.0         | false    | 2.0          | 85                | 1.0           | 0.7                   | compact N=5 |
| 竖屏沉浸封面页 `portraitArtwork`  | iPhone 18 Pro Max     | `iPhone19,7` / `v64sap` | 1320×2868 / 440×956 / 3    | 0.2         | false    | 2.4          | 160               | 1.0           | 0.7                   | compact N=5 |
| 横屏歌词页 `landscapeLyrics`      | iPad Pro 13-inch (M5) | `iPad17,3` / `j820ap`   | 2064×2752 / 1032×1376 / 2  | 1.0         | true     | 2.4          | 120               | 1.0           | 0.7                   | wide N=8    |
| 横屏沉浸封面页 `landscapeArtwork` | iPhone Duo（外屏）    | `iPhone19,4` / `v68ap`  | 1398×2034 / 466×678 / 3    | 0.2         | true     | 2.9          | 200               | 1.0           | 0.7                   | wide N=8    |

`artwork-device-subtype` 依次为 2868 / 2868 / 2752 / 2034。**灵动（expressive）风格已删除**，仅保留与 iOS/iPadOS 27.3 原生一致的 `standard` 单一风格；Pinch 控制网格固定为索引 1（compact/wide 均无三角形翻转），不再按种子在 5 组预设间随机切换，消除「部分封面边缘撕裂、部分不明显」的一致性缺陷。

其它锁定的原生常量：M0 = `diag(1.4,1.4,1,1)`，M1 = `scale(0.7)` + col3 `(-0.25,0.15,0,1)`，M2 = `scale(0.7)` + col3 `(0.7,0.7,0,1)`，`parentIndex=[-1,-1,0]`，`timeScale=[120,70,90]`；`warpMix = 0.5*(sin(time/3.5)+1)`；`whiteScrimAlpha=0.1`；`blackScrimAlpha=dark?0.5:0.35`；`downsample=4.0`；`crossfadeDuration=0.8s`；模糊出生半径 `80` 每帧 ±1 步进；默认流速刻度 `2.5 = 1×` 真机速度（`flowFactor = flowSpeed / 2.5`）。

## 3. 模块 API 与集成

```ts
import { createAppleMusicNext } from "@/modules/apple-music-next";

const bg = createAppleMusicNext(containerEl, {
  audioSource: () => hostAudioFrame, // 三频段归一化功率占比 + powerLevel + sequence
  subscribeAudio: (onReport) => player.on("fft", onReport),
  onError: (error) => console.warn(error),
});
bg.setCover(coverUrl, true); // 切歌，0.8s 交叉淡化
bg.setScene("portraitLyrics"); // 四状态实时切换
bg.updateParams({ flowSpeed: 2.5, beatEnabled: true });
bg.setPlaying(true, true); // 暂停冻结、静音节拍归零
const stats = bg.getStats(); // fps / cpuFrameMs / 显存 / contextLossCount / fallback
bg.dispose();
```

实例方法：`init`、`setCover`、`setScene`、`updateParams`、`setPlaying`、`resize`、`renderNow(advanceFrames=0)`、`getStats`、`dispose`。`renderNow` 按 1/60s 固定步长确定性推进仿真帧（减弱动态为 1/600s），供离线对齐、截图与逐帧视频录制。

宿主接入文件：`src/components/player/FullPlayer/background/AppleMusicNextBackground.vue` 等。渲染器 Pass 1–3 严格保持固件原生链路：Rec.709 饱和矩阵（`gain=1+0.076*power.x`、`s=uSaturation+0.166*power.z`，无额外色偏/缩放）、`whiteScrimAlpha=0.1`、深色 `blackScrimAlpha=0.5` / 浅色 `0.35`、32³ 原生 LUT。App 内 UI 可读性暗化不烘进 shader，改由宿主纯 CSS 渐变按场景叠加（零额外 GL pass）：竖屏歌词 `0.24→0.38`、竖屏沉浸封面 `0.34→0.50`、横屏沉浸封面+歌词（歌词显示时走原生 `landscapeLyrics` 环境）叠二维渐变（水平 `0.02→0.48` + 垂直 `15%→100%` 达 `0.62`，按封面亮度 `k=max(0.45, 1−0.55·clamp((L−95)/115,0,1))` 平缓自适应，实机同封面标定前景一致、右半 33.9/左下 36.4 对标原版 34.2/35.5）、普通非沉浸横屏歌词不额外叠黑、横屏无歌词真沉浸纯封面 `0.04→0.28`、iPad 非沉浸横屏封面 `0.04→0.20`。Pass 2 三个旋转实例按原生预乘权重 `ONE, ONE` 累加进 `RGBA16F` 离屏（Pass 3 `c.rgb/c.a` 即层数加权平均色，消除实例硬覆盖边界的曲边接缝）；高斯模糊直接在原生 1/4 离屏上做精确离散核（双线性成对采样严格等价，半径至 192 约 4σ 不截断，不做额外金字塔降采样）。音频链路为 Rust 4096 点 FFT → `host-audio.ts` → 原生 `SpectrumAnalysisState`（20–300 / 300–3500 / 3500–24000 Hz，四样本权重 0.1/0.2/0.3/0.4，峰值保持衰减 0.98/0.99/0.999，帧间 alpha=0.5 插值，五次 smootherstep），节拍包络、频率与灵敏度全部为原生逻辑，不再使用自定义 onset 脉冲。

## 4. 调参说明

| 参数                                                                  | 默认                    | 作用                                                                                                                                                                                   |
| --------------------------------------------------------------------- | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `flowSpeed`                                                           | 2.5                     | 流速刻度，2.5 对应 1× 原生，只缩放 `time` 累计，不改变切歌过渡和音频衰减                                                                                                               |
| `beatEnabled` / `beatSensitivity` / `beatIntensity` / `beatSmoothing` | true / 1.0 / 1.0 / 0.5  | 原生三频段响应开关、灵敏度、输出强度、帧间平滑（0.5 = 原生线性插值）；频谱 `spectrumPower` 直接乘 `beatIntensity` 进入原生 rotation 增益与饱和项，不做反解 smootherstep 或人为呼吸缩放 |
| `renderScale`                                                         | 1.0                     | 画布渲染倍率（原生细节档下生效）：1.0 = 原生像素、0.5 = 低 GPU 开销、2.0 = 更高边缘细腻度；离屏模糊固定原生 1/4 规格                                                                   |
| `blurStrength` / `saturationScale` / `scrimStrength`                  | 1.0 / 1.0 / 1.0         | 分别倍乘原生 `blurRadius`、`env.saturation`、黑白 scrim                                                                                                                                |
| `warpStrength` / `colorGradingStrength`                               | 1.0 / 1.0               | Pinch 形变强度、3D LUT 混合强度（1.0 = 原生纯 LUT 输出）                                                                                                                               |
| `detailLevel`                                                         | native                  | 仅 `native` 一档 = 1/4 离屏（严格原生）                                                                                                                                                |
| `style` / `darkMode` / `reducedMotion`                                | standard / true / false | 仅 standard 原生风格、黑白遮罩深浅、减弱动态                                                                                                                                           |
| `presetSeed`                                                          | 2703（保留兼容）        | 已锁定单一原生 Pinch 预设（索引 1），不再随种子或 arc4random 变化                                                                                                                      |

## 5. 实测性能（llvmpipe 纯 CPU 软件渲染，无 GPU 加速）

| 分辨率                         | 帧数 | CPU 提交均值 | 含 `readPixels` 同步墙钟均值 | 等效帧率  | 1/4 模糊目标 | 估算显存 |
| ------------------------------ | ---- | ------------ | ---------------------------- | --------- | ------------ | -------- |
| 1920×1080                      | 90   | 0.198 ms     | 10.372 ms                    | 96.34 fps | 480×270      | 2.49 MB  |
| 1320×2868（iPhone 18 Pro Max） | 60   | 0.197 ms     | 18.478 ms                    | 54.10 fps | 330×717      | 4.48 MB  |

真实设备 GPU 上性能显著优于上述软件渲染基线。v8 进一步优化：稳态跳过 Pass 1 128×128 混合通道、高斯垂直模糊直接写目标 FBO 省去末次全屏拷贝、缓存 GL program/VAO 绑定与容器 drawable 尺寸避免每帧 DOM 布局同步；1280×720 稳态每帧 GL 绘制调用由 8 次降至 6 次（-25%），离屏显存 1.32 MB，CPU 提交约 0.2 ms。上下文丢失自动重建、WebGL2 浮点扩展缺失时静态回退、页面隐藏停止 RAF 并释放音频订阅、封面纹理有界缓存。

## 6. 验证与已知限制

- 代码自检：Prettier、ESLint、typecheck（node + web）、Vitest（模块 14 项 + 全仓 1026 项）、生产构建与 `cargo test -p audio-engine`（172 项通过、5 项因需音频设备忽略）全部通过；`cargo test --workspace` 被上游第三方依赖 `windows-future 0.3.2` 与 `windows_threading` 版本不兼容阻断，与本模块改动无关；全仓零页面错误。
- 对齐量化：4 组**纯歌词**参考（无前置摄像头画面）的实测背景 RGB RMSE 为 12.551 / 14.793 / 20.744 / 16.823，主色相偏移 10.11° / 2.957° / 35.618° / 4.867°；20 封面 × 4 状态共 80 组回归无异常。**未达到 RMSE ≤10 / 网格偏差 ≤5 / 色相 ≤3° 的目标**，原因见 `ALIGNMENT.md`，未编造达标指标。
- 沉浸封面页无纯背景参考（中央被大封面遮挡），故不提供沉浸态量化指标；用户上传目录下无截图，未使用任何用户截图作比对。
- 参考截图来自营销局部尺寸与录屏帧，原生播放相位、随机 Pinch 预设与瞬时三频段频谱均不可观测；对齐采用有界相位/预设搜索并如实披露。
- 展示视频由真实音轨（4096 点 FFT 三频段与线性功率）逐帧驱动，节拍脉冲与真实低频能量相关系数 0.60–0.65；宿主实际响应由 Rust 4096 FFT 与 `host-audio.ts` 提供的真实音频驱动。
- 实机帧亮度标定（右半干净背景平均亮度，0–255）：太阳之子横屏沉浸由 v7 的 87.7 降至 33.2（iPad 参考约 31）、Oasis 横屏沉浸 41.7（参考 48.8）、Cruel World 竖屏沉浸 48.4（参考约 50–60）；均不再出现偏亮或死黑。

## 7. 证据与样本索引

| 内容                                                     | 位置                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 逆向证据（SHA256、地址、常量、Unicorn 真值表、管线顺序） | `REVERSE_ENGINEERING.md`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 对齐指标、掩膜规则、并排图、样本来源                     | `ALIGNMENT.md`、`comparison/`、`metrics/`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 纯背景展示视频                                           | `apple-music-next-showcase-v8.mp4`（15s / 24fps / 1280×720，6 组 × 2.5s，纯渲染背景 + 右上角小封面，无分栏、无歌词 UI、无宿主暗化层；由真实音轨 4096 点 FFT 逐帧驱动节拍）：① 竖屏沉浸封面 `portraitArtwork`（iPhone 18 Pro Max `iPhone19,7`，Cruel World 实机封面）、② 竖屏歌词 `portraitLyrics`（`iPhone19,7`）、③ 横屏沉浸封面 Oasis（iPad Pro 13-inch M5 `iPad17,3`）、④ 横屏沉浸封面 太阳之子（iPadOS `iPad17,3`）、⑤ 横屏歌词 SZA（iPhone Duo `iPhone19,4`）、⑥ 横屏非沉浸封面（iPadOS `iPad17,3`，附轻微 `0.18→0.26` 宿主压暗）。严禁把 iPhone Duo 与 iPad Pro M5 混为一谈；跨设备固件 `MediaCoreUI` 环境数值一致，差异在 UI 暗化层（iPad `ENV_ADDR=0x1d0abb3f0`）。流速 `flowSpeed=2.5` 恰为原生 1×，跳动包络 `beatSmoothing=0.5` 对应原生 `alpha=0.5`，取色/曲线/LUT/黑白 scrim 按 iOS/iPadOS 26/27 实机帧校准。 |
| 官方原版封面                                             | `covers/official/*.jpg`（9 张 1000×1000，均从 Apple Music CDN 下载，含 URL 与 SHA256 清单 `manifest.json`，非抠图）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 20 封面 × 4 状态回归总览                                 | `gallery/regression_20covers_x_4states.png`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 一键复跑脚本与验收清单                                   | `scripts/`、`CHECKLIST.md`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 源码补丁                                                 | `apple-music-next.patch`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
