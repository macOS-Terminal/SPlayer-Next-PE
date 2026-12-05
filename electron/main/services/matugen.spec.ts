import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("electron", () => ({
  BrowserWindow: {
    getAllWindows: () => [],
  },
}));

import { ensureMatugenConfig, extractMatugenColor, readMatugenColor } from "./matugen";

describe("Matugen 配色解析", () => {
  it("优先读取 seed 而非 primary", () => {
    const content = JSON.stringify({
      seed: "#5a61b1",
      primary: "#bec2ff",
      mode: "dark",
    });
    expect(extractMatugenColor(content)).toBe("#5a61b1");
  });

  it("在 DMS matugen-seeds.json 中选取最近使用的条目", () => {
    const content = JSON.stringify({
      entries: {
        a: { seed: "#feaa4a", used: 100 },
        b: { seed: "#5b8c1d", used: 300 },
        c: { seed: "#5a61b1", used: 200 },
      },
    });
    expect(extractMatugenColor(content)).toBe("#5b8c1d");
  });

  it("支持纯文本 HEX 与缺省 primary 回退", () => {
    expect(extractMatugenColor("#ABC")).toBe("#aabbcc");
    expect(extractMatugenColor('{"primary":"#Bec2ff"}')).toBe("#bec2ff");
    expect(extractMatugenColor("")).toBeNull();
  });

  it("主文件存在但暂为空时不闪烁回落兜底文件", () => {
    const dir = mkdtempSync(join(tmpdir(), "matugen-test-"));
    const prevCache = process.env.XDG_CACHE_HOME;
    const prevConfig = process.env.XDG_CONFIG_HOME;
    try {
      process.env.XDG_CACHE_HOME = dir;
      process.env.XDG_CONFIG_HOME = dir;
      mkdirSync(join(dir, "dms"), { recursive: true });
      writeFileSync(
        join(dir, "dms", "matugen-seeds.json"),
        JSON.stringify({ entries: { only: { seed: "#5b8c1d", used: 1 } } }),
      );
      const custom = join(dir, "primary.json");
      writeFileSync(custom, "");
      expect(readMatugenColor(custom)).toBeNull();

      writeFileSync(custom, JSON.stringify({ seed: "#5a61b1", primary: "#bec2ff" }));
      expect(readMatugenColor(custom)).toEqual({ color: "#5a61b1", path: custom });

      ensureMatugenConfig(custom);
      const configToml = readFileSync(join(dir, "matugen", "config.toml"), "utf8");
      expect(configToml).toContain("[templates.splayer-next]");
      expect(configToml).toContain(custom);
    } finally {
      if (prevCache === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = prevCache;
      if (prevConfig === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevConfig;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
