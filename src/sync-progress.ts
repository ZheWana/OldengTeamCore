import type { SyncProgress, SyncSnapshot } from "./types";

// Relative costs, in execution order. Pull-first and post-commit reconciliation
// have distinct slots even though the user-facing phase names are the same.
const plans = {
  cycle: { scan: 5, pull: 9, earlyMerge: 6, earlyDownload: 12, notes: 5, assets: 5, upload: 14, links: 4,
    commit: 7, fetch: 5, merge: 6, download: 10, push: 9, finalize: 3 },
  initialize: { init: 10, notes: 8, assets: 12, upload: 36, links: 6, commit: 12, push: 16 },
  import: { cleanup: 8, clone: 42, config: 5, manifest: 3, download: 38, finalize: 4 },
  clear: { scan: 10, branch: 15, objects: 65, reset: 10 },
  single: { single: 100 },
  download: { download: 100 },
  private: { private: 100 }
};
export type SyncOperation = keyof typeof plans;
export type SyncStep = { [K in SyncOperation]: keyof typeof plans[K] }[SyncOperation];

export class SyncTimeline {
  private readonly bands = new Map<string, [number, number]>();
  private step: SyncStep | undefined;
  private percent = 0;

  constructor(operation: SyncOperation, includePrivate = false) {
    const publicShare = includePrivate && operation !== "private" ? 75 : 100;
    let start = 0;
    for (const [name, weight] of Object.entries(plans[operation])) {
      const width = weight * publicShare / 100;
      this.bands.set(name, [start, width]);
      start += width;
    }
    if (publicShare < 100) this.bands.set("private", [publicShare, 100 - publicShare]);
  }

  enter(step: SyncStep): void {
    if (step === "merge" && this.step === "pull") step = "earlyMerge";
    if (step === "download" && this.step === "earlyMerge") step = "earlyDownload";
    this.step = step;
  }

  measure(current: number, total: number): number {
    const band = this.step && this.bands.get(this.step);
    if (band) {
      const ratio = total > 0 && Number.isFinite(current / total) ? Math.min(1, Math.max(0, current / total)) : 0;
      // Git can change totals or restart a counter on retry. Reserve 100 for a confirmed success.
      this.percent = Math.max(this.percent, Math.min(99, Math.floor(band[0] + band[1] * ratio)));
    }
    return this.percent;
  }
}

export function progressDetail(progress: SyncProgress): string {
  const count = progress.total > 0 ? ` ${progress.current}/${progress.total}` : "";
  return `${progress.phase}${count}${progress.item ? `：${progress.item}` : ""}`;
}

export class MobileSyncSession {
  dismissedForCurrentSync = false;
  private completed = false;
  notified = false;

  update(snapshot: SyncSnapshot): "show" | "hide" | "notify" {
    if (snapshot.state === "syncing") {
      this.notified = false;
      this.completed = snapshot.progress?.overallPercent === 100;
      return this.dismissedForCurrentSync ? "hide" : "show";
    }
    const notify = this.dismissedForCurrentSync && this.completed &&
      (snapshot.state === "synced" || snapshot.state === "local-changes" || snapshot.state === "uninitialized");
    this.dismissedForCurrentSync = false;
    this.completed = false;
    if (notify) this.notified = true;
    return notify ? "notify" : "hide";
  }
}
