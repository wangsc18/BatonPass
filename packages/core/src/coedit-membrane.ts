/**
 * Permeable File Membrane — Cross-Host/VM Live Co-Edit Lock & Auto-Diff Tracker (#237 Wave 3).
 *
 * Security & collaboration invariants:
 * - Detects active host editor lock files (Word/Excel `~$foo.docx`, LibreOffice `.~lock.foo.xlsx#`,
 *   Vim `.foo.ts.swp`/`.swo`/`.swn`, Emacs `.#foo.py`) and recent host saves (default TTL 12_000 ms).
 * - Suppresses `recent_save` self-locking while the Agent's own `vm.exec` is running plus a 1.5s grace window.
 * - Reuses `folder-handoff`'s `isSensitiveHandoffFilename` & `redactInlineSecrets` so credentials/keys
 *   are NEVER read or leaked in `VmCoEditDiffEvent.diffPreview` (hard cap `<= 600` chars, `<= 12` events).
 * - Exposes strictly `guestPath` (`/Volumes/My Shared Files/...`), NEVER `hostPath`.
 * - `detectCoEditCommandConflict` deterministically blocks mutating shell commands targeting locked files
 *   while allowing pure read-only inspection (`cat`, `head`, `grep`, `ls`, `diff`, etc.).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { VmCoEditDiffEvent, VmCoEditLockItem } from '@batonpass/protocol';
import { resolveSnapshotFile } from './apfs-clone.js';
import { MEMBRANE_INBOX_MOUNT_NAME } from './file-membrane.js';
import {
  GUEST_SHARED_FILES_ROOT,
  isSensitiveHandoffFilename,
  redactInlineSecrets,
} from './folder-handoff.js';
import { isGitWatchPath } from './folder-watcher.js';

export const DEFAULT_COEDIT_RECENT_SAVE_TTL_MS = 12_000;
export const DEFAULT_COEDIT_EDITOR_LOCK_TTL_MS = 300_000; // 5 min safety cap; cleared immediately on lock file removal
export const DEFAULT_COEDIT_AGENT_GRACE_MS = 1_500;
export const MAX_COEDIT_RECENT_DIFFS = 12;
export const MAX_COEDIT_DIFF_PREVIEW_CHARS = 600;
const MAX_COEDIT_TEXT_READ_BYTES = 64 * 1024;
const MAX_CACHED_TEXT_FILES = 64;
const IS_CASE_INSENSITIVE_FS = process.platform === 'darwin';

const BINARY_EXTS = new Set([
  '.docx', '.doc', '.xlsx', '.xls', '.pptx', '.ppt', '.pdf',
  '.pages', '.numbers', '.keynote', '.odt', '.ods', '.odp',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.heic', '.psd', '.sketch', '.fig',
  '.mp3', '.wav', '.mp4', '.mov', '.zip', '.tar', '.gz', '.7z', '.dmg', '.pkg', '.iso',
  '.wasm', '.dylib', '.so', '.bin', '.sqlite', '.db', '.parquet',
]);

export interface EditorLockMatch {
  isLockFile: true;
  targetRelativePath: string;
  editorKind: 'office' | 'libreoffice' | 'vim' | 'emacs';
}

/**
 * Recognizes host editor temporary lock/swap files and resolves the underlying logical relative path.
 */
export function parseEditorLockRelativePath(
  rawRelativePath: string,
): EditorLockMatch | { isLockFile: false } {
  const clean = rawRelativePath.replaceAll('\\', '/').replace(/^\/+/, '').trim();
  if (!clean || clean.includes('\0')) return { isLockFile: false };
  const segs = clean.split('/').filter(Boolean);
  if (segs.length === 0) return { isLockFile: false };
  const base = segs[segs.length - 1]!;
  const dirPrefix = segs.slice(0, -1).join('/');
  const joinRel = (name: string) => (dirPrefix ? `${dirPrefix}/${name}` : name);

  // 1. Microsoft Office (Word/Excel/PowerPoint): `~$Budget.xlsx` -> `Budget.xlsx`
  if (base.startsWith('~$') && base.length > 2) {
    return {
      isLockFile: true,
      targetRelativePath: joinRel(base.slice(2)),
      editorKind: 'office',
    };
  }

  // 2. LibreOffice: `.~lock.Budget.xlsx#` -> `Budget.xlsx`
  if (base.startsWith('.~lock.') && base.endsWith('#') && base.length > 8) {
    return {
      isLockFile: true,
      targetRelativePath: joinRel(base.slice(7, -1)),
      editorKind: 'libreoffice',
    };
  }

  // 3. Vim / Neovim swap: `.app.ts.swp` / `.app.ts.swo` / `.app.ts.swn` -> `app.ts`
  const vimMatch = /^\.(.+)\.sw[a-p]$/i.exec(base);
  if (vimMatch && vimMatch[1] && vimMatch[1].length > 0) {
    return {
      isLockFile: true,
      targetRelativePath: joinRel(vimMatch[1]),
      editorKind: 'vim',
    };
  }

  // 4. Emacs interlock: `.#app.py` -> `app.py`
  if (base.startsWith('.#') && base.length > 2) {
    return {
      isLockFile: true,
      targetRelativePath: joinRel(base.slice(2)),
      editorKind: 'emacs',
    };
  }

  return { isLockFile: false };
}

function normalizeRelPath(rawRel: string): string | null {
  const norm = rawRel.replaceAll('\\', '/').replace(/^\/+/, '').trim();
  if (!norm || norm.includes('\0')) return null;
  const segs = norm.split('/').filter(Boolean);
  if (segs.length === 0) return null;
  for (const seg of segs) {
    if (seg === '.' || seg === '..') return null;
  }
  return segs.join('/');
}

function lockKey(mountName: string, relativePath: string): string {
  const raw = `${mountName}/${relativePath}`;
  return IS_CASE_INSENSITIVE_FS ? raw.toLowerCase() : raw;
}

function toGuestPath(mountName: string, relativePath: string): string {
  return `${GUEST_SHARED_FILES_ROOT}/${mountName}/${relativePath}`;
}

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb >= 100 ? Math.round(kb) : kb.toFixed(1).replace(/\.0$/, '')} KB`;
  return `${(kb / 1024).toFixed(1).replace(/\.0$/, '')} MB`;
}

type SafeFileProbe =
  | { kind: 'missing' }
  | { kind: 'skip' }
  | { kind: 'binary'; sizeBytes: number }
  | { kind: 'text'; sizeBytes: number; text: string };

function safeReadVerifiedFilePath(target: string, relPath: string): SafeFileProbe {
  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(target);
  } catch {
    return { kind: 'missing' };
  }
  if (lst.isSymbolicLink() || !lst.isFile()) return { kind: 'skip' };

  const ext = path.extname(relPath).toLowerCase();
  if (BINARY_EXTS.has(ext) || lst.size > MAX_COEDIT_TEXT_READ_BYTES) {
    return { kind: 'binary', sizeBytes: lst.size };
  }

  let fd: number | null = null;
  try {
    fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_COEDIT_TEXT_READ_BYTES) {
      return { kind: 'binary', sizeBytes: st.size };
    }
    const buf = Buffer.allocUnsafe(st.size);
    const bytesRead = st.size > 0 ? fs.readSync(fd, buf, 0, st.size, 0) : 0;
    const slice = buf.subarray(0, bytesRead);
    if (slice.includes(0)) {
      return { kind: 'binary', sizeBytes: st.size };
    }
    return { kind: 'text', sizeBytes: st.size, text: slice.toString('utf8') };
  } catch {
    return { kind: 'skip' };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function safeReadSnapshotFile(snapshotPath: string, relPath: string): SafeFileProbe {
  const resolved = resolveSnapshotFile(snapshotPath, relPath);
  if (resolved.kind === 'symlink') return { kind: 'skip' };
  if (resolved.kind !== 'file') return { kind: 'missing' };
  return safeReadVerifiedFilePath(resolved.absPath, relPath);
}

function safeReadHostFile(rootDir: string, relPath: string): SafeFileProbe {
  const segs = relPath.split('/').filter(Boolean);
  if (segs.length === 0) return { kind: 'skip' };

  let cur = path.resolve(rootDir);
  try {
    const rootSt = fs.lstatSync(cur);
    if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) return { kind: 'skip' };
  } catch {
    return { kind: 'missing' };
  }

  for (let i = 0; i < segs.length - 1; i += 1) {
    cur = path.join(cur, segs[i]!);
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink() || !st.isDirectory()) return { kind: 'skip' };
    } catch {
      return { kind: 'missing' };
    }
  }

  const target = path.join(cur, segs[segs.length - 1]!);
  return safeReadVerifiedFilePath(target, relPath);
}

function buildCompactDiffPreview(
  beforeText: string | undefined,
  afterText: string,
  maxChars: number,
): { summary: string; diffPreview?: string; privacyRedacted: boolean } {
  const afterLines = afterText.split(/\r?\n/);
  const beforeLines = beforeText !== undefined ? beforeText.split(/\r?\n/) : null;

  let added = 0;
  let removed = 0;
  const previewLines: string[] = [];

  if (beforeLines === null) {
    added = afterLines.filter((l) => l.length > 0).length;
    for (const line of afterLines.slice(0, 6)) {
      previewLines.push(`+ ${line}`);
    }
  } else {
    // Prefix/suffix trim for fast, concise line-diff without heavy DP allocations
    let start = 0;
    while (
      start < beforeLines.length &&
      start < afterLines.length &&
      beforeLines[start] === afterLines[start]
    ) {
      start += 1;
    }
    let endBefore = beforeLines.length - 1;
    let endAfter = afterLines.length - 1;
    while (
      endBefore >= start &&
      endAfter >= start &&
      beforeLines[endBefore] === afterLines[endAfter]
    ) {
      endBefore -= 1;
      endAfter -= 1;
    }
    const delSlice = beforeLines.slice(start, endBefore + 1);
    const addSlice = afterLines.slice(start, endAfter + 1);
    removed = delSlice.length;
    added = addSlice.length;
    for (const line of delSlice.slice(0, 4)) {
      previewLines.push(`- ${line}`);
    }
    for (const line of addSlice.slice(0, 4)) {
      previewLines.push(`+ ${line}`);
    }
  }

  let privacyRedacted = false;
  let diffPreview: string | undefined;
  if (previewLines.length > 0) {
    const rawPreview = previewLines.join('\n').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, '');
    const red = redactInlineSecrets(rawPreview);
    privacyRedacted = red.redacted;
    const trimmed = red.text.trim();
    if (trimmed.length > 0) {
      diffPreview =
        trimmed.length <= maxChars ? trimmed : `${trimmed.slice(0, Math.max(1, maxChars - 1))}…`;
    }
  }

  const summary =
    beforeLines === null
      ? `宿主机新增/保存文本 (+${added} 行)`
      : added === 0 && removed === 0
        ? '宿主机重新保存文件'
        : `宿主机保存文本 (+${added}/-${removed} 行)`;

  return { summary, ...(diffPreview ? { diffPreview } : {}), privacyRedacted };
}

interface InternalLockEntry {
  item: VmCoEditLockItem;
  lockFileHostPath?: string;
}

export interface CoEditFsEventInput {
  mountName: string;
  hostRootDir: string;
  relativePath: string;
  eventType?: string;
  snapshotPath?: string;
}

export interface CoEditMembraneTrackerOptions {
  recentSaveLockTtlMs?: number;
  editorLockTtlMs?: number;
  agentExecGraceMs?: number;
  maxRecentDiffs?: number;
  maxDiffPreviewChars?: number;
  ignoredMountNames?: Iterable<string>;
  now?: () => number;
  onChange?: (state: { activeLocks: VmCoEditLockItem[]; recentDiffs: VmCoEditDiffEvent[] }) => void;
}

/**
 * Tracks active host co-edit locks (editor lock files + recent host saves) and sanitized live diff events
 * across shared host/VM directories, with Agent self-write grace suppression and automatic TTL expiry.
 */
export class CoEditMembraneTracker {
  private readonly recentSaveTtlMs: number;
  private readonly editorLockTtlMs: number;
  private readonly agentExecGraceMs: number;
  private readonly maxRecentDiffs: number;
  private readonly maxDiffPreviewChars: number;
  private readonly ignoredMountsLower: Set<string>;
  private readonly now: () => number;
  private readonly onChange?: (state: {
    activeLocks: VmCoEditLockItem[];
    recentDiffs: VmCoEditDiffEvent[];
  }) => void;

  private readonly locks = new Map<string, InternalLockEntry>();
  private readonly textCache = new Map<string, string>();
  private diffs: VmCoEditDiffEvent[] = [];
  private agentExecDepth = 0;
  private agentGraceUntil = 0;
  private expiryTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: CoEditMembraneTrackerOptions = {}) {
    this.recentSaveTtlMs = Math.max(500, Math.floor(opts.recentSaveLockTtlMs ?? DEFAULT_COEDIT_RECENT_SAVE_TTL_MS));
    this.editorLockTtlMs = Math.max(5_000, Math.floor(opts.editorLockTtlMs ?? DEFAULT_COEDIT_EDITOR_LOCK_TTL_MS));
    this.agentExecGraceMs = Math.max(0, Math.floor(opts.agentExecGraceMs ?? DEFAULT_COEDIT_AGENT_GRACE_MS));
    this.maxRecentDiffs = Math.max(1, Math.min(32, Math.floor(opts.maxRecentDiffs ?? MAX_COEDIT_RECENT_DIFFS)));
    this.maxDiffPreviewChars = Math.max(
      64,
      Math.min(MAX_COEDIT_DIFF_PREVIEW_CHARS, Math.floor(opts.maxDiffPreviewChars ?? MAX_COEDIT_DIFF_PREVIEW_CHARS)),
    );
    this.ignoredMountsLower = new Set<string>(
      [...(opts.ignoredMountNames ?? [MEMBRANE_INBOX_MOUNT_NAME])].map((m) => m.toLowerCase()),
    );
    this.now = opts.now ?? (() => Date.now());
    this.onChange = opts.onChange;
  }

  /** Marks Agent `vm.exec` active/inactive with a trailing 1.5s grace window so Agent writes do not self-lock. */
  setAgentExecActive(active: boolean): void {
    if (active) {
      this.agentExecDepth += 1;
    } else {
      this.agentExecDepth = Math.max(0, this.agentExecDepth - 1);
      if (this.agentExecDepth === 0) {
        this.agentGraceUntil = this.now() + this.agentExecGraceMs;
      }
    }
  }

  isAgentWriteSuppressed(): boolean {
    return this.agentExecDepth > 0 || this.now() < this.agentGraceUntil;
  }

  /** Optionally primes the in-memory text cache for a file (for clean incremental diffs on first save). */
  seedFileText(mountName: string, relativePath: string, text: string): void {
    const cleanRel = normalizeRelPath(relativePath);
    if (!cleanRel || isSensitiveHandoffFilename(cleanRel)) return;
    if (Buffer.byteLength(text, 'utf8') > MAX_COEDIT_TEXT_READ_BYTES) return;
    this.putTextCache(lockKey(mountName, cleanRel), text);
  }

  /** Processes a raw host FSEvent from `SharedFolderChangeRadar` (or direct host watcher). */
  handleFsEvent(ev: CoEditFsEventInput): void {
    if (!ev.mountName || this.ignoredMountsLower.has(ev.mountName.toLowerCase())) {
      return;
    }
    if (isGitWatchPath(ev.relativePath)) return;
    const relPath = normalizeRelPath(ev.relativePath);
    if (!relPath) return;

    const baseName = path.posix.basename(relPath);
    if (baseName === '.DS_Store' || baseName === 'Thumbs.db') return;

    const nowTs = this.now();
    const lockMatch = parseEditorLockRelativePath(relPath);

    // 1. Explicit editor lock file (`~$foo.docx`, `.~lock.foo.xlsx#`, `.foo.ts.swp`, `.#foo.py`)
    if (lockMatch.isLockFile) {
      const targetRel = normalizeRelPath(lockMatch.targetRelativePath);
      if (!targetRel) return;
      const key = lockKey(ev.mountName, targetRel);
      const lockAbsPath = path.join(path.resolve(ev.hostRootDir), ...relPath.split('/'));

      let lockExists = false;
      try {
        const st = fs.lstatSync(lockAbsPath);
        lockExists = !st.isSymbolicLink() && (st.isFile() || st.isDirectory());
      } catch {
        lockExists = false;
      }

      if (lockExists) {
        this.locks.set(key, {
          item: {
            guestPath: toGuestPath(ev.mountName, targetRel),
            mountName: ev.mountName,
            relativePath: targetRel,
            reason: 'editor_lock',
            lockedAt: nowTs,
            expiresAt: nowTs + this.editorLockTtlMs,
          },
          lockFileHostPath: lockAbsPath,
        });
        this.rescheduleExpiryTimer();
        this.emitChange();
      } else {
        const existing = this.locks.get(key);
        if (existing && existing.item.reason === 'editor_lock') {
          this.locks.delete(key);
          this.rescheduleExpiryTimer();
          this.emitChange();
        }
      }
      return;
    }

    // 2. Regular file save/delete: suppress during Agent `vm.exec` + 1.5s grace window to avoid self-locking
    if (this.isAgentWriteSuppressed()) {
      return;
    }

    const key = lockKey(ev.mountName, relPath);
    const guestPath = toGuestPath(ev.mountName, relPath);

    // Sensitive credential files: NEVER read content; record lock & redacted metadata only
    if (isSensitiveHandoffFilename(relPath)) {
      const absTarget = path.join(path.resolve(ev.hostRootDir), ...relPath.split('/'));
      let exists = false;
      try {
        const st = fs.lstatSync(absTarget);
        if (st.isSymbolicLink() || st.isDirectory()) return;
        exists = st.isFile();
      } catch {
        exists = false;
      }
      if (exists) {
        this.upsertRecentSaveLock(key, ev.mountName, relPath, nowTs);
        this.pushDiffEvent({
          id: `coedit_${crypto.randomUUID().slice(0, 8)}`,
          guestPath,
          mountName: ev.mountName,
          relativePath: relPath,
          changeType: 'modified',
          summary: '敏感文件已改动（内容已脱敏屏蔽）',
          privacyRedacted: true,
          status: 'pending',
          capturedAt: nowTs,
        });
      } else {
        this.removeRecentSaveLock(key);
        this.pushDiffEvent({
          id: `coedit_${crypto.randomUUID().slice(0, 8)}`,
          guestPath,
          mountName: ev.mountName,
          relativePath: relPath,
          changeType: 'deleted',
          summary: '敏感文件已删除（内容已脱敏屏蔽）',
          privacyRedacted: true,
          status: 'pending',
          capturedAt: nowTs,
        });
      }
      this.rescheduleExpiryTimer();
      this.emitChange();
      return;
    }

    // Regular non-sensitive file
    const probe = safeReadHostFile(ev.hostRootDir, relPath);
    if (probe.kind === 'skip') return;

    if (probe.kind === 'missing') {
      this.textCache.delete(key);
      this.removeRecentSaveLock(key);
      this.pushDiffEvent({
        id: `coedit_${crypto.randomUUID().slice(0, 8)}`,
        guestPath,
        mountName: ev.mountName,
        relativePath: relPath,
        changeType: 'deleted',
        summary: '宿主机已删除文件',
        status: 'pending',
        capturedAt: nowTs,
      });
      this.rescheduleExpiryTimer();
      this.emitChange();
      return;
    }

    // File exists on disk -> refresh recent_save lock (preserving editor_lock if active)
    this.upsertRecentSaveLock(key, ev.mountName, relPath, nowTs);

    if (probe.kind === 'binary') {
      this.pushDiffEvent({
        id: `coedit_${crypto.randomUUID().slice(0, 8)}`,
        guestPath,
        mountName: ev.mountName,
        relativePath: relPath,
        changeType: 'modified',
        summary: `宿主机已保存文档/二进制文件 (${formatByteSize(probe.sizeBytes)})`,
        status: 'pending',
        capturedAt: nowTs,
      });
      this.rescheduleExpiryTimer();
      this.emitChange();
      return;
    }

    // Text file -> resolve previous version from in-memory cache or APFS baseline snapshot
    let beforeText = this.textCache.get(key);
    let changeType: 'added' | 'modified' = beforeText !== undefined ? 'modified' : 'added';
    if (beforeText === undefined && ev.snapshotPath) {
      const snapProbe = safeReadSnapshotFile(ev.snapshotPath, relPath);
      if (snapProbe.kind === 'text') {
        beforeText = snapProbe.text;
        changeType = 'modified';
      }
    }
    this.putTextCache(key, probe.text);

    const diff = buildCompactDiffPreview(beforeText, probe.text, this.maxDiffPreviewChars);
    this.pushDiffEvent({
      id: `coedit_${crypto.randomUUID().slice(0, 8)}`,
      guestPath,
      mountName: ev.mountName,
      relativePath: relPath,
      changeType,
      summary: diff.summary,
      ...(diff.diffPreview ? { diffPreview: diff.diffPreview } : {}),
      ...(diff.privacyRedacted ? { privacyRedacted: true } : {}),
      status: 'pending',
      capturedAt: nowTs,
    });
    this.rescheduleExpiryTimer();
    this.emitChange();
  }

  /** Prunes expired locks and editor locks whose backing lock file disappeared. */
  pruneExpiredLocks(): boolean {
    const nowTs = this.now();
    let changed = false;
    for (const [key, entry] of [...this.locks.entries()]) {
      if (entry.item.expiresAt <= nowTs) {
        this.locks.delete(key);
        changed = true;
        continue;
      }
      if (entry.item.reason === 'editor_lock' && entry.lockFileHostPath) {
        try {
          fs.lstatSync(entry.lockFileHostPath);
        } catch {
          this.locks.delete(key);
          changed = true;
        }
      }
    }
    if (changed) {
      this.rescheduleExpiryTimer();
      this.emitChange();
    }
    return changed;
  }

  getActiveLocks(): VmCoEditLockItem[] {
    this.pruneExpiredLocks();
    return [...this.locks.values()]
      .map((e) => ({ ...e.item }))
      .sort((a, b) => b.lockedAt - a.lockedAt || a.guestPath.localeCompare(b.guestPath));
  }

  getRecentDiffs(): VmCoEditDiffEvent[] {
    return this.diffs.map((d) => ({ ...d }));
  }

  ackDiffs(ids: readonly string[]): boolean {
    const idSet = new Set(ids.filter((id) => typeof id === 'string' && id.length > 0));
    if (idSet.size === 0) return false;
    let changed = false;
    for (const d of this.diffs) {
      if (d.status === 'pending' && idSet.has(d.id)) {
        d.status = 'acknowledged';
        changed = true;
      }
    }
    if (changed) {
      this.emitChange();
    }
    return changed;
  }

  clear(): void {
    const hadState = this.locks.size > 0 || this.diffs.length > 0;
    this.locks.clear();
    this.diffs = [];
    this.textCache.clear();
    this.agentExecDepth = 0;
    this.agentGraceUntil = 0;
    this.clearExpiryTimer();
    if (hadState) {
      this.emitChange();
    }
  }

  dispose(): void {
    this.clearExpiryTimer();
    this.locks.clear();
    this.diffs = [];
    this.textCache.clear();
  }

  private upsertRecentSaveLock(key: string, mountName: string, relativePath: string, nowTs: number): void {
    const existing = this.locks.get(key);
    if (existing && existing.item.reason === 'editor_lock' && existing.item.expiresAt > nowTs) {
      existing.item.lockedAt = nowTs;
      existing.item.expiresAt = nowTs + this.editorLockTtlMs;
      return;
    }
    this.locks.set(key, {
      item: {
        guestPath: toGuestPath(mountName, relativePath),
        mountName,
        relativePath,
        reason: 'recent_save',
        lockedAt: nowTs,
        expiresAt: nowTs + this.recentSaveTtlMs,
      },
    });
  }

  private removeRecentSaveLock(key: string): void {
    const existing = this.locks.get(key);
    if (existing && existing.item.reason === 'recent_save') {
      this.locks.delete(key);
    }
  }

  private pushDiffEvent(ev: VmCoEditDiffEvent): void {
    // Coalesce rapid consecutive saves on the exact same pending file within 1s to prevent diff spam
    const last = this.diffs[this.diffs.length - 1];
    if (
      last &&
      last.status === 'pending' &&
      last.guestPath === ev.guestPath &&
      ev.capturedAt - last.capturedAt <= 1_000
    ) {
      this.diffs[this.diffs.length - 1] = { ...ev, id: last.id };
      return;
    }
    while (this.diffs.length >= this.maxRecentDiffs) {
      const ackIdx = this.diffs.findIndex((d) => d.status === 'acknowledged');
      if (ackIdx >= 0) {
        this.diffs.splice(ackIdx, 1);
      } else {
        this.diffs.shift();
      }
    }
    this.diffs.push(ev);
  }

  private putTextCache(key: string, text: string): void {
    if (this.textCache.has(key)) {
      this.textCache.delete(key);
    }
    this.textCache.set(key, text);
    while (this.textCache.size > MAX_CACHED_TEXT_FILES) {
      const oldest = this.textCache.keys().next().value;
      if (oldest === undefined) break;
      this.textCache.delete(oldest);
    }
  }

  private clearExpiryTimer(): void {
    if (this.expiryTimer !== null) {
      clearTimeout(this.expiryTimer);
      this.expiryTimer = null;
    }
  }

  private rescheduleExpiryTimer(): void {
    this.clearExpiryTimer();
    if (this.locks.size === 0) return;
    let earliest = Number.POSITIVE_INFINITY;
    for (const entry of this.locks.values()) {
      if (entry.item.expiresAt < earliest) {
        earliest = entry.item.expiresAt;
      }
    }
    if (!Number.isFinite(earliest)) return;
    const delayMs = Math.max(50, Math.min(60_000, earliest - this.now() + 25));
    const timer = setTimeout(() => {
      this.expiryTimer = null;
      this.pruneExpiredLocks();
    }, delayMs);
    timer.unref?.();
    this.expiryTimer = timer;
  }

  private emitChange(): void {
    if (!this.onChange) return;
    try {
      this.onChange({
        activeLocks: [...this.locks.values()]
          .map((e) => ({ ...e.item }))
          .sort((a, b) => b.lockedAt - a.lockedAt || a.guestPath.localeCompare(b.guestPath)),
        recentDiffs: this.diffs.map((d) => ({ ...d })),
      });
    } catch {
      // Never allow subscriber callback errors to disturb tracking
    }
  }
}

// ---- Deterministic Co-Edit Shell Command Conflict Detector ----

const WRITE_SHELL_RE =
  /(?:^|[;&|(\s])(?:rm|mv|cp|truncate|touch|chmod|chown|install|dd|tee|patch|unlink|rmdir)\b|\bsed\s+(?:[^|;&\n]*\s)?-i(?:\s|$|['".])|\bperl\s+[^|;&\n]*-[^\s]*i|\bgit\s+(?:checkout|restore|reset|clean|rm|mv|apply)\b|\bpython3?\b[^;\n]*(?:\bopen\s*\([^)]*['"][wax+]|\bwrite_text\b|\bwrite_bytes\b|\bunlink\b|\brename\b|\bshutil\.(?:move|rmtree|copy))|\bnode\b[^;\n]*(?:writeFile|appendFile|rmSync|unlinkSync|renameSync|truncate)/i;

/** Detects shell output redirection (`>`, `>>`, `>|`, `1>`, `2>`, `&>`) excluding pure `>/dev/null` or `2>&1`. */
function hasNonNullOutputRedirection(command: string): boolean {
  const re = /(?:^|[^<0-9])(?:[12&])?(>>|>\|?)\s*([^\s;&|]+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(command)) !== null) {
    const target = (match[2] ?? '').replace(/^['"]|['"]$/g, '');
    if (target === '/dev/null' || target.startsWith('&')) {
      continue;
    }
    return true;
  }
  return false;
}

function isMutatingShellCommand(command: string): boolean {
  return WRITE_SHELL_RE.test(command) || hasNonNullOutputRedirection(command);
}

function normalizeShellMatchText(input: string): string {
  return input
    .replace(/\\ /g, ' ')
    .replace(/([<>|])/g, ' $1 ')
    .replace(/['"`]/g, ' ')
    .replace(/\s+/g, ' ');
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsTokenOrPath(haystack: string, needle: string): boolean {
  if (!needle) return false;
  const re = new RegExp(`(^|[\\s/;,=:(<>|])${escapeRegExp(needle)}($|[\\s/;,):<>|])`, 'i');
  return re.test(haystack);
}

function isPathInsideSharedMount(cwd: string | undefined, mountName: string): boolean {
  if (!cwd) return false;
  const normCwd = path.posix.normalize(cwd.replaceAll('\\', '/')).replace(/\/+$/, '');
  const mountRoot = `${GUEST_SHARED_FILES_ROOT}/${mountName}`;
  const a = normCwd.toLowerCase();
  const b = mountRoot.toLowerCase();
  return a === b || a.startsWith(`${b}/`);
}

function isPathSharedRoot(cwd: string | undefined): boolean {
  if (!cwd) return false;
  const normCwd = path.posix.normalize(cwd.replaceAll('\\', '/')).replace(/\/+$/, '');
  return normCwd.toLowerCase() === GUEST_SHARED_FILES_ROOT.toLowerCase();
}

export type CoEditConflictResult =
  | { conflict: false }
  | { conflict: true; lock: VmCoEditLockItem; reason: string };

/**
 * Pure, deterministic pre-`AF_VSOCK` check verifying whether a `vm.exec` shell command would modify,
 * overwrite, move, or delete a shared file currently locked by a host human editor or recent save.
 *
 * Pure read-only commands (`cat`, `head`, `grep`, `ls`, `diff`, etc.) are always permitted so the
 * Agent can safely inspect the human's latest edits.
 */
export function detectCoEditCommandConflict(
  command: string,
  cwd: string | undefined,
  activeLocks: readonly VmCoEditLockItem[],
  now = Date.now(),
): CoEditConflictResult {
  if (!command || typeof command !== 'string' || !Array.isArray(activeLocks) || activeLocks.length === 0) {
    return { conflict: false };
  }
  const liveLocks = activeLocks.filter((l) => l && l.expiresAt > now);
  if (liveLocks.length === 0) {
    return { conflict: false };
  }
  if (!isMutatingShellCommand(command)) {
    return { conflict: false };
  }

  const normalizedCmd = normalizeShellMatchText(command);
  const destructiveDirRe = /(?:^|[;&|(\s])(?:rm\s+(?:[^\n;|&]*\s)?-[^\s]*r[^\s]*|rmdir|mv)\b/i;
  const isDirDestructive = destructiveDirRe.test(command);

  for (const lock of liveLocks) {
    const mountRoot = `${GUEST_SHARED_FILES_ROOT}/${lock.mountName}`;
    const relNorm = lock.relativePath.replaceAll('\\', '/').replace(/^\/+/, '');
    const baseName = path.posix.basename(relNorm);
    const reasonTag =
      lock.reason === 'editor_lock' ? '宿主机编辑器正在打开锁定' : '宿主机刚刚保存（协编保护窗内）';

    // 1. Direct match on full guestPath (`/Volumes/My Shared Files/<mount>/<rel>`)
    if (containsTokenOrPath(normalizedCmd, lock.guestPath)) {
      return {
        conflict: true,
        lock: { ...lock },
        reason: `协编防撞拦截：${lock.guestPath} 正处于${reasonTag}，请勿覆盖人类活文件；可先只读查看最新内容或等待解锁`,
      };
    }

    // 2. Destructive directory wipe (`rm -rf` / `mv`) targeting the mount root or an ancestor folder of the locked file
    if (isDirDestructive && containsTokenOrPath(normalizedCmd, mountRoot)) {
      return {
        conflict: true,
        lock: { ...lock },
        reason: `协编防撞拦截：命令涉及破坏性目录操作且包含活跃锁定文件 ${lock.guestPath}（${reasonTag}）`,
      };
    }

    // 3. Command explicitly switches into or references `<mountName>/<relativePath>`
    if (containsTokenOrPath(normalizedCmd, `${lock.mountName}/${relNorm}`)) {
      return {
        conflict: true,
        lock: { ...lock },
        reason: `协编防撞拦截：${lock.guestPath} 正处于${reasonTag}，禁止覆写或删除`,
      };
    }

    // 4. `cwd` is inside the locked file's shared mount (or `/Volumes/My Shared Files`)
    const inMount = isPathInsideSharedMount(cwd, lock.mountName);
    const cmdCdIntoMount = containsTokenOrPath(normalizedCmd, mountRoot);
    if (inMount || cmdCdIntoMount) {
      if (containsTokenOrPath(normalizedCmd, relNorm) || containsTokenOrPath(normalizedCmd, baseName)) {
        return {
          conflict: true,
          lock: { ...lock },
          reason: `协编防撞拦截：当前目录含宿主机锁定文件 ${lock.guestPath}（${reasonTag}），请避让该文件`,
        };
      }
      // Also block `rm -rf .` or `rm -rf *` inside the mount containing a locked file
      if (
        isDirDestructive &&
        /(?:^|\s)(?:\.|\*|\/Volumes\/My Shared Files)(?:\s|$|[;&|])/i.test(normalizedCmd)
      ) {
        return {
          conflict: true,
          lock: { ...lock },
          reason: `协编防撞拦截：目录级清理命令将波及宿主机锁定文件 ${lock.guestPath}（${reasonTag}）`,
        };
      }
    } else if (isPathSharedRoot(cwd) && containsTokenOrPath(normalizedCmd, `${lock.mountName}/${relNorm}`)) {
      return {
        conflict: true,
        lock: { ...lock },
        reason: `协编防撞拦截：${lock.guestPath} 正处于${reasonTag}，禁止覆写或删除`,
      };
    }
  }

  return { conflict: false };
}
