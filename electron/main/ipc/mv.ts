/**
 * MV 播放、评论与下载 IPC 注册
 */

import { ipcMain } from "electron";
import { coreLog } from "@main/utils/logger";
import {
  cancelMvDownload,
  downloadMv,
  getMvComments,
  getMvDetail,
  getMvUrl,
  installMvStreamHeaders,
  resolveTrackMvIds,
} from "@main/services/mv";
import type { MvDownloadRequest, MvPlatform, TrackMvLookupItem } from "@shared/types/mv";

/** 注册 MV 相关 IPC 通道并安装视频流防盗链请求头 */
export const registerMvIpc = (): void => {
  installMvStreamHeaders();

  ipcMain.handle("mv:getDetail", async (_evt, source: MvPlatform, mvId: string) => {
    try {
      return { ok: true, data: await getMvDetail(source, mvId) };
    } catch (error) {
      coreLog.warn(`[mv] getDetail failed (${source}:${mvId}):`, error);
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  ipcMain.handle(
    "mv:getUrl",
    async (_evt, source: MvPlatform, mvId: string, qualityKey?: string) => {
      try {
        const data = await getMvUrl(source, mvId, qualityKey);
        if (!data) return { ok: false, error: "未获取到可用视频直链" };
        return { ok: true, data };
      } catch (error) {
        coreLog.warn(`[mv] getUrl failed (${source}:${mvId}):`, error);
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  );

  ipcMain.handle(
    "mv:getComments",
    async (_evt, source: MvPlatform, mvId: string, page?: number, limit?: number) => {
      try {
        return { ok: true, data: await getMvComments(source, mvId, page, limit) };
      } catch (error) {
        coreLog.warn(`[mv] getComments failed (${source}:${mvId}):`, error);
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  );

  ipcMain.handle("mv:resolveTrackMvIds", async (_evt, items: TrackMvLookupItem[]) => {
    try {
      return await resolveTrackMvIds(items ?? []);
    } catch (error) {
      coreLog.warn("[mv] resolveTrackMvIds failed:", error);
      return {};
    }
  });

  ipcMain.handle("mv:download", async (_evt, req: MvDownloadRequest) => {
    try {
      return await downloadMv(req);
    } catch (error) {
      coreLog.warn("[mv] download failed:", error);
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  ipcMain.handle("mv:cancelDownload", (_evt, taskId: string) => {
    cancelMvDownload(taskId);
  });
};
