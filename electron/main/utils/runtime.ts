import { app } from "electron";
import path from "node:path";

/**
 * 是否以已打包形态运行
 *
 * 发行版把 electron 二进制替换成调用系统运行时的启动器时（Arch/pacman 包），
 * Electron 以「默认应用」身份加载 app.asar，`process.defaultApp` 为 true，
 * 于是 `app.isPackaged` 被误判为 false，所有按打包态解析的资源路径都会落到开发分支。
 * 这里额外用「入口路径是 app.asar」作为判据，覆盖该启动形态。
 * @returns 是否按打包态运行
 */
export const isPackaged = (): boolean =>
  app.isPackaged || (app.getAppPath?.()?.endsWith(".asar") ?? false);

/**
 * 随应用分发的资源根目录（native/、joc/、afp/ 所在目录）
 *
 * 系统 electron 形态下 `process.resourcesPath` 指向 electron 自身的 resources 目录，
 * 必须改用 app.asar 所在目录，否则原生模块会解析到不存在的位置。
 * @returns 资源根目录绝对路径
 */
export const resourcesRoot = (): string => {
  const override = process.env.SPLAYER_RESOURCES_PATH;
  if (override) return override;
  const appPath = app.getAppPath();
  if (app.isPackaged || appPath.endsWith(".asar")) return path.dirname(appPath);
  return path.join(process.cwd(), "resources");
};
