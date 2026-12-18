import { describe, expect, it } from "vitest";
import { recoveryAction, SyncMachine, SyncQueue, type SyncCommand } from "../src/sync-machine";
import type { PublicSyncTransaction } from "../src/types";

const journal = (phase: PublicSyncTransaction["phase"]): PublicSyncTransaction => ({
  phase, id: "a".repeat(24), version: 1, baseOid: "b".repeat(40), startedAt: new Date(0).toISOString()
});

function completePublic(machine: SyncMachine, id: number) {
  for (const phase of ["pulling", "reviewing", "applying", "publishing", "finalizing"] as const) machine.advance(id, phase);
}

describe("sync authority and transitions", () => {
  const publicOnly: SyncCommand[] = ["public-init", "public-import", "public-reset", "public-clear", "public-sync", "normalize-attachments",
    "public-undo", "download-attachments", "migrate-attachments", "recover", "resolve", "publish-note", "privatize-note"];
  it.each(publicOnly)("%s cannot enter private sync or request a private overwrite", command => {
    const machine = new SyncMachine();
    const id = machine.begin(command);
    expect(() => machine.require(id, "private-reset")).toThrow(/无权/);
    expect(() => machine.enterPrivate(id, "uninitialized")).toThrow(/无权/);
    expect(() => machine.advance(id, "private")).toThrow(/无效/);
    expect(machine.run?.command).toBe(command);
  });

  it("rejects illegal skips, duplicate entry, stale completions and stale reads without losing the active run", () => {
    const machine = new SyncMachine();
    const id = machine.begin("joint-sync");
    expect(() => machine.begin("public-reset")).toThrow();
    expect(() => machine.enterPrivate(id, "success")).toThrow();
    expect(() => machine.finish(id, "success")).toThrow();
    expect(() => machine.finish(id, "cancelled")).toThrow();
    expect(() => machine.advance(id, "publishing")).toThrow();
    completePublic(machine, id);
    machine.enterPrivate(id, "success");
    expect(() => machine.enterPrivate(id, "success")).toThrow();
    expect(() => machine.require(id, "private-reset")).toThrow();
    machine.finish(id, { state: "offline", message: "dav" });
    expect(machine.status([], true)).toMatchObject({ state: "offline", areas: { public: { state: "synced" }, private: { lastError: "dav" } } });
    const retry = machine.begin("private-sync");
    expect(() => machine.finish(id, "success")).toThrow(/过期/);
    expect(() => machine.inspect("ready")).toThrow();
    expect(() => machine.finish(retry, { state: "conflict", message: "fake" })).toThrow();
    expect(machine.run?.id).toBe(retry);
    machine.finish(retry, "success");
    expect(machine.status(["public"], true).state).toBe("local-changes");
  });

  it("keeps both errors through local inspection and clears only the retried area", () => {
    const machine = new SyncMachine();
    machine.inspect("ready");
    machine.finish(machine.begin("public-sync"), { state: "offline", message: "git" });
    machine.finish(machine.begin("private-sync"), { state: "error", message: "private" });
    machine.inspect("ready");
    machine.finish(machine.begin("private-undo"), "success");
    machine.finish(machine.begin("recover", journal("preparing")), "success");
    expect(machine.status([], true)).toMatchObject({ lastError: "git", areas: { private: { lastError: "private" } } });
    const id = machine.begin("public-sync");
    completePublic(machine, id);
    machine.finish(id, "success");
    expect(machine.status([], true).lastError).toBe("private");
    machine.finish(machine.begin("private-sync"), "success");
    expect(machine.status([], true)).toEqual({ state: "synced", areas: { public: { state: "synced" }, private: { state: "synced" } } });
  });

  it("cancels only during confirmation and defers without certifying a previous failed push", () => {
    const machine = new SyncMachine();
    machine.finish(machine.begin("public-sync"), { state: "offline", message: "push" });
    for (const outcome of ["cancelled", "deferred"] as const) {
      const id = machine.begin("joint-sync");
      machine.advance(id, "pulling");
      machine.advance(id, "reviewing");
      machine.advance(id, "confirming");
      if (outcome === "deferred") machine.advance(id, "reviewing");
      machine.finish(id, outcome);
      expect(machine.status(["public"], true)).toMatchObject({ state: "offline", lastError: "push" });
      expect(machine.run).toBeUndefined();
    }
  });

  it("blocks normal writes until recovery, including when a journal is missing its checkpoint", () => {
    const machine = new SyncMachine();
    for (const phase of ["stashed", "remote-merged", "restoring", "conflict"] as const) {
      expect(() => recoveryAction(journal(phase), false)).toThrow(/暂存不存在/);
      expect(() => machine.begin("public-undo", journal(phase))).toThrow(/未完成/);
      expect(() => machine.begin("public-clear", journal(phase))).toThrow(/未完成/);
      machine.finish(machine.begin("private-sync", journal(phase)), "success");
    }
    expect(recoveryAction(journal("preparing"), false)).toBe("clear");
    expect(recoveryAction(journal("preparing"), true)).toBe("replay");
    expect(recoveryAction(journal("integrating"), false)).toBe("integrate");
    expect(() => recoveryAction({ ...journal("integrating"), stashOid: "a".repeat(40) }, false)).toThrow(/暂存不存在/);
    expect(recoveryAction(journal("restored"), true)).toBe("drop");
    expect(recoveryAction(journal("restored"), false)).toBe("clear");
    expect(recoveryAction(journal("conflict"), true)).toBe("conflict");
  });

  it("serializes synchronous re-entry, preserves FIFO and isolates rejection", async () => {
    const queue = new SyncQueue();
    const trace: string[] = [];
    let nested!: Promise<number>;
    const first = queue.enqueue(async () => {
      trace.push("start");
      nested = queue.enqueue(async () => { trace.push("nested"); return 3; });
      try { throw new Error("first"); }
      finally { await Promise.resolve(); trace.push("cleanup"); }
    });
    const second = queue.enqueue(async () => { trace.push("second"); return 2; });
    expect(queue.busy).toBe(true);
    await expect(first).rejects.toThrow("first");
    expect(await Promise.all([second, nested])).toEqual([2, 3]);
    expect(trace).toEqual(["start", "cleanup", "second", "nested"]);
    expect(queue.busy).toBe(false);
  });
});
