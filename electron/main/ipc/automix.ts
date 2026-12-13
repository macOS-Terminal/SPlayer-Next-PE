import { readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { app, ipcMain } from "electron";
import { automixCacheDir } from "@main/utils/paths";
import {
  cancelAutoMixDownload,
  getAutoMixComponentStatus,
  installAutoMixComponents,
} from "@main/services/automix/components";
import type { AutoMixComponentId } from "@shared/types/automix";

/** 注册只在用户操作时下载的 AutoMix 组件管理接口 */
export const registerAutoMixIpc = (): void => {
  ipcMain.handle("automix:getStatus", () => getAutoMixComponentStatus());
  ipcMain.handle("automix:download", (_event, id: AutoMixComponentId) =>
    installAutoMixComponents(id),
  );
  ipcMain.handle("automix:cancelDownload", () => cancelAutoMixDownload());
  app.on("before-quit", () => {
    cancelAutoMixDownload();
    // 分离窗口每对数十 MB，只清理本次会话的临时目录；跨会话复用的分离缓存按配额自行淘汰
    try {
      for (const name of readdirSync(automixCacheDir)) {
        if (name === "stems") continue;
        rmSync(path.join(automixCacheDir, name), { recursive: true, force: true });
      }
    } catch {}
  });
};
