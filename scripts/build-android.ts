import { execFileSync, execSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const androidDir = join(rootDir, "android");
const webOutDir = join(androidDir, "app/src/main/assets/web");

/**
 * 判断是否走 release 构建
 * @param args - 命令行参数
 * @returns 是否为 release
 */
const isRelease = (args: string[]): boolean => !args.includes("--debug");

/**
 * 在仓库根目录执行命令
 * @param command - 可执行文件
 * @param args - 命令参数
 */
const run = (command: string, args: string[]): void => {
  execFileSync(command, args, { cwd: rootDir, stdio: "inherit" });
};

/**
 * 构建渲染层 Web 产物到 Android assets 目录
 */
const buildWeb = (): void => {
  console.log("[BuildAndroid] 构建渲染层 Web 产物");
  const vite = join(rootDir, "node_modules/.bin/vite");
  if (!existsSync(vite)) throw new Error("未找到 vite，请先安装依赖");
  run(vite, ["build", "--config", join(rootDir, "vite.android.config.ts")]);
};

/**
 * 复制渲染层依赖的静态资源
 * public 目录已在 vite 配置中作为 publicDir 使用，此处无需重复拷贝
 */
const copyStaticAssets = (): void => {
  const publicAssets = join(androidDir, "app/src/main/assets/public");
  if (!existsSync(publicAssets)) {
    throw new Error(`缺少 Android 静态资源目录: ${publicAssets}`);
  }
};

/**
 * 调用 Gradle 构建 APK
 * @param release - 是否构建 release 包
 */
const buildApk = (release: boolean): void => {
  console.log(`[BuildAndroid] 构建 ${release ? "release" : "debug"} APK`);
  const task = release ? "assembleRelease" : "assembleDebug";
  // 经 sh 调用避免依赖 gradlew 的可执行位，部分 checkout 环境会丢失该权限
  const command = process.platform === "win32" ? `gradlew.bat ${task}` : `sh ./gradlew ${task}`;
  execSync(command, {
    cwd: androidDir,
    stdio: "inherit",
    env: { ...process.env, ANDROID_HOME: process.env.ANDROID_HOME ?? "" },
  });
};

/**
 * 输出 APK 路径，便于 CI 收集产物
 */
const reportArtifacts = (): void => {
  const outputs = join(androidDir, "app/build/outputs/apk");
  if (!existsSync(outputs)) return;
  for (const variant of ["release", "debug"]) {
    const dir = join(outputs, variant);
    if (!existsSync(dir)) continue;
    for (const file of execSync(`ls -1 "${dir}" 2>/dev/null || true`, { encoding: "utf8" })
      .split("\n")
      .filter(Boolean)) {
      console.log(`[BuildAndroid] 产物: ${join(dir, file)}`);
    }
  }
};

const release = isRelease(process.argv.slice(2));

// 先清理上一次产物，避免把旧 Web 资源带进 APK
if (existsSync(webOutDir)) rmSync(webOutDir, { recursive: true, force: true });

buildWeb();
copyStaticAssets();
buildApk(release);
reportArtifacts();
