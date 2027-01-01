// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildMotionTrackKey,
  captureVideoFirstFrame,
  clearMotionCoverFirstFrame,
  motionCoverFirstFrame,
  resetMotionCoverFirstFrameCache,
  syncMotionCoverFirstFrame,
} from "./useMotionCoverFirstFrame";

/** 构造可供首帧测试使用的最小化视频元素桩 */
const createMockVideo = (width: number, height: number, readyState = 2): HTMLVideoElement =>
  ({
    videoWidth: width,
    videoHeight: height,
    readyState,
  }) as unknown as HTMLVideoElement;

describe("useMotionCoverFirstFrame", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetMotionCoverFirstFrameCache();
  });

  it("截取视频首帧并按最长边 300px 等比缩放，命中同源缓存后免重复编码", () => {
    const drawImage = vi.fn();
    const toDataURL = vi.fn(() => "data:image/jpeg;base64,FIRST_FRAME");
    const mockCanvas = {
      width: 0,
      height: 0,
      getContext: vi.fn(() => ({ drawImage })),
      toDataURL,
    };
    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation(((tag: string) => {
      if (tag === "canvas") return mockCanvas as unknown as HTMLCanvasElement;
      return origCreateElement(tag);
    }) as typeof document.createElement);

    const track = { source: "netease" as const, id: "1001" };
    const video = createMockVideo(900, 1200, 2);

    const ok = syncMotionCoverFirstFrame(track, "cache://motion-covers/a.mp4", video);
    expect(ok).toBe(true);
    expect(drawImage).toHaveBeenCalledWith(video, 0, 0, 225, 300);
    expect(toDataURL).toHaveBeenCalledTimes(1);
    // 编码完成后立即释放画布内存
    expect(mockCanvas.width).toBe(0);
    expect(mockCanvas.height).toBe(0);
    expect(motionCoverFirstFrame.value).toEqual({
      trackKey: buildMotionTrackKey(track),
      videoSrc: "cache://motion-covers/a.mp4",
      dataUrl: "data:image/jpeg;base64,FIRST_FRAME",
    });

    // 同曲目清理后再切回同视频源，直接命中缓存不再调用 drawImage / toDataURL
    clearMotionCoverFirstFrame(buildMotionTrackKey(track));
    expect(motionCoverFirstFrame.value).toBeNull();
    const okCached = syncMotionCoverFirstFrame(track, "cache://motion-covers/a.mp4", undefined);
    expect(okCached).toBe(true);
    expect(toDataURL).toHaveBeenCalledTimes(1);
  });

  it("画布被跨域污染抛出 SecurityError 时安全返回 null，不污染当前状态", () => {
    const mockCanvas = {
      width: 0,
      height: 0,
      getContext: vi.fn(() => ({ drawImage: vi.fn() })),
      toDataURL: vi.fn(() => {
        throw new DOMException("Tainted canvas", "SecurityError");
      }),
    };
    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation(((tag: string) => {
      if (tag === "canvas") return mockCanvas as unknown as HTMLCanvasElement;
      return origCreateElement(tag);
    }) as typeof document.createElement);

    const video = createMockVideo(600, 600, 2);
    expect(captureVideoFirstFrame(video)).toBeNull();
    expect(
      syncMotionCoverFirstFrame({ source: "netease", id: "2" }, "https://cdn/a.mp4", video),
    ).toBe(false);
    expect(motionCoverFirstFrame.value).toBeNull();
  });

  it("视频未解码首帧时返回 null，且仅清理匹配曲目的快照", () => {
    expect(captureVideoFirstFrame(createMockVideo(600, 600, 1))).toBeNull();
    expect(captureVideoFirstFrame(createMockVideo(0, 600, 2))).toBeNull();

    const mockCanvas = {
      width: 0,
      height: 0,
      getContext: vi.fn(() => ({ drawImage: vi.fn() })),
      toDataURL: vi.fn(() => "data:image/jpeg;base64,OK"),
    };
    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation(((tag: string) => {
      if (tag === "canvas") return mockCanvas as unknown as HTMLCanvasElement;
      return origCreateElement(tag);
    }) as typeof document.createElement);

    const trackA = { source: "netease" as const, id: "A" };
    const trackB = { source: "netease" as const, id: "B" };
    syncMotionCoverFirstFrame(trackA, "cache://motion-covers/a.mp4", createMockVideo(300, 300, 2));
    clearMotionCoverFirstFrame(buildMotionTrackKey(trackB));
    expect(motionCoverFirstFrame.value?.trackKey).toBe(buildMotionTrackKey(trackA));
    clearMotionCoverFirstFrame(buildMotionTrackKey(trackA));
    expect(motionCoverFirstFrame.value).toBeNull();
  });
});
