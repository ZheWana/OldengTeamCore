/** An attempt owns network and staging resources, never a vault write permit. */
export type TransferPhase = "queued" | "transferring" | "verifying" | "ready" | "failed" | "cancelled";
const transitions: Record<TransferPhase, readonly TransferPhase[]> = {
  queued: ["transferring", "cancelled"],
  transferring: ["queued", "verifying", "failed", "cancelled"],
  verifying: ["ready", "failed", "cancelled"],
  ready: [], failed: [], cancelled: []
};

export function transition(from: TransferPhase, to: TransferPhase): TransferPhase {
  if (!transitions[from].includes(to)) throw new Error(`Invalid attachment transition ${from} → ${to}`);
  return to;
}

export type DemandPhase = "waiting" | "backoff" | "paused" | "checking" | "applying" | "delivered" | "failed" | "cancelled" | "protected" | "stale";
export type Priority = 0 | 1 | 2 | 3 | 4;
export interface TransferProgress {
  id: number;
  phase: TransferPhase;
  direction: "upload" | "download";
  total: number;
  bytes: number;
  consumers: number;
}

export class TransferCancelled extends Error {
  constructor() { super("附件任务已取消或目标已变化"); }
}

export class YieldTransfer extends Error {}

export interface Attempt {
  signal?: AbortSignal;
  check(): void;
  yieldToForeground?(): boolean;
  progress(bytes: number): void;
  verifying(): void;
}

export interface Payload {
  data?: ArrayBuffer;
  temporary?: string;
  claim?(): boolean;
  dispose?(): Promise<void>;
}

export type DownloadProgress = (progress: { loaded: number; total: number }) => void;

interface Request {
  key: string;
  direction: TransferProgress["direction"];
  size: number;
  large: boolean;
  priority: Priority;
  required?: boolean;
  signal?: AbortSignal;
  onProgress?: DownloadProgress;
  run(attempt: Attempt): Promise<Payload>;
}

interface Job extends TransferProgress {
  controller: AbortController;
  key: string;
  large: boolean;
  since: number;
  requests: Set<Request>;
  result: Promise<Payload>;
  resolve(value: Payload): void;
  reject(error: unknown): void;
  payload?: Payload;
  claimed?: boolean;
}

/** One instance per vault and public authorization generation. Consumers lease
 * bytes until their own installation finishes. Never await delivery in pump(). */
export class TransferPool {
  private readonly jobs = new Map<string, Job>();
  private readonly running = new Set<Job>();
  private readonly staging = new Set<Job>();
  private sequence = 0;
  private closed = false;

  constructor(readonly concurrency = 6) {}

  snapshot(): TransferProgress[] {
    return Array.from(this.jobs.values(), ({ id, phase, direction, total, bytes, requests }) =>
      ({ id, phase, direction, total, bytes, consumers: requests.size }));
  }

  has(key: string): boolean { return this.jobs.has(key) || [...this.staging].some(job => job.key === key); }

  close(): void {
    this.closed = true;
    for (const job of this.jobs.values()) this.cancel(job);
  }

  private cancel(job: Job): void {
    if (this.jobs.get(job.key) === job) this.jobs.delete(job.key);
    if (job.phase === "ready" || job.phase === "failed" || job.phase === "cancelled") return;
    job.phase = transition(job.phase, "cancelled");
    const error = new TransferCancelled();
    job.controller.abort(error);
    job.reject(error);
  }

  private create(request: Request): Job {
    let resolve!: Job["resolve"];
    let reject!: Job["reject"];
    const result = new Promise<Payload>((ok, fail) => { resolve = ok; reject = fail; });
    const job: Job = {
      id: ++this.sequence, key: request.key, direction: request.direction, total: request.size,
      bytes: 0, consumers: 0, large: request.large, since: Date.now(), phase: "queued",
      requests: new Set(), controller: new AbortController(), result, resolve, reject
    };
    this.jobs.set(request.key, job);
    return job;
  }

  async use<T>(request: Request, deliver: (payload: Payload) => Promise<T>): Promise<T> {
    if (this.closed || request.signal?.aborted) throw new TransferCancelled();
    const job = this.jobs.get(request.key) ?? this.create(request);
    job.requests.add(request);
    let abort!: () => void;
    const cancelled = new Promise<never>((_, reject) => { abort = () => reject(new TransferCancelled()); });
    request.signal?.addEventListener("abort", abort, { once: true });
    // A reader may join an in-flight or already verified download.
    this.report(job, request);
    this.pump();
    try {
      const payload = await Promise.race([job.result, cancelled]);
      if (this.closed || request.signal?.aborted) throw new TransferCancelled();
      return await deliver(payload);
    } finally {
      request.signal?.removeEventListener("abort", abort);
      job.requests.delete(request);
      if (!job.requests.size) {
        this.cancel(job);
        this.staging.delete(job);
        this.pump();
        await job.payload?.dispose?.();
      }
      this.pump();
    }
  }

  private pump(): void {
    if (this.closed) return;
    while (this.running.size < this.concurrency) {
      const now = Date.now();
      const largeBusy = [...this.running].some(job => job.large);
      const staged = [...this.staging];
      const saturated = staged.length >= 4 || staged.reduce((n, job) => n + (job.large ? 0 : job.total), 0) >= 16 * 1024 * 1024;
      let next: Job | undefined;
      let score = Infinity;
      for (const job of this.jobs.values()) {
        if (job.phase !== "queued" || !job.requests.size || (largeBusy && job.large)) continue;
        // SyncQueue owners cannot wait for capacity held by a queued installer.
        if (saturated && ![...job.requests].some(r => r.required)) continue;
        const priority = Math.min(...Array.from(job.requests, r => r.priority));
        const rank = Math.max(0, priority - Math.floor((now - job.since) / 5000));
        // Priority determines who starts next; no slot sits idle during an offline fill.
        if (rank < score) { score = rank; next = job; }
      }
      if (!next) break;
      this.running.add(next);
      void this.execute(next);
    }
  }

  private report(job: Job, request: Request): void {
    if (!request.onProgress || request.signal?.aborted) return;
    try { request.onProgress({ loaded: job.bytes, total: job.total }); }
    catch { /* A view must never interrupt a shared transfer. */ }
  }

  private updateBytes(job: Job, bytes: number): void {
    if (job.bytes === bytes) return;
    job.bytes = bytes;
    for (const request of job.requests) this.report(job, request);
  }

  private async execute(job: Job): Promise<void> {
    const check = () => {
      if (this.closed || this.jobs.get(job.key) !== job || !job.requests.size) throw new TransferCancelled();
    };
    try {
      job.phase = transition(job.phase, "transferring");
      const [first] = job.requests;
      const payload = await first.run({
        signal: job.controller.signal,
        check,
        yieldToForeground: () => job.large && [...job.requests].every(r => r.priority >= 2 && !r.required)
          && [...this.jobs.values()].some(other => other.large && other.phase === "queued" && [...other.requests].some(r => r.priority === 0)),
        progress: bytes => { check(); this.updateBytes(job, bytes); },
        verifying: () => { check(); job.phase = transition(job.phase, "verifying"); }
      });
      if (job.phase === "cancelled" || this.closed) { await payload.dispose?.(); return; }
      job.phase = transition(job.phase, "ready");
      this.updateBytes(job, job.total);
      job.payload = payload;
      if (job.direction === "download") this.staging.add(job);
      payload.claim = () => {
        if (job.claimed || job.requests.size !== 1 || this.jobs.get(job.key) !== job) return false;
        job.claimed = true;
        if (payload.temporary) this.jobs.delete(job.key);
        return true;
      };
      job.resolve(payload);
    } catch (error) {
      if (error instanceof YieldTransfer && job.phase === "transferring") {
        job.phase = transition(job.phase, "queued");
        job.since = Date.now();
      } else if (job.phase !== "cancelled") {
        job.phase = transition(job.phase, "failed");
        this.jobs.delete(job.key);
        job.reject(error);
      }
    } finally {
      // A cancelled native request still occupies its slot until it exits.
      this.running.delete(job);
      this.pump();
    }
  }
}
