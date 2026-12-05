// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: { on: vi.fn() },
  session: { defaultSession: { setProxy: vi.fn(async () => {}) } },
  webContents: { getAllWebContents: () => [] },
}));

vi.mock("@main/store", () => ({
  store: {
    get: vi.fn(() => ({ protocol: "off", host: "", port: 0 })),
  },
}));

vi.mock("@main/utils/logger", () => ({
  systemLog: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { parseWindowsProxyOutput } from "./proxy";

describe("parseWindowsProxyOutput", () => {
  it("ProxyEnable 为 0 时返回 null", () => {
    const raw = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    0x0
    ProxyServer    REG_SZ    127.0.0.1:7890
`;
    expect(parseWindowsProxyOutput(raw)).toBeNull();
  });

  it("解析裸 host:port 为 http:// 地址", () => {
    const raw = `
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    127.0.0.1:7897
`;
    expect(parseWindowsProxyOutput(raw)).toBe("http://127.0.0.1:7897");
  });

  it("优先提取多协议串中的 https= 或 http= 并支持仅 https= 与 socks=", () => {
    const multi = `
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    http=127.0.0.1:7890;https=127.0.0.1:7891;socks=127.0.0.1:7892
`;
    expect(parseWindowsProxyOutput(multi)).toBe("http://127.0.0.1:7891");

    const httpsOnly = `
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    https=127.0.0.1:8443
`;
    expect(parseWindowsProxyOutput(httpsOnly)).toBe("http://127.0.0.1:8443");

    const socksOnly = `
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    socks=127.0.0.1:10808
`;
    expect(parseWindowsProxyOutput(socksOnly)).toBe("socks5://127.0.0.1:10808");
  });

  it("保留已有的协议前缀", () => {
    const prefixed = `
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    socks5://127.0.0.1:1080
`;
    expect(parseWindowsProxyOutput(prefixed)).toBe("socks5://127.0.0.1:1080");
  });
});
