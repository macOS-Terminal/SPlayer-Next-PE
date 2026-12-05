# 第三方声明

## 仿 Apple Music 背景

`src/modules/apple-music-background/` 中的网格控制点数据、Catmull-Clark 细分算法与着色管线移植并改写自
[zhr166/SPlayer-Next](https://github.com/zhr166/SPlayer-Next) 与 [WXRIW/Lyricify-Backgrounds](https://github.com/WXRIW/Lyricify-Backgrounds)（参考提交：`bdd31b5c5f678bbdf8946c6258883291f6b58657`，Apache-2.0 许可证）。
SPlayer-Next: Professional Edition 在此基础上重构了降采样与可分离高斯模糊管线以大幅降低 GPU 与显存开销，并完善了竖屏适配与经典版低频节拍跳动支持。完整许可证及移植声明见 [Lyricify-Backgrounds.txt](public/licenses/Lyricify-Backgrounds.txt) 与 [Lyricify-Backgrounds-NOTICE.txt](public/licenses/Lyricify-Backgrounds-NOTICE.txt)。

## Dolby Atmos 与 Apple Music 歌词参考

杜比全景声对象渲染及 Apple Music TTML 抓取参考了 [kid141252010/SPlayer-Next](https://github.com/kid141252010/SPlayer-Next) 与 [am-ttml-fetch](https://github.com/kid141252010/am-ttml-fetch)（AGPL-3.0-or-later），完整许可证见 [LICENSE](LICENSE)。
