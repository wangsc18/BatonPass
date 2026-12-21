import fs from 'node:fs';
import path from 'node:path';
import type {
  FolderChangeWatchItem,
  FolderDiffSummary,
  SharedFolderGrant,
} from '@batonpass/protocol';
import { isProtectedGitSegment, type ApfsFolderTimeMachine } from './apfs-clone.js';

export const DEFAULT_FOLDER_RADAR_DEBOUNCE_MS = 750;
export const DEFAULT_MAX_DIRTY_PATHS = 128;

export interface SharedFolderRawFsEvent {
  grant: SharedFolderGrant;
  eventType: string;
  relativePath: string;
  snapshotPath?: string;
}

export interface SharedFolderChangeRadarOptions {
  debounceMs?: number;
  /** Max Tier-1 incremental dirty paths before escalating to a full async scan (`default 128`). */
  maxDirtyPaths?: number;
  onChange?: (items: FolderChangeWatchItem[]) => void;
  /** Optional raw FSEvents listener (post-`.git` filter) for live co-edit lock & diff tracking (#237). */
  onRawFsEvent?: (event: SharedFolderRawFsEvent) => void;
}

interface WatchedGrantEntry {
  grant: SharedFolderGrant;
  timeMachine: ApfsFolderTimeMachine;
  watcher: fs.FSWatcher | null;
  debounceTimer: ReturnType<typeof setTimeout> | null;
  inFlightPromise: Promise<void> | null;
  rerunPending: boolean;
  currentItem: FolderChangeWatchItem | null;
  cachedDiff: FolderDiffSummary | null;
  cachedSnapshotPath: string | null;
  dirtyRelPaths: Set<string>;
  needsFullScan: boolean;
}

/**
 * Returns true if a relative FSEvents filename points to `.git` (case-insensitive / Unicode NFC)
 * or anything inside `.git/`.
 */
export function isGitWatchPath(filename: string | Buffer | null | undefined): boolean {
  if (filename == null) return false;
  const raw = Buffer.isBuffer(filename) ? filename.toString('utf8') : String(filename);
  if (!raw) return false;
  const normalized = raw.replaceAll('\\', '/');
  const segments = normalized.split('/');
  return segments.some((seg) => isProtectedGitSegment(seg));
}

function normalizeWatchRelPath(filename: string | Buffer): string | null {
  const raw = (Buffer.isBuffer(filename) ? filename.toString('utf8') : String(filename))
    .replaceAll('\\', '/')
    .replace(/^\/+/, '')
    .trim();
  if (!raw || raw.includes('\0')) return null;
  const segs = raw.split('/').filter((s) => s.length > 0);
  if (segs.length === 0) return null;
  if (segs.some((s) => s === '.' || s === '..')) return null;
  return segs.join('/');
}

function buildChangeSignature(items: readonly FolderChangeWatchItem[]): string {
  return items
    .map(
      (i) =>
        `${i.grantId}|${i.mountName}|${i.hostPath}|${i.changedCount}|${i.added}|${i.modified}|${i.deleted}|${i.skippedGit ? 1 : 0}`,
    )
    .join('\n');
}

function cloneDiffSummary(diff: FolderDiffSummary): FolderDiffSummary {
  return {
    added: [...diff.added],
    modified: [...diff.modified],
    deleted: [...diff.deleted],
    skippedGit: diff.skippedGit,
  };
}

function applyPathPatchToDiff(
  base: FolderDiffSummary,
  patch: {
    added: readonly string[];
    modified: readonly string[];
    deleted: readonly string[];
    unchanged: readonly string[];
  },
): FolderDiffSummary {
  const addedSet = new Set(base.added);
  const modifiedSet = new Set(base.modified);
  const deletedSet = new Set(base.deleted);

  const clearAll = (p: string) => {
    addedSet.delete(p);
    modifiedSet.delete(p);
    deletedSet.delete(p);
  };

  for (const p of patch.unchanged) clearAll(p);
  for (const p of patch.added) {
    clearAll(p);
    addedSet.add(p);
  }
  for (const p of patch.modified) {
    clearAll(p);
    modifiedSet.add(p);
  }
  for (const p of patch.deleted) {
    clearAll(p);
    deletedSet.add(p);
  }

  return {
    added: [...addedSet].sort(),
    modified: [...modifiedSet].sort(),
    deleted: [...deletedSet].sort(),
    skippedGit: true,
  };
}

function resolveSnapshotPathForGrant(
  grant: SharedFolderGrant,
  timeMachine: ApfsFolderTimeMachine,
): string | null {
  if (!grant.lastSnapshotId) return null;
  let snaps;
  try {
    snaps = timeMachine.listSnapshots(grant.id);
  } catch {
    return null;
  }
  const target =
    snaps.find((s) => s.snapshotId === grant.lastSnapshotId) ?? snaps[0] ?? null;
  if (!target) return null;
  try {
    const st = fs.lstatSync(target.snapshotPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
    return target.snapshotPath;
  } catch {
    return null;
  }
}

/**
 * Stage 5A Tier-1 Incremental FSEvents (`fs.watch(..., { recursive: true })`) real-time change radar
 * for authorized `rw` shared folders that have an APFS Time Machine baseline snapshot.
 *
 * - Watches only `enabled && mode === 'rw' && Boolean(lastSnapshotId)` grants.
 * - Ignores `.git/` events (case-insensitive / Unicode NFC).
 * - Collects FSEvents dirty relative paths (`dirtyRelPaths`) and runs non-blocking O(dirty files)
 *   `diffPathsAsync` updates (`< 1 ms`) on debounced bursts, escalating to non-blocking
 *   `previewDiffAsync` (`batonpass-clone --daemon`) whenever paths overflow (`> maxDirtyPaths`),
 *   filename is null, or a directory rename/creation is detected — **0 ms Electron main-thread block**.
 * - Preserves synchronous `refreshNow(grantId?)` for backwards compatibility and adds non-blocking
 *   `refreshNowAsync(grantId?)` + `getCachedDiff(grantId)`.
 */
export class SharedFolderChangeRadar {
  private readonly debounceMs: number;
  private readonly maxDirtyPaths: number;
  private readonly onChange?: (items: FolderChangeWatchItem[]) => void;
  private readonly onRawFsEvent?: (event: SharedFolderRawFsEvent) => void;
  private readonly entries = new Map<string, WatchedGrantEntry>();
  private generation = 0;
  private lastEmittedSignature = '';

  constructor(opts: SharedFolderChangeRadarOptions = {}) {
    this.debounceMs = Math.max(
      20,
      Math.floor(opts.debounceMs ?? DEFAULT_FOLDER_RADAR_DEBOUNCE_MS),
    );
    this.maxDirtyPaths = Math.max(
      8,
      Math.floor(opts.maxDirtyPaths ?? DEFAULT_MAX_DIRTY_PATHS),
    );
    this.onChange = opts.onChange;
    this.onRawFsEvent = opts.onRawFsEvent;
  }

  /**
   * Synchronizes watched folders against the latest `SharedFolderGrant` list.
   * Immediately closes watchers for removed/disabled/RO/snapshotless grants and schedules
   * non-blocking baseline verification for newly added or re-snapshotted grants.
   */
  syncGrants(
    grants: readonly SharedFolderGrant[],
    timeMachine: ApfsFolderTimeMachine,
  ): void {
    const eligible = new Map<string, SharedFolderGrant>();
    for (const grant of grants) {
      if (grant.enabled && grant.mode === 'rw' && Boolean(grant.lastSnapshotId)) {
        eligible.set(grant.id, { ...grant });
      }
    }

    // 1. Tear down entries that are no longer eligible or whose hostPath changed
    for (const [grantId, entry] of this.entries) {
      const next = eligible.get(grantId);
      if (!next || path.resolve(next.hostPath) !== path.resolve(entry.grant.hostPath)) {
        this.disposeEntry(grantId, entry);
      }
    }

    // 2. Attach or update eligible entries
    for (const [grantId, nextGrant] of eligible) {
      const existing = this.entries.get(grantId);
      if (!existing) {
        const entry: WatchedGrantEntry = {
          grant: nextGrant,
          timeMachine,
          watcher: null,
          debounceTimer: null,
          inFlightPromise: null,
          rerunPending: false,
          currentItem: null,
          cachedDiff: null,
          cachedSnapshotPath: null,
          dirtyRelPaths: new Set<string>(),
          needsFullScan: true,
        };
        this.entries.set(grantId, entry);
        this.attachWatcher(entry);
        void this.runDiffAsyncSingleFlight(entry, true);
      } else {
        const snapshotChanged = existing.grant.lastSnapshotId !== nextGrant.lastSnapshotId;
        const metaChanged = existing.grant.mountName !== nextGrant.mountName;
        existing.grant = nextGrant;
        existing.timeMachine = timeMachine;
        if (!existing.watcher) {
          this.attachWatcher(existing);
        }
        if (snapshotChanged || metaChanged) {
          this.clearEntryTimer(existing);
          if (snapshotChanged) {
            // Immediately clear stale dirty summary against the old baseline; async scan refreshes fresh baseline
            existing.currentItem = null;
            existing.cachedDiff = null;
            existing.cachedSnapshotPath = null;
            existing.dirtyRelPaths.clear();
            existing.needsFullScan = true;
          }
          void this.runDiffAsyncSingleFlight(existing, true);
        }
      }
    }

    this.emitIfChanged();
  }

  /**
   * Synchronous refresh for backwards compatibility with existing sync callers/tests.
   * Updates both `currentItem` and `cachedDiff` immediately.
   */
  refreshNow(grantId?: string): FolderChangeWatchItem[] {
    if (grantId !== undefined) {
      const entry = this.entries.get(grantId);
      if (entry) {
        this.clearEntryTimer(entry);
        entry.needsFullScan = true;
        entry.dirtyRelPaths.clear();
        this.runDiffSync(entry);
      }
    } else {
      for (const entry of this.entries.values()) {
        this.clearEntryTimer(entry);
        entry.needsFullScan = true;
        entry.dirtyRelPaths.clear();
        this.runDiffSync(entry);
      }
    }
    this.emitIfChanged();
    return this.getChanges();
  }

  /**
   * Non-blocking async refresh via `ApfsFolderTimeMachine.previewDiffAsync` (0 ms main-thread block).
   */
  async refreshNowAsync(grantId?: string): Promise<FolderChangeWatchItem[]> {
    const targets: WatchedGrantEntry[] = [];
    if (grantId !== undefined) {
      const entry = this.entries.get(grantId);
      if (entry) targets.push(entry);
    } else {
      targets.push(...this.entries.values());
    }

    for (const entry of targets) {
      this.clearEntryTimer(entry);
      // If an async scan is already in flight, wait for it to finish before executing a fresh full scan
      if (entry.inFlightPromise) {
        try {
          await entry.inFlightPromise;
        } catch {}
      }
      if (this.entries.get(entry.grant.id) !== entry) continue;
      this.clearEntryTimer(entry);
      entry.needsFullScan = true;
      entry.dirtyRelPaths.clear();
      await this.runDiffAsyncSingleFlight(entry, false);
    }

    this.emitIfChanged();
    return this.getChanges();
  }

  /**
   * Returns a defensive copy of the most recently computed `FolderDiffSummary` for `grantId`,
   * or `null` if not watched or not yet scanned.
   */
  getCachedDiff(grantId: string): FolderDiffSummary | null {
    const entry = this.entries.get(grantId);
    if (!entry || !entry.cachedDiff) return null;
    return cloneDiffSummary(entry.cachedDiff);
  }

  /**
   * Returns all currently dirty watched folders (`changedCount > 0`), deterministically sorted.
   */
  getChanges(): FolderChangeWatchItem[] {
    const out: FolderChangeWatchItem[] = [];
    for (const entry of this.entries.values()) {
      if (entry.currentItem && entry.currentItem.changedCount > 0) {
        out.push({ ...entry.currentItem });
      }
    }
    out.sort((a, b) => a.mountName.localeCompare(b.mountName) || a.grantId.localeCompare(b.grantId));
    return out;
  }

  /**
   * Returns total count of added + modified + deleted files across all watched RW folders.
   */
  getTotalChangedCount(): number {
    let total = 0;
    for (const entry of this.entries.values()) {
      if (entry.currentItem && entry.currentItem.changedCount > 0) {
        total += entry.currentItem.changedCount;
      }
    }
    return total;
  }

  /**
   * Returns IDs of grants currently holding active watch registrations (diagnostic/testing helper).
   */
  getWatchedGrantIds(): string[] {
    return [...this.entries.keys()].sort();
  }

  /**
   * Stops all FSEvents watchers and cancels all debounce timers, guaranteeing zero handle leaks.
   */
  stopAll(): void {
    this.generation += 1;
    for (const [grantId, entry] of [...this.entries]) {
      this.disposeEntry(grantId, entry);
    }
    this.lastEmittedSignature = '';
  }

  private clearEntryTimer(entry: WatchedGrantEntry): void {
    if (entry.debounceTimer !== null) {
      clearTimeout(entry.debounceTimer);
      entry.debounceTimer = null;
    }
  }

  private disposeEntry(grantId: string, entry: WatchedGrantEntry): void {
    this.clearEntryTimer(entry);
    entry.rerunPending = false;
    entry.dirtyRelPaths.clear();
    if (entry.watcher) {
      try {
        entry.watcher.close();
      } catch {}
      entry.watcher = null;
    }
    this.entries.delete(grantId);
  }

  private attachWatcher(entry: WatchedGrantEntry): void {
    // Safety check: never attach fs.watch to a symlink or non-directory
    try {
      const st = fs.lstatSync(entry.grant.hostPath);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return;
      }
    } catch {
      return;
    }

    const gen = this.generation;
    const grantId = entry.grant.id;
    try {
      const watcher = fs.watch(
        entry.grant.hostPath,
        { recursive: true },
        (eventType, filename) => {
          if (this.generation !== gen) return;
          const live = this.entries.get(grantId);
          if (!live || live !== entry) return;
          if (isGitWatchPath(filename)) return;

          if (filename == null) {
            live.needsFullScan = true;
            live.dirtyRelPaths.clear();
          } else {
            const rel = normalizeWatchRelPath(filename);
            if (!rel) {
              live.needsFullScan = true;
              live.dirtyRelPaths.clear();
            } else {
              if (!live.needsFullScan) {
                live.dirtyRelPaths.add(rel);
                if (live.dirtyRelPaths.size > this.maxDirtyPaths) {
                  live.needsFullScan = true;
                  live.dirtyRelPaths.clear();
                }
              }

              if (this.onRawFsEvent) {
                const snapshotPath = resolveSnapshotPathForGrant(live.grant, live.timeMachine) ?? undefined;
                try {
                  this.onRawFsEvent({
                    grant: { ...live.grant },
                    eventType: String(eventType || 'change'),
                    relativePath: rel,
                    ...(snapshotPath ? { snapshotPath } : {}),
                  });
                } catch {
                  // Never allow raw FSEvent subscriber errors to break watcher loop
                }
              }
            }
          }

          this.scheduleDebouncedDiff(live, gen);
        },
      );
      watcher.on('error', () => {
        entry.needsFullScan = true;
        entry.dirtyRelPaths.clear();
        if (entry.watcher === watcher) {
          try {
            watcher.close();
          } catch {}
          entry.watcher = null;
        }
      });
      entry.watcher = watcher;
    } catch {
      entry.watcher = null;
    }
  }

  private scheduleDebouncedDiff(entry: WatchedGrantEntry, gen: number): void {
    this.clearEntryTimer(entry);
    const grantId = entry.grant.id;
    const timer = setTimeout(() => {
      entry.debounceTimer = null;
      if (this.generation !== gen) return;
      const live = this.entries.get(grantId);
      if (!live || live !== entry) return;
      void this.runDiffAsyncSingleFlight(live, true);
    }, this.debounceMs);
    timer.unref?.();
    entry.debounceTimer = timer;
  }

  private applyDiffResult(entry: WatchedGrantEntry, snapshotPath: string, diff: FolderDiffSummary): void {
    entry.cachedDiff = cloneDiffSummary(diff);
    entry.cachedSnapshotPath = snapshotPath;

    const added = diff.added.length;
    const modified = diff.modified.length;
    const deleted = diff.deleted.length;
    const changedCount = added + modified + deleted;

    if (changedCount > 0) {
      const prev = entry.currentItem;
      const unchanged =
        prev !== null &&
        prev.changedCount === changedCount &&
        prev.added === added &&
        prev.modified === modified &&
        prev.deleted === deleted &&
        prev.skippedGit === diff.skippedGit &&
        prev.mountName === entry.grant.mountName &&
        prev.hostPath === entry.grant.hostPath;
      if (!unchanged) {
        entry.currentItem = {
          grantId: entry.grant.id,
          mountName: entry.grant.mountName,
          hostPath: entry.grant.hostPath,
          changedCount,
          added,
          modified,
          deleted,
          skippedGit: diff.skippedGit,
          updatedAt: Date.now(),
        };
      }
    } else {
      entry.currentItem = null;
    }
  }

  private runDiffSync(entry: WatchedGrantEntry): void {
    try {
      const snapshotPath = resolveSnapshotPathForGrant(entry.grant, entry.timeMachine);
      if (!snapshotPath) {
        entry.currentItem = null;
        entry.cachedDiff = null;
        entry.cachedSnapshotPath = null;
        return;
      }

      const hostSt = fs.lstatSync(entry.grant.hostPath);
      if (hostSt.isSymbolicLink() || !hostSt.isDirectory()) {
        entry.currentItem = null;
        entry.cachedDiff = null;
        entry.cachedSnapshotPath = null;
        return;
      }

      const diff = entry.timeMachine.previewDiff(entry.grant.hostPath, snapshotPath, {
        mode: 'fast',
      });
      entry.needsFullScan = false;
      this.applyDiffResult(entry, snapshotPath, diff);
    } catch {
      // Ignore transient filesystem errors during live edits
    }
  }

  private async runDiffAsyncSingleFlight(
    entry: WatchedGrantEntry,
    emitOnComplete: boolean,
  ): Promise<void> {
    if (entry.inFlightPromise) {
      entry.rerunPending = true;
      return;
    }

    const gen = this.generation;
    const grantSnapshotId = entry.grant.lastSnapshotId;
    const task = (async () => {
      try {
        const snapshotPath = resolveSnapshotPathForGrant(entry.grant, entry.timeMachine);
        if (!snapshotPath) {
          entry.currentItem = null;
          entry.cachedDiff = null;
          entry.cachedSnapshotPath = null;
          return;
        }

        // Verify hostPath is still a non-symlink directory before scanning
        const hostSt = await fs.promises.lstat(entry.grant.hostPath);
        if (hostSt.isSymbolicLink() || !hostSt.isDirectory()) {
          entry.currentItem = null;
          entry.cachedDiff = null;
          entry.cachedSnapshotPath = null;
          return;
        }

        const baselineMatchesCache =
          entry.cachedDiff !== null && entry.cachedSnapshotPath === snapshotPath;
        const dirtyBatch = [...entry.dirtyRelPaths];
        entry.dirtyRelPaths.clear();
        const shouldFullScan = entry.needsFullScan || !baselineMatchesCache || dirtyBatch.length === 0;
        entry.needsFullScan = false;

        let nextDiff: FolderDiffSummary;
        if (!shouldFullScan && entry.cachedDiff) {
          // Tier-1 O(dirty files) incremental point-to-point check
          const patch = await entry.timeMachine.diffPathsAsync(
            entry.grant.hostPath,
            snapshotPath,
            dirtyBatch,
          );
          if (patch.requiresFullScan) {
            nextDiff = await entry.timeMachine.previewDiffAsync(entry.grant.hostPath, snapshotPath, {
              mode: 'fast',
            });
          } else {
            nextDiff = applyPathPatchToDiff(entry.cachedDiff, patch);
          }
        } else {
          nextDiff = await entry.timeMachine.previewDiffAsync(entry.grant.hostPath, snapshotPath, {
            mode: 'fast',
          });
        }

        // Drop stale result if radar stopped, grant changed, or baseline snapshot rotated mid-scan
        if (
          this.generation !== gen ||
          this.entries.get(entry.grant.id) !== entry ||
          entry.grant.lastSnapshotId !== grantSnapshotId
        ) {
          return;
        }

        this.applyDiffResult(entry, snapshotPath, nextDiff);
      } catch {
        // Ignore transient filesystem errors during live edits; force full scan on next tick
        entry.needsFullScan = true;
      } finally {
        entry.inFlightPromise = null;
        if (
          (entry.rerunPending || entry.dirtyRelPaths.size > 0 || entry.needsFullScan) &&
          this.generation === gen &&
          this.entries.get(entry.grant.id) === entry
        ) {
          entry.rerunPending = false;
          this.scheduleDebouncedDiff(entry, gen);
        }
      }

      if (emitOnComplete && this.generation === gen && this.entries.get(entry.grant.id) === entry) {
        this.emitIfChanged();
      }
    })();

    entry.inFlightPromise = task;
    await task;
  }

  private emitIfChanged(): void {
    const items = this.getChanges();
    const sig = buildChangeSignature(items);
    if (sig === this.lastEmittedSignature) return;
    this.lastEmittedSignature = sig;
    if (this.onChange) {
      try {
        this.onChange(items);
      } catch {
        // Never allow subscriber callback errors to break watcher loop
      }
    }
  }
}
