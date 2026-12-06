import { resolve } from "path";
import { execSync } from "child_process";
import { defineConfig } from "vite";
import UnoCSS from "unocss/vite";
import vue from "@vitejs/plugin-vue";
import AutoImport from "unplugin-auto-import/vite";
import Icons from "unplugin-icons/vite";
import IconsResolver from "unplugin-icons/resolver";
import { FileSystemIconLoader } from "unplugin-icons/loaders";
import RekaResolver from "reka-ui/resolver";
import Components from "unplugin-vue-components/vite";
import pkg from "./package.json" with { type: "json" };

/** 获取当前 git 提交 */
const getGitCommit = (): string => {
  try {
    return execSync("git rev-parse HEAD").toString().trim().slice(0, 7) || "unknown";
  } catch {
    return "unknown";
  }
};

/** 获取当前 git 提交日期 */
const getGitDate = (): string => {
  try {
    return execSync("git log -1 --format=%cI").toString().trim() || "unknown";
  } catch {
    return "unknown";
  }
};

export default defineConfig({
  root: ".",
  base: "./",
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    __APP_REPO_URL__: JSON.stringify(pkg.repository.url),
    __APP_REPO_NAME__: JSON.stringify(pkg.productName),
    __APP_AUTHOR__: JSON.stringify(pkg.author.name),
    __APP_HOMEPAGE__: JSON.stringify(pkg.homepage),
    __APP_AUTHOR_URL__: JSON.stringify(pkg.author.url),
    __COMMIT_HASH__: JSON.stringify(getGitCommit()),
    __COMMIT_DATE__: JSON.stringify(getGitDate()),
  },
  resolve: {
    alias: {
      "@": resolve(__dirname, "src"),
      "@shared": resolve(__dirname, "shared"),
      "@windows": resolve(__dirname, "windows"),
      "@root": resolve(__dirname),
    },
  },
  plugins: [
    vue(),
    UnoCSS(),
    AutoImport({
      imports: ["vue", "pinia", "vue-router", "@vueuse/core", "vue-i18n"],
      eslintrc: {
        enabled: false,
      },
    }),
    Icons({
      compiler: "vue3",
      scale: 1,
      customCollections: {
        sp: FileSystemIconLoader("./src/assets/icons"),
      },
    }),
    Components({
      dirs: ["src/components"],
      dts: false,
      resolvers: [RekaResolver(), IconsResolver({ prefix: "icon", customCollections: ["sp"] })],
    }),
  ],
  optimizeDeps: {
    entries: ["index.html", "src/components/**/*.vue"],
    include: [
      "reka-ui",
      "@pixi/app",
      "@pixi/core",
      "@pixi/display",
      "@pixi/filter-blur",
      "@pixi/filter-bulge-pinch",
      "@pixi/filter-color-matrix",
      "@pixi/sprite",
      "@applemusic-like-lyrics/core > bezier-easing",
    ],
    exclude: ["@applemusic-like-lyrics/core"],
  },
  build: {
    outDir: resolve(__dirname, "android/app/src/main/assets/web"),
    assetsDir: "assets",
    emptyOutDir: true,
    target: "es2020",
    sourcemap: false,
    minify: "esbuild",
    modulePreload: { polyfill: false },
    reportCompressedSize: false,
    rolldownOptions: {
      input: {
        index: resolve(__dirname, "index.html"),
      },
    },
  },
  // 只打包 Android 需要的字体与图标，排除 Windows/macOS 专用资源
  publicDir: resolve(__dirname, "android/app/src/main/assets/public"),
});
