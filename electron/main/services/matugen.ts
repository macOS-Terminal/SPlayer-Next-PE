/**
 * Matugen 配色桥
 *
 * 读取 Matugen 输出文件中的种子色（优先 `seed` / `source_color`，兼容 DMS 记录与纯色文本），
 * 并在启用时自动维护 Matugen 模板配置、持续监听文件变化推送到渲染进程
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { BrowserWindow } from "electron";

/** 轮询间隔（ms）：Matugen 每次整文件原子替换，轮询比 fs.watch 更可靠 */
const POLL_INTERVAL_MS = 1_000;

/** 模板标识 */
const TEMPLATE_MARKER = "[templates.splayer-next]";

/** 默认模板内容 */
const TEMPLATE_CONTENT = [
  "{",
  '  "seed": "{{colors.source_color.default.hex}}",',
  '  "primary": "{{colors.primary.default.hex}}",',
  '  "mode": "{{mode}}",',
  '  "generatedBy": "splayer-next/matugen-next"',
  "}",
  "",
].join("\n");

/** 用户主目录 */
const homeDir = (): string => {
  try {
    return homedir() || process.env.HOME || process.env.USERPROFILE || ".";
  } catch {
    return process.env.HOME || process.env.USERPROFILE || ".";
  }
};

/** 展开路径开头的波浪号 */
const expandHome = (value: string): string => {
  const home = homeDir();
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) return join(home, value.slice(2));
  return value;
};

/** 跨平台配置根目录，对应 Rust `dirs::config_dir()` */
const configBase = (): string => {
  const home = homeDir();
  if (process.platform === "win32") return process.env.APPDATA || join(home, "AppData", "Roaming");
  if (process.platform === "darwin") return join(home, "Library", "Application Support");
  return process.env.XDG_CONFIG_HOME || join(home, ".config");
};

/** 跨平台缓存根目录，对应 Rust `dirs::cache_dir()` */
const cacheBase = (): string => {
  const home = homeDir();
  if (process.platform === "win32") {
    return process.env.LOCALAPPDATA || join(home, "AppData", "Local");
  }
  if (process.platform === "darwin") return join(home, "Library", "Caches");
  return process.env.XDG_CACHE_HOME || join(home, ".cache");
};

/** 本桥默认输出的 Matugen 种子色文件 */
const defaultOutputFile = (): string => join(cacheBase(), "matugen", "splayer-next.json");

/** DMS 记录的最近 Matugen 种子色文件 */
const dmsSeedsFile = (): string => join(cacheBase(), "dms", "matugen-seeds.json");

/** 默认候选颜色文件（按优先级） */
export const matugenCandidates = (custom?: string): string[] => {
  const list: string[] = [];
  const trimmed = custom?.trim();
  if (trimmed) list.push(expandHome(trimmed));
  list.push(
    defaultOutputFile(),
    dmsSeedsFile(),
    join(cacheBase(), "matugen", "colors.json"),
    join(configBase(), "matugen", "colors.json"),
    join(configBase(), "matugen", "primary.txt"),
  );
  return [...new Set(list)];
};

/** 校验并归一化 `#rrggbb` / `#rgb` */
const normalizeHex = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const text = value.trim();
  const full = text.match(/#([0-9a-f]{6})\b/i);
  if (full) return `#${full[1].toLowerCase()}`;
  const short = text.match(/^#([0-9a-f])([0-9a-f])([0-9a-f])$/i);
  if (short) {
    return `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`.toLowerCase();
  }
  return null;
};

/** 判断是否为可读常规文件 */
const isRegularFile = (filePath: string): boolean => {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
};

/** 转为 TOML 单引号字面量 */
const tomlLiteral = (value: string): string => `'${value.replace(/'/g, "''")}'`;

/**
 * 确保 Matugen 模板文件及 `config.toml` 引用就绪（已存在则幂等跳过，异常不抛出）
 * @param customOutputFile - 自定义种子色输出路径
 */
export const ensureMatugenConfig = (customOutputFile?: string): void => {
  const matugenDir = join(configBase(), "matugen");
  const templatePath = join(matugenDir, "templates", "splayer-next.json");
  const configPath = join(matugenDir, "config.toml");
  const outputFile = customOutputFile?.trim()
    ? expandHome(customOutputFile.trim())
    : defaultOutputFile();

  try {
    mkdirSync(dirname(templatePath), { recursive: true });
    const existingTemplate = existsSync(templatePath) ? readFileSync(templatePath, "utf8") : null;
    if (existingTemplate !== TEMPLATE_CONTENT) {
      writeFileSync(templatePath, TEMPLATE_CONTENT, "utf8");
    }

    const configText = existsSync(configPath) ? readFileSync(configPath, "utf8") : "";
    const hasTemplate = configText.includes(TEMPLATE_MARKER);
    const hasConfigSection = /^[ \t]*\[config\]/m.test(configText);
    if (!hasTemplate || !hasConfigSection) {
      mkdirSync(dirname(configPath), { recursive: true });
      if (configText) {
        const backupPath = `${configPath}.bak-matugen-next`;
        if (!existsSync(backupPath)) {
          writeFileSync(backupPath, configText, "utf8");
        }
      }
      let next = configText;
      if (!hasConfigSection) next = `[config]\n${next}`;
      if (!hasTemplate) {
        const block = [
          "",
          "# --- 由 SPlayer-Next 自动添加 ---",
          TEMPLATE_MARKER,
          `input_path = ${tomlLiteral(templatePath)}`,
          `output_path = ${tomlLiteral(outputFile)}`,
          "",
        ].join("\n");
        next = `${next.replace(/[ \t\r\n]*$/, "")}\n${block}`;
      }
      writeFileSync(configPath, next, "utf8");
    }

    mkdirSync(dirname(outputFile), { recursive: true });
  } catch {
    /* 权限受限或用户自定义只读配置时不阻断读取流程 */
  }
};

/**
 * 从文件内容中提取种子色（优先 `seed` / `source_color`，其次 DMS 记录与 `primary`）
 * @param content - 文件文本
 * @returns 十六进制颜色；无法识别返回 null
 */
export const extractMatugenColor = (content: string): string | null => {
  const text = content.trim();
  if (!text) return null;
  if (text.startsWith("{")) {
    try {
      const data = JSON.parse(text) as Record<string, unknown>;
      // 1. 优先读取种子色（SPlayer 内部 M3 引擎需要原始种子色而非已提亮的 primary）
      for (const key of ["seed", "sourceColor", "source_color"]) {
        const hex = normalizeHex(data[key]);
        if (hex) return hex;
      }

      // 2. DMS matugen-seeds.json：选最近使用时间（used）最大的有效条目
      if (data.entries && typeof data.entries === "object" && !Array.isArray(data.entries)) {
        const entries = Object.values(data.entries as Record<string, unknown>);
        let bestSeed: string | null = null;
        let bestUsed = -1;
        let lastSeed: string | null = null;
        for (const item of entries) {
          if (!item || typeof item !== "object") continue;
          const record = item as Record<string, unknown>;
          const seed = normalizeHex(record.seed);
          if (!seed) continue;
          lastSeed = seed;
          const used =
            typeof record.used === "number" && Number.isFinite(record.used) ? record.used : -1;
          if (used >= bestUsed) {
            bestUsed = used;
            bestSeed = seed;
          }
        }
        if (bestSeed) return bestSeed;
        if (lastSeed) return lastSeed;
      }

      // 3. 兼容仅包含 primary / accent 字段的颜色文件
      for (const key of ["primary", "Primary", "accent"]) {
        const hex = normalizeHex(data[key]);
        if (hex) return hex;
      }

      const nested = JSON.stringify(data).match(/#[0-9a-f]{6}/i);
      return nested ? normalizeHex(nested[0]) : null;
    } catch {
      return null;
    }
  }
  return normalizeHex(text);
};

/**
 * 读取 Matugen 颜色：主目标文件存在时以主文件为准，防止重写瞬间回退兜底源导致配色闪烁
 * @param custom - 自定义文件路径
 * @returns 命中的颜色与文件路径；未命中返回 null
 */
export const readMatugenColor = (custom?: string): { color: string; path: string } | null => {
  const candidates = matugenCandidates(custom);
  const [primary, ...fallbacks] = candidates;
  const targets = primary && isRegularFile(primary) ? [primary] : fallbacks;

  for (const file of targets) {
    try {
      if (!isRegularFile(file)) continue;
      const stat = statSync(file);
      if (stat.size === 0 || stat.size > 4 * 1024 * 1024) continue;
      const color = extractMatugenColor(readFileSync(file, "utf8"));
      if (color) return { color, path: file };
    } catch {
      /* 文件被占用或权限不足时跳过 */
    }
  }
  return null;
};

/** 监听状态 */
let timer: ReturnType<typeof setInterval> | null = null;
let lastKey = "";

/**
 * 开始监听颜色文件变化，变化时广播给所有窗口
 * @param custom - 自定义文件路径
 */
export const startMatugenWatch = (custom?: string): void => {
  stopMatugenWatch();
  ensureMatugenConfig(custom);
  const push = (): void => {
    const hit = readMatugenColor(custom);
    if (!hit) return;
    let stamp = hit.color;
    try {
      stamp += `:${statSync(hit.path).mtimeMs}`;
    } catch {
      /* 忽略 */
    }
    if (stamp === lastKey) return;
    lastKey = stamp;
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.send("matugen:changed", hit.color);
    }
  };
  push();
  timer = setInterval(push, POLL_INTERVAL_MS);
};

/** 停止监听 */
export const stopMatugenWatch = (): void => {
  if (timer) clearInterval(timer);
  timer = null;
  lastKey = "";
};
