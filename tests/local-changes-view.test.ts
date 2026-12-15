import { afterEach, expect, it, vi } from "vitest";
import type { WorkspaceLeaf } from "obsidian";
import type { SyncSnapshot } from "../src/types";
import { TeamCoreLocalChangesView } from "../src/ui/local-changes-view";

vi.mock("obsidian", async original => ({ ...await original<object>(), ItemView: class {} }));

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("coalesces local edits, waits out sync progress and unsubscribes on close", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("window", globalThis);
  const events = new Map<string, () => void>();
  const vault = {
    on(name: string, fn: () => void) { events.set(name, fn); return name; },
    offref(name: string) { events.delete(name); }
  };
  let notify: ((snapshot: SyncSnapshot) => void) | undefined;
  const view = new TeamCoreLocalChangesView({} as WorkspaceLeaf, vi.fn(), vi.fn(), vi.fn(), listener => {
    notify = listener;
    return () => { notify = undefined; };
  });
  const render = vi.fn(async () => {});
  Object.assign(view, { app: { vault }, ensureShell: vi.fn(), render });
  await view.onOpen();
  expect(render).toHaveBeenCalledTimes(1);
  for (const name of ["create", "modify", "rename", "delete"]) events.get(name)!();
  await vi.advanceTimersByTimeAsync(500);
  expect(render).toHaveBeenCalledTimes(2);
  events.get("modify")!();
  notify!({ state: "syncing", pendingFiles: [] });
  events.get("delete")!();
  await vi.advanceTimersByTimeAsync(500);
  expect(render).toHaveBeenCalledTimes(2);
  notify!({ state: "synced", pendingFiles: [] });
  await vi.advanceTimersByTimeAsync(500);
  expect(render).toHaveBeenCalledTimes(3);
  notify!({ state: "local-changes", pendingFiles: ["B.md"] });
  await view.onClose();
  await vi.advanceTimersByTimeAsync(500);
  expect(render).toHaveBeenCalledTimes(3);
  expect(events.size).toBe(0);
  expect(notify).toBeUndefined();
});
