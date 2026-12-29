import { describe, expect, it, vi } from "vitest";
import {
  deriveEdgeTtsUrl,
  resolveTtsProvider,
  speedToEdgeRate,
  splitReadableSegments,
  TtsPrefetchCache,
  type TtsProvider
} from "../src/tts";
import { DEFAULT_SETTINGS } from "../src/types";
import { mergeSettings } from "../src/config";

describe("TTS sentence segmentation and prefetch cache", () => {
  it("splits Chinese and English text while preserving exact UTF-16 offsets", () => {
    const text = "第一章 焦油坑\n\n没有哪种单纯的技术能够带来数量级提升。编程之所以充满乐趣，是因为我们用思想建造城堡！";
    const segments = splitReadableSegments(text);
    expect(segments.length).toBe(3);
    for (const seg of segments) {
      expect(text.slice(seg.start, seg.end)).toBe(seg.text);
    }
    expect(segments[0].text).toBe("第一章 焦油坑");
    expect(segments[1].text).toBe("没有哪种单纯的技术能够带来数量级提升。");
    expect(segments[2].text).toBe("编程之所以充满乐趣，是因为我们用思想建造城堡！");
  });

  it("splits overly long sentences at natural Chinese comma pauses", () => {
    const longText = "例如，在计算机的设计中，一旦设计实现人员有了对手册的模糊设想，对技术有了相对清晰的构思，以及拥有了定义良好的成本和目标时，工作就可以开始了。";
    const segments = splitReadableSegments(longText, 32);
    expect(segments.length).toBeGreaterThanOrEqual(3);
    for (const seg of segments) {
      expect(seg.text.length).toBeLessThanOrEqual(36);
      expect(longText.slice(seg.start, seg.end)).toContain(seg.text.slice(0, 6));
    }
  });

  it("skips whitespace and punctuation-only fragments", () => {
    const segments = splitReadableSegments("   \n\n  --- ...  \n  正文内容。  ");
    expect(segments).toHaveLength(1);
    expect(segments[0].text).toBe("正文内容。");
  });

  it("formats Edge-TTS rate strings safely", () => {
    expect(speedToEdgeRate(1)).toBe("+0%");
    expect(speedToEdgeRate(1.25)).toBe("+25%");
    expect(speedToEdgeRate(0.8)).toBe("-20%");
    expect(speedToEdgeRate(3)).toBe("+100%");
    expect(speedToEdgeRate(0.1)).toBe("-50%");
  });

  it("derives companion Edge-TTS endpoint and resolves provider priority", () => {
    expect(deriveEdgeTtsUrl("https://zhewana.cn/git/knowledge.git")).toBe("https://zhewana.cn/team-core-inbox/api/tts/edge");
    expect(resolveTtsProvider(DEFAULT_SETTINGS).id).toBe("system");
    expect(resolveTtsProvider({
      ...DEFAULT_SETTINGS,
      gitUrl: "https://zhewana.cn/git/knowledge.git",
      gitUsername: "wangzhe",
      gitPassword: "secret"
    }).id).toBe("edge-companion");
    expect(resolveTtsProvider({
      ...DEFAULT_SETTINGS,
      gitUrl: "https://zhewana.cn/git/knowledge.git",
      gitUsername: "wangzhe",
      gitPassword: "secret",
      ttsEndpoint: "http://127.0.0.1:8000/v1/audio/speech"
    }).id).toBe("custom-openai");
  });

  it("deduplicates prefetched requests, evicts LRU, and clears failed entries", async () => {
    const synth = vi.fn(async ({ text }: { text: string }) => {
      if (text === "fail") throw new Error("boom");
      return { data: new ArrayBuffer(8), mimeType: "audio/mpeg" };
    });
    const provider: TtsProvider = { id: "edge-companion", label: "Edge", synthesize: synth };
    const cache = new TtsPrefetchCache(2);

    const a1 = await cache.get(provider, { text: "a", voice: "v", speed: 1 });
    const a2 = await cache.get(provider, { text: "a", voice: "v", speed: 1 });
    expect(a1).toBe(a2);
    expect(synth).toHaveBeenCalledTimes(1);

    await cache.get(provider, { text: "b", voice: "v", speed: 1 });
    await cache.get(provider, { text: "c", voice: "v", speed: 1 });
    // "a" was evicted because maxEntries = 2
    await cache.get(provider, { text: "a", voice: "v", speed: 1 });
    expect(synth).toHaveBeenCalledTimes(4);

    await expect(cache.get(provider, { text: "fail", voice: "v", speed: 1 })).rejects.toThrow("boom");
    await expect(cache.get(provider, { text: "fail", voice: "v", speed: 1 })).rejects.toThrow("boom");
    expect(synth).toHaveBeenCalledTimes(6);
  });

  it("preserves custom TTS settings across mergeSettings", () => {
    const merged = mergeSettings({
      ttsEndpoint: "  http://127.0.0.1:8880/v1/audio/speech  ",
      ttsApiKey: "  sk-local-test  ",
      ttsModel: "  cosyvoice2  "
    });
    expect(merged.ttsEndpoint).toBe("http://127.0.0.1:8880/v1/audio/speech");
    expect(merged.ttsApiKey).toBe("sk-local-test");
    expect(merged.ttsModel).toBe("cosyvoice2");
  });
});
