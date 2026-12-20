import { createSHA256 } from "hash-wasm";
import { base64UrlEncode, sha256Hex } from "./crypto";
import { mimeFromPath } from "./mime";
import { S3Transport } from "./s3";
import { readRanges, type ChunkUploadSource } from "./transfer-range";
import { WebDavTransport } from "./webdav";
import type { Logger, PrivateSyncEntry, PrivateSyncState, ReadingRetirement, TeamCoreSettings } from "./types";
import { mergeProgress, type PersonalState, type ReadingState } from "./reading-state";
import { ebookKey, isReadingNote, ledgerDocument, ledgerName, mergeReading, readingDocument, readingOnlyChange } from "./reading-markdown";
import { layoutOnlyChange, mergeBoard } from "./kanban-settings";
import { isKanbanBoardFrontmatter } from "./kanban-parser";
import { normalizeVaultPath, readVaultInChunks, sha256VaultFile, VAULT_TRANSFER_CHUNK_SIZE, type BinaryVault } from "./vault";
import { runWithConcurrency } from "./concurrency";
import { PRIVATE_FOLDER } from "./constants";
import { assertPrivateRootCanBeCreated, assertPrivateS3Binding, assertPrivateStateAvailable, parsePrivateEntries, privateS3Prefix } from "./config";

const REMOTE_ROOT = "oldeng-team-core-private/v1";
const REMOTE_INDEX = `${REMOTE_ROOT}/index.json`;

export interface PrivateSyncRemote {
  initialize(): Promise<void>;
  read(path: string): Promise<ArrayBuffer | undefined>;
  /**
   * Streams a large object into a caller-owned sink. Providers must reject a
   * range response they cannot validate rather than silently buffering it.
   */
  readInChunks?(path: string, expectedSize: number, onChunk: PrivateRemoteChunkTarget): Promise<void>;
  write(path: string, data: ArrayBuffer, contentType: string): Promise<void>;
  writeFromChunks?(path: string, sha256: string, size: number, contentType: string, source: ChunkUploadSource): Promise<void>;
  readIndex(): Promise<PrivateRemoteIndex>;
  writeIndex(data: ArrayBuffer, version: string | undefined): Promise<PrivateIndexWriteResult>;
}

export interface PrivateRemoteIndex {
  data: ArrayBuffer | undefined;
  /** ETag or provider generation used for compare-and-swap. */
  version: string | undefined;
}

export type PrivateIndexWriteResult = "written" | "conflict";

export interface PrivateSyncProgress {
  (current: number, total: number, path: string): void;
}

export interface PrivateRemoteChunkTarget {
  (chunk: ArrayBuffer, offset: number, total: number): Promise<void>;
}


interface PrivateRemoteManifest {
  personalState?: PersonalState;
  version: 1;
  entries: Record<string, PrivateSyncEntry>;
}

interface LocalSnapshot extends Required<Pick<PrivateSyncEntry, "sha256" | "size" | "updatedAt">> {
  path: string;
}

interface PrivateRemoteUpload {
  merged?: ArrayBuffer;
  path: string;
  entry: LocalSnapshot;
  objectKey: string;
}

type PrivateLocalApplication =
  | { kind: "download"; path: string; entry: PrivateSyncEntry; expectedLocal: LocalSnapshot | undefined; merged?: ArrayBuffer }
  | { kind: "delete-local"; path: string; expectedLocal: LocalSnapshot | undefined };

/**
 * A side-effect-free reconciliation plan. Remote objects are immutable, so
 * uploads may safely precede the index CAS; local Vault mutations must wait
 * until the CAS succeeds, otherwise a retry can mistake its own download for
 * a user edit.
 */
interface PrivateSyncPlan {
  nextEntries: Record<string, PrivateSyncEntry>;
  unresolved: string[];
  remoteUploads: PrivateRemoteUpload[];
  localApplications: PrivateLocalApplication[];
  conflictsResolved: number;
  logicalRemoteDeletes: number;
}

interface PrivateLocalTransactionEntry {
  kind: PrivateLocalApplication["kind"];
  path: string;
  before?: PrivateStagedFile;
  target?: PrivateStagedFile;
}

interface PrivateLocalTransaction {
  binding?: PrivateBinding;
  version: 2;
  operations: PrivateLocalTransactionEntry[];
  committed?: PrivateSyncState["entries"];
}

/** A transaction journal carries only verifiable staging metadata, never bytes. */
interface PrivateStagedFile {
  path: string;
  sha256: string;
  size: number;
}

export interface PrivateSyncResult {
  state: PrivateSyncState;
  uploaded: number;
  downloaded: number;
  deletedRemote: number;
  deletedLocal: number;
  conflictsResolved: number;
  /** Local changes retained by safe import or pending manual reconciliation. */
  preservedLocal: number;
}

export type PrivateSyncMode = "bidirectional" | "pull";

function isLive(entry: PrivateSyncEntry | undefined): entry is PrivateSyncEntry & Required<Pick<PrivateSyncEntry, "sha256" | "size" | "updatedAt">> {
  return Boolean(entry && !entry.deletedAt && typeof entry.sha256 === "string" && typeof entry.size === "number" && typeof entry.updatedAt === "number");
}

function equalEntries(left: PrivateSyncEntry | undefined, right: PrivateSyncEntry | undefined): boolean {
  return JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
}

function sameManifestEntries(left: Record<string, PrivateSyncEntry>, right: Record<string, PrivateSyncEntry>): boolean {
  const leftPaths = Object.keys(left).sort();
  const rightPaths = Object.keys(right).sort();
  return leftPaths.length === rightPaths.length
    && leftPaths.every((path, index) => path === rightPaths[index] && equalEntries(left[path], right[path]));
}

function sameContent(left: LocalSnapshot | undefined, right: PrivateSyncEntry | undefined): boolean {
  return Boolean(left && isLive(right) && left.sha256 === right.sha256 && left.size === right.size);
}

function entryTime(entry: PrivateSyncEntry | undefined): number {
  return entry?.deletedAt ?? entry?.updatedAt ?? 0;
}

function privateRelativePath(path: string): string {
  const normalized = normalizeVaultPath(path);
  if (!normalized || normalized !== path.replace(/\\/g, "/")) throw new Error(`私人笔记路径无效：${path}`);
  return normalized;
}

function remoteFilePath(path: string): string {
  return `${REMOTE_ROOT}/files/${base64UrlEncode(privateRelativePath(path))}`;
}

function versionedRemoteFilePath(path: string, sha256: string): string {
  return `${remoteFilePath(path)}-${sha256.toLowerCase()}`;
}

function entryRemoteFilePath(path: string, entry: PrivateSyncEntry): string {
  return entry.objectKey ?? remoteFilePath(path);
}

function parseManifest(data: ArrayBuffer | undefined): PrivateRemoteManifest | undefined {
  if (!data) return undefined;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(data)) as Partial<PrivateRemoteManifest>;
    if (parsed.version !== 1) throw new Error("invalid shape");
    const entries = parsePrivateEntries(parsed.entries);
    return { version: 1, entries, personalState: parsed.personalState };
  } catch (error) {
    const detail = error instanceof Error ? `：${error.message}` : "";
    throw new Error(`私人笔记远端清单格式无效，已停止同步以保护本地数据${detail}`);
  }
}

/** A missing prior entry is never a deletion: all deletions require a tombstone. */
function ensureRemoteContinuity(remoteEntries: Record<string, PrivateSyncEntry>, previous: Record<string, PrivateSyncEntry>): void {
  for (const [path, previousEntry] of Object.entries(previous)) {
    if ((isLive(previousEntry) || previousEntry.deletedAt) && !remoteEntries[path]) {
      throw new Error(`私人笔记远端清单缺少已知路径：${path}；已停止同步以保护数据`);
    }
  }
}

function manifestData(entries: Record<string, PrivateSyncEntry>, personalState?: PersonalState): ArrayBuffer {
  const sorted = Object.fromEntries(Object.entries(entries).sort(([left], [right]) => left.localeCompare(right)));
  const data = new TextEncoder().encode(`${JSON.stringify({ version: 1, entries: sorted, personalState }, null, 2)}\n`);
  return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
}

const PRIVATE_FILE_CONCURRENCY = 4;
const BATCH_BYTES = 16 * 1024 * 1024;
const BATCH_FILES = 50;

function localBatches(operations: readonly PrivateLocalApplication[]) {
  const batches: PrivateLocalApplication[][] = [];
  let bytes = 0;
  for (const operation of operations) {
    const size = (operation.expectedLocal?.size ?? 0) + (operation.kind === "download" ? operation.entry.size ?? 0 : 0);
    const last = batches[batches.length - 1];
    // A single larger file is streamed in isolation.
    if (!last || last.length >= BATCH_FILES || bytes + size > BATCH_BYTES) {
      batches.push([]);
      bytes = 0;
    }
    batches[batches.length - 1].push(operation);
    bytes += size;
  }
  return batches;
}

// Large files have exclusive use of the transfer buffers, even on desktop.
async function transferFiles<T extends { entry: PrivateSyncEntry }>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
  const small: T[] = [], large: T[] = [];
  for (const item of items) {
    if ((item.entry.size ?? 0) > VAULT_TRANSFER_CHUNK_SIZE) large.push(item);
    else small.push(item);
  }
  await runWithConcurrency(small, PRIVATE_FILE_CONCURRENCY, work);
  for (const item of large) await work(item);
}

export async function privateFileStat(vault: BinaryVault, fullPath: string) {
  const stat = await vault.stat(fullPath);
  if (stat && stat.type !== "file") throw new Error(`私人笔记文件路径已被文件夹占用：${fullPath}`);
  // A transient null from stat is not sufficient evidence to publish a deletion.
  if (!stat && await vault.exists(fullPath)) throw new Error(`私人笔记文件状态不一致，已停止同步：${fullPath}`);
  return stat;
}

async function scanPaths(vault: BinaryVault, paths: readonly string[]): Promise<Map<string, LocalSnapshot | undefined>> {
  // Missing pending paths must remain explicit so reconciliation sees deletions.
  const files = new Map<string, LocalSnapshot | undefined>();
  const large: string[] = [];
  await runWithConcurrency(paths, PRIVATE_FILE_CONCURRENCY, async path => {
    const fullPath = `${PRIVATE_FOLDER}/${privateRelativePath(path)}`;
    const stat = await privateFileStat(vault, fullPath);
    if (!stat) files.set(path, undefined);
    else if (stat.size > VAULT_TRANSFER_CHUNK_SIZE) large.push(path);
    else files.set(path, { path, sha256: await sha256VaultFile(vault, fullPath, stat.size), size: stat.size, updatedAt: stat.mtime });
  });
  for (const path of large) files.set(path, await readPrivateFile(vault, path));
  return files;
}

async function scanPrivateFiles(vault: BinaryVault, state: PrivateSyncState): Promise<Map<string, LocalSnapshot>> {
  const files = new Map<string, LocalSnapshot>();
  const visit = async (folder: string): Promise<void> => {
    // A partial listing is not evidence of a local deletion.
    const listed = await vault.list(folder);
    const paths = listed.files.map(path => privateRelativePath(normalizeVaultPath(path).slice(PRIVATE_FOLDER.length + 1)));
    const snapshots = await scanPaths(vault, paths);
    for (const path of paths) {
      const snapshot = snapshots.get(path);
      if (snapshot) files.set(path, snapshot);
    }
    for (const path of listed.folders.map(normalizeVaultPath)) await visit(path);
  };
  await visit(PRIVATE_FOLDER);
  // A full scan replaces the event journal, including new files with no
  // baseline yet. Do not retire a pending edit on a partial directory listing.
  const known = new Set(state.pendingPaths);
  for (const [path, entry] of Object.entries(state.entries)) if (isLive(entry)) known.add(path);
  await runWithConcurrency([...known].filter(path => !files.has(path)), PRIVATE_FILE_CONCURRENCY, async path => {
    if (await privateFileStat(vault, `${PRIVATE_FOLDER}/${privateRelativePath(path)}`)) throw new Error(`私人笔记目录扫描不完整，已停止同步：${path}`);
  });
  return files;
}

async function readPrivateFile(vault: BinaryVault, path: string): Promise<LocalSnapshot | undefined> {
  const relative = privateRelativePath(path);
  const fullPath = `${PRIVATE_FOLDER}/${relative}`;
  const stat = await privateFileStat(vault, fullPath);
  if (!stat) return undefined;
  return { path: relative, sha256: await sha256VaultFile(vault, fullPath, stat.size), size: stat.size, updatedAt: stat.mtime };
}

function sameLocalSnapshot(left: LocalSnapshot | undefined, right: LocalSnapshot | undefined): boolean {
  return Boolean(left && right && left.sha256 === right.sha256 && left.size === right.size) || (!left && !right);
}

function expectedLocalSnapshot(path: string, observed: ReadonlyMap<string, LocalSnapshot | undefined>, previous: PrivateSyncEntry | undefined): LocalSnapshot | undefined {
  if (observed.has(path)) return observed.get(path);
  return isLive(previous) ? { path, sha256: previous.sha256, size: previous.size, updatedAt: previous.updatedAt } : undefined;
}

type Resolution = "delete" | "preserve" | {data:ArrayBuffer;sha256:string};
type PrivateBinding = Pick<PrivateSyncState, "s3Prefix" | "targetId">;

async function planPrivateSync(
  remoteEntries: Record<string, PrivateSyncEntry>,
  local: ReadonlyMap<string, LocalSnapshot | undefined>,
  previous: Record<string, PrivateSyncEntry>,
  logger: Logger,
  fullLocalSnapshot: boolean,
  retirements: ReadonlyMap<string,ReadingRetirement>,
  readLedger: (entry:PrivateSyncEntry,upload?:PrivateRemoteUpload)=>Promise<ReturnType<typeof ledgerDocument>>,
  resolve: (path:string,local:LocalSnapshot|undefined,remote:PrivateSyncEntry,previous:PrivateSyncEntry|undefined)=>Promise<Resolution|undefined>
): Promise<PrivateSyncPlan> {
  const paths = new Set([...Object.keys(previous), ...Object.keys(remoteEntries), ...local.keys()]);
  const nextEntries = { ...remoteEntries };
  const unresolved: string[] = [];
  const remoteUploads: PrivateRemoteUpload[] = [];
  const localApplications: PrivateLocalApplication[] = [];
  let conflictsResolved = 0;
  let logicalRemoteDeletes = 0;

  const planUpload = (path: string, entry: LocalSnapshot, merged?: ArrayBuffer): void => {
    const objectKey = versionedRemoteFilePath(path, entry.sha256);
    remoteUploads.push({ path, entry, objectKey, merged });
    nextEntries[path] = { sha256: entry.sha256, size: entry.size, updatedAt: Date.now(), objectKey };
  };
  const planRemoteDeletion = (path: string): void => {
    nextEntries[path] = { deletedAt: Date.now() };
    logicalRemoteDeletes += 1;
  };

  // Plan the destination first. Never publish legacy tombstones if the ledger
  // is held for review, missing or concurrently deleted.
  const ordered=[...paths].sort();
  if (paths.has(ledgerName)) ordered.unshift(...ordered.splice(ordered.indexOf(ledgerName),1));
  for (const path of ordered) {
    const localObserved = local.has(path);
    const localEntry = local.get(path);
    const remoteEntry = remoteEntries[path];
    const previousEntry = previous[path];
    const localChanged = localObserved
      ? localEntry ? !sameContent(localEntry, previousEntry) : Boolean(isLive(previousEntry))
      : fullLocalSnapshot ? Boolean(isLive(previousEntry)) : false;
    const remoteChanged = !equalEntries(remoteEntry, previousEntry);
    const expectedLocal = fullLocalSnapshot ? localEntry : expectedLocalSnapshot(path, local, previousEntry);
    const retirement=retirements.get(path);
    if (retirement && localChanged) {
      const entry=nextEntries[ledgerName];
      const destination=isLive(entry) && !unresolved.includes(ledgerName)
        ? await readLedger(entry,remoteUploads.find(op=>op.path===ledgerName)) : undefined;
      const row=destination?.rows.get(retirement.ebook);
      if (!row || row.minutes<retirement.minutes || (row.progress?.updatedAt ?? -1)<retirement.updatedAt) {
        unresolved.push(path);
        continue;
      }
    }

    if (localChanged && remoteChanged) {
      if (sameContent(localEntry, remoteEntry) || (!localEntry && remoteEntry?.deletedAt)) continue;
      conflictsResolved += 1;
      if (remoteEntry && /\.md$/i.test(path)) {
        const decision = await resolve(path,localEntry,remoteEntry,previousEntry);
        if (decision === "preserve") {
          unresolved.push(path);
          conflictsResolved -= 1;
          logger.warn("私人笔记两端版本已保留，等待核对", { path });
          continue;
        }
        if (decision === "delete") {
          if (localEntry) localApplications.push({kind:"delete-local",path,expectedLocal});
          else planRemoteDeletion(path);
          continue;
        }
        if (decision) {
          const entry = {path,sha256:decision.sha256,size:decision.data.byteLength,updatedAt:Date.now()};
          if (!sameContent(entry,remoteEntry)) {
            planUpload(path,entry,decision.data);
          }
          if (!sameContent(entry,localEntry)) localApplications.push({kind:"download",path,expectedLocal,entry:nextEntries[path],merged:decision.data});
          continue;
        }
      }
      // A deletion has no trustworthy local timestamp. Preserve a concurrent
      // remote edit rather than creating a tombstone from ambiguous intent.
      if (!localEntry && isLive(remoteEntry)) {
        localApplications.push({ kind: "download", path, entry: remoteEntry, expectedLocal });
        logger.warn("Private sync conflict resolved with remote version", { path, reason: "local deletion and remote change" });
        continue;
      }
      if (localEntry && remoteEntry?.deletedAt) {
        planUpload(path, localEntry);
        logger.warn("Private sync conflict resolved with local version", { path, reason: "remote deletion and local change" });
        continue;
      }
      if ((localEntry?.updatedAt ?? 0) >= entryTime(remoteEntry)) {
        if (localEntry) planUpload(path, localEntry);
        else planRemoteDeletion(path);
        logger.warn("Private sync conflict resolved with newer local version", { path });
      } else if (isLive(remoteEntry)) {
        localApplications.push({ kind: "download", path, entry: remoteEntry, expectedLocal });
        logger.warn("Private sync conflict resolved with newer remote version", { path });
      } else {
        localApplications.push({ kind: "delete-local", path, expectedLocal });
        logger.warn("Private sync conflict resolved with newer remote deletion", { path });
      }
      continue;
    }

    if (localChanged) {
      if (localEntry) planUpload(path, localEntry);
      else planRemoteDeletion(path);
    } else if (remoteChanged) {
      if (isLive(remoteEntry)) localApplications.push({ kind: "download", path, entry: remoteEntry, expectedLocal });
      else if (remoteEntry?.deletedAt) localApplications.push({ kind: "delete-local", path, expectedLocal });
    }
  }
  return { nextEntries, unresolved, remoteUploads, localApplications, conflictsResolved, logicalRemoteDeletes };
}

export class PrivateNotesSynchronizer {
  constructor(
    private readonly settings: TeamCoreSettings,
    private readonly logger: Logger,
    private readonly remote: PrivateSyncRemote = createPrivateRemote(settings, logger),
    private readonly transactionPath = "private-sync-transaction.json",
    private readonly reading?: ReadingState,
    private readonly checkpoint?: (entries: PrivateSyncState["entries"], binding: PrivateBinding) => Promise<void>,
    private readonly reportBackup?: (folder: string, count: number) => void
  ) {}

  private storageBinding(state: PrivateSyncState): PrivateBinding {
    assertPrivateStateAvailable(state);
    const binding = state.targetId ? { targetId: state.targetId } : {};
    if (this.settings.privateSyncProvider !== "s3") return binding;
    assertPrivateS3Binding(this.settings, state);
    return { ...binding, s3Prefix: privateS3Prefix(this.settings) };
  }

  async sync(vault: BinaryVault, state: PrivateSyncState, onProgress?: PrivateSyncProgress, fullScan = false): Promise<PrivateSyncResult> {
    this.storageBinding(state);
    if (!await vault.exists(PRIVATE_FOLDER)) assertPrivateRootCanBeCreated(state);
    await vault.mkdir(PRIVATE_FOLDER);
    state = await this.recoverLocalTransaction(vault, state);
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const result = await this.syncOnce(vault, state, onProgress, fullScan);
      if (result) return result;
      this.logger.warn("Private sync index changed during conditional commit; replanning", { attempt });
    }
    throw new Error("私人笔记同步清单在其他设备上连续更新，未覆盖远端数据，请稍后重试");
  }

  /** Restore one private path to the last confirmed local sync baseline. */
  async restoreBaselinePath(vault: BinaryVault, state: PrivateSyncState, path: string): Promise<"restored" | "removed"> {
    this.storageBinding(state);
    if (!state.baselineEstablished) throw new Error("私人笔记尚未建立同步基线，无法按单文件撤销");
    const relativePath = privateRelativePath(path);
    if (!await vault.exists(PRIVATE_FOLDER)) assertPrivateRootCanBeCreated(state);
    state = await this.recoverLocalTransaction(vault, state);
    const previous = state.entries[relativePath];
    const current = await readPrivateFile(vault, relativePath);
    await vault.mkdir(PRIVATE_FOLDER);
    if (isLive(previous)) {
      const operation: PrivateLocalApplication = { kind: "download", path: relativePath, entry: previous, expectedLocal: current };
      await this.downloadAndStage(vault, [operation]);
      await this.applyLocalTransaction(vault, [operation], () => undefined, "撤销本地更改", undefined, this.storageBinding(state));
      return "restored";
    }
    if (current) {
      const operation: PrivateLocalApplication = { kind: "delete-local", path: relativePath, expectedLocal: current };
      await this.applyLocalTransaction(vault, [operation], () => undefined, "撤销本地新增", undefined, this.storageBinding(state));
    }
    return "removed";
  }

  private async syncOnce(vault: BinaryVault, state: PrivateSyncState, onProgress: PrivateSyncProgress | undefined, fullScan: boolean): Promise<PrivateSyncResult | undefined> {
    const binding = this.storageBinding(state);
    // Keep the run's common ancestor, but pair each fresh disk scan (including
    // CAS retries) with the migration journal that authorized those bytes.
    await this.reading?.markdown?.settled();
    const journal=this.reading?.markdown ? this.settings.privateSyncState : state;
    const retirements=new Map(journal.readingRetirements?.map(item=>[item.path,item]));
    const migrating=journal.readingMigrationPending || retirements.size>0;
    const pendingPaths = [...new Set([...(state.pendingPaths ?? []),...retirements.keys(),...(migrating?[ledgerName]:[])])].sort();
    // A missing baseline is an explicit recovery boundary. Every later normal
    // cycle reads only paths recorded from Vault events.
    const useFullScan = fullScan || state.fullScanPending || state.baselineEstablished !== true;
    const [remoteIndex, local] = await Promise.all([
      this.remote.readIndex(),
      useFullScan ? scanPrivateFiles(vault, state) : scanPaths(vault, pendingPaths)
    ]);
    const parsedManifest = parseManifest(remoteIndex.data);
    // A read may have overlapped a short write. A later edit is also checked
    // against the scanned hash before upload and before local application.
    await this.reading?.markdown?.settled();
    if (this.reading?.markdown && (journal.readingRetirements!==this.settings.privateSyncState.readingRetirements ||
        journal.readingMigrationPending!==this.settings.privateSyncState.readingMigrationPending)) {
      throw new Error("扫描期间阅读记录已迁移，请重新同步私人笔记");
    }
    const remoteEntries = { ...(parsedManifest?.entries ?? {}) };
    const previous = state.version === 1 ? state.entries : {};
    ensureRemoteContinuity(remoteEntries, previous);
    // There is one final ledger per plan. A CAS retry starts with a fresh snapshot.
    let destination:Promise<ReturnType<typeof ledgerDocument>> | undefined;
    const readLedger=(entry:PrivateSyncEntry,upload?:PrivateRemoteUpload)=>destination ??= (async()=>{
      if ((entry.size ?? 0)>VAULT_TRANSFER_CHUNK_SIZE) return;
      const bytes=upload?.merged ?? (upload ? await vault.read(`${PRIVATE_FOLDER}/${ledgerName}`) : await this.remote.read(entryRemoteFilePath(ledgerName,entry)));
      if (!bytes || await sha256Hex(bytes)!==entry.sha256) return;
      try { return ledgerDocument(new TextDecoder("utf-8",{fatal:true}).decode(bytes)); } catch { return; }
    })();
    const plan = await planPrivateSync(remoteEntries, local, previous, this.logger, useFullScan, retirements,readLedger,
      (path,ours,theirs,base)=>migrating && path===ledgerName && ours && theirs.deletedAt
        ? Promise.resolve("preserve") : this.resolveMarkdown(vault,path,ours,theirs,base));
    let current = 0;
    const reading = this.settings.privateSyncEnabled ? this.reading : undefined;
    const personal = parsedManifest?.personalState;
    const prior=mergeProgress(personal ?? {});
    const snapshot=reading?.snapshot();
    // local-state migrations also retire an old source: the position embedded in
    // the remote index. Never erase it while its destination is missing or held.
    if (reading?.markdown && snapshot?.readingProgressDeleted && prior.readingProgress) {
      const entry=plan.nextEntries[ledgerName];
      for (const [path,old] of Object.entries(prior.readingProgress)) {
        const stamp=snapshot.readingProgressDeleted[path];
        if (!stamp || stamp<=old.updatedAt) continue;
        const ledger=isLive(entry) && !plan.unresolved.includes(ledgerName)
          ? await readLedger(entry,plan.remoteUploads.find(op=>op.path===ledgerName)) : undefined;
        const progress=ledger?.rows.get(ebookKey(path) ?? path)?.progress;
        if (!progress || progress.updatedAt<stamp-1) delete snapshot.readingProgressDeleted[path];
      }
    }
    const merged = snapshot ? mergeProgress(prior,snapshot) : undefined;
    const changed = merged && JSON.stringify(merged) !== JSON.stringify(prior);
    const publish = changed || !sameManifestEntries(plan.nextEntries, remoteEntries);
    // Reading an existing WebDAV manifest needs no MKCOL round trips.
    if (publish || plan.remoteUploads.length) await this.remote.initialize();
    const downloads = plan.localApplications.filter(op => op.kind === "download").length;
    const total = Math.max(plan.remoteUploads.length + plan.localApplications.length + downloads + Number(publish), 1);
    const advance = (path: string): void => { current += 1; onProgress?.(current, total, path); };
    let uploaded = 0;
    // Validate all required remote bytes before publishing the index or
    // changing local files. This makes a corrupt object fail as a no-op.
    await this.downloadAndStage(vault, plan.localApplications, advance);
    // Phase 1: immutable object writes. These are harmless if a subsequent
    // index CAS loses a race and can be re-used by any future manifest.
    await transferFiles(plan.remoteUploads, async upload => {
      const fullPath = `${PRIVATE_FOLDER}/${upload.path}`;
      const stat = await vault.stat(fullPath);
      const current = upload.entry;
      if (upload.merged) {
        if (!sameLocalSnapshot(await readPrivateFile(vault,upload.path),local.get(upload.path))) throw new Error(`私人笔记在合并期间被修改：${upload.path}`);
        await this.remote.write(upload.objectKey,upload.merged,mimeFromPath(upload.path));
        uploaded += 1;
        advance(upload.path);
        return;
      }
      if (!stat || stat.type !== "file" || stat.size !== current.size) {
        throw new Error(`私人笔记在上传期间已被修改：${upload.path}；已停止同步以保护本地内容，请重新同步`);
      }
      if (current.size > VAULT_TRANSFER_CHUNK_SIZE) {
        if (!this.remote.writeFromChunks) throw new Error(`当前私人同步服务不支持大文件上传：${upload.path}`);
        if (await sha256VaultFile(vault, fullPath, stat.size) !== current.sha256) throw new Error(`私人笔记在上传期间已被修改：${upload.path}`);
        await this.remote.writeFromChunks(upload.objectKey, current.sha256, current.size, mimeFromPath(upload.path), (onChunk) =>
          readVaultInChunks(vault, fullPath, current.size, onChunk)
        );
      } else {
        const data = await vault.read(fullPath);
        if (data.byteLength !== current.size || await sha256Hex(data) !== current.sha256) throw new Error(`私人笔记在上传期间已被修改：${upload.path}`);
        await this.remote.write(upload.objectKey, data, mimeFromPath(upload.path));
      }
      uploaded += 1;
      advance(upload.path);
    });
    // Phase 2: publish the complete index atomically. No local file has been
    // changed yet, so a conflict retry always sees the user's original state.
    if (publish) {
      const indexWrite = await this.remote.writeIndex(manifestData(plan.nextEntries, changed ? merged : personal), remoteIndex.version);
      if (indexWrite === "conflict") return undefined;
      advance("私人笔记同步清单");
    }
    // Phase 3: materialize remote effects only after the remote authority is
    // established. Tombstones intentionally retain immutable objects; GC is a
    // separate delayed, reference-aware maintenance concern.
    const applied = await this.applyBatches(vault, plan.localApplications, advance, "同步", plan.nextEntries, binding);
    // Re-read live progress after CAS: the user may have turned a page during upload.
    if (reading && merged) await reading.mergeRemote(merged);
    // The remote manifest must retain its current entries. Only the local
    // baseline stays at the common ancestor until the user reconciles the file.
    const entries = { ...plan.nextEntries };
    for (const path of plan.unresolved) {
      if (previous[path]) entries[path] = previous[path];
      else delete entries[path];
    }
    return {
      state: { version: 1, entries, baselineEstablished: true, pendingPaths: plan.unresolved, ...binding,
        ...(retirements.size ? {readingRetirements:journal.readingRetirements?.filter(({path})=>plan.unresolved.includes(path))} : {}) },
      uploaded,
      downloaded: applied.downloaded,
      deletedRemote: plan.logicalRemoteDeletes,
      deletedLocal: applied.deletedLocal,
      conflictsResolved: plan.conflictsResolved,
      preservedLocal: plan.unresolved.length
    };
  }

  private async resolveMarkdown(vault:BinaryVault,path:string,ours:LocalSnapshot|undefined,theirs:PrivateSyncEntry,base?:PrivateSyncEntry):Promise<Resolution|undefined> {
    const decoder = new TextDecoder("utf-8",{fatal:true,ignoreBOM:true});
    const read = async (entry:PrivateSyncEntry,version:"local"|"remote"|"ancestor") => {
      if ((entry.size ?? 0)>VAULT_TRANSFER_CHUNK_SIZE) return;
      const data = version === "local" ? await vault.read(`${PRIVATE_FOLDER}/${path}`) : await this.remote.read(entryRemoteFilePath(path,entry));
      if (!data || data.byteLength!==entry.size || await sha256Hex(data)!==entry.sha256) {
        // Legacy keys may already point at the latest version. An unavailable
        // ancestor prevents a merge, but is never a source of applied bytes.
        if (version === "ancestor") return;
        throw new Error(`私人笔记合并校验失败：${path}`);
      }
      try { return decoder.decode(data); } catch { return; }
    };
    const text = ours ? await read(ours,"local") : "";
    const remoteText = isLive(theirs) ? await read(theirs,"remote") : "";
    if (path===ledgerName && ((ours && (!text || !ledgerDocument(text))) || (isLive(theirs) && (!remoteText || !ledgerDocument(remoteText))))) return "preserve";
    const managed = (value:string | undefined) => !!value && (isKanbanBoardFrontmatter(value) || isReadingNote(value));
    if (!managed(text) && !managed(remoteText)) {
      if (text !== undefined && remoteText !== undefined) return;
      // Only an immutable ancestor can identify an oversized/undecodable card.
      return isLive(base) && base.objectKey && managed(await read(base,"ancestor")) ? "preserve" : undefined;
    }
    if (text === undefined || remoteText === undefined) return "preserve";
    const original = isLive(base) ? await read(base,"ancestor") : "";
    if (original === undefined) return "preserve";
    if (!ours || theirs.deletedAt) {
      const survivor = ours ? text : remoteText;
      if (/^阅读记录\/[a-f0-9]{24}\.md$/i.test(path)) return "preserve";
      if (original && (readingOnlyChange(original,survivor) || layoutOnlyChange(original,survivor))) return "delete";
      return "preserve";
    }
    // Stripping a legacy card is a migration, not a competing zero-minute save.
    // Keep a concurrent old-client update addressable instead of refilling the card.
    const ancestor=readingDocument(original);
    if (ancestor && ancestor.plain!==original && ancestor.fm.type==="book") {
      const left=readingDocument(text), right=readingDocument(remoteText);
      if (left && right && (left.plain===text)!==(right.plain===remoteText)) {
        const legacy=left.plain===text ? right : left;
        if (JSON.stringify(legacy.record)!==JSON.stringify(ancestor.record)) return "preserve";
        const stripped=mergeReading(ancestor.plain,left.plain,right.plain);
        if (!stripped) return "preserve";
        const data=new TextEncoder().encode(stripped).buffer;
        return {data,sha256:await sha256Hex(data)};
      }
    }
    const merged = mergeReading(original,text,remoteText) ?? mergeBoard(original,text,remoteText);
    if (merged === undefined) return "preserve";
    const data = new TextEncoder().encode(merged).buffer;
    if (data.byteLength>VAULT_TRANSFER_CHUNK_SIZE) return "preserve";
    return {data,sha256:await sha256Hex(data)};
  }

  private transactionStageRoot(): string {
    return `${this.transactionPath}.staging`;
  }

  private stagedPath(kind: "before" | "target", path: string): string {
    return `${this.transactionStageRoot()}/${kind}/${base64UrlEncode(privateRelativePath(path))}`;
  }

  private async verifyStagedFile(vault: BinaryVault, staged: PrivateStagedFile): Promise<void> {
    const stat = await vault.stat(staged.path).catch(() => null);
    if (!stat || stat.type !== "file" || stat.size !== staged.size) {
      throw new Error(`私人笔记事务暂存文件无效：${staged.path}`);
    }
  }

  /** Some mobile adapters resolve a write even when the file is empty or short.
   * Only repeat failed size checks, never source changes or transport errors. */
  private async writeVerified(vault: BinaryVault, staged: PrivateStagedFile, write: () => Promise<void>): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      await write();
      try {
        await this.verifyStagedFile(vault, staged);
        break;
      } catch (error) {
        if (await vault.exists(staged.path)) await vault.remove(staged.path);
        if (attempt >= 3) throw error;
        this.logger.warn("Retrying short private staging write", { attempt: attempt + 1, size: staged.size });
        await new Promise<void>(resolve => window.setTimeout(resolve, 20 * (attempt + 1)));
      }
    }
    // Source hashes cannot detect a same-length corruption in the adapter.
    // Read back once in bounded chunks before permitting any destructive step.
    if (await sha256VaultFile(vault, staged.path, staged.size) !== staged.sha256) {
      await vault.remove(staged.path);
      throw new Error(`私人笔记暂存或备份校验失败，已停止写入：${staged.path}`);
    }
  }

  private async stageExistingPrivateFile(vault: BinaryVault, path: string, snapshot: LocalSnapshot, destination = this.stagedPath("before", path)): Promise<PrivateStagedFile> {
    const staged = { path: destination, sha256: snapshot.sha256, size: snapshot.size };
    await this.writeVerified(vault, staged, () => this.copySnapshot(vault, path, snapshot, staged));
    return staged;
  }

  private async copySnapshot(vault: BinaryVault, path: string, snapshot: LocalSnapshot, staged: PrivateStagedFile): Promise<void> {
    if (snapshot.size <= VAULT_TRANSFER_CHUNK_SIZE) {
      const data = await vault.read(`${PRIVATE_FOLDER}/${path}`);
      if (data.byteLength !== snapshot.size || await sha256Hex(data) !== snapshot.sha256) {
        throw new Error(`私人笔记在事务准备期间已被修改：${path}`);
      }
      await vault.write(staged.path, data);
      return;
    }
    const hasher = await createSHA256();
    hasher.init();
    let wrote = false;
    await readVaultInChunks(vault, `${PRIVATE_FOLDER}/${path}`, snapshot.size, async (chunk) => {
      hasher.update(new Uint8Array(chunk));
      if (!wrote) { await vault.write(staged.path, chunk); wrote = true; }
      else await vault.append(staged.path, chunk);
    });
    if (hasher.digest() !== snapshot.sha256) throw new Error(`私人笔记在事务准备期间已被修改：${path}`);
  }

  private async downloadAndStage(vault: BinaryVault, operations: readonly PrivateLocalApplication[], advance?: (path: string) => void): Promise<void> {
    await vault.rmdir(this.transactionStageRoot(), true).catch(() => undefined);
    const downloads = operations.filter(operation => operation.kind === "download");
    if (!downloads.length) return;
    await vault.mkdir(`${this.transactionStageRoot()}/target`);
    await transferFiles(downloads, async operation => {
      const targetPath = this.stagedPath("target", operation.path);
      const expectedSize = operation.entry.size;
      const expectedHash = operation.entry.sha256;
      if (typeof expectedHash !== "string" || typeof expectedSize !== "number" || !Number.isSafeInteger(expectedSize) || expectedSize < 0) throw new Error(`私人笔记远端条目无效：${operation.path}`);
      const staged = {path: targetPath, size: expectedSize, sha256: expectedHash};
      if (expectedSize > VAULT_TRANSFER_CHUNK_SIZE) {
        await this.writeVerified(vault, staged, () => this.downloadChunks(vault, operation, staged));
      } else {
        const data = operation.merged ?? await this.remote.read(entryRemoteFilePath(operation.path, operation.entry));
        if (!data || data.byteLength !== expectedSize || await sha256Hex(data) !== expectedHash) throw new Error(`私人笔记远端文件校验失败：${operation.path}`);
        await this.writeVerified(vault, staged, () => vault.write(targetPath, data));
      }
      advance?.(`下载暂存：${operation.path}`);
    });
  }

  private async downloadChunks(vault: BinaryVault, operation: Extract<PrivateLocalApplication, {kind:"download"}>, staged: PrivateStagedFile): Promise<void> {
    if (!this.remote.readInChunks) throw new Error(`当前私人同步服务不支持安全分片下载：${operation.path}；请改用支持 Range 的 WebDAV/S3 服务`);
    const hasher = await createSHA256();
    hasher.init();
    let nextOffset = 0;
    await this.remote.readInChunks(entryRemoteFilePath(operation.path, operation.entry), staged.size, async (chunk, offset, total) => {
      if (total !== staged.size || offset !== nextOffset || !chunk.byteLength || offset + chunk.byteLength > staged.size) {
        throw new Error(`私人笔记远端分片响应无效：${operation.path}`);
      }
      hasher.update(new Uint8Array(chunk));
      if (nextOffset === 0) await vault.write(staged.path, chunk);
      else await vault.append(staged.path, chunk);
      nextOffset += chunk.byteLength;
    });
    if (nextOffset !== staged.size || hasher.digest() !== staged.sha256) throw new Error(`私人笔记远端文件校验失败：${operation.path}`);
  }

  private async stagedTarget(vault: BinaryVault, path: string, entry: PrivateSyncEntry): Promise<PrivateStagedFile> {
    if (typeof entry.sha256 !== "string" || typeof entry.size !== "number" || !Number.isSafeInteger(entry.size)) throw new Error(`私人笔记下载计划无效：${path}`);
    const staged: PrivateStagedFile = { path: this.stagedPath("target", path), sha256: entry.sha256, size: entry.size };
    await this.verifyStagedFile(vault, staged);
    return staged;
  }

  private async replaceFromStage(vault: BinaryVault, staged: PrivateStagedFile, path: string, expected: LocalSnapshot | undefined, onStart?: () => void): Promise<void> {
    const destination = `${PRIVATE_FOLDER}/${path}`;
    await this.verifyStagedFile(vault, staged);
    if (await sha256VaultFile(vault, staged.path, staged.size) !== staged.sha256) {
      throw new Error(`私人笔记事务暂存内容校验失败：${destination}`);
    }
    const parent = normalizeVaultPath(destination).split("/").slice(0, -1).join("/");
    if (parent) await vault.mkdir(parent);
    // Hashing a large target can take seconds. Check the destination last,
    // including during replay and rollback, before removing any user bytes.
    if (!sameLocalSnapshot(await readPrivateFile(vault, path), expected)) throw new Error(`私人笔记在安装期间已被修改：${path}`);
    onStart?.();
    if (expected) await vault.remove(destination);
    if (await vault.exists(destination)) throw new Error(`私人笔记安装路径已被占用：${path}`);
    await vault.rename(staged.path, destination);
    const installed = await readPrivateFile(vault, path);
    if (!installed || installed.size !== staged.size || installed.sha256 !== staged.sha256) {
      throw new Error(`私人笔记安装校验失败：${path}`);
    }
  }

  private async removeVerified(vault: BinaryVault, path: string): Promise<void> {
    await vault.remove(path);
    if (await vault.exists(path)) throw new Error(`私人笔记删除未生效：${path}`);
  }

  /** Downloads are verified before publication. Commit only applied entries;
   * unstarted batches and unresolved conflicts retain their common ancestor. */
  private async applyBatches(vault: BinaryVault, operations: readonly PrivateLocalApplication[], advance: (path:string) => void,
    phase: string, entries: PrivateSyncState["entries"], binding: PrivateBinding): Promise<{ downloaded: number; deletedLocal: number }> {
    const batches = localBatches(operations);
    const total = { downloaded: 0, deletedLocal: 0 };
    for (const batch of batches) {
      const committed: PrivateSyncState["entries"] = {};
      for (const {path} of batch) if (entries[path]) committed[path] = entries[path];
      const applied = await this.applyLocalTransaction(vault, batch, advance, phase, committed, binding);
      total.downloaded += applied.downloaded;
      total.deletedLocal += applied.deletedLocal;
      if (batch !== batches[batches.length - 1]) await vault.rmdir(`${this.transactionStageRoot()}/before`, true).catch(() => undefined);
    }
    if (batches.length) await vault.rmdir(this.transactionStageRoot(), true).catch(() => undefined);
    return total;
  }

  /**
   * Applies a bounded, durable write transaction. Only planned paths are read
   * or journaled. A failed write is rolled back immediately; a crash leaves a
   * journal that is completed or rejected before any later reconciliation.
   */
  private applyLocalTransaction(
    vault: BinaryVault, operations: readonly PrivateLocalApplication[], advance: (path: string) => void,
    phase: string, committed: PrivateSyncState["entries"] | undefined, binding: PrivateBinding
  ) {
    const apply = async () => {
      const result = await this.writeLocalBatch(vault, operations, advance, phase, committed, binding);
      // Leave the journal replayable until the corresponding baseline is durable.
      if (committed) {
        await this.checkpoint?.(committed, binding);
        await this.removeVerified(vault, this.transactionPath);
      }
      return result;
    };
    const records = this.reading?.markdown;
    return records && operations.some(op => /\.md$/i.test(op.path)) ? records.withLocalApply(apply) : apply();
  }

  private async writeLocalBatch(
    vault: BinaryVault,
    operations: readonly PrivateLocalApplication[],
    advance: (path: string) => void,
    phase: string,
    committed: PrivateSyncState["entries"] | undefined,
    binding: PrivateBinding
  ): Promise<{ downloaded: number; deletedLocal: number }> {
    if (!operations.length) return { downloaded: 0, deletedLocal: 0 };
    const journalOperations: PrivateLocalTransactionEntry[] = [];
    for (const operation of operations) {
      const current = await readPrivateFile(vault, operation.path);
      if (!sameLocalSnapshot(current, operation.expectedLocal)) {
        throw new Error(`私人笔记在${phase}期间已被修改：${operation.path}；已停止写入以保护本地内容，请重新${phase}`);
      }
      const before = current
        ? await this.stageExistingPrivateFile(vault, operation.path, current)
        : undefined;
      const target = operation.kind === "download" ? await this.stagedTarget(vault, operation.path, operation.entry) : undefined;
      journalOperations.push({ kind: operation.kind, path: operation.path, ...(before ? { before } : {}), ...(target ? { target } : {}) });
    }
    const journal: PrivateLocalTransaction = {
      version: 2,
      binding,
      committed,
      operations: journalOperations
    };
    const data = new TextEncoder().encode(JSON.stringify(journal)).buffer;
    const temporary = `${this.transactionStageRoot()}/journal`;
    const journalHash = await sha256Hex(data);
    await this.writeVerified(vault, {path: temporary, size: data.byteLength, sha256: journalHash}, () => vault.write(temporary, data));
    await vault.rename(temporary, this.transactionPath);
    if (await sha256Hex(await vault.read(this.transactionPath)) !== journalHash) {
      throw new Error("私人笔记事务日志安装校验失败，已停止同步");
    }
    let started = 0;
    let downloaded = 0;
    let deletedLocal = 0;
    try {
      for (const [index, operation] of operations.entries()) {
        if (operation.kind === "download") {
          const target = journalOperations[index].target;
          if (!target) throw new Error(`私人笔记下载计划丢失：${operation.path}`);
          await this.replaceFromStage(vault, target, operation.path, operation.expectedLocal, () => { started = index + 1; });
          downloaded += 1;
        } else {
          const current = await readPrivateFile(vault, operation.path);
          if (!sameLocalSnapshot(current, operation.expectedLocal)) throw new Error(`私人笔记在${phase}期间已被修改：${operation.path}`);
          started = index + 1;
          if (current) await this.removeVerified(vault, `${PRIVATE_FOLDER}/${operation.path}`);
          deletedLocal += 1;
        }
        advance(operation.path);
      }
      if (!committed) {
        await this.removeVerified(vault, this.transactionPath);
        await vault.rmdir(this.transactionStageRoot(), true).catch(() => undefined);
      }
      return { downloaded, deletedLocal };
    } catch (error) {
      let rollbackError: unknown;
      try {
        // An untouched later path may now contain a user's new edit, even if
        // those bytes happen to match the planned download.
        await this.rollbackLocalTransaction(vault, { ...journal, operations: journal.operations.slice(0, started) });
      } catch (rollback) {
        rollbackError = rollback;
      }
      if (rollbackError instanceof Error) {
        throw new Error(`私人笔记${phase}失败且自动回滚未完成：${rollbackError.message}；请勿继续同步并保留诊断日志`);
      }
      throw error;
    }
  }

  private async recoverLocalTransaction(vault: BinaryVault, state: PrivateSyncState): Promise<PrivateSyncState> {
    if (!await vault.exists(this.transactionPath)) {
      await vault.rmdir(this.transactionStageRoot(), true).catch(() => undefined);
      return state;
    }
    const recover = () => this.replayLocalTransaction(vault, state);
    return this.reading?.markdown ? this.reading.markdown.withLocalApply(recover) : recover();
  }

  private async replayLocalTransaction(vault: BinaryVault, state: PrivateSyncState): Promise<PrivateSyncState> {
    let journal: PrivateLocalTransaction;
    try {
      const data = await vault.read(this.transactionPath);
      const parsed = JSON.parse(new TextDecoder().decode(data)) as PrivateLocalTransaction;
      if (parsed.version !== 2 || !Array.isArray(parsed.operations)) throw new Error("事务结构无效");
      journal = parsed;
      const current = this.storageBinding(state);
      if (journal.binding !== undefined && (!journal.binding || journal.binding.targetId !== current.targetId || journal.binding.s3Prefix !== current.s3Prefix)) {
        throw new Error("私人事务的存储目标已变化");
      }
      const paths = new Set<string>();
      for (const operation of journal.operations) {
        operation.path = privateRelativePath(operation.path);
        if (paths.has(operation.path) || operation.path in Object.prototype) throw new Error("事务路径无效或重复");
        paths.add(operation.path);
      }
      if (journal.binding && journal.committed === undefined) {
        // Only single-path undo can omit a checkpoint on a bound journal.
        // Its destination must already be the durable local baseline.
        const [op] = journal.operations;
        const prior = op && state.entries[op.path];
        if (journal.operations.length !== 1 || (isLive(prior)
          ? op.target?.sha256 !== prior.sha256 || op.target.size !== prior.size
          : op.kind !== "delete-local")) throw new Error("事务基线缺少目标");
      }
      if (journal.committed !== undefined) {
        journal.committed = parsePrivateEntries(journal.committed);
        const planned = new Map(journal.operations.map(op => [op.path, op]));
        // A reset can delete a local-only file without a remote tombstone.
        if (journal.operations.some(op => (op.kind === "download" || state.entries[op.path]) && !journal.committed?.[op.path])) {
          throw new Error("事务基线缺少目标");
        }
        for (const [path, entry] of Object.entries(journal.committed)) {
          const op = planned.get(path);
          if (!op || (op.kind === "download" ? !isLive(entry) || entry.sha256 !== op.target?.sha256 || entry.size !== op.target.size : !entry.deletedAt)) {
            throw new Error("事务基线与目标不符");
          }
        }
      }
      for (const operation of journal.operations) {
        const validStaged = (staged: PrivateStagedFile | undefined, kind: "before" | "target"): boolean => !staged || (
          typeof staged.path === "string" && staged.path === this.stagedPath(kind, operation.path)
          && typeof staged.sha256 === "string" && /^[0-9a-f]{64}$/i.test(staged.sha256)
          && Number.isSafeInteger(staged.size) && staged.size >= 0
        );
        if ((operation.kind !== "download" && operation.kind !== "delete-local") || !validStaged(operation.before, "before") || !validStaged(operation.target, "target") || (operation.kind === "download") !== Boolean(operation.target)) {
          throw new Error("事务条目无效");
        }
      }
    } catch (error) {
      throw new Error(`私人笔记本地事务日志无效，已停止同步以保护数据：${error instanceof Error ? error.message : String(error)}`);
    }
    // The journal is written only after remote authority has been published or
    // a read-only pull has fully verified its source bytes. Complete it only
    // when every path remains either at its before-image or its intended end.
    for (const operation of journal.operations) {
      const current = await readPrivateFile(vault, operation.path);
      const matches = (value: LocalSnapshot | undefined, expected: PrivateStagedFile | undefined): boolean =>
        Boolean(value && expected && value.sha256 === expected.sha256 && value.size === expected.size) || (!value && !expected);
      const intended = operation.kind === "download" ? operation.target : undefined;
      if (matches(current, intended)) continue;
      // A crash can happen after replaceFromStage removes an old destination
      // but before its rename. The verified target staging file remains the
      // authority in that narrow swap window.
      const interruptedReplacement = operation.kind === "download" && !current && Boolean(operation.before);
      if (!matches(current, operation.before) && !interruptedReplacement) throw new Error(`私人笔记事务恢复发现新的本地编辑：${operation.path}；已停止同步以保护数据`);
      if (operation.kind === "download") {
        if (!operation.target) throw new Error(`私人笔记事务缺少下载目标：${operation.path}`);
        await this.replaceFromStage(vault, operation.target, operation.path, current);
      } else if (current) {
        await this.removeVerified(vault, `${PRIVATE_FOLDER}/${operation.path}`);
      }
    }
    // 0.3.3 recorded only the staged digest. Retain that common ancestor
    // across an offline restart so the restored file's new mtime cannot win
    // against a later peer edit. Timestamp 1 forces metadata reconciliation;
    // these local entries are never copied into the outgoing manifest.
    if (!journal.binding && !journal.committed) {
      const recovered: PrivateSyncState["entries"] = {};
      for (const {path, target} of journal.operations) {
        const prior = state.entries[path];
        if (target) {
          recovered[path] = isLive(prior) && prior.sha256 === target.sha256 && prior.size === target.size ? prior : {
            sha256: target.sha256, size: target.size, updatedAt: 1, objectKey: versionedRemoteFilePath(path, target.sha256)
          };
        } else if (prior) recovered[path] = prior.deletedAt ? prior : { deletedAt: 1 };
      }
      journal.committed = recovered;
    }
    if (journal.committed) await this.checkpoint?.(journal.committed, this.storageBinding(state));
    await this.removeVerified(vault, this.transactionPath);
    await vault.rmdir(this.transactionStageRoot(), true).catch(() => undefined);
    return { ...state, entries: { ...state.entries, ...journal.committed },
      pendingPaths: [...new Set([...(state.pendingPaths ?? []), ...journal.operations.map(op => op.path)])] };
  }

  private async rollbackLocalTransaction(vault: BinaryVault, journal: PrivateLocalTransaction): Promise<void> {
    for (const operation of [...journal.operations].reverse()) {
      const current = await readPrivateFile(vault, operation.path);
      const currentMatchesTarget = operation.kind === "delete-local"
        ? current === undefined
        : Boolean(current && operation.target && current.sha256 === operation.target.sha256 && current.size === operation.target.size);
      const removedBeforeRename = operation.kind === "download" && !current && Boolean(operation.before);
      if (!currentMatchesTarget && !removedBeforeRename) continue;
      if (operation.before) await this.replaceFromStage(vault, operation.before, operation.path, current);
      else if (current) await this.removeVerified(vault, `${PRIVATE_FOLDER}/${operation.path}`);
    }
    await this.removeVerified(vault, this.transactionPath);
    await vault.rmdir(this.transactionStageRoot(), true).catch(() => undefined);
  }

  /** Keep backups outside both sync trees, even when a missed event never
   * reached pendingPaths. Verify disk bytes before changing any original. */
  private async backupResetEdits(vault: BinaryVault, operations: PrivateLocalApplication[], previous: PrivateSyncState["entries"]): Promise<void> {
    for (const op of operations) {
      if (op.kind === "download" && !op.expectedLocal && await vault.exists(`${PRIVATE_FOLDER}/${op.path}`)) {
        throw new Error(`私人笔记文件路径已被文件夹占用或出现新修改：${op.path}`);
      }
    }
    const edits = operations.filter(op => op.expectedLocal && !sameContent(op.expectedLocal, previous[op.path]));
    if (!edits.length) return;
    const parent = this.transactionPath.slice(0, this.transactionPath.lastIndexOf("/") + 1);
    if (!parent) throw new Error("未配置本机私人备份目录，已停止重置");
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const folder = `${parent}private-reset-backups/${stamp}-${crypto.randomUUID()}`;
    for (const {path, expectedLocal} of edits) {
      if (!expectedLocal) continue;
      const destination = `${folder}/${privateRelativePath(path)}`;
      if (await vault.exists(destination)) throw new Error(`私人重置备份路径已占用：${destination}`);
      await this.stageExistingPrivateFile(vault, path, expectedLocal, destination);
    }
    this.reportBackup?.(folder, edits.length);
  }

  /** Applies remote private notes without uploading local-only files or changing the remote manifest. */
  async pull(vault: BinaryVault, state: PrivateSyncState, onProgress?: PrivateSyncProgress, overwriteLocal = false): Promise<PrivateSyncResult> {
    const binding = this.storageBinding(state);
    if (!overwriteLocal && !await vault.exists(PRIVATE_FOLDER)) assertPrivateRootCanBeCreated(state);
    state = await this.recoverLocalTransaction(vault, state);
    // A failed reset (e.g. offline) must not leave an empty replacement root.
    const localFiles = await vault.exists(PRIVATE_FOLDER) ? scanPrivateFiles(vault, state) : new Map<string, LocalSnapshot>();
    const [remoteIndex, local] = await Promise.all([this.remote.readIndex(), localFiles]);
    const manifest = parseManifest(remoteIndex.data);
    const remoteEntries = { ...(manifest?.entries ?? {}) };
    const previous = state.version === 1 ? state.entries : {};
    ensureRemoteContinuity(remoteEntries, previous);
    if (overwriteLocal && !Object.values(remoteEntries).some(isLive)) {
      throw new Error("个人网盘清单中没有可恢复的文件，已停止重置并保留本机私人笔记。请核对网盘地址和路径。");
    }
    const operations: PrivateLocalApplication[] = [];
    let preservedLocal = 0;
    const preservedPaths = new Set<string>();

    for (const path of Object.keys(remoteEntries).sort()) {
      const remoteEntry = remoteEntries[path];
      const localEntry = local.get(path);
      const previousEntry = previous[path];
      const localChanged = localEntry ? !sameContent(localEntry, previousEntry) : Boolean(isLive(previousEntry));
      if (isLive(remoteEntry)) {
        if (!sameContent(localEntry, remoteEntry) && !overwriteLocal && localChanged) {
          preservedLocal += 1;
          preservedPaths.add(path);
          this.logger.warn("Private remote import retained local change", { path });
        } else if (!sameContent(localEntry, remoteEntry)) {
          operations.push({ kind: "download", path, entry: remoteEntry, expectedLocal: localEntry });
        }
        continue;
      }
      // A remote tombstone only removes an unchanged file known to this
      // client. A local-only or locally edited note is retained for safety.
      if (remoteEntry.deletedAt && !overwriteLocal && localChanged) {
        preservedLocal += 1;
        preservedPaths.add(path);
        this.logger.warn("Private remote import retained local change", { path });
        continue;
      }
      if (remoteEntry.deletedAt && localEntry && (overwriteLocal || isLive(previousEntry))) {
        operations.push({ kind: "delete-local", path, expectedLocal: localEntry });
      }
    }
    // A deliberate reset means the remote index is the complete desired local
    // set. Keep local-only files until all remote downloads have validated.
    if (overwriteLocal) {
      for (const [path, localEntry] of local) {
        if (!remoteEntries[path]) operations.push({ kind: "delete-local", path, expectedLocal: localEntry });
      }
    }
    // Local-only files are equally important retained changes. They are not
    // present in the remote loop above, but must remain pending for a later
    // bidirectional sync instead of being reported as fully synchronized.
    if (!overwriteLocal) {
      for (const path of local.keys()) {
        if (!remoteEntries[path]) {
          preservedLocal += 1;
          preservedPaths.add(path);
        }
      }
    }

    let current = 0;
    const total = Math.max(operations.length + operations.filter(op => op.kind === "download").length, 1);
    const advance = (path: string): void => { current += 1; onProgress?.(current, total, path); };
    // Fetch and validate every remote byte before applying any destructive
    // local change. A reset must not empty the Vault merely because one later
    // remote object is unavailable or corrupt.
    await this.downloadAndStage(vault, operations, advance);
    if (overwriteLocal) await this.backupResetEdits(vault, operations, previous);
    const applied = await this.applyBatches(vault, operations, advance, "导入", remoteEntries, binding);
    if (this.settings.privateSyncEnabled && manifest?.personalState) await this.reading?.mergeRemote(manifest.personalState);
    if (!operations.length) onProgress?.(1, 1, "私人笔记已是最新");
    // A safe import didn't apply these remote versions. Advancing their base
    // here would turn the next three-way merge into an unconditional upload.
    for (const path of preservedPaths) {
      if (previous[path]) remoteEntries[path] = previous[path];
      else delete remoteEntries[path];
    }
    return {
      state: { version: 1, entries: remoteEntries, baselineEstablished: true, pendingPaths: [...preservedPaths].sort(), ...binding },
      uploaded: 0,
      downloaded: applied.downloaded,
      deletedRemote: 0,
      deletedLocal: applied.deletedLocal,
      conflictsResolved: 0,
      preservedLocal
    };
  }
}

class WebDavPrivateRemote extends WebDavTransport implements PrivateSyncRemote {
  constructor(settings: TeamCoreSettings, logger: Logger) {
    super(settings.privateWebdavUrl, settings.privateWebdavUsername, settings.privateWebdavPassword, "私人笔记", logger);
  }

  initialize(): Promise<void> {
    return this.createCollections(`${REMOTE_ROOT}/files`);
  }

  async read(path: string): Promise<ArrayBuffer | undefined> {
    const response = await this.request("GET", path);
    if (response.status === 404) return undefined;
    if (response.status < 200 || response.status >= 300) throw new Error(`WebDAV GET ${path} 失败（HTTP ${response.status}）`);
    return response.arrayBuffer;
  }

  async readInChunks(path: string, expectedSize: number, onChunk: PrivateRemoteChunkTarget): Promise<void> {
    await readRanges({ size: expectedSize, onChunk,
      invalid: () => new Error(`WebDAV 私人笔记分片响应无效：${path}`),
      get: async headers => {
        const response = await this.request("GET", path, undefined, undefined, headers);
        if (response.status === 404) throw new Error(`私人笔记远端文件不存在：${path}`);
        if (response.status !== 206) throw new Error(`WebDAV 未支持私人笔记安全分片下载（HTTP ${response.status}）：${path}`);
        return response;
      }
    });
  }

  async readIndex(): Promise<PrivateRemoteIndex> {
    const response = await this.request("GET", REMOTE_INDEX);
    if (response.status === 404) return { data: undefined, version: undefined };
    if (response.status < 200 || response.status >= 300) throw new Error(`WebDAV GET ${REMOTE_INDEX} 失败（HTTP ${response.status}）`);
    const version = response.headers.etag;
    if (!version) throw new Error("WebDAV 未返回 ETag，无法安全同步私人笔记");
    if (/^W\//i.test(version.trim())) throw new Error("WebDAV 仅返回弱 ETag，无法安全条件写入私人笔记清单");
    return { data: response.arrayBuffer, version };
  }

  async write(path: string, data: ArrayBuffer, contentType: string): Promise<void> {
    const response = await this.request("PUT", path, data, contentType);
    if (response.status < 200 || response.status >= 300) throw new Error(`WebDAV PUT ${path} 失败（HTTP ${response.status}）`);
  }

  async writeFromChunks(path: string, sha256: string, size: number, contentType: string, source: ChunkUploadSource): Promise<void> {
    await this.stream(path, sha256, size, contentType, source);
  }

  async writeIndex(data: ArrayBuffer, version: string | undefined): Promise<PrivateIndexWriteResult> {
    const condition: Record<string, string> = version ? { "if-match": version } : { "if-none-match": "*" };
    const response = await this.request("PUT", REMOTE_INDEX, data, "application/json", condition);
    if (response.status === 409 || response.status === 412) return "conflict";
    if (response.status < 200 || response.status >= 300) throw new Error(`WebDAV 条件写入私人同步清单失败（HTTP ${response.status}）`);
    return "written";
  }

}

class S3PrivateRemote implements PrivateSyncRemote {
  private readonly transport: S3Transport;
  private readonly prefix: string;

  constructor(settings: TeamCoreSettings, logger: Logger) {
    const prefix = privateS3Prefix(settings);
    if (prefix.split("/").some(part => part === "." || part === "..")) throw new Error("私人笔记 S3 Prefix 无效");
    this.prefix = prefix ? `${prefix}/` : "";
    this.transport = new S3Transport({
      ...settings,
      s3Endpoint: settings.privateS3Endpoint,
      s3Region: settings.privateS3Region,
      s3Bucket: settings.privateS3Bucket,
      s3Prefix: settings.privateS3Prefix,
      s3AccessKey: settings.privateS3AccessKey,
      s3SecretKey: settings.privateS3SecretKey
    }, logger);
    if (!this.transport.enabled()) throw new Error("私人笔记 S3 配置不完整");
  }

  async initialize(): Promise<void> {}
  read(path: string): Promise<ArrayBuffer | undefined> { return this.transport.readObject(this.prefix + path); }
  readInChunks(path: string, expectedSize: number, onChunk: PrivateRemoteChunkTarget): Promise<void> {
    return this.transport.readObjectInChunks(this.prefix + path, expectedSize, onChunk);
  }
  write(path: string, data: ArrayBuffer, contentType: string): Promise<void> { return this.transport.writeObject(this.prefix + path, data, contentType); }
  writeFromChunks(path: string, sha256: string, size: number, contentType: string, source: ChunkUploadSource): Promise<void> {
    return this.transport.writeObjectFromChunks(this.prefix + path, sha256, size, contentType, source);
  }
  readIndex(): Promise<PrivateRemoteIndex> { return this.transport.readObjectWithVersion(this.prefix + REMOTE_INDEX); }
  writeIndex(data: ArrayBuffer, version: string | undefined): Promise<PrivateIndexWriteResult> {
    return this.transport.writeObjectIfUnchanged(this.prefix + REMOTE_INDEX, data, "application/json", version);
  }
}

export function createPrivateRemote(settings: TeamCoreSettings, logger: Logger): PrivateSyncRemote {
  return settings.privateSyncProvider === "s3"
    ? new S3PrivateRemote(settings, logger)
    : new WebDavPrivateRemote(settings, logger);
}
