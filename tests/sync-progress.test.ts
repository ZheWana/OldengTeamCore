import { describe, expect, it, vi } from "vitest";
import { Modal, type App } from "obsidian";
import { MobileSyncSession, progressDetail, SyncTimeline } from "../src/sync-progress";
import { MobileSyncProgressModal } from "../src/ui/mobile-sync-progress";
import type { SyncSnapshot } from "../src/types";

vi.mock("obsidian", () => ({ Modal: class { close(): void { /* Host control. */ } } }));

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
