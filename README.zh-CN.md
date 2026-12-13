<div align="center">

<img alt="SPlayer-Next: Professional Edition logo" width="120" height="120" src="public/icons/logo.svg" />

<h2>SPlayer-Next: Professional Edition</h2>

<p>🎵 跨平台桌面音乐播放器，支持丰富的歌词展现形式与广泛的音频格式</p>

<blockquote>
<p><strong>项目说明：</strong>本项目基于 <a href="https://github.com/SPlayer-Dev/SPlayer-Next"><strong>SPlayer-Dev/SPlayer-Next</strong></a> 二次开发（原仓库地址见前）。</p>
</blockquote>

<p>PE 版本核心新增与改动：移植并深度优化 Apple Music 及经典版动态背景、仿 iOS/iPadOS 26/27 播放页 / 待播清单与智能混音（AutoMix）封面过渡、纯正中性光学 Liquid Glass 界面与竖屏/设置页重构、升级版 K 歌人声消除、横竖屏动态沉浸封面、Apple Music 高亮歌词混合模式、AMLL 极致性能优化及数字专辑多封面直切。</p>

[![Stars](https://img.shields.io/github/stars/macOS-Terminal/SPlayer-Next-PE?style=flat)](https://github.com/macOS-Terminal/SPlayer-Next-PE/stargazers)
[![Release](https://img.shields.io/github/v/release/macOS-Terminal/SPlayer-Next-PE)](https://github.com/macOS-Terminal/SPlayer-Next-PE/releases)
[![License](https://img.shields.io/github/license/macOS-Terminal/SPlayer-Next-PE)](https://github.com/macOS-Terminal/SPlayer-Next-PE/blob/main/LICENSE)
[![Issues](https://img.shields.io/github/issues/macOS-Terminal/SPlayer-Next-PE)](https://github.com/macOS-Terminal/SPlayer-Next-PE/issues)

[English](./README.md) | **简体中文**

</div>

---

## 特色功能

- 🎼 **仿 AM 歌词播放与沉浸封面** —— 还原 Apple Music 歌词视觉，支持横竖屏动态/沉浸封面及 AM 流体/经典背景
- 🎨 **Matugen 配色支持** —— 原生适配 Matugen 动态主题取色，轻松融入系统风格
- 🎤 **实时 K 歌模式** —— 基于立体声相干性与频谱平滑掩码算法，干净抑制原唱并保留饱满伴奏
- 🔤 **音译 / 翻译 / Ruby 智能显隐** —— 随当前歌词能力动态显示开关，全局同步生效
- 🔊 **Dolby Atmos 解码支持** —— 原生音频引擎扩展多声道与空间音频解码体验
- ⚡ **高性能 AMLL + AutoMix** —— 空闲休眠调度与模糊量化深度优化，配合智能混音实现丝滑封面与音频过渡
- 📱 **竖屏界面与触控支持** —— 可折叠侧栏抽屉、iOS/iPadOS 风格竖屏胶囊导航，支持滑动切歌与下拉手势
- 🫧 **Liquid Glass** —— 支持在原生 SPlayer-Next UI 与中性光学 Liquid Glass 之间切换，提供清透到着色滑块调节
- 💿 **数字专辑封面切换** —— 右键一级菜单直达切换主封面与 A/B 封面，无需额外购买即可预览切换

## 功能特性

- 🎵 **广泛的格式支持** —— MP3、FLAC、MFLAC、WAV、AAC、OGG、APE 等，基于 FFmpeg 解码
- 📝 **丰富的歌词** —— LRC / QRC / YRC / TTML，逐字高亮与翻译，支持桌面、灵动岛、任务栏歌词窗口
- 🌐 **流媒体服务** —— Subsonic / Navidrome / Jellyfin / Emby（多服务器、自动连接）
- 🖥️ **跨平台** —— Windows / macOS / Linux / Android（支持手机与平板横竖屏 WebView/JSBridge 适配，详见 [Android 适配指南](./docs/android.md)）
- 🎚️ **音乐频谱** —— 实时 FFT 可视化
- 🏷️ **元信息编辑** —— 编辑本地曲目标签与封面
- ⬇️ **下载** —— 内置下载管理器
- 🎧 **系统媒体集成** —— Windows SMTC / Linux MPRIS / macOS Now Playing + Discord RPC
- ⚡ **高性能音频引擎** —— FFmpeg + Rust
- 🎨 **自适应主题** —— 基于封面取色，Light / Dark / Auto
- 📈 **Last.fm Scrobble**

## 开发

### 环境要求

- **Node.js** >= 22
- **pnpm** >= 10
- **Rust 工具链**（构建原生模块所需，见下）

### 原生模块

核心性能特性由 Rust 编写的原生模块提供：

| 模块            | 说明                                               |
| --------------- | -------------------------------------------------- |
| `audio-engine`  | 高性能音频解码（FFmpeg）、播放、FFT 频谱、封面提取 |
| `media-ctrl`    | 系统媒体控制 + Discord Rich Presence               |
| `taskbar-lyric` | Windows 任务栏歌词原生渲染                         |

`pnpm dev` 与 `pnpm build` 会自动编译原生模块。若只做 UI 开发想跳过，可设置 `SKIP_NATIVE_BUILD=true`。

### 快速开始

```bash
# 1. 安装依赖
pnpm install

# 2. 启动开发（先以 debug 构建原生模块，再启动 Electron）
pnpm dev
```

### 构建

```bash
pnpm build         # 完整构建：清理 → 原生模块 → 类型检查 → electron-vite

pnpm build:win     # 打包 Windows
pnpm build:mac     # 打包 macOS
pnpm build:linux   # 打包 Linux（AppImage / deb / rpm / tar.gz / pacman）
```

> 默认仅构建当前架构，暂不支持交叉编译。

### 其他脚本

```bash
pnpm typecheck        # tsc + vue-tsc（node + web 双目标）
pnpm lint             # ESLint
pnpm format           # Prettier
pnpm build:native     # 仅构建 Rust 原生模块（加 `--dev` 为 debug 构建）
```

## 特别鸣谢

特别感谢以下源项目与开源项目对 SPlayer-Next: Professional Edition 的支持：

- [SPlayer-Dev/SPlayer-Next](https://github.com/SPlayer-Dev/SPlayer-Next) —— **源项目**（基础架构、核心播放器与完整生态）
- [kid141252010/SPlayer-Next](https://github.com/kid141252010/SPlayer-Next) —— **Dolby Atmos 解码支持**（空间音频对象渲染与 AM TTML 参考）
- [zhr166/SPlayer-Next](https://github.com/zhr166/SPlayer-Next) 与 [WXRIW/Lyricify-Backgrounds](https://github.com/WXRIW/Lyricify-Backgrounds) —— Apple Music 经典背景参考（不含 Apple Music 背景）
- [applemusic-like-lyrics](https://github.com/Steve-xmh/applemusic-like-lyrics) —— 类 Apple Music 歌词显示组件库
- [NeteaseCloudMusicApiEnhanced](https://github.com/neteasecloudmusicapienhanced/api-enhanced) —— 网易云音乐 API 备份 + 增强

## 💖 支持开发（Sponsor）

本项目完全免费开源，所有赞助均为自愿无偿支持，用于日常维护与功能迭代。

[![Sponsor](https://img.shields.io/badge/Sponsor-%E7%88%B1%E5%8F%91%E7%94%B5-7c3aed?style=for-the-badge&logo=ifdian&logoColor=white)](https://ifdian.net/a/macOS-Terminal)
[![Sponsor Page](https://img.shields.io/badge/Sponsor%20Page-%E5%BE%AE%E4%BF%A1%20%2F%20%E6%94%AF%E4%BB%98%E5%AE%9D-ff69b4?style=for-the-badge)](https://macOS-Terminal.github.io/SPlayer-Next-PE/)

- **[爱发电](https://ifdian.net/a/macOS-Terminal)** —— 一键赞助，支持微信 / 支付宝
- **[微信 / 支付宝双码打赏页](https://macOS-Terminal.github.io/SPlayer-Next-PE/)** —— 在打赏页直接扫码

## 开源许可

本项目基于 [GNU Affero General Public License v3.0 (AGPL-3.0)](https://www.gnu.org/licenses/agpl-3.0.html) 许可开源。

- **修改与分发：** 任何修改或分发都必须同样基于 **AGPL-3.0**，并一并提供完整源代码。
- **派生作品：** 必须同样采用 **AGPL-3.0**，并在适当位置保留本项目的许可与版权信息。
- **署名：** 必须保留原作者及版权信息。可为二次开发添加你自己的署名，但不得移除或篡改原始信息。
- **商业用途：** 如用于售卖或其他盈利用途，必须提供源代码及原项目链接。由于本项目涉及第三方服务，商业使用可能存在法律风险。
- **免责：** 本软件按「现状」提供，不附带任何形式的担保，详见 AGPL-3.0。

## 免责声明

本项目仅供个人学习与研究使用，禁止用于商业及非法用途。部分功能依赖第三方 API，使用者须自行确保其使用符合相关法律法规及服务协议。对于因使用本项目而产生的任何直接或间接后果，作者不承担任何责任。
