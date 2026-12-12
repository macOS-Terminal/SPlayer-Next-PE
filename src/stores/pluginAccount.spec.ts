import { describe, expect, it } from "vitest";
import { decodePluginCollectionId, encodePluginCollectionId } from "./pluginAccount";

describe("插件歌单合集 ID", () => {
  it("往返保留包含分隔符的插件、来源与歌单 ID", () => {
    const id = encodePluginCollectionId("yanmo.bodian", "bo:dian", "5-123/4");
    expect(id.split(":")).toHaveLength(3);
    expect(decodePluginCollectionId(id)).toEqual({
      pluginId: "yanmo.bodian",
      source: "bo:dian",
      playlistId: "5-123/4",
    });
  });

  it("拒绝段数不符或含空段的 ID", () => {
    expect(decodePluginCollectionId("a:b")).toBeNull();
    expect(decodePluginCollectionId("a::c")).toBeNull();
    expect(decodePluginCollectionId("a:b:c:d")).toBeNull();
  });
});
