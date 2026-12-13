<div align="center">

<img alt="SPlayer-Next: Professional Edition logo" width="120" height="120" src="public/icons/logo.svg" />

<h2>SPlayer-Next: Professional Edition</h2>

<p>🎵 Cross-platform desktop music player with rich lyric support and wide audio format compatibility.</p>

<blockquote>
<p><strong>Fork Notice:</strong> This repository is a secondary development (Professional Edition) based on <a href="https://github.com/SPlayer-Dev/SPlayer-Next"><strong>SPlayer-Dev/SPlayer-Next</strong></a>.</p>
</blockquote>

<p>Core PE additions &amp; changes: Apple Music &amp; Classic optimized fluid backgrounds, Apple Music Now Playing / Playing Next + AutoMix UI &amp; cover transitions, genuine SwiftUI Liquid Glass portrait/settings UI, improved real-time Karaoke vocal isolation, landscape &amp; portrait motion/immersive covers, AM lyric blend mode &amp; AMLL performance tuning and digital album multi-cover switching.</p>

[![Stars](https://img.shields.io/github/stars/macOS-Terminal/SPlayer-Next-PE?style=flat)](https://github.com/macOS-Terminal/SPlayer-Next-PE/stargazers)
[![Release](https://img.shields.io/github/v/release/macOS-Terminal/SPlayer-Next-PE)](https://github.com/macOS-Terminal/SPlayer-Next-PE/releases)
[![License](https://img.shields.io/github/license/macOS-Terminal/SPlayer-Next-PE)](https://github.com/macOS-Terminal/SPlayer-Next-PE/blob/main/LICENSE)
[![Issues](https://img.shields.io/github/issues/macOS-Terminal/SPlayer-Next-PE)](https://github.com/macOS-Terminal/SPlayer-Next-PE/issues)

**English** | [简体中文](./README.zh-CN.md)

</div>

---

## Signature Features

- 🎼 **Apple Music-style Lyrics & Immersive Covers** — AM-inspired lyrics with landscape & portrait immersive dynamic covers and Apple Music Modern/Classic backgrounds
- 🎨 **Matugen Color Support** — Adaptive Material/Matugen dynamic theming matching your desktop palette
- 🎤 **Real-Time Karaoke Mode** — Stereo coherence & spectral smoothing isolates vocals cleanly while preserving rich backing accompaniment
- 🔤 **Smart Romanization / Translation / Ruby Toggles** — Context-aware switches synced globally across tracks
- 🔊 **Dolby Atmos Decoding Support** — Multi-channel spatial object playback powered by the native audio engine
- ⚡ **High-Performance AMLL + AutoMix** — Idle-sleeping lyric scheduler & quantized blur paired with smart-mix audio/cover transitions
- 📱 **Portrait Layout & Touch Gestures** — Collapsible drawer, iPhone/iPad-inspired Liquid Glass portrait/split UI, and swipe/pull gestures
- 🫧 **Liquid Glass** — Switch cleanly between native SPlayer-Next UI and neutral optical Liquid Glass with Clear↔Tinted transparency slider
- 💿 **Digital Album Cover Switching** — Right-click directly to swap between Main / Cover A / Cover B artwork without ownership limits

## Features

- 🎵 **Broad format support** — MP3, FLAC, MFLAC, WAV, AAC, OGG, APE, and more, decoded via FFmpeg
- 📝 **Rich lyrics** — LRC / QRC / YRC / TTML, word-by-word highlighting and translations, with desktop, dynamic-island, and taskbar lyric windows
- 🌐 **Streaming servers** — Subsonic / Navidrome / Jellyfin / Emby (multi-server, auto-connect)
- 🖥️ **Cross-platform** — Windows / macOS / Linux / Android (phone & tablet portrait/landscape WebView/JSBridge adaptation; see [Android Guide](./docs/en/android.md))
- 🎚️ **Audio spectrum** — real-time FFT visualization
- 🏷️ **Metadata editing** — edit local track tags and cover art
- ⬇️ **Downloads** — built-in download manager
- 🎧 **System media integration** — Windows SMTC / Linux MPRIS / macOS Now Playing + Discord RPC
- ⚡ **High-performance audio engine** — FFmpeg + Rust
- 🎨 **Adaptive theming** — cover-based colors, Light / Dark / Auto
- 📈 **Last.fm scrobbling**

## Development

### Requirements

- **Node.js** >= 22
- **pnpm** >= 10
- **Rust toolchain** (required to build the native modules; see below)

### Native Modules

Core performance features are powered by Rust-based native modules:

| Module          | Description                                                                        |
| --------------- | ---------------------------------------------------------------------------------- |
| `audio-engine`  | High-performance audio decoding (FFmpeg), playback, FFT spectrum, cover extraction |
| `media-ctrl`    | System media controls + Discord Rich Presence                                      |
| `taskbar-lyric` | Native Windows taskbar lyric rendering                                             |

`pnpm dev` and `pnpm build` compile the native modules automatically. To skip them (e.g. when working only on the UI), set `SKIP_NATIVE_BUILD=true`.

### Getting Started

```bash
# 1. Install dependencies
pnpm install

# 2. Start the dev app (builds native modules in debug, then launches Electron)
pnpm dev
```

### Building

```bash
pnpm build         # Full build: clean → native → typecheck → electron-vite

pnpm build:win     # Package for Windows
pnpm build:mac     # Package for macOS
pnpm build:linux   # Package for Linux (AppImage / deb / rpm / tar.gz / pacman)
```

> By default a build targets the current architecture only. Cross-compilation is not supported.

### Other Scripts

```bash
pnpm typecheck        # tsc + vue-tsc (node + web targets)
pnpm lint             # ESLint
pnpm format           # Prettier
pnpm build:native     # Build the Rust native modules only (add `--dev` for debug)
```

## Special Thanks & Acknowledgements

Special thanks to the upstream and open-source projects that make SPlayer-Next: Professional Edition possible:

- [SPlayer-Dev/SPlayer-Next](https://github.com/SPlayer-Dev/SPlayer-Next) — **Upstream source project** (base architecture, core player & ecosystem)
- [kid141252010/SPlayer-Next](https://github.com/kid141252010/SPlayer-Next) — **Dolby Atmos decoding support** (JOC spatial object rendering & `am-ttml-fetch` reference)
- [zhr166/SPlayer-Next](https://github.com/zhr166/SPlayer-Next) & [WXRIW/Lyricify-Backgrounds](https://github.com/WXRIW/Lyricify-Backgrounds) — Apple Music Classic background reference (excludes Apple Music background)
- [applemusic-like-lyrics](https://github.com/Steve-xmh/applemusic-like-lyrics) — Apple Music-style lyrics display component library
- [NeteaseCloudMusicApiEnhanced](https://github.com/neteasecloudmusicapienhanced/api-enhanced) — NetEase Cloud Music API (backup + enhanced)

## 💖 Support Development (Sponsor)

This project is free and open source. Sponsorship is entirely voluntary and non-obligatory, used for routine maintenance and feature iteration.

[![Sponsor](https://img.shields.io/badge/Sponsor-%E7%88%B1%E5%8F%91%E7%94%B5-7c3aed?style=for-the-badge&logo=ifdian&logoColor=white)](https://ifdian.net/a/macOS-Terminal)
[![Sponsor Page](https://img.shields.io/badge/Sponsor%20Page-WeChat%20%2F%20Alipay-ff69b4?style=for-the-badge)](https://macOS-Terminal.github.io/SPlayer-Next-PE/)

- **[爱发电 / Afdian](https://ifdian.net/a/macOS-Terminal)** — one-click sponsorship, supports WeChat / Alipay
- **[微信 / 支付宝双码打赏页](https://macOS-Terminal.github.io/SPlayer-Next-PE/)** — scan the QR codes directly on the sponsor page

## License

This project is licensed under the [GNU Affero General Public License v3.0 (AGPL-3.0)](https://www.gnu.org/licenses/agpl-3.0.html).

- **Modification & distribution:** any modification or distribution must also be released under **AGPL-3.0**, with the complete source code provided.
- **Derivative works:** must adopt **AGPL-3.0** as well, and must retain this project's license and copyright notice in an appropriate place.
- **Attribution:** the original author and copyright information must be preserved. You may add your own notice for a derivative work, but you must not remove or alter the original.
- **Commercial use:** if used for sale or any other for-profit purpose, the source code and a link to the original project must be provided. Because this project relies on third-party services, commercial use may carry legal risk.
- **No warranty:** the software is provided "as is", without warranty of any kind, as described in the AGPL-3.0.

## Disclaimer

This project is intended for personal learning and research only, and must not be used for commercial or unlawful purposes. Some features rely on third-party APIs; users are solely responsible for ensuring their use complies with the relevant laws, regulations, and service agreements. The authors accept no liability for any direct or indirect consequences arising from the use of this project.
