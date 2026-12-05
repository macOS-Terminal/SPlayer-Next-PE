/**
 * Matugen 配色 IPC
 */

import { ipcMain } from "electron";
import { readMatugenColor, startMatugenWatch, stopMatugenWatch } from "@main/services/matugen";

export const registerMatugenIpc = (): void => {
  ipcMain.handle("matugen:read", (_event, custom?: string) => readMatugenColor(custom));
  ipcMain.handle("matugen:start", (_event, custom?: string) => {
    startMatugenWatch(custom);
    return { success: true as const };
  });
  ipcMain.handle("matugen:stop", () => {
    stopMatugenWatch();
    return { success: true as const };
  });
};
