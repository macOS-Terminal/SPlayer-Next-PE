import { afterEach, describe, expect, it, vi } from "vitest";

const { toastSuccess, toastError } = vi.hoisted(() => ({
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("@/composables/useToast", () => ({
  toast: {
    success: toastSuccess,
    error: toastError,
  },
}));

vi.mock("vue-i18n", () => ({
  useI18n: () => ({
    t: (key: string) => key,
  }),
}));

import { useCopyText, writeTextToClipboard } from "./useCopyText";

describe("useCopyText", () => {
  const originalApi = window.api;
  const originalClipboard = navigator.clipboard;

  afterEach(() => {
    toastSuccess.mockReset();
    toastError.mockReset();
    Object.defineProperty(window, "api", {
      value: originalApi,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(navigator, "clipboard", {
      value: originalClipboard,
      configurable: true,
      writable: true,
    });
  });

  it("优先调用主进程原生剪贴板通道，不依赖 navigator.clipboard 与窗口焦点", async () => {
    const writeClipboardText = vi.fn().mockResolvedValue(true);
    const webWriteText = vi.fn().mockRejectedValue(new DOMException("Document is not focused"));
    Object.defineProperty(window, "api", {
      value: { system: { writeClipboardText } },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: webWriteText },
      configurable: true,
      writable: true,
    });

    const { copy } = useCopyText();
    await copy("告死鸟");

    expect(writeClipboardText).toHaveBeenCalledWith("告死鸟");
    expect(webWriteText).not.toHaveBeenCalled();
    expect(toastSuccess).toHaveBeenCalledWith("common.copied");
    expect(toastError).not.toHaveBeenCalled();
  });

  it("主进程接口不可用时自动回退到 navigator.clipboard", async () => {
    const webWriteText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window, "api", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: webWriteText },
      configurable: true,
      writable: true,
    });

    await expect(writeTextToClipboard("hello")).resolves.toBe(true);
    expect(webWriteText).toHaveBeenCalledWith("hello");
  });

  it("空文本直接提示复制失败", async () => {
    const { copy } = useCopyText();
    await copy("");
    expect(toastError).toHaveBeenCalledWith("common.copyFailed");
    expect(toastSuccess).not.toHaveBeenCalled();
  });
});
