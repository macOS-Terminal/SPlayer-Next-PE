import type { Track } from "./player";

/** 歌单来源类型 */
export type PlaylistType = "local";

/** 歌单列表项 */
export interface PlaylistSummary {
  id: string;
  type: PlaylistType;
  title: string;
  description?: string;
  cover?: string;
  /** 用户手动设置的自定义封面（未设置时 cover 默认取首曲封面） */
  customCover?: string;
  trackCount: number;
  createTime: number;
  updateTime: number;
}

/** 完整歌单 */
export interface PlaylistDetail extends PlaylistSummary {
  tracks: Track[];
}

/** 创建歌单参数 */
export interface PlaylistCreateInput {
  type: PlaylistType;
  title: string;
  description?: string;
}

/** 更新歌单参数 */
export interface PlaylistUpdateInput {
  title?: string;
  description?: string;
  cover?: string;
}

/** 添加歌曲参数 */
export interface PlaylistAddTracksOptions {
  /** 是否按原顺序追加到歌单末尾（用于一键导入待播列表或 ZIP 导入） */
  append?: boolean;
}

/** ZIP 导出 / 导入参数 */
export interface PlaylistExportZipOptions {
  /** 是否排除本地音频文件，仅导出元数据与封面 */
  excludeLocalAudio?: boolean;
  /** 是否排除云盘歌曲音频文件 */
  excludeCloudAudio?: boolean;
}

/** ZIP 导出 / 导入结果 */
export interface PlaylistZipActionResult {
  canceled?: boolean;
  filePath?: string;
  playlist?: PlaylistSummary;
}

/** 旧版 renderer 歌单迁移记录 */
export interface LegacyPlaylistRecord {
  id: string;
  title: string;
  description?: string;
  cover?: string;
  trackIds: string[];
  createTime?: number;
  updateTime?: number;
}

/** renderer 可用的歌单 API */
export interface PlaylistApi {
  list: () => Promise<PlaylistSummary[]>;
  get: (id: string) => Promise<PlaylistDetail | null>;
  create: (input: PlaylistCreateInput) => Promise<PlaylistSummary>;
  update: (id: string, input: PlaylistUpdateInput) => Promise<PlaylistSummary | null>;
  remove: (id: string) => Promise<void>;
  addTracks: (
    id: string,
    items: Array<Track | string>,
    options?: PlaylistAddTracksOptions,
  ) => Promise<number>;
  removeTracks: (id: string, trackIds: string[]) => Promise<number>;
  reorderTracks: (id: string, trackIds: string[]) => Promise<boolean>;
  setCustomCover: (id: string) => Promise<PlaylistSummary | null>;
  clearCustomCover: (id: string) => Promise<PlaylistSummary | null>;
  exportZip: (id: string, options?: PlaylistExportZipOptions) => Promise<PlaylistZipActionResult>;
  importZip: () => Promise<PlaylistZipActionResult>;
  importLegacy: (records: LegacyPlaylistRecord[]) => Promise<void>;
  clear: () => Promise<void>;
}
