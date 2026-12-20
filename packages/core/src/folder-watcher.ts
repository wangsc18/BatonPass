import fs from 'node:fs';
import path from 'node:path';
import type { FolderChangeWatchItem, SharedFolderGrant } from '@batonpass/protocol';
import type { ApfsFolderTimeMachine } from './apfs-clone.js';

export const DEFAULT_FOLDER_RADAR_DEBOUNCE_MS = 750;

export interface SharedFolderRawFsEvent {
  grant: SharedFolderGrant;
  eventType: string;
  relativePath: string;
  snapshotPath?: string;
}

export interface SharedFolderChangeRadarOptions {
  debounceMs?: number;
  onChange?: (items: FolderChangeWatchItem[]) => void;
  /** Optional raw FSEvents listener (post-`.git` filter) for live co-edit lock & diff tracking (#237). */
  onRawFsEvent?: (event: SharedFolderRawFsEvent) => void;
}

interface WatchedGrantEntry {
  grant: SharedFolderGrant;
  timeMachine: ApfsFolderTimeMachine;
  watcher: fs.FSWatcher | null;
  debounceTimer: ReturnType<typeof setTimeout> | null;
  inFlight: boolean;
  rerunPending: boolean;
  currentItem: FolderChangeWatchItem | null;
}

/**
 * Returns true if a relative FSEvents filename points to `.git` or anything inside `.git/`.
 */
export function isGitWatchPath(filename: string | Buffer | null | undefined): boolean {
  if (filename == null) return false;
  const raw = Buffer.isBuffer(filename) ? filename.toString('utf8') : String(filename);
  if (!raw) return false;
  const normalized = raw.replaceAll('\\', '/');
  const segments = normalized.split('/');
  return segments.some((seg) => seg === '.git');
}

function buildChangeSignature(items: readonly FolderChangeWatchItem[]): string {
  return items
    .map(
      (i) =>
        `${i.grantId}|${i.mountName}|${i.hostPath}|${i.changedCount}|${i.added}|${i.modified}|${i.deleted}|${i.skippedGit ? 1 : 0}`,
    )
    .join('\n');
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
 * Zero-polling macOS FSEvents (`fs.watch(..., { recursive: true })`) real-time change radar
 * for authorized `rw` shared folders that have an APFS Time Machine baseline snapshot.
 *
 * - Watches only `enabled && mode === 'rw' && Boolean(lastSnapshotId)` grants.
 * - Ignores `.git/` events, debounces bursts (`default 750 ms`), and executes single-flight
 *   `ApfsFolderTimeMachine.previewDiff` scans.
 * - `getChanges()` returns items with `changedCount > 0`; `onChange(items)` fires whenever the
 *   active change summary changes (including clearing back to `[]` after restore or revert).
 * - Guarantees zero `FSWatcher` / timer leaks on grant removal, mode switch, or `stopAll()`.
 */
export class SharedFolderChangeRadar {
  private readonly debounceMs: number;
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
    this.onChange = opts.onChange;
    this.onRawFsEvent = opts.onRawFsEvent;
  }

  /**
   * Synchronizes watched folders against the latest `SharedFolderGrant` list.
   * Immediately closes watchers for removed/disabled/RO/snapshotless grants and refreshes
   * newly added or re-snapshotted grants.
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
          inFlight: false,
          rerunPending: false,
          currentItem: null,
        };
        this.entries.set(grantId, entry);
        this.attachWatcher(entry);
        this.runDiffSingleFlight(entry, false);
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
          this.runDiffSingleFlight(existing, false);
        }
      }
    }

    this.emitIfChanged();
  }

  /**
   * Immediately computes fresh diff(s) for a specific grant or all watched grants,
   * cancelling any redundant pending debounce timers, and returns current dirty items.
   */
  refreshNow(grantId?: string): FolderChangeWatchItem[] {
    if (grantId !== undefined) {
      const entry = this.entries.get(grantId);
      if (entry) {
        this.clearEntryTimer(entry);
        this.runDiffSingleFlight(entry, false);
      }
    } else {
      for (const entry of this.entries.values()) {
        this.clearEntryTimer(entry);
        this.runDiffSingleFlight(entry, false);
      }
    }
    this.emitIfChanged();
    return this.getChanges();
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
    if (entry.watcher) {
      try {
        entry.watcher.close();
      } catch {
        // ignore close errors
      }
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
          if (this.onRawFsEvent && filename != null) {
            const rel = (Buffer.isBuffer(filename) ? filename.toString('utf8') : String(filename))
              .replaceAll('\\', '/')
              .replace(/^\/+/, '');
            if (rel && !rel.includes('\0')) {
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
          this.scheduleDebouncedDiff(live, gen);
        },
      );
      watcher.on('error', () => {
        if (entry.watcher === watcher) {
          try {
            watcher.close();
          } catch {
            // ignore
          }
          entry.watcher = null;
        }
      });
      entry.watcher = watcher;
    } catch {
      // Directory may have been unmounted/removed; keep entry cleanly without crashing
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
      this.runDiffSingleFlight(live, true);
    }, this.debounceMs);
    timer.unref?.();
    entry.debounceTimer = timer;
  }

  private runDiffSingleFlight(entry: WatchedGrantEntry, emitOnComplete: boolean): void {
    if (entry.inFlight) {
      entry.rerunPending = true;
      return;
    }

    entry.inFlight = true;
    const gen = this.generation;
    try {
      const snapshotPath = resolveSnapshotPathForGrant(entry.grant, entry.timeMachine);
      if (!snapshotPath) {
        entry.currentItem = null;
        return;
      }

      // Verify hostPath is still a non-symlink directory before scanning
      const hostSt = fs.lstatSync(entry.grant.hostPath);
      if (hostSt.isSymbolicLink() || !hostSt.isDirectory()) {
        entry.currentItem = null;
        return;
      }

      const diff = entry.timeMachine.previewDiff(entry.grant.hostPath, snapshotPath);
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
    } catch {
      // Ignore transient filesystem errors during live edits
    } finally {
      entry.inFlight = false;
      if (
        entry.rerunPending &&
        this.generation === gen &&
        this.entries.get(entry.grant.id) === entry
      ) {
        entry.rerunPending = false;
        this.scheduleDebouncedDiff(entry, gen);
      }
    }

    if (emitOnComplete) {
      this.emitIfChanged();
    }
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
