import { ipcMain } from "electron";
import type { Track } from "@shared/types/player";
import type {
  LegacyPlaylistRecord,
  PlaylistAddTracksOptions,
  PlaylistCreateInput,
  PlaylistExportZipOptions,
  PlaylistUpdateInput,
} from "@shared/types/playlist";
import {
  addPlaylistTracks,
  clearPlaylists,
  createPlaylist,
  deletePlaylist,
  getPlaylist,
  getPlaylists,
  importLegacyPlaylists,
  removePlaylistTracks,
  reorderPlaylistTracks,
  setPlaylistCustomCover,
  updatePlaylist,
} from "@main/database/playlists";
import {
  exportPlaylistZipDialog,
  importPlaylistZipDialog,
  pickAndSetPlaylistCover,
} from "@main/services/playlistArchive";

/** 注册统一歌单 IPC */
export const registerPlaylistIpc = (): void => {
  ipcMain.handle("playlist:list", getPlaylists);
  ipcMain.handle("playlist:get", (_event, id: string) => getPlaylist(id));
  ipcMain.handle("playlist:create", (_event, input: PlaylistCreateInput) => createPlaylist(input));
  ipcMain.handle("playlist:update", (_event, id: string, input: PlaylistUpdateInput) =>
    updatePlaylist(id, input),
  );
  ipcMain.handle("playlist:remove", (_event, id: string) => deletePlaylist(id));
  ipcMain.handle(
    "playlist:addTracks",
    (_event, id: string, items: Array<Track | string>, options?: PlaylistAddTracksOptions) =>
      addPlaylistTracks(id, items, options),
  );
  ipcMain.handle("playlist:removeTracks", (_event, id: string, trackIds: string[]) =>
    removePlaylistTracks(id, trackIds),
  );
  ipcMain.handle("playlist:reorderTracks", (_event, id: string, trackIds: string[]) =>
    reorderPlaylistTracks(id, trackIds),
  );
  ipcMain.handle("playlist:setCustomCover", (_event, id: string) => pickAndSetPlaylistCover(id));
  ipcMain.handle("playlist:clearCustomCover", (_event, id: string) =>
    setPlaylistCustomCover(id, null),
  );
  ipcMain.handle("playlist:exportZip", (_event, id: string, options?: PlaylistExportZipOptions) =>
    exportPlaylistZipDialog(id, {
      excludeLocalAudio: options?.excludeLocalAudio === true,
      excludeCloudAudio: options?.excludeCloudAudio === true,
    }),
  );
  ipcMain.handle("playlist:importZip", () => importPlaylistZipDialog());
  ipcMain.handle("playlist:importLegacy", (_event, records: LegacyPlaylistRecord[]) =>
    importLegacyPlaylists(records),
  );
  ipcMain.handle("playlist:clear", clearPlaylists);
};
