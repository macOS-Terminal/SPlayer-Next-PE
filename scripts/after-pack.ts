import { type AfterPackContext, Arch } from "electron-builder";
import { join } from "path";
import { chmod, readdir, rm, symlink, writeFile } from "node:fs/promises";

let hasWarnedCleanupOnce = false;
const printCleanupWarningOnce = () => {
  if (!hasWarnedCleanupOnce) {
    hasWarnedCleanupOnce = true;
    console.warn(
      `[AfterPack] 部分文件清理失败。这不会影响 App 构建和运行，但可能导致包体积略大于预期。`,
    );
  }
};

const tryRm = async (path: string, options?: object): Promise<void> => {
  try {
    await rm(path, options);
  } catch (error: any) {
    printCleanupWarningOnce();
    console.warn(`[AfterPack] 清理失败 "${path}": ${error.message}`);
  }
};

const afterPack = async (context: AfterPackContext): Promise<void> => {
  const resourceDir = join(
    context.appOutDir,
    context.packager.platform.name === "mac"
      ? `${context.packager.appInfo.productFilename}.app/Contents/Resources`
      : "resources",
  );

  await Promise.all([
    trimBetterSqlite3(resourceDir, context),
    trimFontListLibs(resourceDir, context),
  ]);

  // Arch 包使用系统 electron 运行时，剔除内置 Chromium
  if (context.targets.some((target) => target.name === "pacman")) {
    await convertToSystemElectron(
      context.appOutDir,
      (context.packager.platformSpecificBuildOptions as { executableArgs?: string[] })
        .executableArgs ?? [],
    );
  }
};

/**
 * Arch Linux 的 electron 包把运行时装在 /usr/lib/electron，
 * 应用包只保留自己的 resources/app.asar，运行时由系统 electron 提供
 */
const SYSTEM_ELECTRON_LIB = "/usr/lib/electron";

/**
 * 应用安装目录，与 electron-builder 的 productName 保持一致
 */
const APP_DIR_NAME = "SPlayer-Next";

/**
 * 应用最终的安装目录
 */
const INSTALL_DIR = `/opt/${APP_DIR_NAME}`;

/**
 * electron 运行时文件清单，打包 system-wide 包时全部剔除，只保留应用自身资源
 */
const RUNTIME_ENTRIES = [
  "chrome-sandbox",
  "chrome_crashpad_handler",
  "chrome_100_percent.pak",
  "chrome_200_percent.pak",
  "icudtl.dat",
  "libffmpeg.so",
  "libvk_swiftshader.so",
  "libvulkan.so.1",
  "resources.pak",
  "snapshot_blob.bin",
  "v8_context_snapshot.bin",
  "vk_swiftshader_icd.json",
  "locales",
  // Chromium 的第三方许可全文（约 20 MB）：运行时由系统 electron 包分发，
  // 应用目录再带一份等于白占 19.77 MiB 安装体积
  "LICENSES.chromium.html",
];

/**
 * 校验 resources 下存在 app.asar，system-wide 包缺少它无法启动
 * @param appDir - 应用安装目录
 * @returns 校验是否通过
 */
const hasAppAsar = async (appDir: string): Promise<boolean> => {
  try {
    const entries = await readdir(join(appDir, "resources"));
    return entries.some((entry) => entry.startsWith("app.asar"));
  } catch {
    return false;
  }
};

/**
 * 将 Linux 打包产物转换为 Arch system-wide electron 形态
 *
 * 运行时改为依赖系统 electron 包，应用目录只保留 resources 与原生模块，
 * 避免每个应用都塞一份完整 Chromium 运行时
 * @param appOutDir - electron-builder 产出的应用目录
 * @param executableArgs - electron-builder 配置里的启动参数（替换二进制后需自行透传）
 */
const convertToSystemElectron = async (
  appOutDir: string,
  executableArgs: string[],
): Promise<void> => {
  if (!(await hasAppAsar(appOutDir))) {
    console.warn("[AfterPack] 未找到 resources/app.asar，跳过 system-wide 转换");
    return;
  }

  for (const entry of RUNTIME_ENTRIES) {
    await rm(join(appOutDir, entry), { recursive: true, force: true });
  }

  // 启动器在安装后才执行，因此使用固定的安装路径而非打包期目录
  // executableArgs 由 electron-builder 配置提供（--class 用于对齐 desktopName / StartupWMClass），
  // 替换二进制后 electron-builder 不再生成启动器，这里必须自己带上
  const extraArgs = executableArgs.map((arg) => ` ${arg}`).join("");
  const launcher = `#!/bin/sh
# 启动系统提供的 electron 运行时，加载同目录 resources/app.asar
exec ${SYSTEM_ELECTRON_LIB}/electron${extraArgs} "${INSTALL_DIR}/resources/app.asar" "$@"
`;
  const launcherPath = join(appOutDir, APP_DIR_NAME);
  try {
    await writeFile(launcherPath, launcher, "utf8");
    await chmod(launcherPath, 0o755);
  } catch (error) {
    console.warn(`[AfterPack] 写入 system-wide 启动器失败: ${(error as Error).message}`);
    return;
  }

  // 保留 electron 文件名软链，兼容按原路径查找可执行文件的调用方
  try {
    await symlink(`${SYSTEM_ELECTRON_LIB}/electron`, join(appOutDir, "electron"));
  } catch {
    // 软链接已存在时忽略
  }

  console.log(`[AfterPack] 已转换为 system-wide electron 形态: ${appOutDir}`);
};

const trimBetterSqlite3 = async (resourceDir: string, context: AfterPackContext) => {
  const dir = join(resourceDir, "app.asar.unpacked/node_modules/better-sqlite3/");
  const allPlatform = ["win32", "darwin", "linux", "linuxmusl"];
  const allArch = ["x64", "arm64"];
  const keepPlatform = new Set<string>([context.electronPlatformName]); // 暂时不考虑 linuxmusl
  const keepArch = new Set<string>();

  switch (context.arch) {
    case Arch.x64:
      keepArch.add("x64");
      break;
    case Arch.arm64:
      keepArch.add("arm64");
      break;
    case Arch.universal:
      keepArch.add("x64");
      keepArch.add("arm64");
      break;
    default:
      printCleanupWarningOnce();
      console.error("[AfterPack] 未知架构: " + context.arch);
      return;
  }

  const deletePromises: Promise<void>[] = [];
  for (const platform of allPlatform) {
    for (const arch of allArch) {
      if (keepPlatform.has(platform) && keepArch.has(arch)) continue;
      const fileName = `${platform}-${arch}`;
      deletePromises.push(
        tryRm(join(dir, "prebuilds", `${fileName}.node`), { force: true }),
        tryRm(join(dir, "lib", `${fileName}.js`), { force: true }),
      );
    }
  }

  await Promise.all(deletePromises);
};

const trimFontListLibs = async (resourceDir: string, context: AfterPackContext) => {
  const dir = join(resourceDir, "app.asar.unpacked/node_modules/font-list/libs/");
  const allPlatform = ["win32", "darwin", "linux"];
  const keepPlatform = new Set<string>([context.electronPlatformName]);

  const deletePromises: Promise<void>[] = [];
  for (const platform of allPlatform) {
    if (keepPlatform.has(platform)) continue;
    deletePromises.push(tryRm(join(dir, platform), { recursive: true, force: true }));
  }

  await Promise.all(deletePromises);
};

export default afterPack;
