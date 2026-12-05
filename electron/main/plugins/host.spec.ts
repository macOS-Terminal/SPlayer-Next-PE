// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { HostCallMethod, PluginGrant } from "@shared/types/plugin";
import { PluginErrorCodes } from "@shared/defaults/plugin-api";

const mocks = vi.hoisted(() => ({
  sendHostResult: vi.fn(),
  hostRequest: vi.fn(),
}));
vi.mock("./host-process", () => ({ pluginHost: { sendHostResult: mocks.sendHostResult } }));
vi.mock("./net", () => ({ hostRequest: mocks.hostRequest }));
vi.mock("./storage", () => ({
  pluginStorageGet: vi.fn(),
  pluginStorageKeys: vi.fn(),
  pluginStorageRemove: vi.fn(),
  pluginStorageSet: vi.fn(),
}));
vi.mock("@main/services/playerControl", () => ({ playerControl: {} }));
vi.mock("@main/services/music", () => ({
  searchOnline: vi.fn(),
  searchLibrary: vi.fn(),
  trackSchema: {},
}));
vi.mock("@main/services/platformApi", () => ({ callPlatformApi: vi.fn() }));
vi.mock("@main/services/nowPlaying", () => ({ lightSnapshot: vi.fn() }));
vi.mock("electron", () => ({ Notification: {} }));

import { dispatchHostCall } from "./host";

const method: HostCallMethod = "request";
const args = ["https://plugin.invalid/api", { method: "GET" }];
const resultBody = { status: 200, body: { ok: true } };

beforeEach(() => {
  mocks.sendHostResult.mockReset();
  mocks.hostRequest.mockReset().mockResolvedValue(resultBody);
});

describe("插件宿主网络授权", () => {
  it("撤销 network 后 request 不启动任何网络请求", async () => {
    let grants: PluginGrant[] = ["network"];
    const getGrants = () => grants;
    grants = [];
    await dispatchHostCall("plugin", getGrants, "denied", method, args);

    expect(mocks.hostRequest).not.toHaveBeenCalled();
    expect(mocks.sendHostResult).toHaveBeenCalledExactlyOnceWith(
      "plugin",
      "denied",
      false,
      undefined,
      {
        code: PluginErrorCodes.PERMISSION_DENIED,
        message: 'plugin "plugin" lacks "network" grant',
      },
    );
  });

  it("允许 network 时 request 执行真实分派并返回结果", async () => {
    await dispatchHostCall("plugin", () => ["network"], "allowed", method, args);

    expect(mocks.hostRequest).toHaveBeenCalledExactlyOnceWith(...args);
    expect(mocks.sendHostResult).toHaveBeenCalledExactlyOnceWith(
      "plugin",
      "allowed",
      true,
      resultBody,
    );
  });

  it("request 进行中撤销授权后不会把结果交给插件", async () => {
    const pending = Promise.withResolvers<typeof resultBody>();
    mocks.hostRequest.mockReturnValueOnce(pending.promise);
    let grants: PluginGrant[] = ["network"];
    const dispatch = dispatchHostCall("plugin", () => grants, "revoked", method, args);
    expect(mocks.hostRequest).toHaveBeenCalledOnce();
    grants = [];
    pending.resolve(resultBody);
    await dispatch;

    expect(mocks.sendHostResult).toHaveBeenCalledWith(
      "plugin",
      "revoked",
      false,
      undefined,
      expect.objectContaining({ code: PluginErrorCodes.PERMISSION_DENIED }),
    );
  });
});
