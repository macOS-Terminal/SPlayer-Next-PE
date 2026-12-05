import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  isRelatedAlbum,
  pickQmMotionCoverMp4Url,
  selectEditorialMotionCoverVideo,
  selectMotionCoverVideo,
  selectQmMotionCoverVid,
} from "./motionCoverUtils";

describe("isRelatedAlbum", () => {
  it("rejects unrelated names but accepts editions and missing metadata", () => {
    assert.equal(isRelatedAlbum("目标专辑", "完全无关的专辑"), false);
    assert.equal(isRelatedAlbum("目标专辑", "目标专辑 豪华版"), true);
    assert.equal(isRelatedAlbum("目标专辑", ""), true);
  });
});

describe("selectMotionCoverVideo", () => {
  it("prefers Apple's tall artwork for the tall layout", () => {
    assert.deepEqual(
      selectMotionCoverVideo(
        {
          dictionary: {
            motionDetailSquare: { video: "square.m3u8" },
            motionDetailTall: { video: "tall.m3u8" },
          },
        },
        "tall",
      ),
      { url: "tall.m3u8", variant: "tall" },
    );
  });

  it("uses square artwork for square layouts and as a tall fallback", () => {
    const artwork = { dictionary: { motionDetailSquare: { video: "square.m3u8" } } };
    assert.deepEqual(selectMotionCoverVideo(artwork, "square"), {
      url: "square.m3u8",
      variant: "square",
    });
    assert.deepEqual(selectMotionCoverVideo(artwork, "tall"), {
      url: "square.m3u8",
      variant: "square",
    });
  });
});

describe("selectEditorialMotionCoverVideo", () => {
  it("从 amp-api editorialVideo 按画幅挑选并支持互为回退", () => {
    const full = {
      motionDetailSquare: { video: "sq.m3u8" },
      motionDetailTall: { video: "tall.m3u8" },
    };
    assert.deepEqual(selectEditorialMotionCoverVideo(full, "square"), {
      url: "sq.m3u8",
      variant: "square",
    });
    assert.deepEqual(selectEditorialMotionCoverVideo(full, "tall"), {
      url: "tall.m3u8",
      variant: "tall",
    });
    assert.deepEqual(
      selectEditorialMotionCoverVideo({ motionSquareVideo1x1: { video: "sq1.m3u8" } }, "tall"),
      { url: "sq1.m3u8", variant: "square" },
    );
    assert.equal(selectEditorialMotionCoverVideo(undefined, "square"), null);
  });
});

describe("selectQmMotionCoverVid", () => {
  it("竖屏优先选用 3:4 动态封面，方形优先选用 1:1 头图视频并支持互相回退", () => {
    const full = {
      dynamicCoverVid: "tall_vid",
      headVideoVid: "square_vid",
      headMediaList: [{ vid: "media_vid" }],
    };
    assert.deepEqual(selectQmMotionCoverVid(full, "tall"), { vid: "tall_vid", variant: "tall" });
    assert.deepEqual(selectQmMotionCoverVid(full, "square"), {
      vid: "square_vid",
      variant: "square",
    });
    assert.deepEqual(selectQmMotionCoverVid({ headMediaList: [{ vid: "media_vid" }] }, "tall"), {
      vid: "media_vid",
      variant: "square",
    });
    assert.deepEqual(selectQmMotionCoverVid({ dynamicCoverVid: "tall_vid" }, "square"), {
      vid: "tall_vid",
      variant: "tall",
    });
    assert.equal(selectQmMotionCoverVid(undefined, "tall"), null);
  });
});

describe("pickQmMotionCoverMp4Url", () => {
  it("过滤失败或超限条目并选取最高清晰度 https 直链", () => {
    const entries = [
      { code: 2000, filetype: 50, fileSize: 1000, freeflow_url: ["https://skip.mp4"] },
      { code: 0, filetype: 20, fileSize: 300_000, freeflow_url: ["http://mid.mp4"] },
      { code: 0, filetype: 40, fileSize: 1_200_000, url: ["http://best.mp4"] },
      { code: 0, filetype: 60, fileSize: 30_000_000, freeflow_url: ["https://oversize.mp4"] },
    ];
    assert.equal(pickQmMotionCoverMp4Url(entries, 20 * 1024 * 1024), "https://best.mp4");
    assert.equal(pickQmMotionCoverMp4Url([], 20 * 1024 * 1024), null);
  });
});
