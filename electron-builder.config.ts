import type { Configuration } from "electron-builder";
import { readFileSync } from "node:fs";
import path from "node:path";
import { SUPPORTED_AUDIO_EXTENSIONS } from "./shared/utils/audioFile";

/** 音频后缀注册为文件关联 */
const fileAssociations = [...SUPPORTED_AUDIO_EXTENSIONS].map((extension) => {
  const ext = extension.slice(1);
  return {
    ext,
    description: `${ext.toUpperCase()} Audio File`,
    role: "Viewer" as const,
  };
});

const packageVersion = JSON.parse(readFileSync("package.json", "utf8")).version as string;
const prereleaseChannel = /-(beta|nightly|dev)(?:[.\d]|$)/.exec(packageVersion)?.[1];
// dev 构建只作为 Actions 产物，走 Nightly 通道更新
const inferredUpdateChannel =
  prereleaseChannel === "dev" ? "nightly" : (prereleaseChannel ?? "latest");
const updateChannel = process.env.UPDATE_CHANNEL ?? inferredUpdateChannel;

if (updateChannel !== "latest" && updateChannel !== "beta" && updateChannel !== "nightly") {
  throw new Error(`不支持的更新通道: ${updateChannel}`);
}
if (packageVersion.includes("-") && !prereleaseChannel) {
  throw new Error(`不支持的预发布版本格式: ${packageVersion}`);
}
if (updateChannel !== inferredUpdateChannel) {
  throw new Error(`版本 ${packageVersion} 与更新通道 ${updateChannel} 不匹配`);
}

const LINUX_PACKAGE_NAME = "splayer-next-pe";
const LINUX_ARTIFACT_NAME = `${LINUX_PACKAGE_NAME}-\${version}-\${arch}.\${ext}`;
/** Arch 包使用 fpm 原生扩展名 .pkg.tar.zst，不走通用 ${ext} */
const PACMAN_ARTIFACT_NAME = `${LINUX_PACKAGE_NAME}-\${version}-\${arch}.pkg.tar.zst`;
/** Linux 打包冲突声明（与原版及 AUR 同名包互斥安装） */
const LINUX_CONFLICTS_FPM_ARGS = [
  "--conflicts",
  "splayer-next",
  "--conflicts",
  "splayer-next-bin",
  "--conflicts",
  "splayer-next-git",
];

/** Linux .desktop 元数据（保持 desktopName/StartupWMClass 不变以兼容桌面图标匹配，应用显示名统一为 SPlayer Next Pro） */
const LINUX_DESKTOP_ENTRY = {
  Name: "SPlayer Next Pro",
  "Name[zh_CN]": "SPlayer Next Pro",
  GenericName: "Music Player",
  "GenericName[zh_CN]": "音乐播放器",
  StartupWMClass: "top.imsyy.splayer_next",
  MimeType: "x-scheme-handler/orpheus;",
};

const config: Configuration = {
  appId: "top.imsyy.splayer-next",
  productName: "SPlayer-Next",
  copyright: "Copyright © 2024-2026 imsyy / macOS终端",
  directories: { buildResources: "public" },
  fileAssociations,
  afterPack: "./scripts/after-pack.ts",
  afterAllArtifactBuild: "./scripts/after-all-artifact-build.ts",
  compression: "maximum",
  generateUpdatesFilesForAllChannels: true,
  files: [
    "public/**",
    "out/main/**",
    "out/preload/**",
    "out/renderer/**",
    "!**/.vscode/*",
    "!src/**",
    "!native/**",
    "!scripts/**",
    "!electron/**",
    "!shared/**",
    "!electron.vite.config.{js,ts,mjs,cjs}",
    "!electron-builder.config.{js,ts,mjs,cjs}",
    "!uno.config.{js,ts,mjs,cjs}",
    "!{.eslintcache,eslint.config.mjs,auto-eslint.mjs,.prettierignore,.prettierrc.yaml,dev-app-update.yml,CHANGELOG.md,README.md}",
    "!{components.d.ts,auto-imports.d.ts}",
    "!{.env,.env.*,.npmrc,pnpm-lock.yaml}",
    "!{tsconfig.json,tsconfig.node.json,tsconfig.web.json}",
    "!**/*.{d.ts,ts,map,md}",
    "!**/{CHANGELOG,README,readme}*",
    "!**/node_modules/better-sqlite3/{deps,src}/**",
  ],
  // 保留的语言
  electronLanguages: ["zh-CN", "en-US"],
  asarUnpack: ["public/**"],
  extraResources: [
    {
      from: "resources/joc",
      to: "joc",
      filter: ["*.jochrtf", "JOC-NOTICE.md"],
    },
    {
      from: path.resolve(process.env.CARGO_TARGET_DIR ?? "target", "release"),
      to: "native",
      filter: [process.platform === "win32" ? "vocal-worker.exe" : "vocal-worker"],
    },
    {
      from: "native/audio-engine",
      to: "native",
      filter: ["audio-engine.node"],
    },
    {
      from: "native/audio-capture",
      to: "native",
      filter: ["*.node"],
    },
    {
      from: "resources/afp",
      to: "afp",
      filter: ["afp.mjs", "afp.wasm.mjs"],
    },
    {
      from: "native/media-ctrl",
      to: "native",
      filter: ["*.node"],
    },
    {
      from: "native/taskbar-lyric",
      to: "native",
      filter: ["*.node"],
    },
    {
      from: "native/taskbar-thumbnail",
      to: "native",
      filter: ["*.node"],
    },
    {
      from: "native/opencc",
      to: "native",
      filter: ["*.node"],
    },
  ],
  extraFiles: [
    {
      from: "LICENSE",
      to: "LICENSE",
    },
  ],
  win: {
    executableName: "SPlayer-Next",
    icon: "public/icons/logo.ico",
    artifactName: "${productName}-${version}-${arch}-portable.${ext}",
    forceCodeSigning: false,
    target: ["nsis", "zip"],
    protocols: [{ name: "Orpheus Protocol", schemes: ["orpheus"] }],
  },
  nsis: {
    oneClick: false,
    guid: "top.imsyy.splayer-next",
    installerIcon: "public/icons/logo.ico",
    uninstallerIcon: "public/icons/logo.ico",
    installerHeader: "build/installer/header.bmp",
    installerSidebar: "build/installer/sidebar.bmp",
    uninstallerSidebar: "build/installer/sidebar.bmp",
    include: "build/installer/installer.nsh",
    installerLanguages: ["en_US", "zh_CN"],
    artifactName: "${productName}-${version}-${arch}-setup.${ext}",
    shortcutName: "SPlayer Next Pro",
    uninstallDisplayName: "SPlayer Next Pro",
    createDesktopShortcut: "always",
    allowElevation: true,
    allowToChangeInstallationDirectory: true,
    license: "build/license.txt",
  },
  mac: {
    executableName: "SPlayer-Next",
    icon: "public/icons/icon.icns",
    artifactName: "${productName}-${version}-${arch}.${ext}",
    identity: null,
    hardenedRuntime: false,
    notarize: false,
    darkModeSupport: true,
    category: "public.app-category.music",
    entitlementsInherit: "public/entitlements.mac.plist",
    extraResources: [{ from: "resources/mac", to: ".", filter: ["*.lproj/InfoPlist.strings"] }],
    extendInfo: {
      CFBundleDisplayName: "SPlayer Next Pro",
      CFBundleName: "SPlayer Next Pro",
      NSCameraUsageDescription: "Application requests access to the device's camera.",
      NSMicrophoneUsageDescription: "Use the microphone to identify music playing nearby.",
      NSAudioCaptureUsageDescription: "Capture system audio to identify music playing on this Mac.",
      NSDocumentsFolderUsageDescription:
        "Application requests access to the user's Documents folder.",
      NSDownloadsFolderUsageDescription:
        "Application requests access to the user's Downloads folder.",
      CFBundleURLTypes: [{ CFBundleURLName: "Orpheus Protocol", CFBundleURLSchemes: ["orpheus"] }],
    },
    target: ["dmg", "zip"],
  },
  dmg: {
    artifactName: "${productName}-${version}-${arch}.${ext}",
  },
  linux: {
    executableName: "SPlayer-Next",
    executableArgs: ["--class=top.imsyy.splayer_next"],
    icon: "public/icons/favicon-512x512.png",
    artifactName: LINUX_ARTIFACT_NAME,
    maintainer: "macOS-Terminal",
    category: "Audio;Music;AudioVideo;",
    // Arch 包必须独立构建：它会把应用目录改造成 system-wide electron 形态，
    // 与其它 target 共用 appOutDir 时会把 deb/rpm/AppImage/tar.gz 一起改坏
    target: ["AppImage", "deb", "rpm", "tar.gz"],
    syncDesktopName: true,
    desktop: {
      entry: LINUX_DESKTOP_ENTRY,
    },
  },
  appImage: {
    artifactName: LINUX_ARTIFACT_NAME,
    desktop: { entry: LINUX_DESKTOP_ENTRY },
  },
  deb: {
    artifactName: LINUX_ARTIFACT_NAME,
    packageName: LINUX_PACKAGE_NAME,
    fpm: LINUX_CONFLICTS_FPM_ARGS,
    desktop: { entry: LINUX_DESKTOP_ENTRY },
  },
  rpm: {
    artifactName: LINUX_ARTIFACT_NAME,
    packageName: LINUX_PACKAGE_NAME,
    fpm: LINUX_CONFLICTS_FPM_ARGS,
    desktop: { entry: LINUX_DESKTOP_ENTRY },
  },
  deb: {
    depends: [
      "libgtk-3-0",
      "libnotify4",
      "libnss3",
      "libxss1",
      "libxtst6",
      "xdg-utils",
      "libatspi2.0-0",
      "libuuid1",
      "libsecret-1-0",
      "libpipewire-0.3-0t64 | libpipewire-0.3-0",
    ],
  },
  rpm: {
    fpm: ["--depends", "libpipewire-0.3.so.0()(64bit)"],
  },
  pacman: {
    artifactName: PACMAN_ARTIFACT_NAME,
    packageName: LINUX_PACKAGE_NAME,
    fpm: LINUX_CONFLICTS_FPM_ARGS,
    desktop: { entry: LINUX_DESKTOP_ENTRY },
    // Arch 官方仓库统一使用 zstd，产物为 .pkg.tar.zst
    compression: "zstd",
    depends: [
      // 运行时由系统 electron 包提供，应用只携带自身资源
      "electron",
      "gtk3",
      "libnotify",
      "nss",
      "libxss",
      "libxtst",
      "xdg-utils",
      "at-spi2-core",
      "libsecret",
      "libpipewire",
    ],
  },
  npmRebuild: false,
  electronDownload: {
    mirror: "https://npmmirror.com/mirrors/electron/",
  },
  publish: {
    provider: "github",
    owner: "macOS-Terminal",
    repo: "SPlayer-Next-PE",
    channel: updateChannel,
  },
};

export default config;
