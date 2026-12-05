import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "vue";
import { createPinia, disposePinia, type Pinia } from "pinia";
import persistedState from "pinia-plugin-persistedstate";
import type { AlbumCoverOption, MotionCoverSource, Track } from "@shared/types/player";

const { mockMediaState, mockSettingsState, mockQueueEntries } = vi.hoisted(() => ({
  mockMediaState: {
    track: null as Track | null,
  },
  mockSettingsState: {
    player: {
      motionCoverSource: "amFirst" as MotionCoverSource,
    },
  },
  mockQueueEntries: { value: [] as Array<{ track: Track }> },
}));

vi.mock("@/stores/media", () => ({
  useMediaStore: () => mockMediaState,
}));

vi.mock("@/stores/settings", () => ({
  useSettingsStore: () => mockSettingsState,
}));

vi.mock("@/stores/queue", () => ({
  queueEntries: mockQueueEntries,
}));

import { useAlbumCoversStore } from "./albumCovers";

let pinia: Pinia;
let originalApi: PropertyDescriptor | undefined;

const makeTrack = (overrides?: Partial<Track>): Track => ({
  id: "1001",
  source: "netease",
  title: "太阳之子",
  artists: [{ id: "1", name: "周杰伦" }],
  album: { id: "9001", name: "太阳之子" },
  duration: 240000,
  cover: "https://p1.music.126.net/cover-a.jpg?param=300y300",
  coverOriginal: "https://p1.music.126.net/cover-a.jpg",
  ...overrides,
});

beforeEach(() => {
  localStorage.clear();
  mockMediaState.track = null;
  mockSettingsState.player.motionCoverSource = "amFirst";
  mockQueueEntries.value = [];
  originalApi = Object.getOwnPropertyDescriptor(window, "api");
  Object.defineProperty(window, "api", {
    configurable: true,
    value: {
      albumCovers: {
        get: vi.fn(
          async () =>
            [
              {
                id: "main",
                url: "https://p2.music.126.net/official-main.jpg",
                originalUrl: "https://p2.music.126.net/official-main.jpg",
              },
              {
                id: "alt-a",
                variantCode: "A",
                url: "https://p2.music.126.net/cover-a.jpg",
                originalUrl: "https://p2.music.126.net/cover-a.jpg",
              },
              {
                id: "alt-b",
                variantCode: "B",
                url: "https://p2.music.126.net/cover-b.jpg",
                originalUrl: "https://p2.music.126.net/cover-b.jpg",
              },
            ] satisfies AlbumCoverOption[],
        ),
      },
      motionCover: {
        resolve: vi.fn(async () => ({
          url: "cache:motion.mp4",
          variant: "square",
          source: "am",
        })),
      },
    },
  });
  pinia = createPinia().use(persistedState);
  createApp({}).use(pinia);
});

afterEach(() => {
  disposePinia(pinia);
  if (originalApi) {
    Object.defineProperty(window, "api", originalApi);
  }
  localStorage.clear();
});

describe("useAlbumCoversStore", () => {
  it("动态封面与数字专辑多封面共存时应暴露独立的动态封面选项并支持切回静态封面", async () => {
    mockSettingsState.player.motionCoverSource = "amFirst";
    const store = useAlbumCoversStore();
    const track = makeTrack();
    mockMediaState.track = track;

    const list = await store.ensureLoaded(track);
    expect(list.map((o) => o.id)).toEqual(["motion", "main", "alt-a", "alt-b"]);
    expect(store.getActiveCoverId(track)).toBe("motion");
    expect(store.isStaticCoverSelected(track)).toBe(false);

    // 切换到静态封面 A 后应关闭动态封面叠加并同步当前封面
    const optA = list.find((o) => o.id === "alt-a")!;
    store.selectCover(track, optA);
    expect(store.getActiveCoverId(mockMediaState.track)).toBe("alt-a");
    expect(store.isStaticCoverSelected(mockMediaState.track)).toBe(true);
    expect(mockMediaState.track?.cover).toBe("https://p2.music.126.net/cover-a.jpg");

    // 切换到静态主封面应使用官方主封面且保持静态模式
    const optMain = list.find((o) => o.id === "main")!;
    store.selectCover(mockMediaState.track!, optMain);
    expect(store.getActiveCoverId(mockMediaState.track)).toBe("main");
    expect(store.isStaticCoverSelected(mockMediaState.track)).toBe(true);
    expect(mockMediaState.track?.cover).toBe("https://p2.music.126.net/official-main.jpg");

    // 切换回动态封面后恢复默认与官方主封面兜底
    const optMotion = list.find((o) => o.id === "motion")!;
    store.selectCover(mockMediaState.track!, optMotion);
    expect(store.getActiveCoverId(mockMediaState.track)).toBe("motion");
    expect(store.isStaticCoverSelected(mockMediaState.track)).toBe(false);
    expect(mockMediaState.track?.cover).toBe("https://p2.music.126.net/official-main.jpg");
  });

  it("未启用动态封面时能按官方主封面与替代封面自动识别当前展示版本", async () => {
    mockSettingsState.player.motionCoverSource = "off";
    const store = useAlbumCoversStore();
    const track = makeTrack();

    const list = await store.ensureLoaded(track);
    expect(list.map((o) => o.id)).toEqual(["main", "alt-a", "alt-b"]);
    expect(store.getActiveCoverId(track)).toBe("alt-a");
  });
});
