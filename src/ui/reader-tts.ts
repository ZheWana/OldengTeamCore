import { Notice, setIcon } from "obsidian";
import { VersionGateError } from "../version-policy";
import {
  EDGE_TTS_VOICES,
  TTS_SPEEDS,
  TtsPrefetchCache,
  resolveTtsProvider,
  splitReadableSegments,
  type ReadableSegment,
  type TtsProvider
} from "../tts";
import type { TeamCoreSettings } from "../types";

export interface TtsChapterSource {
  key: string;
  chapterLabel: string;
  text: string;
  locate?: (start: number, end: number) => Range | undefined;
  initialOffset?: number;
}

export interface ReaderTtsHost {
  root: HTMLElement;
  viewport: HTMLElement;
  getBookTitle: () => string;
  getSettings: () => TeamCoreSettings | undefined;
  getPreferences: () => { voice: string; speed: number };
  savePreferences: (change: { ttsVoice?: string; ttsSpeed?: number }) => void;
  getCurrentSource: () => Promise<TtsChapterSource | undefined>;
  advanceChapter: (direction: 1 | -1) => Promise<boolean>;
  revealRange: (range: Range) => void;
  onStateChange?: (active: boolean, playing: boolean) => void;
  onProgressTick?: () => void;
}

const MAX_EMPTY_CHAPTER_SKIPS = 5;
const PREFETCH_AHEAD_COUNT = 3;
const SILENT_WAV_DATA_URI = "data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA";

type ReaderAudioWindow = Window & {
  AudioContext?: typeof AudioContext;
  webkitAudioContext?: typeof AudioContext;
  speechSynthesis?: SpeechSynthesis;
  SpeechSynthesisUtterance?: typeof SpeechSynthesisUtterance;
  MediaMetadata?: typeof MediaMetadata;
};

function formatSpeed(speed: number): string {
  return Number.isInteger(speed) ? `${speed}.0x` : `${speed}x`;
}

export class ReaderTts {
  private readonly layer: HTMLElement;
  private readonly bar: HTMLElement;
  private readonly badgeEl: HTMLElement;
  private readonly previewBtn: HTMLButtonElement;
  private readonly counterEl: HTMLElement;
  private readonly prevBtn: HTMLButtonElement;
  private readonly playBtn: HTMLButtonElement;
  private readonly nextBtn: HTMLButtonElement;
  private readonly speedBtn: HTMLButtonElement;
  private readonly voiceSelect: HTMLSelectElement;
  private readonly audio: HTMLAudioElement;
  private readonly cache = new TtsPrefetchCache(32);

  private active = false;
  private barHidden = false;
  private playing = false;
  private loading = false;
  private disposed = false;
  private fallbackToSystem = false;
  private audioUnlocked = false;
  private playGen = 0;
  private repaintFrame = 0;

  private chapterKey = "";
  private chapterLabel = "";
  private segments: ReadableSegment[] = [];
  private index = 0;
  private locate?: (start: number, end: number) => Range | undefined;

  private voice: string;
  private speed: number;
  private activeProviderId: TtsProvider["id"] = "system";

  // Continuous Web Audio -> MediaStream -> <audio> pipeline so Android/Chromium
  // acquires AudioFocus ONCE and never drops/re-requests it between sentences
  // when the screen is locked (avoids Android 15/16 AudioHardening rejection).
  private audioCtx?: AudioContext;
  private mediaDest?: MediaStreamAudioDestinationNode;
  private keepaliveOsc?: OscillatorNode;
  private keepaliveGain?: GainNode;
  private currentSource?: AudioBufferSourceNode;
  private currentBuffer?: AudioBuffer;
  private currentBufferKey?: string;
  private sourceStartedAt = 0;
  private pausedOffset = 0;
  private intentionalAudioPause = false;

  // Fallback direct <audio src="blob:..."> state when Web Audio is unavailable.
  private audioUrl?: string;
  private loadedAudioKey?: string;

  constructor(private readonly host: ReaderTtsHost) {
    const prefs = host.getPreferences();
    this.voice = prefs.voice || EDGE_TTS_VOICES[0].id;
    this.speed = prefs.speed || 1;

    this.layer = host.root.createDiv({ cls: "tc-tts-layer", attr: { "aria-hidden": "true" } });
    this.audio = host.root.createEl("audio", { cls: "tc-tts-audio", attr: { preload: "auto" } });
    this.audio.hidden = true;
    this.audio.addEventListener("pause", () => {
      if (!this.disposed && this.mediaDest && this.playing && !this.loading && !this.intentionalAudioPause) {
        this.pause();
      }
    });

    this.bar = host.root.createDiv({ cls: "tc-tts-bar", attr: { role: "region", "aria-label": "听书播放器" } });
    this.bar.hidden = true;

    const infoRow = this.bar.createDiv({ cls: "tc-tts-info" });
    this.badgeEl = infoRow.createSpan({ cls: "tc-tts-badge" });
    this.previewBtn = infoRow.createEl("button", {
      cls: "tc-tts-preview",
      attr: { type: "button", "aria-label": "定位到当前朗读句" }
    });
    this.previewBtn.onclick = () => this.recenterCurrent();
    this.counterEl = infoRow.createSpan({ cls: "tc-tts-counter" });

    const controlsRow = this.bar.createDiv({ cls: "tc-tts-controls" });
    const navGroup = controlsRow.createDiv({ cls: "tc-tts-nav" });
    this.prevBtn = navGroup.createEl("button", { cls: "tc-tts-btn", attr: { type: "button", "aria-label": "上一句" } });
    setIcon(this.prevBtn, "skip-back");
    this.prevBtn.onclick = () => void this.step(-1);

    this.playBtn = navGroup.createEl("button", { cls: "tc-tts-btn tc-tts-play", attr: { type: "button", "aria-label": "播放或暂停" } });
    setIcon(this.playBtn, "play");
    this.playBtn.onclick = () => void this.togglePlayPause();

    this.nextBtn = navGroup.createEl("button", { cls: "tc-tts-btn", attr: { type: "button", "aria-label": "下一句" } });
    setIcon(this.nextBtn, "skip-forward");
    this.nextBtn.onclick = () => void this.step(1);

    const tuneGroup = controlsRow.createDiv({ cls: "tc-tts-tune" });
    this.speedBtn = tuneGroup.createEl("button", {
      cls: "tc-tts-pill",
      text: formatSpeed(this.speed),
      attr: { type: "button", "aria-label": "切换语速" }
    });
    this.speedBtn.onclick = () => this.cycleSpeed();

    this.voiceSelect = tuneGroup.createEl("select", {
      cls: "tc-tts-voice",
      attr: { "aria-label": "选择朗读音色" }
    });
    for (const option of EDGE_TTS_VOICES) {
      const opt = this.voiceSelect.createEl("option", { value: option.id, text: option.label });
      if (option.id === this.voice) opt.selected = true;
    }
    this.voiceSelect.onchange = () => this.setVoice(this.voiceSelect.value);

    const hideBtn = tuneGroup.createEl("button", { cls: "tc-tts-btn tc-tts-hide", attr: { type: "button", "aria-label": "收起听书栏" } });
    setIcon(hideBtn, "chevron-down");
    hideBtn.onclick = () => this.setBarHidden(true);

    const closeBtn = tuneGroup.createEl("button", { cls: "tc-tts-btn tc-tts-close", attr: { type: "button", "aria-label": "关闭听书" } });
    setIcon(closeBtn, "x");
    closeBtn.onclick = () => this.stop();
  }

  get isActive(): boolean { return this.active; }
  get isPlaying(): boolean { return this.playing; }
  get isBarVisible(): boolean { return this.active && !this.barHidden; }

  setBarHidden(hidden: boolean): void {
    if (!this.active) return;
    this.barHidden = hidden;
    this.bar.hidden = hidden;
    this.host.root.toggleClass("is-tts-bar-open", !hidden);
  }

  async toggle(): Promise<void> {
    if (this.disposed) return;
    if (this.active) {
      this.setBarHidden(!this.barHidden);
      return;
    }
    this.ensureAudioPipeline();
    this.fallbackToSystem = false;
    const loaded = await this.loadCurrentChapter(true);
    if (this.disposed) return;
    if (!loaded) {
      this.teardownAudioPipeline();
      new Notice("当前页面没有可朗读的文字内容");
      return;
    }
    this.active = true;
    this.barHidden = false;
    this.bar.hidden = false;
    this.host.root.addClass("is-tts-open", "is-tts-bar-open");
    this.renderControls();
    await this.playFrom(this.index);
  }

  stop(): void {
    this.playGen++;
    this.stopCurrentSource();
    this.clearDecodedBuffer();
    this.teardownAudioPipeline();
    this.stopDirectAudioElement(true);
    this.cancelSystemSpeech();
    this.playing = false;
    this.loading = false;
    this.active = false;
    this.barHidden = false;
    this.bar.hidden = true;
    this.host.root.removeClass("is-tts-open", "is-tts-bar-open");
    this.clearHighlight();
    this.clearMediaSession();
    this.host.onStateChange?.(false, false);
  }

  /** Called when the user manually navigates chapters or pages while TTS bar is open. */
  handleExternalNavigation(): void {
    if (!this.active) return;
    this.playGen++;
    this.stopCurrentSource();
    this.clearDecodedBuffer();
    this.suspendAudioPipeline();
    this.stopDirectAudioElement(true);
    this.cancelSystemSpeech();
    this.playing = false;
    this.loading = false;
    this.chapterKey = "";
    this.segments = [];
    this.index = 0;
    this.locate = undefined;
    this.clearHighlight();
    this.updateMediaSession();
    this.renderControls();
  }

  /** Re-aligns the visible reading viewport when returning from screen-off background playback. */
  handleVisibilityReturn(): void {
    if (!this.active || this.disposed) return;
    if (this.playing) this.recenterCurrent();
    else this.scheduleRepaint();
  }

  scheduleRepaint(): void {
    if (!this.active || this.disposed) return;
    if (this.repaintFrame) return;
    this.repaintFrame = this.host.root.win.requestAnimationFrame(() => {
      this.repaintFrame = 0;
      this.paintHighlight();
    });
  }

  dispose(): void {
    this.disposed = true;
    if (this.repaintFrame) {
      this.host.root.win.cancelAnimationFrame(this.repaintFrame);
      this.repaintFrame = 0;
    }
    this.stop();
    this.cache.clear();
    this.audio.remove();
    this.layer.remove();
    this.bar.remove();
  }

  private ensureAudioPipeline(): void {
    const win = this.host.root.win as ReaderAudioWindow;
    const AudioCtx = win.AudioContext ?? win.webkitAudioContext;
    if (!AudioCtx) {
      this.unlockDirectAudio();
      return;
    }
    try {
      if (!this.audioCtx || this.audioCtx.state === "closed") {
        const ctx = new AudioCtx();
        this.audioCtx = ctx;
        if (typeof ctx.createMediaStreamDestination === "function") {
          const dest = ctx.createMediaStreamDestination();
          this.mediaDest = dest;
          // Feed a sub-audible (-86 dBFS, 20 Hz) keepalive into the MediaStream so
          // Chromium/Android AudioFocus stays continuously active across sentence
          // transitions and brief network waits while the screen is locked.
          const osc = ctx.createOscillator();
          osc.type = "sine";
          osc.frequency.value = 20;
          const gain = ctx.createGain();
          gain.gain.value = 0.00005;
          osc.connect(gain);
          gain.connect(dest);
          osc.start();
          this.keepaliveOsc = osc;
          this.keepaliveGain = gain;
          this.audio.srcObject = dest.stream;
          this.audio.muted = false;
        }
      }
      if (this.audioCtx.state === "suspended") {
        void this.audioCtx.resume().catch(() => undefined);
      }
      if (this.mediaDest && this.audio.paused) {
        void this.audio.play().catch(() => undefined);
      }
    } catch {
      this.teardownAudioPipeline();
      this.unlockDirectAudio();
    }
  }

  private pauseAudioElement(): void {
    this.intentionalAudioPause = true;
    try { this.audio.pause(); }
    catch { /* ignore */ }
    finally { this.intentionalAudioPause = false; }
  }

  private suspendAudioPipeline(): void {
    try {
      if (this.audioCtx && this.audioCtx.state === "running") {
        void this.audioCtx.suspend().catch(() => undefined);
      }
    } catch { /* ignore */ }
    if (this.mediaDest) this.pauseAudioElement();
  }

  private teardownAudioPipeline(): void {
    this.stopCurrentSource();
    try { this.keepaliveOsc?.stop(); } catch { /* ignore */ }
    try { this.keepaliveOsc?.disconnect(); } catch { /* ignore */ }
    try { this.keepaliveGain?.disconnect(); } catch { /* ignore */ }
    this.keepaliveOsc = undefined;
    this.keepaliveGain = undefined;
    if (this.mediaDest) {
      this.pauseAudioElement();
      this.audio.srcObject = null;
      this.mediaDest = undefined;
    }
    if (this.audioCtx) {
      const ctx = this.audioCtx;
      this.audioCtx = undefined;
      if (ctx.state !== "closed") void ctx.close().catch(() => undefined);
    }
  }

  private stopCurrentSource(): void {
    const src = this.currentSource;
    if (!src) return;
    this.currentSource = undefined;
    src.onended = null;
    try { src.stop(); } catch { /* ignore */ }
    try { src.disconnect(); } catch { /* ignore */ }
  }

  private clearDecodedBuffer(): void {
    this.currentBuffer = undefined;
    this.currentBufferKey = undefined;
    this.pausedOffset = 0;
  }

  private unlockDirectAudio(): void {
    if (this.audioUnlocked || this.mediaDest) return;
    this.audioUnlocked = true;
    try {
      this.audio.src = SILENT_WAV_DATA_URI;
      void this.audio.play().then(() => {
        if (this.audio.src === SILENT_WAV_DATA_URI) this.audio.pause();
      }).catch(() => {
        this.audioUnlocked = false;
      });
    } catch {
      this.audioUnlocked = false;
    }
  }

  private resolveActiveProvider(): TtsProvider {
    if (this.fallbackToSystem) return { id: "system", label: "系统语音" };
    return resolveTtsProvider(this.host.getSettings());
  }

  private hasSystemSpeech(): boolean {
    const win = this.host.root.win as ReaderAudioWindow;
    return typeof win.speechSynthesis !== "undefined" && typeof win.SpeechSynthesisUtterance !== "undefined";
  }

  private cancelSystemSpeech(): void {
    const win = this.host.root.win as ReaderAudioWindow;
    try {
      win.speechSynthesis?.cancel();
    } catch { /* ignore WebView speechSynthesis quirks */ }
  }

  private stopDirectAudioElement(clearSrc: boolean): void {
    if (this.mediaDest) return;
    this.audio.onended = null;
    this.audio.onerror = null;
    try { this.audio.pause(); } catch { /* ignore */ }
    if (clearSrc) {
      this.loadedAudioKey = undefined;
      this.audio.removeAttribute("src");
      if (this.audioUrl) {
        URL.revokeObjectURL(this.audioUrl);
        this.audioUrl = undefined;
      }
    }
  }

  private audioKey(providerId: TtsProvider["id"]): string {
    return `${this.chapterKey}|${this.index}|${this.voice}|${this.speed}|${providerId}`;
  }

  private async loadCurrentChapter(fromVisible: boolean, startAtEnd = false): Promise<boolean> {
    const source = await this.host.getCurrentSource();
    if (!source) return false;
    const segments = splitReadableSegments(source.text);
    if (!segments.length) return false;
    this.chapterKey = source.key;
    this.chapterLabel = source.chapterLabel;
    this.segments = segments;
    this.locate = source.locate;
    if (startAtEnd) {
      this.index = segments.length - 1;
    } else if (fromVisible && typeof source.initialOffset === "number" && source.initialOffset > 0) {
      const found = segments.findIndex(seg => seg.end > source.initialOffset!);
      this.index = found >= 0 ? found : 0;
    } else {
      this.index = 0;
    }
    return true;
  }

  private async togglePlayPause(): Promise<void> {
    if (this.disposed || !this.active) return;
    if (this.playing || this.loading) {
      this.pause();
      return;
    }
    this.ensureAudioPipeline();
    if (!this.segments.length) {
      const loaded = await this.loadCurrentChapter(true);
      if (!loaded) {
        new Notice("当前页面没有可朗读的文字内容");
        return;
      }
    }
    const provider = this.resolveActiveProvider();
    const key = this.audioKey(provider.id);

    // Resume mid-sentence cleanly on the continuous Web Audio pipeline.
    if (provider.synthesize && this.audioCtx && this.currentBuffer && this.currentBufferKey === key && this.pausedOffset < this.currentBuffer.duration - 0.08) {
      const gen = ++this.playGen;
      this.playing = true;
      this.loading = false;
      this.updateMediaSession();
      this.renderControls();
      this.paintHighlight();
      this.host.onProgressTick?.();
      this.startBufferPlayback(this.currentBuffer, key, this.pausedOffset, gen);
      return;
    }

    // Fallback direct <audio> resume path.
    if (
      provider.synthesize
      && !this.mediaDest
      && this.loadedAudioKey === key
      && this.audioUrl
      && !this.audio.ended
      && this.audio.readyState >= 2
    ) {
      this.playing = true;
      this.updateMediaSession();
      this.renderControls();
      this.paintHighlight();
      this.host.onProgressTick?.();
      try {
        await this.audio.play();
        return;
      } catch {
        // Fall through to full playFrom if WebView released the media pipeline.
      }
    }
    await this.playFrom(this.index);
  }

  private pause(): void {
    if (this.loading || this.activeProviderId === "system") {
      this.playGen++;
      this.stopCurrentSource();
      this.suspendAudioPipeline();
      this.stopDirectAudioElement(false);
      this.cancelSystemSpeech();
      this.loading = false;
      this.playing = false;
    } else if (this.audioCtx && this.currentBuffer && this.currentSource) {
      this.playGen++;
      this.pausedOffset = Math.max(0, Math.min(this.currentBuffer.duration - 0.05, this.audioCtx.currentTime - this.sourceStartedAt));
      this.stopCurrentSource();
      this.suspendAudioPipeline();
      this.playing = false;
    } else {
      try { this.audio.pause(); } catch { /* ignore */ }
      this.playing = false;
    }
    this.updateMediaSession();
    this.renderControls();
  }

  private async step(delta: -1 | 1): Promise<void> {
    if (this.disposed || !this.active) return;
    this.ensureAudioPipeline();
    if (!this.segments.length) {
      const loaded = await this.loadCurrentChapter(true);
      if (!loaded) return;
    }
    await this.playFrom(this.index + delta);
  }

  private cycleSpeed(): void {
    const idx = TTS_SPEEDS.indexOf(this.speed as (typeof TTS_SPEEDS)[number]);
    this.speed = TTS_SPEEDS[(idx + 1) % TTS_SPEEDS.length];
    this.speedBtn.setText(formatSpeed(this.speed));
    this.loadedAudioKey = undefined;
    this.clearDecodedBuffer();
    this.host.savePreferences({ ttsSpeed: this.speed });
    if (this.playing || this.loading) void this.playFrom(this.index);
  }

  private setVoice(voiceId: string): void {
    if (!voiceId || voiceId === this.voice) return;
    this.voice = voiceId;
    this.loadedAudioKey = undefined;
    this.clearDecodedBuffer();
    this.host.savePreferences({ ttsVoice: voiceId });
    if (this.playing || this.loading) void this.playFrom(this.index);
  }

  private recenterCurrent(): void {
    const seg = this.segments[this.index];
    if (!seg || !this.locate) return;
    const range = this.locate(seg.start, seg.end);
    if (!range) return;
    this.host.revealRange(range);
    this.scheduleRepaint();
  }

  private startBufferPlayback(buffer: AudioBuffer, key: string, offset: number, gen: number): void {
    const ctx = this.audioCtx;
    if (!ctx || ctx.state === "closed") return;
    this.stopCurrentSource();
    if (ctx.state === "suspended") void ctx.resume().catch(() => undefined);
    if (this.mediaDest && this.audio.paused) void this.audio.play().catch(() => undefined);
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(this.mediaDest ?? ctx.destination);
    this.currentSource = source;
    this.currentBuffer = buffer;
    this.currentBufferKey = key;
    this.sourceStartedAt = ctx.currentTime - offset;
    this.pausedOffset = 0;
    source.onended = () => {
      if (!this.disposed && this.playing && gen === this.playGen && this.currentSource === source) {
        this.currentSource = undefined;
        void this.playFrom(this.index + 1);
      }
    };
    source.start(0, Math.max(0, offset));
  }

  private async playFrom(targetIndex: number): Promise<void> {
    if (this.disposed) return;
    const gen = ++this.playGen;
    this.stopCurrentSource();
    this.clearDecodedBuffer();
    this.stopDirectAudioElement(true);
    this.cancelSystemSpeech();

    if (targetIndex >= this.segments.length) {
      await this.moveChapter(1, gen);
      return;
    }
    if (targetIndex < 0) {
      await this.moveChapter(-1, gen);
      return;
    }

    this.index = targetIndex;
    const seg = this.segments[this.index];
    const provider = this.resolveActiveProvider();
    this.activeProviderId = provider.id;
    this.playing = true;
    this.loading = !!provider.synthesize;
    this.renderControls();
    this.updateMediaSession();
    this.revealSegment(seg);
    this.host.onProgressTick?.();

    if (!provider.synthesize) {
      this.teardownAudioPipeline();
      this.speakWithSystem(seg, gen);
      return;
    }

    const req = { text: seg.text, voice: this.voice, speed: this.speed };
    this.prefetchAhead(provider, this.index);

    try {
      const result = await this.cache.get(provider, req);
      if (this.disposed || gen !== this.playGen) return;

      const key = this.audioKey(provider.id);
      if (this.audioCtx && this.audioCtx.state !== "closed") {
        // Clone the buffer before decodeAudioData because decoding detaches it.
        const decoded = await this.audioCtx.decodeAudioData(result.data.slice(0));
        if (this.disposed || gen !== this.playGen) return;
        this.loading = false;
        this.renderControls();
        this.startBufferPlayback(decoded, key, 0, gen);
        return;
      }

      // Direct <audio src="blob:..."> fallback when Web Audio API is unavailable.
      this.loading = false;
      const blob = new Blob([result.data], { type: result.mimeType });
      this.audioUrl = URL.createObjectURL(blob);
      this.audio.src = this.audioUrl;
      this.audio.playbackRate = 1;
      this.loadedAudioKey = key;
      this.audio.onended = () => {
        if (!this.disposed && this.playing && gen === this.playGen) {
          void this.playFrom(this.index + 1);
        }
      };
      this.audio.onerror = () => {
        if (!this.disposed && gen === this.playGen) {
          this.playing = false;
          this.loading = false;
          this.updateMediaSession();
          this.renderControls();
          new Notice("音频播放失败，请稍后重试");
        }
      };
      this.renderControls();
      await this.audio.play();
    } catch (error) {
      if (this.disposed || gen !== this.playGen) return;
      this.loading = false;
      if (!(error instanceof VersionGateError) && provider.id === "edge-companion" && this.hasSystemSpeech()) {
        this.fallbackToSystem = true;
        this.activeProviderId = "system";
        this.teardownAudioPipeline();
        new Notice("伴生语音服务暂不可用，已切换为系统语音朗读", 5000);
        this.renderControls();
        this.speakWithSystem(seg, gen);
        return;
      }
      this.playing = false;
      this.suspendAudioPipeline();
      this.updateMediaSession();
      this.renderControls();
      new Notice(error instanceof Error ? error.message : "语音合成失败", 6000);
    }
  }

  private prefetchAhead(provider: TtsProvider, currentIndex: number): void {
    const upcoming = this.segments
      .slice(currentIndex + 1, currentIndex + 1 + PREFETCH_AHEAD_COUNT)
      .map(seg => ({ text: seg.text, voice: this.voice, speed: this.speed }));
    if (upcoming.length) this.cache.prefetch(provider, upcoming);
  }

  private speakWithSystem(seg: ReadableSegment, gen: number): void {
    if (!this.hasSystemSpeech()) {
      this.playing = false;
      this.loading = false;
      this.updateMediaSession();
      this.renderControls();
      new Notice("当前设备不支持系统语音，请在插件设置中配置语音接口", 6000);
      return;
    }
    const win = this.host.root.win as ReaderAudioWindow;
    const Utterance = win.SpeechSynthesisUtterance;
    const synth = win.speechSynthesis;
    if (!Utterance || !synth) return;
    const utterance = new Utterance(seg.text);
    utterance.lang = "zh-CN";
    utterance.rate = this.speed;
    utterance.onend = () => {
      if (!this.disposed && this.playing && gen === this.playGen) {
        void this.playFrom(this.index + 1);
      }
    };
    utterance.onerror = (event) => {
      if (this.disposed || gen !== this.playGen) return;
      if (event.error === "canceled" || event.error === "interrupted") return;
      this.playing = false;
      this.updateMediaSession();
      this.renderControls();
      new Notice("系统语音朗读中断");
    };
    this.loading = false;
    this.renderControls();
    synth.speak(utterance);
  }

  private async moveChapter(direction: 1 | -1, gen: number): Promise<void> {
    this.loading = true;
    this.renderControls();
    for (let attempt = 0; attempt < MAX_EMPTY_CHAPTER_SKIPS; attempt++) {
      const moved = await this.host.advanceChapter(direction);
      if (this.disposed || gen !== this.playGen) return;
      if (!moved) {
        this.playing = false;
        this.loading = false;
        this.suspendAudioPipeline();
        this.updateMediaSession();
        this.renderControls();
        new Notice(direction > 0 ? "已朗读至本书末尾" : "已是本书开头");
        return;
      }
      const loaded = await this.loadCurrentChapter(false, direction < 0);
      if (this.disposed || gen !== this.playGen) return;
      if (loaded) {
        await this.playFrom(this.index);
        return;
      }
    }
    this.playing = false;
    this.loading = false;
    this.suspendAudioPipeline();
    this.updateMediaSession();
    this.renderControls();
    new Notice("后续页面没有可朗读的文字内容");
  }

  private revealSegment(seg: ReadableSegment): void {
    if (!this.locate) {
      this.clearHighlight();
      return;
    }
    const range = this.locate(seg.start, seg.end);
    if (!range) {
      this.clearHighlight();
      return;
    }
    this.host.revealRange(range);
    this.paintHighlight();
  }

  private clearHighlight(): void {
    this.layer.empty();
  }

  private paintHighlight(): void {
    this.layer.empty();
    if (!this.active || !this.locate) return;
    const seg = this.segments[this.index];
    if (!seg) return;
    const range = this.locate(seg.start, seg.end);
    if (!range) return;
    const rootRect = this.host.root.getBoundingClientRect();
    const vpRect = this.host.viewport.getBoundingClientRect();
    if (!vpRect.width || !vpRect.height) return;
    this.layer.setCssProps({
      left: `${vpRect.left - rootRect.left}px`,
      top: `${vpRect.top - rootRect.top}px`,
      width: `${vpRect.width}px`,
      height: `${vpRect.height}px`
    });
    for (const rect of Array.from(range.getClientRects())) {
      if (rect.width < 1 || rect.height < 1) continue;
      if (rect.right < vpRect.left || rect.left > vpRect.right || rect.bottom < vpRect.top || rect.top > vpRect.bottom) continue;
      const mark = this.layer.createDiv({ cls: "tc-tts-mark" });
      mark.setCssProps({
        left: `${rect.left - vpRect.left}px`,
        top: `${rect.top - vpRect.top}px`,
        width: `${rect.width}px`,
        height: `${rect.height}px`
      });
    }
  }

  private renderControls(): void {
    const provider = this.resolveActiveProvider();
    this.badgeEl.setText(provider.label);
    const seg = this.segments[this.index];
    if (this.loading) {
      this.previewBtn.setText(seg ? `正在合成：${seg.text}` : "正在准备章节…");
    } else if (seg) {
      this.previewBtn.setText(seg.text);
    } else {
      this.previewBtn.setText(this.chapterLabel || "点击播放开始听书");
    }
    this.counterEl.setText(this.segments.length ? `${this.index + 1} / ${this.segments.length}` : "");
    this.speedBtn.setText(formatSpeed(this.speed));
    this.voiceSelect.hidden = !provider.synthesize;
    if (this.voiceSelect.value !== this.voice) this.voiceSelect.value = this.voice;
    this.playBtn.toggleClass("is-loading", this.loading);
    setIcon(this.playBtn, this.loading ? "loader-2" : this.playing ? "pause" : "play");
    this.playBtn.setAttr("aria-label", this.playing ? "暂停朗读" : "继续朗读");
    this.host.onStateChange?.(this.active, this.playing);
  }

  private updateMediaSession(): void {
    const nav = this.host.root.win.navigator;
    if (!("mediaSession" in nav) || !nav.mediaSession) return;
    const ms = nav.mediaSession;
    const MediaMeta = (this.host.root.win as ReaderAudioWindow).MediaMetadata;
    if (typeof MediaMeta === "function") {
      ms.metadata = new MediaMeta({
        title: this.host.getBookTitle() || "电子书听书",
        artist: this.chapterLabel || "正在朗读",
        album: this.resolveActiveProvider().label
      });
    }
    ms.playbackState = this.playing ? "playing" : this.active ? "paused" : "none";
    const bind = (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
      try { ms.setActionHandler(action, handler); } catch { /* unsupported action */ }
    };
    bind("play", () => void this.togglePlayPause());
    bind("pause", () => this.pause());
    bind("previoustrack", () => void this.step(-1));
    bind("nexttrack", () => void this.step(1));
    bind("stop", () => this.stop());
  }

  private clearMediaSession(): void {
    const nav = this.host.root.win.navigator;
    if (!("mediaSession" in nav) || !nav.mediaSession) return;
    const ms = nav.mediaSession;
    ms.playbackState = "none";
    ms.metadata = null;
    for (const action of ["play", "pause", "previoustrack", "nexttrack", "stop"] as const) {
      try { ms.setActionHandler(action, null); } catch { /* ignore */ }
    }
  }
}
