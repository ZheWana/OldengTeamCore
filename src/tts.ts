import { requestUrl } from "obsidian";
import { deriveInboxApiBaseUrl } from "./inbox-pull";
import { clientVersionHeaders, parseUpgradeRequiredResponse } from "./version-policy";
import type { TeamCoreSettings } from "./types";

export interface TtsVoiceOption {
  id: string;
  label: string;
}

export const EDGE_TTS_VOICES: readonly TtsVoiceOption[] = [
  { id: "zh-CN-YunjianNeural", label: "云健（沉稳男声）" },
  { id: "zh-CN-XiaoxiaoNeural", label: "晓晓（温润女声）" },
  { id: "zh-CN-YunxiNeural", label: "云希（清朗男声）" },
  { id: "zh-CN-XiaoyiNeural", label: "晓伊（轻快女声）" },
  { id: "en-US-AndrewMultilingualNeural", label: "Andrew（双语男声）" },
  { id: "en-US-EmmaMultilingualNeural", label: "Emma（双语女声）" }
];

export const TTS_SPEEDS = [0.8, 1, 1.25, 1.5, 1.75, 2] as const;

export interface ReadableSegment {
  /** UTF-16 start offset in the source chapter/page text. */
  start: number;
  /** UTF-16 end offset in the source chapter/page text. */
  end: number;
  /** Normalized spoken text sent to the TTS engine. */
  text: string;
}

export interface TtsAudioResult {
  data: ArrayBuffer;
  mimeType: string;
}

export interface TtsSynthesisRequest {
  text: string;
  voice: string;
  speed: number;
}

export interface TtsProvider {
  readonly id: "edge-companion" | "custom-openai" | "system";
  readonly label: string;
  synthesize?(request: TtsSynthesisRequest): Promise<TtsAudioResult>;
}

const SPEAKABLE_CHAR_RE = /[\p{L}\p{N}]/u;

function normalizeSpokenText(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

function splitLongSpan(source: string, start: number, end: number, maxChars: number): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  let cursor = start;
  while (end - cursor > maxChars) {
    const windowEnd = Math.min(end, cursor + maxChars);
    const slice = source.slice(cursor, windowEnd);
    let cut = -1;
    // Prefer a natural Chinese/English pause punctuation near the upper half of the window.
    const minCut = Math.floor(maxChars * 0.45);
    for (let i = slice.length - 1; i >= minCut; i--) {
      if (/[，、：,:—–\-\s]/.test(slice[i])) {
        cut = cursor + i + 1;
        break;
      }
    }
    if (cut <= cursor) cut = windowEnd;
    spans.push([cursor, cut]);
    cursor = cut;
  }
  if (cursor < end) spans.push([cursor, end]);
  return spans;
}

/**
 * Split chapter or PDF page text into natural TTS segments while keeping exact
 * UTF-16 offsets so the reader can highlight and scroll to the active sentence.
 */
export function splitReadableSegments(text: string, maxChars = 140): ReadableSegment[] {
  if (!text) return [];
  const endings = /[。！？；.!?;…]+[”’」』）》】〉〕)\]"']*|[\r\n]+/g;
  const rawSpans: Array<[number, number]> = [];
  let start = 0;
  for (;;) {
    const match = endings.exec(text);
    const end = match ? endings.lastIndex : text.length;
    if (end > start) rawSpans.push([start, end]);
    if (!match || end >= text.length) break;
    start = end;
  }

  const segments: ReadableSegment[] = [];
  for (const [spanStart, spanEnd] of rawSpans) {
    for (const [subStart, subEnd] of splitLongSpan(text, spanStart, spanEnd, maxChars)) {
      let s = subStart;
      let e = subEnd;
      while (s < e && /\s/.test(text[s])) s++;
      while (e > s && /\s/.test(text[e - 1])) e--;
      if (e <= s) continue;
      const spoken = normalizeSpokenText(text.slice(s, e));
      if (!spoken || !SPEAKABLE_CHAR_RE.test(spoken)) continue;
      segments.push({ start: s, end: e, text: spoken });
    }
  }

  // Merge very short trailing stubs (< 8 chars) with their previous segment when
  // they are adjacent and within maxChars to avoid choppy audio pauses.
  const merged: ReadableSegment[] = [];
  for (const seg of segments) {
    const prev = merged[merged.length - 1];
    if (
      prev
      && seg.text.length < 8
      && seg.start - prev.end <= 2
      && prev.text.length + seg.text.length + 1 <= maxChars
      && !text.slice(prev.end, seg.start).includes("\n")
    ) {
      prev.end = seg.end;
      prev.text = `${prev.text} ${seg.text}`;
    } else {
      merged.push(seg);
    }
  }
  return merged;
}

export function speedToEdgeRate(speed: number): string {
  const clamped = Math.max(0.5, Math.min(2, Number.isFinite(speed) ? speed : 1));
  const pct = Math.round((clamped - 1) * 100);
  return pct >= 0 ? `+${pct}%` : `${pct}%`;
}

export function deriveEdgeTtsUrl(gitUrl: string): string | undefined {
  const apiBase = deriveInboxApiBaseUrl(gitUrl);
  return apiBase ? `${apiBase}/tts/edge` : undefined;
}

function encodeBasicAuth(username: string, password: string): string {
  const bytes = new TextEncoder().encode(`${username}:${password}`);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `Basic ${btoa(binary)}`;
}

export function createEdgeCompanionTtsProvider(
  endpoint: string,
  username: string,
  password: string
): TtsProvider {
  return {
    id: "edge-companion",
    label: "Edge 在线语音",
    async synthesize({ text, voice, speed }) {
      const headers: Record<string, string> = { "Content-Type": "application/json", ...clientVersionHeaders() };
      if (username && password) headers.Authorization = encodeBasicAuth(username, password);
      const response = await requestUrl({
        url: endpoint,
        method: "POST",
        headers,
        body: JSON.stringify({ text, voice, rate: speedToEdgeRate(speed) }),
        throw: false
      });
      const upgrade = parseUpgradeRequiredResponse(response.status, response.text, response.headers);
      if (upgrade) throw upgrade;
      if (response.status >= 400) {
        const detail = typeof response.text === "string" && response.text.trim()
          ? response.text.slice(0, 140)
          : `HTTP ${response.status}`;
        throw new Error(`语音合成失败：${detail}`);
      }
      const data = response.arrayBuffer;
      if (!data || data.byteLength === 0) {
        throw new Error("语音合成返回空音频");
      }
      const mimeType = response.headers["content-type"] || "audio/mpeg";
      return { data, mimeType };
    }
  };
}

export function createCustomOpenAiTtsProvider(
  endpoint: string,
  apiKey: string,
  model: string
): TtsProvider {
  return {
    id: "custom-openai",
    label: "自定义语音接口",
    async synthesize({ text, voice, speed }) {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
      const payload: Record<string, unknown> = {
        input: text,
        text,
        voice,
        speed: Math.max(0.5, Math.min(2, speed)),
        response_format: "mp3"
      };
      if (model) payload.model = model;
      const response = await requestUrl({
        url: endpoint,
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        throw: false
      });
      if (response.status >= 400) {
        const detail = typeof response.text === "string" && response.text.trim()
          ? response.text.slice(0, 140)
          : `HTTP ${response.status}`;
        throw new Error(`自定义语音合成失败：${detail}`);
      }
      const data = response.arrayBuffer;
      if (!data || data.byteLength === 0) {
        throw new Error("自定义语音接口返回空音频");
      }
      const mimeType = response.headers["content-type"] || "audio/mpeg";
      return { data, mimeType };
    }
  };
}

export function resolveTtsProvider(settings?: TeamCoreSettings): TtsProvider {
  if (settings?.ttsEndpoint) {
    return createCustomOpenAiTtsProvider(settings.ttsEndpoint, settings.ttsApiKey, settings.ttsModel);
  }
  const companionUrl = settings?.gitUrl ? deriveEdgeTtsUrl(settings.gitUrl) : undefined;
  if (companionUrl && settings?.gitUsername && settings?.gitPassword) {
    return createEdgeCompanionTtsProvider(companionUrl, settings.gitUsername, settings.gitPassword);
  }
  return { id: "system", label: "系统语音" };
}

/**
 * Bounded LRU audio cache + lookahead prefetcher so sentence transitions have
 * zero network gap and revisiting recent sentences is instantaneous.
 */
export class TtsPrefetchCache {
  private readonly cache = new Map<string, Promise<TtsAudioResult>>();

  constructor(private readonly maxEntries = 24) {}

  private key(providerId: string, request: TtsSynthesisRequest): string {
    return `${providerId}|${request.voice}|${speedToEdgeRate(request.speed)}|${request.text}`;
  }

  get(provider: TtsProvider, request: TtsSynthesisRequest): Promise<TtsAudioResult> {
    if (!provider.synthesize) return Promise.reject(new Error("当前引擎不支持音频预取"));
    const k = this.key(provider.id, request);
    const existing = this.cache.get(k);
    if (existing) {
      this.cache.delete(k);
      this.cache.set(k, existing);
      return existing;
    }
    const pending = provider.synthesize(request).catch((error: unknown) => {
      this.cache.delete(k);
      throw error;
    });
    this.cache.set(k, pending);
    while (this.cache.size > this.maxEntries) {
      const oldest = this.cache.keys().next();
      if (!oldest.done) this.cache.delete(oldest.value);
    }
    return pending;
  }

  prefetch(provider: TtsProvider, requests: readonly TtsSynthesisRequest[]): void {
    if (!provider.synthesize) return;
    for (const req of requests) {
      void this.get(provider, req).catch(() => undefined);
    }
  }

  clear(): void {
    this.cache.clear();
  }
}
