import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Modal, type App } from "obsidian";
import { MobileSyncSession, progressDetail, SyncTimeline } from "../src/sync-progress";
import { MobileSyncFeedback, MobileSyncProgressModal } from "../src/ui/mobile-sync-progress";
import type { SyncSnapshot } from "../src/types";

const notices = vi.hoisted(() => vi.fn());
vi.mock("obsidian", () => ({
  Notice: class { constructor(message: string) { notices(message); } },
  Modal: class {
    modalEl = { addClass() {} };
    containerEl = { addClass() {} };
    titleEl = { setText: vi.fn() };
    button = { onclick: () => {} };
    contentEl = {
      createEl: (tag: string) => tag === "button" ? this.button : { setText: vi.fn() },
      createSpan: () => ({ setText: vi.fn() }),
      createDiv: () => this.contentEl
    };
    onOpen(): void {}
    open(): void { this.onOpen(); }
    close(): void { /* Host control. */ }
  }
}));

function running(overallPercent: number): SyncSnapshot {
  return { state: "syncing", pendingFiles: [], progress: { phase: "下载远端附件", current: 2, total: 5, item: "assets/a.pdf", overallPercent } };
}

describe("overall sync progress", () => {
  it("keeps pull-first, commit, final merge and retries in order", () => {
    const timeline = new SyncTimeline("cycle", true);
    const samples: number[] = [];
    for (const step of ["scan", "pull", "merge", "download", "notes", "assets", "upload", "links", "commit", "fetch", "merge", "download", "push", "fetch", "merge", "push", "finalize"] as const) {
      timeline.enter(step);
      samples.push(timeline.measure(0, 0), timeline.measure(2, 3), timeline.measure(1, 5), timeline.measure(1, 1));
    }
    expect(samples[0]).toBe(0);
    expect(samples).toEqual([...samples].sort((a, b) => a - b));
    expect(new Set(samples).size).toBeGreaterThan(15);
    expect(samples.at(-1)).toBe(75);
    timeline.enter("private");
    expect(timeline.measure(1, 2)).toBe(87);
    expect(timeline.measure(2, 2)).toBe(99);
  });

  it.each(["cycle", "import"] as const)("uses the full range without a private stage in %s", operation => {
    const timeline = new SyncTimeline(operation);
    timeline.enter("finalize");
    expect(timeline.measure(1, 1)).toBe(99);
  });

  it("does not restart on clone counters or attachment retries", () => {
    const timeline = new SyncTimeline("import", true);
    timeline.enter("clone");
    const cloned = timeline.measure(1, 1);
    expect(timeline.measure(0, 200)).toBe(cloned);
    timeline.enter("download");
    const downloaded = timeline.measure(3, 4);
    expect(downloaded).toBeGreaterThan(cloned);
    expect(timeline.measure(0, 4)).toBe(downloaded);
    timeline.enter("private");
    expect(timeline.measure(0, 3)).toBe(75);
    expect(progressDetail(running(64).progress!)).toBe("下载远端附件 2/5：assets/a.pdf");
  });
});

describe("mobile manual sync queue", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("window", globalThis);
    notices.mockClear();
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

  function fixture() {
    const feedback = new MobileSyncFeedback({} as App);
    const close = vi.spyOn(Modal.prototype, "close");
    const open = vi.spyOn(MobileSyncProgressModal.prototype, "open");
    const snapshots = vi.spyOn(MobileSyncProgressModal.prototype, "setSnapshot");
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const modal = () => open.mock.instances[0] as MobileSyncProgressModal;
    const background = () => (modal() as unknown as {button:{onclick():void}}).button.onclick();
    return { feedback, close, open, modal, snapshots, wait, release, background };
  }

  it("opens after the touch, keeps the waiting modal through inspection and updates it in place", async () => {
    const {feedback,open,close,modal,snapshots,wait,release} = fixture();
    const request = feedback.runManual(() => wait);
    expect(open).not.toHaveBeenCalled();
    vi.advanceTimersByTime(0);
    expect(open).toHaveBeenCalledOnce();
    expect(modal().titleEl.setText).toHaveBeenCalledWith("同步中 · 0%");
    expect(modal()["phase"].setText).toHaveBeenCalledWith("正在准备同步");
    feedback.update({state:"local-changes",pendingFiles:["a.md"]});
    feedback.update(running(34));
    expect(snapshots.mock.instances.at(-1)).toBe(modal());
    expect(snapshots).toHaveBeenCalledWith(running(34));
    expect(modal().titleEl.setText).toHaveBeenLastCalledWith("同步中 · 34%");
    expect(modal()["phase"].setText).toHaveBeenLastCalledWith("下载远端附件");
    expect(close).not.toHaveBeenCalled();
    feedback.update(running(100));
    feedback.update({state:"synced",pendingFiles:[]});
    release(); await request;
    expect(close).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledOnce();
    expect(notices).not.toHaveBeenCalled();
  });

  it("uses real progress if the cycle starts within the touch turn and ignores late callbacks after unload", async () => {
    const {feedback,modal,open,close,wait,release} = fixture();
    const request = feedback.runManual(() => wait);
    feedback.update(running(18));
    vi.advanceTimersByTime(0);
    expect(modal()["snapshot"]).toEqual(running(18));
    feedback.dispose();
    feedback.update(running(28));
    release(); await request;
    vi.advanceTimersByTime(0);
    expect(open).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });

  it("honors background during preparation, notifies once on success and resets on the next run", async () => {
    const {feedback,open,close,wait,release,background} = fixture();
    const request = feedback.runManual(() => wait);
    vi.advanceTimersByTime(0);
    background();
    feedback.update({state:"synced",pendingFiles:[]});
    feedback.update(running(21));
    vi.advanceTimersByTime(0);
    expect(open).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(notices).not.toHaveBeenCalled();
    feedback.update(running(100));
    feedback.update({state:"synced",pendingFiles:[]});
    release(); await request;
    feedback.update({state:"synced",pendingFiles:[]});
    expect(notices).toHaveBeenCalledExactlyOnceWith("同步已完成");
    feedback.update(running(0));
    vi.advanceTimersByTime(0);
    expect(open).toHaveBeenCalledTimes(2);
  });

  it.each(["offline", "throw", "unchanged", "background"])("closes on %s before syncing without a success notice", async exit => {
    const {feedback,open,close,wait,release,background} = fixture();
    const request = feedback.runManual(async () => {
      await wait;
      if (exit === "throw") throw new Error("stop");
      if (exit === "offline") feedback.update({state:"offline", pendingFiles:[]});
    });
    vi.advanceTimersByTime(0);
    if (exit === "background") background();
    release();
    if (exit === "throw") await expect(request).rejects.toThrow("stop");
    else await request;
    expect(close).toHaveBeenCalledOnce();
    expect(notices).not.toHaveBeenCalled();
    feedback.update(running(0));
    vi.advanceTimersByTime(0);
    expect(open).toHaveBeenCalledTimes(2);
  });

  it("cancels fast exits and keeps a later queued tap alive when the first finishes", async () => {
    const {feedback,open,close,wait,release} = fixture();
    await feedback.runManual(async () => {});
    vi.advanceTimersByTime(0);
    expect(open).not.toHaveBeenCalled();
    const first = feedback.runManual(async () => {});
    const second = feedback.runManual(() => wait);
    await first;
    vi.advanceTimersByTime(0);
    expect(open).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
    release(); await second;
    expect(close).toHaveBeenCalledOnce();
  });
});

describe("mobile sync progress", () => {
  it("ignores incidental close requests until explicitly finished", () => {
    const close = vi.spyOn(Modal.prototype, "close");
    const modal = new MobileSyncProgressModal({} as App, running(15), vi.fn());
    modal.close();
    expect(close).not.toHaveBeenCalled();
    modal.finish();
    expect(close).toHaveBeenCalledTimes(1);
    close.mockRestore();
  });
  it("stays in the background across snapshots and notifies once on completion", () => {
    const session = new MobileSyncSession();
    expect(session.update(running(0))).toBe("show");
    session.dismissedForCurrentSync = true;
    for (const value of [13, 64, 99, 100]) expect(session.update(running(value))).toBe("hide");
    expect(session.update({state:"synced", pendingFiles:[]})).toBe("notify");
    expect(session.update({state:"synced", pendingFiles:[]})).toBe("hide");
    expect(session.update(running(0))).toBe("show");
    expect(session.notified).toBe(false);
  });
  it.each(["error", "offline", "conflict", "local-changes"] as const)("never reports success on interruption: %s", state => {
    const session = new MobileSyncSession();
    session.update(running(45));
    session.dismissedForCurrentSync = true;
    expect(session.update({state, pendingFiles:[]})).toBe("hide");
    expect(session.update(running(0))).toBe("show");
  });
});
