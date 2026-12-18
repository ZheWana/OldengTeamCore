import type { LocalChangeArea, PublicSyncTransaction, SyncState } from "./types";

/** Commands are permissions, not progress labels. In particular there is no shared force flag. */
export type PrivateCommand = "private-sync" | "private-import" | "private-reset" | "private-undo";
export type CycleCommand = "public-sync" | "joint-sync" | "normalize-attachments";
export type SyncCommand = CycleCommand | PrivateCommand | "public-init" | "public-import" | "public-reset"
  | "public-clear" | "migrate-attachments" | "download-attachments" | "publish-note" | "privatize-note" | "recover" | "resolve" | "public-undo";

const firstPhase = {
  "public-sync": "checking", "joint-sync": "checking", "normalize-attachments": "checking",
  "public-init": "initializing", "public-import": "importing", "public-reset": "resetting", "public-clear": "clearing",
  "private-sync": "private", "private-import": "private", "private-reset": "private", "private-undo": "private",
  "migrate-attachments": "migrating", "download-attachments": "downloading", "publish-note": "moving", "privatize-note": "moving",
  recover: "recovering", resolve: "resolving", "public-undo": "undoing"
} as const satisfies Record<SyncCommand, string>;

type Phase = (typeof firstPhase)[SyncCommand] | "pulling" | "reviewing" | "confirming" | "applying" | "publishing" | "finalizing";
const nextPhase: Partial<Record<Phase, readonly Phase[]>> = {
  checking: ["pulling"], pulling: ["reviewing"], reviewing: ["confirming", "applying"],
  confirming: ["reviewing"], applying: ["publishing"], publishing: ["finalizing"]
};

export interface SyncRun {
  readonly id: number;
  readonly command: SyncCommand;
  readonly phase: Phase;
}

type Issue = { state: "error" | "offline"; message: string };
type PublicIssue = Issue | { state: "conflict"; message: string };
export type SyncOutcome = "success" | "uninitialized" | "cancelled" | "deferred" | PublicIssue;
export interface SyncStatus {
  state: SyncState;
  lastError?: string;
}

export const INVALID_CHECKPOINT = "公共同步事务记录损坏，已暂停公共写入。请检查或从备份恢复 data.json 后重新加载插件。";

/** Reserve the slot before invoking any callbacks (including synchronous Vault events).
 * A rejected job rejects only its own caller; the next job always gets its own turn. */
export class SyncQueue {
  private tail: Promise<void> = Promise.resolve();
  private count = 0;

  get busy(): boolean { return this.count !== 0; }
  get idle(): Promise<void> { return this.tail; }

  enqueue<T>(operation: () => Promise<T>): Promise<T> {
    this.count++;
    const result = this.tail.then(operation).finally(() => { this.count--; });
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }
}

/** Volatile execution state only. Git and the two durable journals remain the authority on restart. */
export class SyncMachine {
  private sequence = 0;
  private active?: SyncRun;
  private initialized = false;
  private publicIssue?: PublicIssue;
  private privateIssue?: Issue;
  private publicFailure?: SyncCommand;
  private privateFailure?: SyncCommand;

  get run(): SyncRun | undefined { return this.active; }
  get canInspect(): boolean { return !this.active && this.initialized && this.publicIssue?.state !== "conflict"; }

  begin(command: SyncCommand, transaction?: PublicSyncTransaction, invalid = false): number {
    if (this.active) throw new Error(`同步操作尚未结束：${this.active.command}`);
    // A replacement checkout explicitly retires the old journal. Other writers
    // must wait for recovery; cycles may only report an existing conflict.
    if (firstPhase[command] !== "private" && command !== "public-reset" && command !== "public-import") {
      if (invalid) {
        this.inspect({ state: "error", message: INVALID_CHECKPOINT });
        throw new Error(INVALID_CHECKPOINT);
      }
      if (transaction && command !== "recover"
        && !(transaction.phase === "conflict" && (command === "resolve" || firstPhase[command] === "checking"))) {
        const message = `存在未完成的公共同步事务（${transaction.phase}），请先恢复事务或解决冲突。`;
        this.inspect({ state: transaction.phase === "conflict" ? "conflict" : "error", message });
        throw new Error(message);
      }
    }
    this.active = { id: ++this.sequence, command, phase: firstPhase[command] };
    return this.active.id;
  }

  private current(id: number): SyncRun {
    if (!this.active || this.active.id !== id) throw new Error("同步任务已过期");
    return this.active;
  }

  require(id: number, ...commands: SyncCommand[]): SyncRun {
    const run = this.current(id);
    if (!commands.includes(run.command)) throw new Error(`当前操作无权执行此同步步骤：${run.command}`);
    return run;
  }

  advance(id: number, phase: Phase): void {
    const run = this.current(id);
    if (!nextPhase[run.phase]?.includes(phase)) throw new Error(`无效同步阶段：${run.phase} → ${phase}`);
    if (phase === "pulling") this.initialized = true;
    this.active = { ...run, phase };
  }

  /** The sole cross-area transition commits the public result before entering private sync. */
  enterPrivate(id: number, result: "success" | "uninitialized"): void {
    const run = this.require(id, "joint-sync");
    if (run.phase !== (result === "success" ? "finalizing" : "checking")) throw new Error("公共同步尚未完成");
    this.initialized = result === "success";
    this.publicIssue = undefined;
    this.publicFailure = undefined;
    this.active = { ...run, phase: "private" };
  }

  /** A local read can discover a conflict, but cannot certify a failed push or private transfer. */
  inspect(result: "ready" | "uninitialized" | PublicIssue): void {
    if (this.active) throw new Error("同步期间不能覆盖运行状态");
    if (typeof result === "object") {
      if (result.state === "conflict" || !this.publicFailure && this.publicIssue?.state !== "conflict") {
        this.publicIssue = result;
        this.publicFailure = undefined;
      }
    } else {
      this.initialized = result === "ready";
      if (!this.publicFailure) this.publicIssue = undefined;
    }
  }

  resetPrivateIssue(): void {
    this.privateIssue = undefined;
    this.privateFailure = undefined;
  }

  resolutionRecorded(id: number): void {
    this.require(id, "resolve");
    if (this.publicIssue?.state === "conflict") this.publicIssue = undefined;
  }

  finish(id: number, outcome: SyncOutcome): void {
    const { command, phase } = this.current(id);
    if (phase === "private") {
      if (outcome === "success") {
        if (command !== "private-undo" || this.privateFailure === command) this.resetPrivateIssue();
      } else if (typeof outcome === "object" && outcome.state !== "conflict") {
        if (command !== "private-undo" || !this.privateIssue) {
          this.privateIssue = outcome;
          this.privateFailure = command;
        }
      } else throw new Error("私人同步不能改变公共仓库状态");
    } else if (typeof outcome === "object") {
      const auxiliary = phase === "moving" || phase === "migrating" || phase === "downloading" || phase === "undoing";
      if (outcome.state === "conflict" || command === "public-reset" || (this.publicIssue?.state !== "conflict"
        && (!auxiliary || !this.publicIssue || this.publicFailure === command))) {
        this.publicIssue = outcome;
        this.publicFailure = outcome.state === "conflict" ? undefined : command;
      }
    } else if (outcome === "uninitialized") {
      if (phase !== "checking" && phase !== "clearing") throw new Error("当前操作不能移除公共仓库");
      this.initialized = false;
      this.publicIssue = undefined;
    } else if (outcome === "success") {
      if (phase === "finalizing" || phase === "importing" || phase === "resetting" || phase === "initializing" || phase === "resolving") {
        this.initialized = true;
        this.publicIssue = undefined;
      } else if (phase === "recovering" || phase === "moving" || phase === "migrating" || phase === "downloading" || phase === "undoing") {
        if (this.publicFailure === command || (phase === "recovering" && !this.publicFailure)) this.publicIssue = undefined;
      } else {
        throw new Error(`同步尚未完成：${phase}`);
      }
    } else if (outcome === "deferred" && phase !== "publishing" && phase !== "reviewing" && phase !== "pulling") {
      throw new Error("当前阶段不能推迟同步");
    } else if (outcome === "cancelled" && phase !== "confirming") {
      throw new Error("当前没有等待中的同步确认");
    }
    if (!this.publicIssue) this.publicFailure = undefined;
    this.active = undefined;
  }

  status(pending: readonly LocalChangeArea[], privateEnabled: boolean): SyncStatus & {
    run?: SyncRun; areas: { public: SyncStatus; private?: SyncStatus };
  } {
    const area = (name: LocalChangeArea, issue?: PublicIssue): SyncStatus => {
      if (issue) return { state: issue.state, lastError: issue.message };
      if (name === "public" && !this.initialized) return { state: "uninitialized" };
      return { state: pending.includes(name) ? "local-changes" : "synced" };
    };
    const team = area("public", this.publicIssue);
    const personal = privateEnabled ? area("private", this.privateIssue) : undefined;
    const areas = { public: team, private: personal };
    if (this.active) {
      if (this.active.phase === "private") areas.private = { state: "syncing" };
      else areas.public = { state: "syncing" };
      return { state: "syncing", run: { ...this.active }, areas };
    }
    const summary = this.publicIssue ? team : personal && this.privateIssue ? personal
      : team.state === "synced" && personal?.state === "local-changes" ? personal : team;
    return { ...summary, areas };
  }
}

/** A completed checkpoint only needs cleanup, never another write to the worktree. */
export function recoveryAction(transaction: PublicSyncTransaction, hasStash: boolean): "clear" | "drop" | "conflict" | "replay" | "integrate" {
  if (transaction.phase === "restored") return hasStash ? "drop" : "clear";
  if (transaction.phase === "integrating" && (!transaction.stashOid || hasStash)) return "integrate";
  if (!hasStash) {
    if (transaction.phase === "preparing") return "clear";
    throw new Error("检测到未完成同步事务，但对应的 Team Core 暂存不存在；已停止同步以保护本地修改");
  }
  return transaction.phase === "conflict" ? "conflict" : "replay";
}
