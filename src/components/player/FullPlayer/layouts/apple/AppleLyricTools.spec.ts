import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount, type VueWrapper } from "@vue/test-utils";
import { createPinia, defineStore, type Pinia } from "pinia";
import { createI18n } from "vue-i18n";
import { defineComponent, nextTick, ref } from "vue";
import type { LyricLine } from "lyric-kit";
import zhCN from "@/i18n/locales/zh-CN.json";
import { useSettingsStore } from "@/stores/settings";
import { useImmersiveMode } from "@/composables/useImmersiveMode";
import AppleLyricTools from "./AppleLyricTools.vue";

const useTestMediaStore = defineStore("media", {
  state: () => ({
    track: {
      id: "1",
      title: "Track",
      artists: [{ name: "Artist" }],
      source: "local",
      duration: 100,
    },
    parsedLyric: [] as LyricLine[],
  }),
});

const useTestSettingsStore = defineStore("settings", {
  state: () => ({
    player: { karaokeEnabled: false, karaokeVocalGain: 1, autoImmersive: true },
    lyric: {
      showRomanization: true,
      showWordRomanization: true,
      showTranslation: true,
      showRuby: true,
      chineseRuby: false,
    },
  }),
});

vi.mock("@/stores/media", () => ({
  useMediaStore: (pinia?: Pinia) => useTestMediaStore(pinia),
}));

vi.mock("@/stores/settings", () => ({
  useSettingsStore: (pinia?: Pinia) => useTestSettingsStore(pinia),
}));

vi.mock("@/composables/useKaraokeVocal", () => ({
  useKaraokeVocal: () => ({
    enabled: ref(false),
    sliderValue: ref(1),
    setSliderValue: vi.fn(),
    toggle: vi.fn(),
    disable: vi.fn(),
  }),
}));

const barHandlers: { onBarEnter: () => void; onBarLeave: () => void } = {
  onBarEnter: vi.fn(),
  onBarLeave: vi.fn(),
};

vi.mock("../../context", () => ({
  useFullPlayer: () => ({
    onBarEnter: () => barHandlers.onBarEnter(),
    onBarLeave: () => barHandlers.onBarLeave(),
  }),
}));

/**
 * 生成最小测试歌词行
 * @param overrides - 需要覆盖的歌词行字段
 * @returns 构造完成的歌词行对象
 */
const makeLine = (overrides: Partial<LyricLine> = {}): LyricLine => ({
  words: [{ startTime: 0, endTime: 1000, word: "hello" }],
  translatedLyric: "",
  romanLyric: "",
  startTime: 0,
  endTime: 1000,
  isBG: false,
  isDuet: false,
  ...overrides,
});

/** 根据条目数量计算动态菜单内容高度 */
const calcMenuHeight = (itemCount: number): number =>
  itemCount > 0 ? 22 + itemCount * 44 + (itemCount - 1) * 2 : 0;

const mounted: VueWrapper[] = [];

/**
 * 挂载歌词工具栏组件并返回商店实例
 * @param lines - 初始化解析歌词列表
 * @param props - 工具栏组件属性
 * @returns 组件包装器与商店实例
 */
function renderTools(
  lines: LyricLine[],
  props: { mode?: "landscape" | "portrait"; hidden?: boolean } = {},
) {
  const pinia = createPinia();
  const media = useTestMediaStore(pinia);
  media.parsedLyric = lines;
  const settings = useSettingsStore(pinia);
  const wrapper = mount(AppleLyricTools, {
    props,
    global: {
      plugins: [pinia, createI18n({ legacy: false, locale: "zh-CN", messages: { "zh-CN": zhCN } })],
      stubs: {
        IconSpAmKaraoke: true,
      },
    },
  });
  mounted.push(wrapper);
  return { wrapper, media, settings, pinia };
}

/**
 * 模拟鼠标点击触发器以打开 GlassMenu Portal
 * @param wrapper - 工具栏组件包装器
 * @returns 挂载于 body 的菜单 Portal 节点
 */
function openTranslateMenu(wrapper: VueWrapper): HTMLElement {
  const trigger = wrapper.get(`[aria-label="${zhCN.player.lyricTranslationToggle}"]`);
  const el = trigger.element as HTMLElement;
  const rect = el.getBoundingClientRect();
  const clientX = (rect.left + rect.right) / 2;
  const clientY = (rect.top + rect.bottom) / 2;
  el.dispatchEvent(
    new PointerEvent("pointerdown", {
      bubbles: true,
      button: 0,
      pointerType: "mouse",
      clientX,
      clientY,
    }),
  );
  window.dispatchEvent(
    new PointerEvent("pointerup", {
      bubbles: true,
      button: 0,
      pointerType: "mouse",
      clientX,
      clientY,
    }),
  );
  const portal = document.body.querySelector<HTMLElement>(".lg-menu-portal");
  if (!portal) throw new Error("未找到挂载到 body 的 .lg-menu-portal");
  return portal;
}

/**
 * 获取当前挂载到 body 的菜单 Portal 与菜单项列表
 * @returns Portal 节点、主卡片节点与菜单项列表
 */
function getPortalParts() {
  const portals = Array.from(document.body.querySelectorAll<HTMLElement>(".lg-menu-portal"));
  const portal = portals[0] ?? null;
  const mainCard = portal?.querySelector<HTMLElement>(".lg-menu-main") ?? null;
  const items = Array.from(portal?.querySelectorAll<HTMLElement>(".lg-menu-item") ?? []);
  return { portals, portal, mainCard, items };
}

/**
 * 点击指定菜单项并推进弹簧动画以触发回调
 * @param portal - 当前打开的 Portal 节点
 * @param index - 目标菜单项索引
 */
async function clickPortalMenuItem(portal: HTMLElement, index: number): Promise<void> {
  const mainCard = portal.querySelector<HTMLElement>(".lg-menu-main");
  const item = portal.querySelectorAll<HTMLElement>(".lg-menu-item")[index];
  if (!mainCard || !item) throw new Error(`未找到索引为 ${index} 的 .lg-menu-item`);
  const rect = item.getBoundingClientRect();
  const clientX = (rect.left + rect.right) / 2;
  const clientY = (rect.top + rect.bottom) / 2;
  mainCard.dispatchEvent(
    new PointerEvent("pointerdown", {
      bubbles: true,
      button: 0,
      pointerType: "mouse",
      clientX,
      clientY,
    }),
  );
  window.dispatchEvent(
    new PointerEvent("pointerup", {
      bubbles: true,
      button: 0,
      pointerType: "mouse",
      clientX,
      clientY,
    }),
  );
  await vi.advanceTimersByTimeAsync(1200);
  await nextTick();
}

beforeEach(() => {
  vi.useFakeTimers();
  barHandlers.onBarEnter = vi.fn();
  barHandlers.onBarLeave = vi.fn();

  // 为 liquid-glass-ui 的光学贴图生成与菜单尺寸测量提供轻量 DOM 桩
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(((type: string) => {
    if (type !== "2d") return null;
    return {
      createImageData: (w: number, h: number) => ({
        width: w,
        height: h,
        data: new Uint8ClampedArray(w * h * 4),
      }),
      putImageData: vi.fn(),
    } as unknown as CanvasRenderingContext2D;
  }) as unknown as typeof HTMLCanvasElement.prototype.getContext);
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/png;base64,");

  vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (
    this: HTMLElement,
  ) {
    if (this.classList.contains("lg-menu-inner")) return 172;
    return 0;
  });

  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (
    this: HTMLElement,
  ) {
    if (this.classList.contains("lg-menu-inner")) {
      return calcMenuHeight(this.querySelectorAll(".lg-menu-item").length);
    }
    return 0;
  });

  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    if (this.classList.contains("lg-yzrt-mini")) {
      return {
        left: 24,
        top: 600,
        right: 68,
        bottom: 644,
        width: 44,
        height: 44,
        x: 24,
        y: 600,
        toJSON: () => ({}),
      } as DOMRect;
    }
    if (this.classList.contains("lg-menu-item")) {
      const siblings = Array.from(this.parentElement?.querySelectorAll(".lg-menu-item") ?? []);
      const idx = Math.max(0, siblings.indexOf(this));
      const top = 10 + idx * 46;
      return {
        left: 10,
        top,
        right: 170,
        bottom: top + 44,
        width: 160,
        height: 44,
        x: 10,
        y: top,
        toJSON: () => ({}),
      } as DOMRect;
    }
    if (this.classList.contains("lg-menu-main")) {
      const h = parseFloat(this.style.height) || 120;
      return {
        left: 0,
        top: 0,
        right: 186,
        bottom: h,
        width: 186,
        height: h,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect;
    }
    return {
      left: 0,
      top: 0,
      right: 40,
      bottom: 40,
      width: 40,
      height: 40,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect;
  });
});

afterEach(() => {
  for (const wrapper of mounted.splice(0)) {
    wrapper.unmount();
  }
  document.body.querySelectorAll(".lg-menu-portal").forEach((el) => el.remove());
  // 推进模拟时钟使 liquid-glass-ui 弹簧循环自然归零休眠，避免残留 rafId 跨用例污染假时钟
  vi.advanceTimersByTime(1500);
  vi.useRealTimers();
});

describe("AppleLyricTools GlassMenu Portal 与音译/翻译/Ruby 交互", () => {
  it("普通纯歌词不显示音译/翻译/Ruby 入口按钮且不挂载 Portal", () => {
    const { wrapper } = renderTools([makeLine()]);
    expect(wrapper.find(`[aria-label="${zhCN.player.lyricTranslationToggle}"]`).exists()).toBe(
      false,
    );
    expect(getPortalParts().portals).toHaveLength(0);
  });

  it("仅有音译或仅有翻译时渲染单项菜单、使用动态高度且点击可同步修改全局设置", async () => {
    const romanOnly = renderTools([
      makeLine({
        words: [{ startTime: 0, endTime: 500, word: "사랑", romanWord: "sarang" }],
      }),
    ]);
    const romanTrigger = romanOnly.wrapper.get(
      `[aria-label="${zhCN.player.lyricTranslationToggle}"]`,
    );
    expect(romanTrigger.attributes("aria-pressed")).toBe("true");
    const enabledCircle = romanOnly.wrapper.find(
      ".am-translate-menu-host .lg-yzrt-mini-circle svg",
    );
    expect(enabledCircle.exists()).toBe(true);
    expect(enabledCircle.find("path").exists()).toBe(true);
    expect(
      romanOnly.wrapper.find(".am-translate-menu-host .lg-translate-active-disc").exists(),
    ).toBe(true);

    const romanPortal = openTranslateMenu(romanOnly.wrapper);
    const romanParts = getPortalParts();
    expect(romanParts.portals).toHaveLength(1);
    expect(romanParts.items.map((el) => el.textContent?.trim())).toEqual([
      zhCN.player.hideRomanization,
    ]);
    expect(romanPortal.classList.contains("open")).toBe(true);
    // 验证单项菜单高度按实际 1 项测量值收缩，而非写死 3 项高度
    expect(romanParts.mainCard?.style.height).toBe(`${calcMenuHeight(1)}px`);
    expect(parseFloat(romanParts.mainCard?.style.height ?? "0")).toBeLessThan(calcMenuHeight(3));

    await clickPortalMenuItem(romanPortal, 0);
    expect(romanOnly.settings.lyric.showRomanization).toBe(false);
    expect(romanOnly.settings.lyric.showWordRomanization).toBe(false);
    expect(romanOnly.settings.lyric.showTranslation).toBe(true);
    expect(
      romanOnly.wrapper
        .get(`[aria-label="${zhCN.player.lyricTranslationToggle}"]`)
        .attributes("aria-pressed"),
    ).toBe("false");
    expect(romanOnly.wrapper.find(".am-translate-menu-host .lg-translate-icon").exists()).toBe(
      true,
    );

    romanOnly.wrapper.unmount();
    expect(getPortalParts().portals).toHaveLength(0);

    const transOnly = renderTools([makeLine({ translatedLyric: "你好" })]);
    const transPortal = openTranslateMenu(transOnly.wrapper);
    const transParts = getPortalParts();
    expect(transParts.items.map((el) => el.textContent?.trim())).toEqual([
      zhCN.player.hideTranslation,
    ]);
    expect(transParts.mainCard?.style.height).toBe(`${calcMenuHeight(1)}px`);
    await clickPortalMenuItem(transPortal, 0);
    expect(transOnly.settings.lyric.showTranslation).toBe(false);
  });

  it("同时存在音译与翻译时渲染两项菜单，点击可切换状态并重建高亮态", async () => {
    const { wrapper, settings } = renderTools([
      makeLine({
        romanLyric: "ashita",
        translatedLyric: "明天",
      }),
    ]);

    const portal = openTranslateMenu(wrapper);
    const initial = getPortalParts();
    expect(initial.items.map((el) => el.textContent?.trim())).toEqual([
      zhCN.player.hideRomanization,
      zhCN.player.hideTranslation,
    ]);
    expect(initial.mainCard?.style.height).toBe(`${calcMenuHeight(2)}px`);

    await clickPortalMenuItem(portal, 1);
    expect(settings.lyric.showTranslation).toBe(false);
    expect(settings.lyric.showRomanization).toBe(true);
    expect(
      wrapper
        .get(`[aria-label="${zhCN.player.lyricTranslationToggle}"]`)
        .attributes("aria-pressed"),
    ).toBe("true");

    const updated = getPortalParts();
    expect(updated.portals).toHaveLength(1);
    expect(updated.items.map((el) => el.textContent?.trim())).toEqual([
      zhCN.player.hideRomanization,
      zhCN.player.showTranslation,
    ]);

    const reopened = openTranslateMenu(wrapper);
    await clickPortalMenuItem(reopened, 1);
    expect(settings.lyric.showTranslation).toBe(true);
  });

  it("同时存在三项时渲染全部三项菜单，切回纯歌词时销毁入口与 Portal", async () => {
    const { wrapper, media } = renderTools([
      makeLine({
        romanLyric: "ashita",
        translatedLyric: "明天",
        words: [
          {
            startTime: 0,
            endTime: 500,
            word: "明日",
            ruby: [{ startTime: 0, endTime: 500, word: "あした" }],
          },
        ],
      }),
    ]);

    openTranslateMenu(wrapper);
    const parts = getPortalParts();
    expect(parts.items.map((el) => el.textContent?.trim())).toEqual([
      zhCN.player.hideRomanization,
      zhCN.player.hideTranslation,
      zhCN.player.hideRuby,
    ]);
    expect(parts.mainCard?.style.height).toBe(`${calcMenuHeight(3)}px`);

    media.parsedLyric = [makeLine()];
    await nextTick();
    expect(wrapper.find(`[aria-label="${zhCN.player.lyricTranslationToggle}"]`).exists()).toBe(
      false,
    );
    expect(getPortalParts().portals).toHaveLength(0);
  });

  it("中文拼音与原生 Ruby 注音完全独立控制，菜单文案与开关互不干扰", async () => {
    const { wrapper, settings } = renderTools([
      makeLine({
        words: [
          {
            startTime: 0,
            endTime: 500,
            word: "天",
            ruby: [{ startTime: 0, endTime: 500, word: "tiān" }],
            isPinyinRuby: true,
          } as LyricLine["words"][number],
        ],
      }),
    ]);

    expect(
      wrapper
        .get(`[aria-label="${zhCN.player.lyricTranslationToggle}"]`)
        .attributes("aria-pressed"),
    ).toBe("false");

    const portal = openTranslateMenu(wrapper);
    expect(getPortalParts().items.map((el) => el.textContent?.trim())).toEqual([
      zhCN.player.showPinyin,
    ]);

    settings.lyric.showRuby = false;
    await nextTick();
    await clickPortalMenuItem(portal, 0);
    expect(settings.lyric.chineseRuby).toBe(true);
    expect(settings.lyric.showRuby).toBe(false);
    expect(getPortalParts().items.map((el) => el.textContent?.trim())).toEqual([
      zhCN.player.hidePinyin,
    ]);
    expect(
      wrapper
        .get(`[aria-label="${zhCN.player.lyricTranslationToggle}"]`)
        .attributes("aria-pressed"),
    ).toBe("true");
  });

  it("竖屏点击打开菜单后，鼠标移出或移入 .lg-menu-portal 时 useImmersiveMode 不会立即关闭菜单", async () => {
    const pinia = createPinia();
    const media = useTestMediaStore(pinia);
    media.parsedLyric = [makeLine({ translatedLyric: "你好" })];
    const settings = useSettingsStore(pinia);
    settings.player.autoImmersive = true;

    let immersiveApi!: ReturnType<typeof useImmersiveMode>;
    const Host = defineComponent({
      components: { AppleLyricTools },
      setup() {
        const expanded = ref(true);
        immersiveApi = useImmersiveMode(expanded);
        barHandlers.onBarEnter = immersiveApi.onBarEnter;
        barHandlers.onBarLeave = immersiveApi.onBarLeave;
        return { immersive: immersiveApi.immersive };
      },
      template: '<AppleLyricTools mode="portrait" :hidden="immersive" />',
    });

    const wrapper = mount(Host, {
      global: {
        plugins: [
          pinia,
          createI18n({ legacy: false, locale: "zh-CN", messages: { "zh-CN": zhCN } }),
        ],
        stubs: {
          IconSpAmKaraoke: true,
        },
      },
    });
    mounted.push(wrapper);

    expect(immersiveApi.immersive.value).toBe(false);
    expect(wrapper.find(".pointer-events-none").exists()).toBe(true);
    expect(wrapper.find(".pointer-events-auto").exists()).toBe(true);

    const portal = openTranslateMenu(wrapper);
    expect(portal.classList.contains("open")).toBe(true);
    expect(immersiveApi.immersive.value).toBe(false);

    // 鼠标离开播放器容器并进入 .lg-menu-portal 时不应立即触发沉浸隐藏
    immersiveApi.onPlayerMouseLeave({ relatedTarget: portal } as unknown as MouseEvent);
    portal.dispatchEvent(new Event("pointerenter"));
    await nextTick();
    expect(immersiveApi.immersive.value).toBe(false);
    expect(portal.classList.contains("open")).toBe(true);

    // 即使鼠标离开 Portal 且经过闲置时间，只要菜单仍处于打开态就不进入沉浸隐藏
    portal.dispatchEvent(new Event("pointerleave"));
    immersiveApi.onPlayerMouseLeave({ relatedTarget: null } as unknown as MouseEvent);
    await vi.advanceTimersByTimeAsync(3500);
    await nextTick();
    expect(immersiveApi.immersive.value).toBe(false);
    expect(portal.classList.contains("open")).toBe(true);

    // 点击菜单外区域关闭弹层后，再次移出播放器才进入沉浸隐藏并禁用按钮交互
    document.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        button: 0,
        pointerType: "mouse",
      }),
    );
    await vi.advanceTimersByTimeAsync(1200);
    expect(portal.classList.contains("open")).toBe(false);

    immersiveApi.onPlayerMouseLeave({ relatedTarget: null } as unknown as MouseEvent);
    await nextTick();
    expect(immersiveApi.immersive.value).toBe(true);
    expect(wrapper.find(".pointer-events-auto").exists()).toBe(false);
  });
});
