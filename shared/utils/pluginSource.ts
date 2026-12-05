/**
 * 插件来源的角色判定
 *
 * `musicSearch` 这一个动作同时承担了「独立曲库入口」与「为其他来源补充元数据」两种语义，
 * 只看动作会把纯歌词/纯元数据插件（例如只声明 musicSearch + musicLyric 的 TTML 歌词源）
 * 误当成搜索页里的可播放音源。这里统一收口判定，供搜索页、主进程搜索入口和插件详情页复用。
 */

import type { SourceCapability } from "@shared/types/plugin";

/**
 * 是否是真正的独立曲库来源
 *
 * 需要同时满足：显式声明 `kind: "library"`（或未声明）、支持搜索、且能产出可播放地址。
 * 缺少 `musicUrl` 的源即使声明了 `musicSearch` 也只算元数据来源，搜出来的曲目无法播放。
 * @param capability - 插件注册的单个源能力
 * @returns 可出现在「插件」音源入口时为 true
 */
export const isPlayablePluginSource = (capability?: SourceCapability | null): boolean =>
  !!capability &&
  capability.kind !== "metadata" &&
  capability.actions.includes("musicSearch") &&
  capability.actions.includes("musicUrl");

/**
 * 是否是可参与元数据匹配（补歌词/封面/评论/匹配候选）的来源
 * @param capability - 插件注册的单个源能力
 * @returns 支持 musicSearch 时为 true
 */
export const isMetadataPluginSource = (capability?: SourceCapability | null): boolean =>
  !!capability && capability.actions.includes("musicSearch");

/**
 * 是否是提供音频地址的源（详情页「音源」标签用）
 *
 * 与 {@link isPlayablePluginSource} 的区别：这类源不需要 `musicSearch`，
 * 典型的例子是只注册 `musicUrl`、由宿主内置平台匹配后回调取址的解锁类插件。
 * @param capability - 插件注册的单个源能力
 * @returns 能产出播放地址时为 true
 */
export const isAudioPluginSource = (capability?: SourceCapability | null): boolean =>
  !!capability && capability.actions.includes("musicUrl");
