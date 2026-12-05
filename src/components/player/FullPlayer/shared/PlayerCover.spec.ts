import { describe, it, expect, beforeEach, vi } from "vitest";
import { mount } from "@vue/test-utils";
import { createPinia, defineStore, setActivePinia } from "pinia";
import { defineComponent, ref } from "vue";
import type { Track } from "@shared/types/player";

const useTestMediaStore = defineStore("media", {
  state: () => ({
    track: null as Track | null,
  }),
});

const useTestStatusStore = defineStore("status", {
  state: () => ({
    isPlayerExpanded: true,
    isPlaying: true,
    trackLoading: false,
    transitioning: false,
    currentTrack: null as Track | null,
  }),
});

const useTestSettingsStore = defineStore("settings", {
  state: () => ({
    reducedMotion: false,
    player: {
      motionCoverSource: "amFirst",
    },
  }),
});

vi.mock("@/stores/media", () => ({
  useMediaStore: () => useTestMediaStore(),
}));

vi.mock("@/stores/status", () => ({
  useStatusStore: () => useTestStatusStore(),
}));

vi.mock("@/stores/settings", () => ({
  useSettingsStore: () => useTestSettingsStore(),
}));

import PlayerCover, { seedResolvedMotionCache } from "./PlayerCover.vue";

describe("PlayerCover 横竖屏切换动态封面保持", () => {
  const sampleTrack: Track = {
    id: "track-motion-1",
    title: "Motion Song",
    artists: [{ id: "1", name: "Tester" }],
    album: { id: "99", name: "Motion Album" },
    duration: 180000,
    cover: "https://example.com/cover.jpg",
    source: "netease",
  };

  beforeEach(() => {
    const pinia = createPinia();
    setActivePinia(pinia);
    useTestMediaStore().track = sampleTrack;
    useTestStatusStore().isPlayerExpanded = true;
    useTestStatusStore().isPlaying = true;
    useTestStatusStore().trackLoading = false;
    useTestSettingsStore().player.motionCoverSource = "amFirst";

    const resolveMock = vi.fn().mockResolvedValue(null);
    (window as unknown as { api: unknown }).api = {
      player: { getCoverRaw: vi.fn().mockResolvedValue({ success: false }) },
      motionCover: { resolve: resolveMock },
    };

    HTMLMediaElement.prototype.load = vi.fn();
    HTMLMediaElement.prototype.pause = vi.fn();
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
  });

  it("横屏与竖屏反复切换卸载挂载时，不因释放 video src 触发 error 而清空动态封面缓存", async () => {
    seedResolvedMotionCache("amFirst", "square", sampleTrack, {
      url: "cache://motion-square.mp4",
      variant: "square",
    });

    const orientation = ref<"landscape" | "portrait">("landscape");
    const active = ref(true);

    const Host = defineComponent({
      components: { PlayerCover },
      setup: () => ({ orientation, active }),
      template: `
        <PlayerCover
          v-if="orientation === 'landscape'"
          key="landscape"
          motion-variant="square"
          :active="active"
        />
        <PlayerCover
          v-else
          key="portrait"
          motion-variant="tall"
          :active="active"
        />
      `,
    });

    const wrapper = mount(Host, {
      global: {
        stubs: {
          MotionCoverAmbient: true,
          DetailCover: true,
        },
      },
    });
    await nextTick();

    let video = wrapper.find("video.player-cover-motion");
    expect(video.exists()).toBe(true);
    expect(video.attributes("src")).toBe("cache://motion-square.mp4");

    // 触发卸载再切至竖屏并模拟 Chromium 释放 src 时派发 error 事件
    orientation.value = "portrait";
    await nextTick();
    await video.trigger("error");
    await nextTick();

    const portraitVideo = wrapper.find("video.player-cover-motion");
    expect(portraitVideo.exists()).toBe(true);
    expect(portraitVideo.attributes("src")).toBe("cache://motion-square.mp4");

    // 从竖屏切回横屏，动态封面依然完好存在
    orientation.value = "landscape";
    await nextTick();
    video = wrapper.find("video.player-cover-motion");
    expect(video.exists()).toBe(true);
    expect(video.attributes("src")).toBe("cache://motion-square.mp4");
  });
});
