/**
 * 数字专辑多封面 IPC
 */

import { ipcMain } from "electron";
import { resolveAlbumCovers } from "@main/services/albumCovers";
import type { Track } from "@shared/types/player";

/** 注册数字专辑封面查询接口 */
export const registerAlbumCoversIpc = (): void => {
  ipcMain.handle("albumCovers:get", (_evt, track: Track) => resolveAlbumCovers(track));
};
