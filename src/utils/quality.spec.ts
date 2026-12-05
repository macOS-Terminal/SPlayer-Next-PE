import { describe, expect, it } from "vitest";
import {
  isDolbyAtmosQuality,
  isEAC3Codec,
  isLosslessCodec,
  getQualityLevel,
  getQualityLabel,
  getPlayerQualityLabel,
  getQualityFullLabel,
  shouldShowPlayerQualityBadge,
} from "./quality";
import type { AudioQuality } from "@shared/types/player";

describe("quality utilities", () => {
  describe("isDolbyAtmosQuality", () => {
    it("正确识别多声道 EAC-3 杜比音质", () => {
      const q: AudioQuality = {
        sampleRate: 48000,
        channels: 6,
        bitsPerSample: 16,
        bitRate: 448000,
        codec: "eac3",
      };
      expect(isDolbyAtmosQuality(q)).toBe(true);
    });

    it("引擎下混成双声道的 EAC-3 仍识别为全景声", () => {
      // 解码链可能把 5.1 下混后报 2 声道，不能因此掉进码率分档显示 HQ
      const q: AudioQuality = {
        sampleRate: 48000,
        channels: 2,
        bitsPerSample: 16,
        bitRate: 256000,
        codec: "eac3",
      };
      expect(isDolbyAtmosQuality(q)).toBe(true);
    });

    it("容器里带命名空间的杜比编码名仍能识别", () => {
      for (const codec of ["audio/eac3", "eac3_joc", "Atmos", "Dolby Atmos"]) {
        expect(
          isDolbyAtmosQuality({
            sampleRate: 48000,
            channels: 6,
            bitsPerSample: 16,
            bitRate: 448000,
            codec,
          }),
        ).toBe(true);
      }
    });

    it("普通双声道无损或压缩音乐不应识别为全景声", () => {
      const flac: AudioQuality = {
        sampleRate: 96000,
        channels: 2,
        bitsPerSample: 24,
        bitRate: 2500000,
        codec: "flac",
      };
      const mp3: AudioQuality = {
        sampleRate: 44100,
        channels: 2,
        bitsPerSample: 16,
        bitRate: 320000,
        codec: "mp3",
      };
      expect(isDolbyAtmosQuality(flac)).toBe(false);
      expect(isDolbyAtmosQuality(mp3)).toBe(false);
      expect(isDolbyAtmosQuality(undefined)).toBe(false);
    });
  });

  describe("codec checkers", () => {
    it("isEAC3Codec 正确匹配各种杜比编码名称", () => {
      expect(isEAC3Codec("eac3")).toBe(true);
      expect(isEAC3Codec("E-AC-3")).toBe(true);
      expect(isEAC3Codec("ec-3")).toBe(true);
      expect(isEAC3Codec("atmos")).toBe(true);
      expect(isEAC3Codec("flac")).toBe(false);
    });

    it("isLosslessCodec 正确匹配主流无损格式", () => {
      expect(isLosslessCodec("flac")).toBe(true);
      expect(isLosslessCodec("alac")).toBe(true);
      expect(isLosslessCodec("wav")).toBe(true);
      expect(isLosslessCodec("mp3")).toBe(false);
      expect(isLosslessCodec("aac")).toBe(false);
    });
  });

  describe("quality labels", () => {
    it.each(["eac3", "ec-3", "E-AC-3"])("768 kbps 的 %s 优先显示 Dolby Atmos", (codec) => {
      const quality: AudioQuality = {
        sampleRate: 48000,
        channels: 6,
        bitsPerSample: 16,
        bitRate: 768000,
        codec,
      };
      expect(getQualityLabel(quality)).toBe("Dolby Atmos");
      expect(getQualityFullLabel(quality)).toBe("Dolby Atmos");
    });

    it("普通高码率立体声不误标为 Dolby Atmos", () => {
      const quality: AudioQuality = {
        sampleRate: 48000,
        channels: 2,
        bitsPerSample: 16,
        bitRate: 768000,
        codec: "aac",
      };
      expect(getQualityLabel(quality)).toBe("HQ");
      expect(getQualityFullLabel(quality)).toBe("High Quality");
    });

    it("缺少音质信息时保留低音质兜底", () => {
      expect(getQualityLabel(undefined)).toBe("LQ");
      expect(getQualityFullLabel(undefined)).toBe("Low Quality");
    });
  });

  describe("getQualityLevel", () => {
    it("正确评定 Hi-Res 与 Lossless 等级", () => {
      const hires: AudioQuality = {
        sampleRate: 96000,
        channels: 2,
        bitsPerSample: 24,
        bitRate: 2000000,
        codec: "flac",
      };
      const cd: AudioQuality = {
        sampleRate: 44100,
        channels: 2,
        bitsPerSample: 16,
        bitRate: 800000,
        codec: "flac",
      };
      expect(getQualityLevel(hires)).toBe("hi-res");
      expect(getQualityLevel(cd)).toBe("lossless");
    });

    it("48 kHz / 24 bit 的无损母带同样算 Hi-Res", () => {
      const q: AudioQuality = {
        sampleRate: 48000,
        channels: 2,
        bitsPerSample: 24,
        bitRate: 2304000,
        codec: "flac",
      };
      expect(getQualityLevel(q)).toBe("hi-res");
      expect(getQualityLabel(q)).toBe("Hi-Res");
      expect(getPlayerQualityLabel(q)).toBe("高解析度无损");
    });

    it("48 kHz / 16 bit 的常规无损按普通无损归档，不误标为高解析度无损", () => {
      const q: AudioQuality = {
        sampleRate: 48000,
        channels: 2,
        bitsPerSample: 16,
        bitRate: 1500000,
        codec: "flac",
      };
      expect(getQualityLevel(q)).toBe("lossless");
      expect(getQualityLabel(q)).toBe("无损");
    });

    it("44.1 kHz / 24 bit 也按高解析度无损展示", () => {
      const q: AudioQuality = {
        sampleRate: 44100,
        channels: 2,
        bitsPerSample: 24,
        bitRate: 2116000,
        codec: "flac",
      };
      expect(getQualityLevel(q)).toBe("hi-res");
    });

    it("多声道 E-AC-3 归为 dolby 档位", () => {
      const atmos: AudioQuality = {
        sampleRate: 48000,
        channels: 6,
        bitsPerSample: 16,
        bitRate: 768000,
        codec: "eac3",
      };
      expect(getQualityLevel(atmos)).toBe("dolby");
    });

    it("云端档位优先于文件参数：CD 参数的 SQ 不会显示成高解析度无损", () => {
      // 云端只给了 SQ（44.1 kHz / 16 bit），但某些曲目元数据会带上 hr 档对象的残值
      const sq: AudioQuality = {
        sampleRate: 48000,
        channels: 2,
        bitsPerSample: 24,
        bitRate: 2304000,
        codec: "flac",
        level: "lossless",
      };
      expect(getQualityLevel(sq)).toBe("lossless");
      expect(getQualityLabel(sq)).toBe("无损");
    });

    it("云端声明 hi-res 时即使参数只有 CD 级也按高解析度无损展示", () => {
      const q: AudioQuality = {
        sampleRate: 44100,
        channels: 2,
        bitsPerSample: 16,
        bitRate: 1411200,
        codec: "flac",
        level: "hi-res",
      };
      expect(getQualityLevel(q)).toBe("hi-res");
    });

    it("云端声明 dolby 时显示 Dolby 标识", () => {
      const q: AudioQuality = {
        sampleRate: 48000,
        channels: 6,
        bitsPerSample: 16,
        bitRate: 899000,
        codec: "eac3",
        level: "dolby",
      };
      expect(isDolbyAtmosQuality(q)).toBe(true);
      expect(getQualityLabel(q)).toBe("Dolby Atmos");
    });
  });

  describe("shouldShowPlayerQualityBadge", () => {
    it("仅杜比全景声、无损与高解析度无损在播放界面显示徽标", () => {
      expect(
        shouldShowPlayerQualityBadge({
          sampleRate: 48000,
          channels: 6,
          bitsPerSample: 16,
          bitRate: 768000,
          codec: "eac3",
        }),
      ).toBe(true);
      expect(
        shouldShowPlayerQualityBadge({
          sampleRate: 44100,
          channels: 2,
          bitsPerSample: 16,
          bitRate: 900000,
          codec: "flac",
          level: "lossless",
        }),
      ).toBe(true);
      expect(
        shouldShowPlayerQualityBadge({
          sampleRate: 96000,
          channels: 2,
          bitsPerSample: 24,
          bitRate: 2304000,
          codec: "flac",
          level: "hi-res",
        }),
      ).toBe(true);
    });

    it("隐藏 HQ / SQ / LQ 及缺失音质的播放界面徽标", () => {
      expect(shouldShowPlayerQualityBadge(undefined)).toBe(false);
      expect(
        shouldShowPlayerQualityBadge({
          sampleRate: 44100,
          channels: 2,
          bitsPerSample: 16,
          bitRate: 320000,
          codec: "mp3",
          level: "hq",
        }),
      ).toBe(false);
      expect(
        shouldShowPlayerQualityBadge({
          sampleRate: 44100,
          channels: 2,
          bitsPerSample: 16,
          bitRate: 192000,
          codec: "mp3",
          level: "sq",
        }),
      ).toBe(false);
      expect(
        shouldShowPlayerQualityBadge({
          sampleRate: 44100,
          channels: 2,
          bitsPerSample: 16,
          bitRate: 128000,
          codec: "mp3",
          level: "lq",
        }),
      ).toBe(false);
    });
  });
});
