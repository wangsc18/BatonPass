/**
 * Stage 5B · Three-Position Collaborative Process Tree Engine (`ProcessTreeStore` + `buildSemanticEpisodes`).
 *
 * Architecture & Security Invariants:
 * - **Decoupled Three-Position Model**:
 *   1. Position 1 (`viewNodeId` / `viewBranchId`): read-only inspection focus; changing it NEVER
 *      mutates live execution or candidate drafts.
 *   2. Position 2 (`liveBranchId` / `liveHeadNodeId`): authoritative live VM execution head.
 *   3. Position 3 (`candidateBranchId` / `candidateNodeId` / `candidateStatus`): isolated APFS CoW
 *      draft materialized under `~/.batonpass/drafts/<branchId>/<mountName>` without ever touching
 *      original host folders or live mounts.
 * - **Single-writer atomic `0o600` persistence**: `O_CREAT | O_EXCL | O_NOFOLLOW` + `fchmod(0o600)` +
 *   `fsync` + `rename` inside a verified `0o700` private directory. Fail-closed on symlinks, broad
 *   permissions, or corrupted JSON.
 * - **Strict privacy hygiene**: `toSanitizedState()` and all diff summaries NEVER expose `hostPath`,
 *   `draftRootPath`, credentials, tokens, or raw typed secrets.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AgentSessionIdentity,
  FloorSnapshot,
  ProcessTreeBranch,
  ProcessTreeBranchDiffSummary,
  ProcessTreeBranchStatus,
  ProcessTreeCandidateStatus,
  ProcessTreeEpisode,
  ProcessTreeFolderDiffItem,
  ProcessTreeNode,
  ProcessTreeNodeKind,
  ProcessTreeNodeTrigger,
  ProcessTreeState,
  ProcessTreeThreePositions,
  SharedFolderGrant,
  VmCheckpointFolderSnapshotRef,
  VmRecordedStep,
  VmTimelineCheckpoint,
  VmTrajectorySource,
} from '@batonpass/protocol';
import type { ApfsFolderTimeMachine } from './apfs-clone.js';
import { isProtectedGitSegment, writeAllFdSync } from './fast-fs-client.js';
import { DEFAULT_USER_STATE_DIR, ensurePrivateUserDir } from './live-state.js';
import {
  sanitizeAgentSessionIdentity,
  sanitizeThumbnailBase64,
  sanitizeTrajectoryText,
} from './trajectory-store.js';

export const DEFAULT_PROCESS_TREE_STORE_PATH = path.join(
  DEFAULT_USER_STATE_DIR,
  'process-tree.json',
);
export const DEFAULT_PROCESS_TREE_DRAFTS_DIR = path.join(DEFAULT_USER_STATE_DIR, 'drafts');
export const MAIN_BRANCH_ID = 'br_main';
export const DEFAULT_EPISODE_GAP_MS = 45_000;

const MAX_STORE_BYTES = 8 * 1024 * 1024; // 8 MiB symmetric safety cap (checked both on read AND pre-write)
const MAX_SIDECAR_THUMB_FILES = 200;
const MAX_SIDECAR_THUMB_TOTAL_BYTES = 32 * 1024 * 1024; // 32 MiB bounded sidecar thumbnail cache
const MAX_SINGLE_SIDECAR_THUMB_BYTES = 256 * 1024; // 256 KiB decoded JPEG safety cap per file
const MAX_THUMB_MEMORY_CACHE = 64;
const SAFE_SEGMENT_RE = /^[a-zA-Z0-9._ -]{1,80}$/;
const SAFE_NODE_ID_RE = /^[a-zA-Z0-9_-]{1,96}$/;

interface PersistedProcessTreeFile {
  version: 1;
  nextBranchSeq: number;
  allocatedBranchIds: string[];
  allocatedSlugs: string[];
  branches: ProcessTreeBranch[];
  nodes: ProcessTreeNode[];
  positions: ProcessTreeThreePositions;
}

export interface ProcessTreeStoreOptions {
  /** Override path to persistent `0o600` JSON store (injectable for headless unit tests). */
  storePath?: string;
  /** Override private root directory for isolated CoW branch drafts. */
  draftsDir?: string;
  /** Override private directory for sidecar JPEG thumbnails (`tree-thumbs/<nodeId>.jpg`). */
  thumbsDir?: string;
  /** Override symmetric read/write byte cap for `process-tree.json` (defaults to 8 MiB; mainly for tests). */
  maxStoreBytes?: number;
  /** Injectable wall-clock for deterministic unit tests. */
  now?: () => number;
}

export interface RecordBookmarkInput {
  label: string;
  note?: string;
  seq: number;
  branchId?: string;
  timestamp?: number;
  sealOnNextSave?: boolean;
  trigger?: ProcessTreeNodeTrigger;
  thumbnailBase64?: string;
  privacyRedacted?: boolean;
  agent?: AgentSessionIdentity;
}

export interface RecordSealedCheckpointOptions {
  kind?: 'sealed' | 'partial';
  branchId?: string;
  note?: string;
  agent?: AgentSessionIdentity;
}

export interface ForkBranchFromNodeParams {
  nodeId: string;
  label?: string;
  timeMachine: ApfsFolderTimeMachine;
  resolveGrant?: (grantId: string) => SharedFolderGrant | null | undefined;
  /**
   * Whether to materialize an isolated APFS CoW copy under `draftsDir/<branchId>/<mountName>` (`default true`).
   * Pass `false` when immediately activating/switching to the new branch to skip redundant draft copies.
   */
  materializeDraft?: boolean;
  agent?: AgentSessionIdentity;
}

export interface ForkBranchResult {
  branch: ProcessTreeBranch;
  rootNode: ProcessTreeNode;
  materializedFolders: Array<{
    grantId: string;
    mountName: string;
    guestPath: string;
    snapshotId: string;
    draftPath: string;
    fileCount: number;
    method: 'apfs_clonefile' | 'copy_fallback';
  }>;
  positions: ProcessTreeThreePositions;
}

export interface CompareNodeWithLiveParams {
  nodeId: string;
  timeMachine: ApfsFolderTimeMachine;
  resolveGrant: (grantId: string) => SharedFolderGrant | null | undefined;
}

export interface CompareNodesParams {
  fromNodeId: string;
  toNodeId: string;
  timeMachine: ApfsFolderTimeMachine;
}

export interface SanitizedStateOptions {
  steps?: readonly VmRecordedStep[];
  workspaceGeneration?: number;
  controlOwner?: FloorSnapshot['state'];
  /**
   * Whether to rehydrate sidecar JPEG thumbnails onto exported nodes (`default true` for host UI).
   * Pass `false` for Guest / MCP / external exports to guarantee zero base64 thumbnail payloads.
   */
  includeThumbnails?: boolean;
}

export class ProcessTreeError extends Error {
  readonly code:
    | 'NODE_NOT_FOUND'
    | 'BRANCH_NOT_FOUND'
    | 'BRANCH_ARCHIVED'
    | 'NODE_NOT_SEALED'
    | 'NO_VALID_SNAPSHOTS'
    | 'SNAPSHOT_MISSING'
    | 'INVALID_STORE'
    | 'INVALID_OPERATION';
  readonly fileBaseNodeId?: string | null;

  constructor(
    code: ProcessTreeError['code'],
    message: string,
    opts?: { fileBaseNodeId?: string | null },
  ) {
    super(message);
    this.name = 'ProcessTreeError';
    this.code = code;
    this.fileBaseNodeId = opts?.fileBaseNodeId;
  }
}

function sanitizeSnapshotRef(ref: VmCheckpointFolderSnapshotRef): VmCheckpointFolderSnapshotRef {
  return {
    grantId: String(ref.grantId),
    mountName: sanitizeTrajectoryText(ref.mountName, 80) || String(ref.grantId),
    guestPath: sanitizeTrajectoryText(ref.guestPath, 240) || `/Volumes/${String(ref.grantId)}`,
    snapshotId: String(ref.snapshotId),
    fileCount: Math.max(0, Math.floor(Number(ref.fileCount) || 0)),
    method: ref.method === 'apfs_clonefile' ? 'apfs_clonefile' : 'copy_fallback',
  };
}

function cloneNode(node: ProcessTreeNode, stripInlineThumbnail = false): ProcessTreeNode {
  const safeAgent = sanitizeAgentSessionIdentity(node.agent);
  const copy: ProcessTreeNode = {
    ...node,
    sharedFolderSnapshots: node.sharedFolderSnapshots.map(sanitizeSnapshotRef),
    ...(safeAgent ? { agent: safeAgent } : {}),
  };
  if (stripInlineThumbnail) {
    delete copy.thumbnailBase64;
  }
  return copy;
}

function cloneBranch(branch: ProcessTreeBranch, includeInternalDraftPath: boolean): ProcessTreeBranch {
  const out: ProcessTreeBranch = {
    branchId: branch.branchId,
    label: sanitizeTrajectoryText(branch.label, 120) || branch.branchId,
    parentBranchId: branch.parentBranchId,
    forkedFromNodeId: branch.forkedFromNodeId,
    headNodeId: branch.headNodeId,
    workspacePathSlug: branch.workspacePathSlug,
    status: branch.status,
    createdAt: branch.createdAt,
  };
  if (includeInternalDraftPath && branch.draftRootPath) {
    out.draftRootPath = branch.draftRootPath;
  }
  return out;
}

function clonePositions(pos: ProcessTreeThreePositions): ProcessTreeThreePositions {
  return { ...pos };
}

function sanitizeStepForExport(step: VmRecordedStep): VmRecordedStep {
  const redacted = step.privacyRedacted === true;
  const cleanApp = step.appName ? sanitizeTrajectoryText(step.appName, 80) : step.appName;
  const cleanSummary = sanitizeTrajectoryText(step.summary, 200) || step.kind;
  const safeAgent = sanitizeAgentSessionIdentity(step.agent);
  const out: VmRecordedStep = {
    id: step.id,
    seq: step.seq,
    timestamp: step.timestamp,
    source: step.source,
    kind: step.kind,
    ...(cleanApp !== undefined ? { appName: cleanApp } : {}),
    ...(step.targetRole ? { targetRole: sanitizeTrajectoryText(step.targetRole, 60) } : {}),
    ...(step.point ? { point: { x: step.point.x, y: step.point.y } } : {}),
    ...(step.toPoint ? { toPoint: { x: step.toPoint.x, y: step.toPoint.y } } : {}),
    ...(typeof step.charCount === 'number' ? { charCount: redacted ? 0 : step.charCount } : {}),
    summary: cleanSummary,
    ...(redacted ? { privacyRedacted: true } : {}),
    ...(safeAgent ? { agent: safeAgent } : {}),
  };
  if (!redacted) {
    if (step.windowTitle) {
      const wt = sanitizeTrajectoryText(step.windowTitle, 120);
      if (wt) out.windowTitle = wt;
    }
    if (step.targetLabel) {
      const tl = sanitizeTrajectoryText(step.targetLabel, 120);
      if (tl) out.targetLabel = tl;
    }
    if (step.hotkey) {
      const hk = sanitizeTrajectoryText(step.hotkey, 40);
      if (hk) out.hotkey = hk;
    }
    if (step.commandPreview) {
      const cp = sanitizeTrajectoryText(step.commandPreview, 160);
      if (cp) out.commandPreview = cp;
    }
  }
  return out;
}

function sanitizeNodeForExport(
  node: ProcessTreeNode,
  opts?: { includeThumbnail?: boolean; resolvedThumbnailBase64?: string },
): ProcessTreeNode {
  const cleanLabel = sanitizeTrajectoryText(node.label, 160) || '未命名节点';
  const cleanNote = node.note ? sanitizeTrajectoryText(node.note, 400) : undefined;
  const includeThumbnail = opts?.includeThumbnail !== false;
  const rawThumb =
    opts && 'resolvedThumbnailBase64' in opts ? opts.resolvedThumbnailBase64 : node.thumbnailBase64;
  const cleanThumb =
    !includeThumbnail || node.privacyRedacted ? undefined : sanitizeThumbnailBase64(rawThumb);
  const safeAgent = sanitizeAgentSessionIdentity(node.agent);
  return {
    nodeId: node.nodeId,
    branchId: node.branchId,
    parentNodeId: node.parentNodeId,
    fileBaseNodeId: node.fileBaseNodeId,
    kind: node.kind,
    seq: node.seq,
    timestamp: node.timestamp,
    label: cleanLabel,
    ...(cleanNote ? { note: cleanNote } : {}),
    trigger: node.trigger,
    ...(node.checkpointId ? { checkpointId: node.checkpointId } : {}),
    sharedFolderSnapshots: node.sharedFolderSnapshots.map(sanitizeSnapshotRef),
    changedFileCount: Math.max(0, Math.floor(node.changedFileCount || 0)),
    ...(node.starred ? { starred: true } : {}),
    ...(node.rejected ? { rejected: true } : {}),
    ...(node.pendingSealOnNextSave ? { pendingSealOnNextSave: true } : {}),
    ...(typeof node.thumbnailCapturedAt === 'number' && Number.isFinite(node.thumbnailCapturedAt) && !node.privacyRedacted
      ? { thumbnailCapturedAt: node.thumbnailCapturedAt }
      : {}),
    ...(cleanThumb ? { thumbnailBase64: cleanThumb } : {}),
    ...(node.privacyRedacted ? { privacyRedacted: true } : {}),
    ...(safeAgent ? { agent: safeAgent } : {}),
  };
}

function sanitizeDraftFolderSegment(mountName: string, grantId: string): string {
  const cleaned = mountName
    .normalize('NFC')
    .replaceAll('/', '_')
    .replaceAll('\\', '_')
    .replace(/\0/g, '')
    .trim();
  if (
    !cleaned ||
    cleaned === '.' ||
    cleaned === '..' ||
    isProtectedGitSegment(cleaned) ||
    !SAFE_SEGMENT_RE.test(cleaned)
  ) {
    const safeGrant = grantId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48) || 'folder';
    return `grant_${safeGrant}`;
  }
  return cleaned;
}

function formatDefaultBranchLabel(seq: number): string {
  // seq 1 -> B, seq 2 -> C, ..., seq 25 -> Z, seq >= 26 -> #26
  if (seq >= 1 && seq <= 25) {
    const letter = String.fromCharCode(65 + seq); // 66 = 'B'
    return `草稿分支 (${letter})`;
  }
  return `草稿分支 #${seq}`;
}

function resolveSafeSidecarThumbPath(thumbsDir: string, nodeId: string): string | null {
  if (!SAFE_NODE_ID_RE.test(nodeId)) {
    return null;
  }
  const resolvedDir = path.resolve(thumbsDir);
  const target = path.resolve(resolvedDir, `${nodeId}.jpg`);
  if (path.dirname(target) !== resolvedDir) {
    return null;
  }
  return target;
}

function writeSidecarThumbAtomic0600(
  thumbsDir: string,
  nodeId: string,
  cleanBase64: string,
): string | null {
  const targetPath = resolveSafeSidecarThumbPath(thumbsDir, nodeId);
  if (!targetPath) {
    throw new ProcessTreeError('INVALID_OPERATION', `Unsafe nodeId for sidecar thumbnail: "${nodeId}"`);
  }
  const bytes = Buffer.from(cleanBase64, 'base64');
  if (bytes.length === 0 || bytes.length > MAX_SINGLE_SIDECAR_THUMB_BYTES) {
    return null;
  }

  const parentDir = ensurePrivateUserDir(path.dirname(targetPath));

  // Refuse symlink or non-regular target file (fail-closed)
  try {
    const existing = fs.lstatSync(targetPath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new ProcessTreeError(
        'INVALID_STORE',
        `Refusing unsafe sidecar thumbnail target (symlink or non-file): ${targetPath}`,
      );
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err;
    }
  }

  const tmpPath = path.join(
    parentDir,
    `.thumb.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);

  const fd = fs.openSync(tmpPath, flags, 0o600);
  try {
    writeAllFdSync(fd, bytes, bytes.length);
    if (typeof process.getuid === 'function') {
      fs.fchmodSync(fd, 0o600);
    }
    fs.fsyncSync(fd);
  } catch (err) {
    try {
      fs.closeSync(fd);
    } catch {}
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
  fs.closeSync(fd);
  fs.renameSync(tmpPath, targetPath);
  return bytes.toString('base64');
}

function readSidecarThumbStrict(thumbsDir: string, nodeId: string): string | undefined {
  const targetPath = resolveSafeSidecarThumbPath(thumbsDir, nodeId);
  if (!targetPath) {
    return undefined;
  }
  const resolvedDir = path.dirname(targetPath);
  try {
    const dirStat = fs.lstatSync(resolvedDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return undefined;
    }
    if (typeof process.getuid === 'function' && (dirStat.mode & 0o077) !== 0) {
      return undefined;
    }
  } catch {
    return undefined;
  }

  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(targetPath);
  } catch {
    return undefined;
  }
  if (lst.isSymbolicLink() || !lst.isFile()) {
    return undefined;
  }
  if (typeof process.getuid === 'function' && (lst.mode & 0o077) !== 0) {
    return undefined;
  }
  if (lst.size === 0 || lst.size > MAX_SINGLE_SIDECAR_THUMB_BYTES) {
    return undefined;
  }

  let fd: number;
  try {
    fd = fs.openSync(targetPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch {
    return undefined;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size === 0 || st.size > MAX_SINGLE_SIDECAR_THUMB_BYTES) {
      return undefined;
    }
    const buf = fs.readFileSync(fd);
    return sanitizeThumbnailBase64(buf.toString('base64'));
  } finally {
    fs.closeSync(fd);
  }
}

function deleteSidecarThumbSafe(thumbsDir: string, nodeId: string): boolean {
  const targetPath = resolveSafeSidecarThumbPath(thumbsDir, nodeId);
  if (!targetPath) return false;
  try {
    const lst = fs.lstatSync(targetPath);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      return false;
    }
    fs.unlinkSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

function serializeStoreWithinByteLimit(
  data: PersistedProcessTreeFile,
  maxStoreBytes: number,
): { payload: Buffer; prunedArchivedBranchIds: string[]; prunedNodeIds: string[]; trimmedNotes: boolean } {
  const working: PersistedProcessTreeFile = {
    version: 1,
    nextBranchSeq: data.nextBranchSeq,
    allocatedBranchIds: [...data.allocatedBranchIds],
    allocatedSlugs: [...data.allocatedSlugs],
    branches: data.branches.map((b) => cloneBranch(b, true)),
    nodes: data.nodes.map((n) => cloneNode(n, true)),
    positions: clonePositions(data.positions),
  };

  let buf = Buffer.from(`${JSON.stringify(working, null, 2)}\n`, 'utf8');
  if (buf.length <= maxStoreBytes) {
    return { payload: buf, prunedArchivedBranchIds: [], prunedNodeIds: [], trimmedNotes: false };
  }

  // Stage 1: compact JSON (drop indentation whitespace)
  buf = Buffer.from(`${JSON.stringify(working)}\n`, 'utf8');
  if (buf.length <= maxStoreBytes) {
    return { payload: buf, prunedArchivedBranchIds: [], prunedNodeIds: [], trimmedNotes: false };
  }

  // Stage 2: trim non-essential redundant notes on oldest non-starred, non-head, non-anchored nodes
  const anchoredNodeIds = new Set<string>();
  for (const b of working.branches) {
    if (b.headNodeId) anchoredNodeIds.add(b.headNodeId);
    if (b.forkedFromNodeId) anchoredNodeIds.add(b.forkedFromNodeId);
  }
  if (working.positions.viewNodeId) anchoredNodeIds.add(working.positions.viewNodeId);
  if (working.positions.liveHeadNodeId) anchoredNodeIds.add(working.positions.liveHeadNodeId);
  if (working.positions.candidateNodeId) anchoredNodeIds.add(working.positions.candidateNodeId);

  let trimmedNotes = false;
  for (const node of working.nodes) {
    if (!node.note || node.starred || anchoredNodeIds.has(node.nodeId)) continue;
    delete node.note;
    trimmedNotes = true;
    buf = Buffer.from(`${JSON.stringify(working)}\n`, 'utf8');
    if (buf.length <= maxStoreBytes) {
      return { payload: buf, prunedArchivedBranchIds: [], prunedNodeIds: [], trimmedNotes };
    }
  }

  // Stage 3: prune oldest archived branches (and their unreferenced nodes) while preserving allocated IDs/slugs
  const prunedArchivedBranchIds: string[] = [];
  const prunedNodeIds: string[] = [];
  const archivedBranches = working.branches
    .filter(
      (b) =>
        b.status === 'archived' &&
        b.branchId !== MAIN_BRANCH_ID &&
        b.branchId !== working.positions.liveBranchId &&
        b.branchId !== working.positions.viewBranchId &&
        b.branchId !== working.positions.candidateBranchId,
    )
    .sort((a, b) => a.createdAt - b.createdAt);

  for (const arch of archivedBranches) {
    const referencedByOtherBranch = working.branches.some(
      (other) => other.branchId !== arch.branchId && other.parentBranchId === arch.branchId,
    );
    if (referencedByOtherBranch) continue;

    const archNodeIds = new Set(
      working.nodes.filter((n) => n.branchId === arch.branchId).map((n) => n.nodeId),
    );
    const hasExternalNodeRef = working.nodes.some(
      (n) =>
        n.branchId !== arch.branchId &&
        ((n.parentNodeId && archNodeIds.has(n.parentNodeId)) ||
          (n.fileBaseNodeId && archNodeIds.has(n.fileBaseNodeId))),
    );
    if (hasExternalNodeRef) continue;
    const hasPositionRef =
      (working.positions.viewNodeId && archNodeIds.has(working.positions.viewNodeId)) ||
      (working.positions.liveHeadNodeId && archNodeIds.has(working.positions.liveHeadNodeId)) ||
      (working.positions.candidateNodeId && archNodeIds.has(working.positions.candidateNodeId));
    if (hasPositionRef) continue;

    working.branches = working.branches.filter((b) => b.branchId !== arch.branchId);
    working.nodes = working.nodes.filter((n) => !archNodeIds.has(n.nodeId));
    prunedArchivedBranchIds.push(arch.branchId);
    for (const nid of archNodeIds) {
      prunedNodeIds.push(nid);
    }

    buf = Buffer.from(`${JSON.stringify(working)}\n`, 'utf8');
    if (buf.length <= maxStoreBytes) {
      return { payload: buf, prunedArchivedBranchIds, prunedNodeIds, trimmedNotes };
    }
  }

  // Still exceeds symmetric cap -> fail-closed BEFORE touching disk!
  throw new ProcessTreeError(
    'INVALID_STORE',
    `Refusing to write process-tree store: serialized size (${buf.length} bytes) exceeds symmetric limit (${maxStoreBytes} bytes)`,
  );
}

function writeStoreAtomic0600(
  storePath: string,
  data: PersistedProcessTreeFile,
  maxStoreBytes = MAX_STORE_BYTES,
): { prunedArchivedBranchIds: string[]; prunedNodeIds: string[] } {
  const resolvedPath = path.resolve(storePath);

  // Enforce symmetric byte cap BEFORE creating/writing any file on disk (fail-closed!)
  const { payload, prunedArchivedBranchIds, prunedNodeIds } = serializeStoreWithinByteLimit(
    data,
    maxStoreBytes,
  );

  const parentDir = ensurePrivateUserDir(path.dirname(resolvedPath));

  // Fail closed if existing storePath is a symlink or non-regular file
  try {
    const existing = fs.lstatSync(resolvedPath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new ProcessTreeError(
        'INVALID_STORE',
        `Refusing unsafe process-tree store target (symlink or non-file): ${resolvedPath}`,
      );
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err;
    }
  }

  const tmpPath = path.join(
    parentDir,
    `.process-tree.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
  );
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);

  const fd = fs.openSync(tmpPath, flags, 0o600);
  try {
    writeAllFdSync(fd, payload, payload.length);
    if (typeof process.getuid === 'function') {
      fs.fchmodSync(fd, 0o600);
    }
    fs.fsyncSync(fd);
  } catch (err) {
    try {
      fs.closeSync(fd);
    } catch {}
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
  fs.closeSync(fd);
  fs.renameSync(tmpPath, resolvedPath);
  return { prunedArchivedBranchIds, prunedNodeIds };
}

function readStoreStrict0600(
  storePath: string,
  maxStoreBytes = MAX_STORE_BYTES,
): PersistedProcessTreeFile | null {
  const resolvedPath = path.resolve(storePath);
  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(resolvedPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return null;
    }
    throw err;
  }

  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new ProcessTreeError(
      'INVALID_STORE',
      `Refusing unsafe process-tree store (symlink or non-file): ${resolvedPath}`,
    );
  }
  if (typeof process.getuid === 'function' && (lst.mode & 0o077) !== 0) {
    throw new ProcessTreeError(
      'INVALID_STORE',
      `Process-tree store has overly broad permissions (0${(lst.mode & 0o777).toString(8)}); expected 0600`,
    );
  }

  const fd = fs.openSync(resolvedPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > maxStoreBytes) {
      throw new ProcessTreeError(
        'INVALID_STORE',
        `Process-tree store invalid or exceeds ${maxStoreBytes} bytes`,
      );
    }
    const raw = fs.readFileSync(fd, 'utf8');
    let parsed: Partial<PersistedProcessTreeFile>;
    try {
      parsed = JSON.parse(raw) as Partial<PersistedProcessTreeFile>;
    } catch (parseErr) {
      throw new ProcessTreeError(
        'INVALID_STORE',
        `Corrupted process-tree JSON: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`,
      );
    }

    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.version !== 1 ||
      !Array.isArray(parsed.branches) ||
      !Array.isArray(parsed.nodes) ||
      !parsed.positions ||
      typeof parsed.positions !== 'object' ||
      typeof parsed.positions.liveBranchId !== 'string'
    ) {
      throw new ProcessTreeError('INVALID_STORE', 'Process-tree store schema validation failed');
    }

    const hasMain = parsed.branches.some(
      (b) => b && typeof b.branchId === 'string' && b.branchId === MAIN_BRANCH_ID,
    );
    if (!hasMain) {
      throw new ProcessTreeError(
        'INVALID_STORE',
        `Process-tree store missing required main branch "${MAIN_BRANCH_ID}"`,
      );
    }

    return parsed as PersistedProcessTreeFile;
  } finally {
    fs.closeSync(fd);
  }
}

function sourceDisplayName(source: VmTrajectorySource): string {
  switch (source) {
    case 'human':
      return '人工接管';
    case 'agent':
      return 'Agent 操作';
    case 'external_cua':
      return '外部代理';
    case 'system':
      return '系统事件';
  }
}

function sourceActorTag(source: VmTrajectorySource): string {
  switch (source) {
    case 'human':
      return '👤 人类';
    case 'agent':
      return '🤖 Agent';
    case 'external_cua':
      return '🔌 外部代理';
    case 'system':
      return '⚙️ 系统';
  }
}

const SAFE_FILENAME_TOKEN_RE = /\b([A-Za-z0-9_.-]+\.(?:md|txt|json|ya?ml|toml|ts|tsx|js|jsx|mjs|cjs|py|swift|c|h|rs|go|html|css|csv|tsv|xlsx?|docx?|pptx?|pdf|png|jpe?g|svg|sql|sh))\b/gi;

function extractSafeFileTokens(text: string | null | undefined): string[] {
  if (!text) return [];
  const cleaned = sanitizeTrajectoryText(text, 240);
  if (!cleaned) return [];
  const out: string[] = [];
  SAFE_FILENAME_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SAFE_FILENAME_TOKEN_RE.exec(cleaned)) !== null) {
    const token = m[1]!;
    if (!token || token.startsWith('.') || token.includes('..')) continue;
    out.push(token);
    if (out.length >= 6) break;
  }
  return out;
}

function buildNodePresentation(
  node: ProcessTreeNode,
  parentNode: ProcessTreeNode | null,
  orderedSteps: readonly VmRecordedStep[],
): { coreEventSummary: string; coreEvents: string[]; keyFiles: string[] } {
  const prevSeq = parentNode ? parentNode.seq : -1;
  const windowSteps =
    node.trigger === 'fork'
      ? []
      : orderedSteps.filter(
          (s) =>
            s.seq > prevSeq &&
            s.seq <= node.seq &&
            (parentNode?.trigger !== 'fork' || s.timestamp >= parentNode.timestamp),
        );

  // 1. Collect up to 3 representative sanitized file or mount names (`keyFiles`)
  const keyFiles: string[] = [];
  const seenFiles = new Set<string>();
  const pushKeyFile = (raw: string) => {
    if (keyFiles.length >= 3) return;
    const clean = sanitizeTrajectoryText(raw, 60);
    if (!clean || clean.includes('[path-redacted]') || clean.includes('[REDACTED')) return;
    const lower = clean.toLowerCase();
    if (seenFiles.has(lower)) return;
    seenFiles.add(lower);
    keyFiles.push(clean);
  };

  for (const s of windowSteps) {
    for (const f of extractSafeFileTokens(s.summary)) pushKeyFile(f);
    for (const f of extractSafeFileTokens(s.windowTitle)) pushKeyFile(f);
    for (const f of extractSafeFileTokens(s.commandPreview)) pushKeyFile(f);
  }
  for (const f of extractSafeFileTokens(node.label)) pushKeyFile(f);
  for (const f of extractSafeFileTokens(node.note)) pushKeyFile(f);
  for (const snap of node.sharedFolderSnapshots) {
    pushKeyFile(snap.mountName);
  }

  const cleanLabel = sanitizeTrajectoryText(node.label, 120) || '未命名节点';
  const primaryFile = keyFiles[0];
  const fileHint = primaryFile ? ` ${primaryFile}` : '';

  // 2. Build up to 3 concise key event lines (`coreEvents`) + single-sentence `coreEventSummary`
  if (windowSteps.length > 0) {
    const meaningful = windowSteps.filter((s) => s.kind !== 'checkpoint');
    const pool = meaningful.length > 0 ? meaningful : windowSteps;

    // Pick up to 3 representative steps (first, a high-signal file/exec/type step, and last)
    const picked: VmRecordedStep[] = [];
    const seenStepIds = new Set<string>();
    const addStep = (s: VmRecordedStep | undefined) => {
      if (!s || seenStepIds.has(s.id) || picked.length >= 3) return;
      seenStepIds.add(s.id);
      picked.push(s);
    };
    addStep(pool[0]);
    const highSignal = pool.find(
      (s) =>
        !seenStepIds.has(s.id) &&
        (s.kind === 'file_change' || s.kind === 'exec' || s.kind === 'type_summary' || s.kind === 'hotkey'),
    );
    addStep(highSignal);
    addStep(pool[pool.length - 1]);
    for (const s of pool) {
      if (picked.length >= 3) break;
      addStep(s);
    }

    const coreEvents: string[] = [];
    const seenLines = new Set<string>();
    for (const s of picked) {
      const summaryText = sanitizeTrajectoryText(s.summary, 90);
      if (!summaryText) continue;
      const line = sanitizeTrajectoryText(`${sourceActorTag(s.source)} ${summaryText}`, 110);
      if (!seenLines.has(line)) {
        seenLines.add(line);
        coreEvents.push(line);
      }
      if (coreEvents.length >= 3) break;
    }

    // Dominant non-system actor & app
    const sourceCounts = new Map<VmTrajectorySource, number>();
    const appCounts = new Map<string, number>();
    for (const s of pool) {
      sourceCounts.set(s.source, (sourceCounts.get(s.source) ?? 0) + 1);
      if (s.appName && s.appName.trim()) {
        const cleanApp = sanitizeTrajectoryText(s.appName, 40);
        if (cleanApp) appCounts.set(cleanApp, (appCounts.get(cleanApp) ?? 0) + 1);
      }
    }
    let dominantSource: VmTrajectorySource = pool[pool.length - 1]!.source;
    let bestSourceCount = -1;
    for (const [src, cnt] of sourceCounts.entries()) {
      const score = src === 'system' ? cnt * 0.1 : cnt;
      if (score > bestSourceCount) {
        bestSourceCount = score;
        dominantSource = src;
      }
    }
    let dominantApp: string | null = null;
    let bestAppCount = 0;
    for (const [app, cnt] of appCounts.entries()) {
      if (cnt > bestAppCount) {
        bestAppCount = cnt;
        dominantApp = app;
      }
    }

    const actor = sourceActorTag(dominantSource);
    const stepCount = pool.length;
    let rawSummary: string;
    if (node.trigger === 'handoff') {
      rawSummary = dominantApp
        ? `👤 人类接管在 ${dominantApp} 修改${fileHint}并交还（${stepCount} 步）`
        : `👤 人类接管修改${fileHint}并交还（${stepCount} 步）`;
    } else if (dominantApp && primaryFile) {
      rawSummary = `${actor} 在 ${dominantApp} 处理了 ${primaryFile}（${stepCount} 步）`;
    } else if (dominantApp) {
      rawSummary = `${actor} 在 ${dominantApp} 完成了「${cleanLabel}」（${stepCount} 步）`;
    } else if (primaryFile) {
      rawSummary = `${actor} 处理了 ${primaryFile}（${stepCount} 步）`;
    } else {
      rawSummary = `${actor} 完成了「${cleanLabel}」（${stepCount} 步）`;
    }

    return {
      coreEventSummary: sanitizeTrajectoryText(rawSummary, 140),
      coreEvents: coreEvents.length > 0 ? coreEvents : [sanitizeTrajectoryText(rawSummary, 110)],
      keyFiles,
    };
  }

  // Recording OFF / no trajectory steps in interval: synthesize crisp Chinese summary from node metadata
  const snapCount = node.sharedFolderSnapshots.length;
  const mountSummary =
    node.sharedFolderSnapshots.length > 0
      ? node.sharedFolderSnapshots.map((s) => s.mountName).slice(0, 2).join('、')
      : '';
  const coreEvents: string[] = [];
  let rawSummary: string;

  switch (node.trigger) {
    case 'baseline':
      rawSummary = mountSummary
        ? `📦 已封存初始基线快照（${mountSummary}）`
        : `📦 已建立初始基线节点：${cleanLabel}`;
      coreEvents.push(rawSummary);
      break;
    case 'handoff':
      rawSummary = primaryFile
        ? `👤 人类接管修改 ${primaryFile} 并交还`
        : `👤 人类接管修改并交还：${cleanLabel}`;
      coreEvents.push(rawSummary);
      break;
    case 'file_change': {
      const countPart = node.changedFileCount > 0 ? `（${node.changedFileCount} 处变更）` : '';
      rawSummary = primaryFile
        ? `📝 共享目录 ${primaryFile} 发生文件变更${countPart}`
        : `📝 共享目录文件已封存：${cleanLabel}${countPart}`;
      coreEvents.push(rawSummary);
      break;
    }
    case 'agent_milestone':
      rawSummary = `🤖 Agent 阶段里程碑：${cleanLabel}`;
      coreEvents.push(rawSummary);
      break;
    case 'pre_rewind':
      rawSummary = mountSummary
        ? `🛡️ 切换前已自动保留原进度快照（${mountSummary}）`
        : `🛡️ 切换前自动保留原进度：${cleanLabel}`;
      coreEvents.push(rawSummary);
      break;
    case 'bookmark':
      rawSummary = node.pendingSealOnNextSave
        ? `📍 人工标记「${cleanLabel}」（待下次保存自动封存）`
        : `📍 人工标记「${cleanLabel}」（轻量书签）`;
      coreEvents.push(rawSummary);
      break;
    case 'fork':
      rawSummary = `🌿 从历史已封存基线开出新分支：${cleanLabel}`;
      coreEvents.push(rawSummary);
      break;
    case 'manual':
    default:
      rawSummary = `📌 手动保存检查点：${cleanLabel}`;
      coreEvents.push(rawSummary);
      break;
  }

  if (node.note) {
    const cleanNote = sanitizeTrajectoryText(node.note, 90);
    if (cleanNote && coreEvents.length < 3) {
      coreEvents.push(`💬 备注：${cleanNote}`);
    }
  }
  if (node.kind === 'partial' && coreEvents.length < 3) {
    coreEvents.push('⚠️ 部分共享目录未能封存完整快照');
  } else if (snapCount > 0 && coreEvents.length < 3 && mountSummary) {
    coreEvents.push(`📁 已封存目录：${mountSummary}`);
  }

  return {
    coreEventSummary: sanitizeTrajectoryText(rawSummary, 140),
    coreEvents: coreEvents.slice(0, 3).map((e) => sanitizeTrajectoryText(e, 110)),
    keyFiles,
  };
}

function buildEpisodeTitle(
  source: VmTrajectorySource,
  appName: string | null | undefined,
  steps: readonly VmRecordedStep[],
  attachedNodes: readonly ProcessTreeNode[],
): string {
  const prefix = sourceDisplayName(source);
  const appPart = appName ? ` · ${appName}` : '';
  const sealedOrMarker = attachedNodes[attachedNodes.length - 1];
  if (sealedOrMarker?.label) {
    return sanitizeTrajectoryText(`${prefix}${appPart}：${sealedOrMarker.label}`, 96);
  }
  const firstSummary = steps.find((s) => s.summary && s.summary.trim().length > 0)?.summary ?? '';
  if (steps.length === 1 && firstSummary) {
    return sanitizeTrajectoryText(`${prefix}${appPart}：${firstSummary}`, 96);
  }
  if (firstSummary) {
    return sanitizeTrajectoryText(`${prefix}${appPart}（${steps.length} 步）· ${firstSummary}`, 96);
  }
  return sanitizeTrajectoryText(`${prefix}${appPart}（${steps.length} 步）`, 96);
}

/**
 * Pure function aggregating raw trajectory steps into readable semantic chapters (`ProcessTreeEpisode[]`)
 * split on:
 * 1. Source switches (`human` <-> `agent` <-> `external_cua` <-> `system`),
 * 2. Application switches (`appName` changes or explicit `app_switch` / `open_app`),
 * 3. Checkpoint / bookmark boundaries (`checkpoint`/`rewind` steps or `ProcessTreeNode` seq boundaries),
 * 4. Idle time gaps strictly `> 45s` (`DEFAULT_EPISODE_GAP_MS`).
 *
 * Strictly preserves every original step (including its exact `step.id`) for UI expansion without
 * mutating input arrays or objects.
 */
export function buildSemanticEpisodes(
  steps: readonly VmRecordedStep[],
  nodes: readonly ProcessTreeNode[],
  liveBranchId: string,
): ProcessTreeEpisode[] {
  if (steps.length === 0) {
    return [];
  }

  const branchNodes = nodes
    .filter((n) => n.branchId === liveBranchId)
    .slice()
    .sort((a, b) => (a.seq !== b.seq ? a.seq - b.seq : a.timestamp - b.timestamp));

  const orderedSteps = steps
    .map((s, idx) => ({ step: s, idx }))
    .sort((a, b) => {
      if (a.step.seq !== b.step.seq) return a.step.seq - b.step.seq;
      if (a.step.timestamp !== b.step.timestamp) return a.step.timestamp - b.step.timestamp;
      return a.idx - b.idx;
    })
    .map((x) => ({ ...x.step }));

  const hasBoundaryNodeBetween = (prevSeq: number, currSeq: number): boolean => {
    if (currSeq <= prevSeq) return false;
    for (const node of branchNodes) {
      if (node.seq >= prevSeq && node.seq < currSeq) {
        return true;
      }
    }
    return false;
  };

  const groups: VmRecordedStep[][] = [];
  let currentGroup: VmRecordedStep[] = [];
  let currentApp: string | null = null;

  for (const step of orderedSteps) {
    if (currentGroup.length === 0) {
      currentGroup.push(step);
      currentApp = step.appName ?? null;
      continue;
    }

    const prev = currentGroup[currentGroup.length - 1]!;
    const sourceChanged = step.source !== prev.source;
    const gapExceeded = step.timestamp - prev.timestamp > DEFAULT_EPISODE_GAP_MS;
    const prevWasBoundaryStep = prev.kind === 'checkpoint' || prev.kind === 'rewind';
    const currIsBoundaryStep = step.kind === 'checkpoint' || step.kind === 'rewind';
    const nodeBoundaryCrossed = hasBoundaryNodeBetween(prev.seq, step.seq);

    const stepApp = step.appName ?? null;
    const appChanged =
      (stepApp !== null && currentApp !== null && stepApp !== currentApp) ||
      ((step.kind === 'app_switch' || step.kind === 'open_app') &&
        stepApp !== null &&
        stepApp !== currentApp);

    if (
      sourceChanged ||
      appChanged ||
      gapExceeded ||
      prevWasBoundaryStep ||
      currIsBoundaryStep ||
      nodeBoundaryCrossed
    ) {
      groups.push(currentGroup);
      currentGroup = [step];
      currentApp = stepApp;
    } else {
      currentGroup.push(step);
      if (currentApp === null && stepApp !== null) {
        currentApp = stepApp;
      }
    }
  }
  if (currentGroup.length > 0) {
    groups.push(currentGroup);
  }

  // Map every branch node deterministically to the owning episode (never dropping leading/trailing nodes)
  const nodesByGroup: ProcessTreeNode[][] = groups.map(() => []);
  for (const node of branchNodes) {
    let targetIdx = -1;
    for (let i = 0; i < groups.length; i += 1) {
      const grp = groups[i]!;
      const startSeq = grp[0]!.seq;
      const endSeq = grp[grp.length - 1]!.seq;
      const nextStartSeq = i + 1 < groups.length ? groups[i + 1]![0]!.seq : Number.POSITIVE_INFINITY;
      if (node.seq >= startSeq && node.seq <= endSeq) {
        targetIdx = i;
        break;
      }
      if (node.seq > endSeq && node.seq < nextStartSeq) {
        targetIdx = i;
        break;
      }
    }
    if (targetIdx === -1) {
      targetIdx = node.seq < groups[0]![0]!.seq ? 0 : groups.length - 1;
    }
    nodesByGroup[targetIdx]!.push(node);
  }

  return groups.map((grp, idx) => {
    const first = grp[0]!;
    const last = grp[grp.length - 1]!;
    const dominantApp = grp.find((s) => s.appName)?.appName ?? null;
    const attachedNodes = nodesByGroup[idx]!;
    return {
      episodeId: `ep_${liveBranchId}_${first.seq}_${last.seq}_${idx}`,
      branchId: liveBranchId,
      source: first.source,
      ...(dominantApp ? { appName: dominantApp } : {}),
      title: buildEpisodeTitle(first.source, dominantApp, grp, attachedNodes),
      startSeq: first.seq,
      endSeq: last.seq,
      startedAt: first.timestamp,
      endedAt: last.timestamp,
      stepCount: grp.length,
      steps: grp,
      nodeIds: attachedNodes.map((n) => n.nodeId),
    };
  });
}

export class ProcessTreeStore {
  private readonly storePath: string;
  private readonly draftsDir: string;
  private readonly thumbsDir: string;
  private readonly maxStoreBytes: number;
  private readonly now: () => number;

  private nextBranchSeq = 1;
  private readonly allocatedBranchIds = new Set<string>();
  private readonly allocatedSlugs = new Set<string>();
  private readonly branches = new Map<string, ProcessTreeBranch>();
  private readonly nodes = new Map<string, ProcessTreeNode>();
  private readonly nodeOrder: string[] = [];
  private positions: ProcessTreeThreePositions;

  /** Bounded in-memory LRU cache of decoded/sanitized sidecar thumbnails (never persisted inline in JSON). */
  private readonly thumbCache = new Map<string, string>();
  private readonly thumbAccessSeq = new Map<string, number>();
  private thumbSeqCounter = 0;

  constructor(opts: ProcessTreeStoreOptions = {}) {
    this.storePath = path.resolve(opts.storePath ?? DEFAULT_PROCESS_TREE_STORE_PATH);
    this.draftsDir = path.resolve(opts.draftsDir ?? DEFAULT_PROCESS_TREE_DRAFTS_DIR);
    this.thumbsDir = path.resolve(
      opts.thumbsDir ?? path.join(path.dirname(this.storePath), 'tree-thumbs'),
    );
    const requestedMax = opts.maxStoreBytes;
    this.maxStoreBytes =
      typeof requestedMax === 'number' && Number.isFinite(requestedMax) && requestedMax >= 1024
        ? Math.min(MAX_STORE_BYTES, Math.floor(requestedMax))
        : MAX_STORE_BYTES;
    this.now = opts.now ?? (() => Date.now());

    this.positions = {
      viewNodeId: null,
      viewBranchId: null,
      liveBranchId: MAIN_BRANCH_ID,
      liveHeadNodeId: null,
      workspaceGeneration: 1,
      controlOwner: 'Agent',
      candidateBranchId: null,
      candidateNodeId: null,
      candidateStatus: 'none',
    };

    this.loadOrInitialize();
  }

  private loadOrInitialize(): void {
    const loaded = readStoreStrict0600(this.storePath, this.maxStoreBytes);
    if (!loaded) {
      const ts = this.now();
      const mainBranch: ProcessTreeBranch = {
        branchId: MAIN_BRANCH_ID,
        label: '主分支 (A)',
        parentBranchId: null,
        forkedFromNodeId: null,
        headNodeId: null,
        workspacePathSlug: 'main',
        status: 'active',
        createdAt: ts,
      };
      this.branches.set(MAIN_BRANCH_ID, mainBranch);
      this.allocatedBranchIds.add(MAIN_BRANCH_ID);
      this.allocatedSlugs.add('main');
      return;
    }

    this.nextBranchSeq = Math.max(1, Math.floor(Number(loaded.nextBranchSeq) || 1));
    for (const id of loaded.allocatedBranchIds ?? []) {
      if (typeof id === 'string' && id.length > 0) this.allocatedBranchIds.add(id);
    }
    for (const slug of loaded.allocatedSlugs ?? []) {
      if (typeof slug === 'string' && slug.length > 0) this.allocatedSlugs.add(slug);
    }
    for (const branch of loaded.branches) {
      this.branches.set(branch.branchId, { ...branch });
      this.allocatedBranchIds.add(branch.branchId);
      if (branch.workspacePathSlug) this.allocatedSlugs.add(branch.workspacePathSlug);
    }

    let migratedLegacyThumbs = false;
    for (const node of loaded.nodes) {
      const legacyThumb = typeof node.thumbnailBase64 === 'string' ? node.thumbnailBase64 : undefined;
      const cloned = cloneNode(node, true);
      if (legacyThumb !== undefined) {
        migratedLegacyThumbs = true;
        if (cloned.privacyRedacted) {
          delete cloned.thumbnailCapturedAt;
          deleteSidecarThumbSafe(this.thumbsDir, cloned.nodeId);
        } else {
          const cleanThumb = sanitizeThumbnailBase64(legacyThumb);
          if (cleanThumb) {
            const canonical = writeSidecarThumbAtomic0600(this.thumbsDir, cloned.nodeId, cleanThumb);
            if (canonical) {
              cloned.thumbnailCapturedAt = cloned.thumbnailCapturedAt ?? cloned.timestamp ?? this.now();
              this.rememberThumbInCache(cloned.nodeId, canonical);
            }
          }
        }
      }
      this.nodes.set(cloned.nodeId, cloned);
      this.nodeOrder.push(cloned.nodeId);
    }
    this.positions = {
      viewNodeId: loaded.positions.viewNodeId ?? null,
      viewBranchId: loaded.positions.viewBranchId ?? null,
      liveBranchId: this.branches.has(loaded.positions.liveBranchId)
        ? loaded.positions.liveBranchId
        : MAIN_BRANCH_ID,
      liveHeadNodeId: loaded.positions.liveHeadNodeId ?? null,
      workspaceGeneration: Math.max(1, Math.floor(Number(loaded.positions.workspaceGeneration) || 1)),
      controlOwner: loaded.positions.controlOwner ?? 'Agent',
      candidateBranchId: loaded.positions.candidateBranchId ?? null,
      candidateNodeId: loaded.positions.candidateNodeId ?? null,
      candidateStatus: loaded.positions.candidateStatus ?? 'none',
    };

    if (migratedLegacyThumbs) {
      this.pruneSidecarThumbs();
      this.persist();
    }
  }

  private rememberThumbInCache(nodeId: string, base64: string): void {
    this.thumbSeqCounter += 1;
    this.thumbAccessSeq.set(nodeId, this.thumbSeqCounter);
    if (this.thumbCache.has(nodeId)) {
      this.thumbCache.delete(nodeId);
    }
    this.thumbCache.set(nodeId, base64);
    while (this.thumbCache.size > MAX_THUMB_MEMORY_CACHE) {
      const oldestKey = this.thumbCache.keys().next().value;
      if (oldestKey === undefined) break;
      this.thumbCache.delete(oldestKey);
    }
  }

  private getThumbnailBase64(node: ProcessTreeNode): string | undefined {
    if (node.privacyRedacted === true) {
      return undefined;
    }
    const cached = this.thumbCache.get(node.nodeId);
    if (cached !== undefined) {
      this.rememberThumbInCache(node.nodeId, cached);
      return cached;
    }
    const fromDisk = readSidecarThumbStrict(this.thumbsDir, node.nodeId);
    if (fromDisk !== undefined) {
      this.rememberThumbInCache(node.nodeId, fromDisk);
      return fromDisk;
    }
    return undefined;
  }

  private writeNodeThumbnail(node: ProcessTreeNode, cleanThumb: string, capturedAt: number): boolean {
    const canonical = writeSidecarThumbAtomic0600(this.thumbsDir, node.nodeId, cleanThumb);
    if (!canonical) {
      return false;
    }
    delete node.thumbnailBase64;
    node.thumbnailCapturedAt = capturedAt;
    this.rememberThumbInCache(node.nodeId, canonical);
    this.pruneSidecarThumbs();
    return true;
  }

  private clearNodeThumbnail(node: ProcessTreeNode): boolean {
    const hadMeta = node.thumbnailCapturedAt !== undefined || node.thumbnailBase64 !== undefined;
    const hadCache = this.thumbCache.delete(node.nodeId);
    this.thumbAccessSeq.delete(node.nodeId);
    const hadFile = deleteSidecarThumbSafe(this.thumbsDir, node.nodeId);
    delete node.thumbnailBase64;
    delete node.thumbnailCapturedAt;
    return hadMeta || hadCache || hadFile;
  }

  private pruneSidecarThumbs(): void {
    let entries: string[];
    try {
      entries = fs.readdirSync(this.thumbsDir);
    } catch {
      return;
    }

    interface ThumbEntry {
      nodeId: string;
      filePath: string;
      size: number;
      mtimeMs: number;
      accessSeq: number;
      orderIdx: number;
      pinned: boolean;
    }

    const pinnedNodeIds = new Set<string>();
    if (this.positions.viewNodeId) pinnedNodeIds.add(this.positions.viewNodeId);
    if (this.positions.liveHeadNodeId) pinnedNodeIds.add(this.positions.liveHeadNodeId);
    if (this.positions.candidateNodeId) pinnedNodeIds.add(this.positions.candidateNodeId);
    for (const branch of this.branches.values()) {
      if (branch.status !== 'archived' && branch.headNodeId) {
        pinnedNodeIds.add(branch.headNodeId);
      }
    }
    for (const node of this.nodes.values()) {
      if (node.starred) pinnedNodeIds.add(node.nodeId);
    }

    const orderIndex = new Map<string, number>();
    for (let i = 0; i < this.nodeOrder.length; i += 1) {
      orderIndex.set(this.nodeOrder[i]!, i);
    }

    const files: ThumbEntry[] = [];
    let totalBytes = 0;
    for (const name of entries) {
      if (!name.endsWith('.jpg') || name.startsWith('.')) continue;
      const nodeId = name.slice(0, -4);
      if (!SAFE_NODE_ID_RE.test(nodeId)) continue;
      const filePath = path.join(this.thumbsDir, name);
      try {
        const st = fs.lstatSync(filePath);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        totalBytes += st.size;
        files.push({
          nodeId,
          filePath,
          size: st.size,
          mtimeMs: st.mtimeMs,
          accessSeq: this.thumbAccessSeq.get(nodeId) ?? 0,
          orderIdx: orderIndex.get(nodeId) ?? -1,
          pinned: pinnedNodeIds.has(nodeId),
        });
      } catch {
        continue;
      }
    }

    if (files.length <= MAX_SIDECAR_THUMB_FILES && totalBytes <= MAX_SIDECAR_THUMB_TOTAL_BYTES) {
      return;
    }

    // Evict unpinned oldest first; if still over hard cap, evict pinned oldest so caps NEVER overflow.
    files.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? 1 : -1;
      if (a.accessSeq !== b.accessSeq) return a.accessSeq - b.accessSeq;
      if (a.orderIdx !== b.orderIdx) return a.orderIdx - b.orderIdx;
      if (a.mtimeMs !== b.mtimeMs) return a.mtimeMs - b.mtimeMs;
      return a.nodeId.localeCompare(b.nodeId);
    });

    let remainingCount = files.length;
    for (const item of files) {
      if (
        remainingCount <= MAX_SIDECAR_THUMB_FILES &&
        totalBytes <= MAX_SIDECAR_THUMB_TOTAL_BYTES
      ) {
        break;
      }
      try {
        fs.unlinkSync(item.filePath);
      } catch {
        // Ignore race/ENOENT
      }
      this.thumbCache.delete(item.nodeId);
      this.thumbAccessSeq.delete(item.nodeId);
      remainingCount -= 1;
      totalBytes = Math.max(0, totalBytes - item.size);
    }
  }

  private materializeNodeCopy(node: ProcessTreeNode, includeThumbnail: boolean): ProcessTreeNode {
    const copy = cloneNode(node, true);
    if (includeThumbnail && !copy.privacyRedacted) {
      const thumb = this.getThumbnailBase64(node);
      if (thumb) {
        copy.thumbnailBase64 = thumb;
      }
    }
    return copy;
  }

  private captureMemorySnapshot(): PersistedProcessTreeFile {
    return {
      version: 1,
      nextBranchSeq: this.nextBranchSeq,
      allocatedBranchIds: [...this.allocatedBranchIds],
      allocatedSlugs: [...this.allocatedSlugs],
      branches: [...this.branches.values()].map((b) => cloneBranch(b, true)),
      nodes: this.nodeOrder.map((id) => cloneNode(this.nodes.get(id)!, true)),
      positions: clonePositions(this.positions),
    };
  }

  private restoreMemorySnapshot(snap: PersistedProcessTreeFile): void {
    this.nextBranchSeq = snap.nextBranchSeq;
    this.allocatedBranchIds.clear();
    for (const id of snap.allocatedBranchIds) this.allocatedBranchIds.add(id);
    this.allocatedSlugs.clear();
    for (const slug of snap.allocatedSlugs) this.allocatedSlugs.add(slug);
    this.branches.clear();
    for (const b of snap.branches) this.branches.set(b.branchId, cloneBranch(b, true));
    this.nodes.clear();
    this.nodeOrder.length = 0;
    for (const n of snap.nodes) {
      const c = cloneNode(n, true);
      this.nodes.set(c.nodeId, c);
      this.nodeOrder.push(c.nodeId);
    }
    this.positions = clonePositions(snap.positions);
  }

  private persist(): void {
    const payload = this.captureMemorySnapshot();
    const { prunedArchivedBranchIds, prunedNodeIds } = writeStoreAtomic0600(
      this.storePath,
      payload,
      this.maxStoreBytes,
    );
    if (prunedArchivedBranchIds.length > 0 || prunedNodeIds.length > 0) {
      const prunedBranchSet = new Set(prunedArchivedBranchIds);
      const prunedNodeSet = new Set(prunedNodeIds);
      for (const bid of prunedBranchSet) {
        this.branches.delete(bid);
      }
      for (const nid of prunedNodeSet) {
        this.nodes.delete(nid);
        this.thumbCache.delete(nid);
        this.thumbAccessSeq.delete(nid);
        deleteSidecarThumbSafe(this.thumbsDir, nid);
      }
      if (prunedNodeSet.size > 0) {
        for (let i = this.nodeOrder.length - 1; i >= 0; i -= 1) {
          if (prunedNodeSet.has(this.nodeOrder[i]!)) {
            this.nodeOrder.splice(i, 1);
          }
        }
      }
    }
  }

  private findNearestSealedAncestorId(startNodeId: string | null): string | null {
    const visited = new Set<string>();
    let curId = startNodeId;
    while (curId && !visited.has(curId)) {
      visited.add(curId);
      const node = this.nodes.get(curId);
      if (!node) break;
      if (node.kind === 'sealed' && node.sharedFolderSnapshots.length > 0) {
        return node.nodeId;
      }
      if (node.fileBaseNodeId && node.fileBaseNodeId !== node.nodeId) {
        const base = this.nodes.get(node.fileBaseNodeId);
        if (base && base.kind === 'sealed' && base.sharedFolderSnapshots.length > 0) {
          return base.nodeId;
        }
      }
      curId = node.parentNodeId;
    }
    return null;
  }

  private resolveTargetBranch(branchId?: string): ProcessTreeBranch {
    const targetId = branchId ?? this.positions.liveBranchId;
    const branch = this.branches.get(targetId);
    if (!branch) {
      throw new ProcessTreeError('BRANCH_NOT_FOUND', `Process tree branch not found: "${targetId}"`);
    }
    if (branch.status === 'archived') {
      throw new ProcessTreeError(
        'BRANCH_ARCHIVED',
        `Cannot append to archived process tree branch "${targetId}"`,
      );
    }
    return branch;
  }

  getStorePath(): string {
    return this.storePath;
  }

  getDraftsDir(): string {
    return this.draftsDir;
  }

  getThumbsDir(): string {
    return this.thumbsDir;
  }

  getPositions(): ProcessTreeThreePositions {
    return clonePositions(this.positions);
  }

  /**
   * Codex P1-1 helper: returns `true` iff `nodeId` belongs to `branchId`, is `branch.headNodeId`,
   * and has no child node on the same branch.
   */
  isBranchTip(branchId: string, nodeId: string): boolean {
    const branch = this.branches.get(branchId);
    if (!branch) return false;
    const node = this.nodes.get(nodeId);
    if (!node || node.branchId !== branchId) return false;
    if (branch.headNodeId !== nodeId) return false;
    for (const other of this.nodes.values()) {
      if (other.branchId === branchId && other.parentNodeId === nodeId) {
        return false;
      }
    }
    return true;
  }

  getNode(nodeId: string, opts?: { includeThumbnail?: boolean }): ProcessTreeNode | null {
    const node = this.nodes.get(nodeId);
    return node ? this.materializeNodeCopy(node, opts?.includeThumbnail !== false) : null;
  }

  getBranch(branchId: string): ProcessTreeBranch | null {
    const branch = this.branches.get(branchId);
    return branch ? cloneBranch(branch, false) : null;
  }

  /** Host-internal accessor for isolated draft directory (NEVER expose via MCP or UI payload). */
  getDraftRootPath(branchId: string): string | null {
    return this.branches.get(branchId)?.draftRootPath ?? null;
  }

  listBranches(): ProcessTreeBranch[] {
    return [...this.branches.values()].map((b) => cloneBranch(b, false));
  }

  listNodes(opts?: { includeThumbnails?: boolean }): ProcessTreeNode[] {
    const include = opts?.includeThumbnails !== false;
    return this.nodeOrder.map((id) => this.materializeNodeCopy(this.nodes.get(id)!, include));
  }

  /**
   * Inserts a zero-pause, zero-disk-snapshot `'marker'` bookmark on the active branch,
   * automatically anchoring `fileBaseNodeId` to the nearest `'sealed'` ancestor.
   * Never mutates Position 1 (`viewNodeId`) or Position 3 (`candidateBranchId`).
   */
  recordBookmark(input: RecordBookmarkInput): ProcessTreeNode {
    const branch = this.resolveTargetBranch(input.branchId);
    const ts = input.timestamp ?? this.now();
    const cleanLabel = sanitizeTrajectoryText(input.label, 160) || '阶段书签';
    const cleanNote = input.note ? sanitizeTrajectoryText(input.note, 400) : undefined;
    const parentNodeId = branch.headNodeId;
    const fileBaseNodeId = this.findNearestSealedAncestorId(parentNodeId);

    const nodeId = `node_${ts}_${crypto.randomBytes(4).toString('hex')}`;
    const privacyRedacted = input.privacyRedacted === true;
    const cleanThumb = privacyRedacted ? undefined : sanitizeThumbnailBase64(input.thumbnailBase64);
    const safeAgent = sanitizeAgentSessionIdentity(input.agent);
    const node: ProcessTreeNode = {
      nodeId,
      branchId: branch.branchId,
      parentNodeId,
      fileBaseNodeId,
      kind: 'marker',
      seq: Math.max(0, Math.floor(Number(input.seq) || 0)),
      timestamp: ts,
      label: cleanLabel,
      ...(cleanNote ? { note: cleanNote } : {}),
      trigger: input.trigger ?? 'bookmark',
      sharedFolderSnapshots: [],
      changedFileCount: 0,
      ...(input.sealOnNextSave ? { pendingSealOnNextSave: true } : {}),
      ...(privacyRedacted ? { privacyRedacted: true } : {}),
      ...(safeAgent ? { agent: safeAgent } : {}),
    };

    const rollbackSnap = this.captureMemorySnapshot();
    let wroteThumb = false;
    try {
      this.nodes.set(nodeId, node);
      this.nodeOrder.push(nodeId);
      branch.headNodeId = nodeId;
      if (branch.branchId === this.positions.liveBranchId) {
        this.positions.liveHeadNodeId = nodeId;
      }
      if (cleanThumb) {
        wroteThumb = this.writeNodeThumbnail(node, cleanThumb, ts);
      }
      this.persist();
    } catch (err) {
      this.restoreMemorySnapshot(rollbackSnap);
      if (wroteThumb) {
        this.thumbCache.delete(nodeId);
        this.thumbAccessSeq.delete(nodeId);
        deleteSidecarThumbSafe(this.thumbsDir, nodeId);
      }
      throw err;
    }
    return this.materializeNodeCopy(node, true);
  }

  /**
   * Attaches a verified timeline checkpoint to the active branch.
   * If the branch head is a `'marker'` bookmark with `pendingSealOnNextSave === true` and this
   * checkpoint is `'sealed'`, upgrades that marker in-place into a forkable `'sealed'` node
   * (preserving user label/note/star/reject flags and stable `nodeId`).
   */
  recordSealedCheckpoint(
    checkpoint: VmTimelineCheckpoint,
    opts?: RecordSealedCheckpointOptions,
  ): ProcessTreeNode {
    const branch = this.resolveTargetBranch(opts?.branchId);
    const sanitizedSnaps = (checkpoint.sharedFolderSnapshots ?? []).map(sanitizeSnapshotRef);
    const resolvedKind: ProcessTreeNodeKind =
      opts?.kind ?? (sanitizedSnaps.length > 0 ? 'sealed' : 'partial');
    const cleanLabel = sanitizeTrajectoryText(checkpoint.label, 160) || '已封存检查点';
    const cleanNote = opts?.note ? sanitizeTrajectoryText(opts.note, 400) : undefined;
    const cleanThumb = checkpoint.privacyRedacted
      ? undefined
      : sanitizeThumbnailBase64(checkpoint.thumbnailBase64);
    const safeAgent = sanitizeAgentSessionIdentity(opts?.agent);

    // Idempotent deduplication if the exact checkpointId was already attached on this branch
    for (const id of this.nodeOrder) {
      const existing = this.nodes.get(id)!;
      if (
        existing.branchId === branch.branchId &&
        existing.checkpointId === checkpoint.checkpointId
      ) {
        return this.materializeNodeCopy(existing, true);
      }
    }

    // Upgrade trailing `pendingSealOnNextSave` bookmark in-place when a full sealed checkpoint lands!
    const currentHead = branch.headNodeId ? this.nodes.get(branch.headNodeId) : undefined;
    if (
      currentHead &&
      currentHead.kind === 'marker' &&
      currentHead.pendingSealOnNextSave === true &&
      resolvedKind === 'sealed' &&
      sanitizedSnaps.length > 0
    ) {
      const rollbackSnap = this.captureMemorySnapshot();
      try {
        currentHead.kind = 'sealed';
        currentHead.fileBaseNodeId = currentHead.nodeId;
        currentHead.checkpointId = checkpoint.checkpointId;
        currentHead.sharedFolderSnapshots = sanitizedSnaps;
        currentHead.changedFileCount = Math.max(0, Math.floor(checkpoint.changedFileCount || 0));
        currentHead.seq = Math.max(currentHead.seq, Math.floor(checkpoint.seq || 0));
        const upgradeTs = Math.max(currentHead.timestamp, checkpoint.timestamp || this.now());
        currentHead.timestamp = upgradeTs;
        delete currentHead.pendingSealOnNextSave;
        if (cleanNote && !currentHead.note) {
          currentHead.note = cleanNote;
        }
        if (checkpoint.privacyRedacted) {
          currentHead.privacyRedacted = true;
          this.clearNodeThumbnail(currentHead);
        } else if (cleanThumb) {
          this.writeNodeThumbnail(currentHead, cleanThumb, upgradeTs);
        }
        if (safeAgent && !currentHead.agent) {
          currentHead.agent = safeAgent;
        }
        this.persist();
      } catch (err) {
        this.restoreMemorySnapshot(rollbackSnap);
        throw err;
      }
      return this.materializeNodeCopy(currentHead, true);
    }

    const ts = checkpoint.timestamp || this.now();
    const nodeId = `node_${ts}_${crypto.randomBytes(4).toString('hex')}`;
    const parentNodeId = branch.headNodeId;
    const fileBaseNodeId =
      resolvedKind === 'sealed' && sanitizedSnaps.length > 0
        ? nodeId
        : this.findNearestSealedAncestorId(parentNodeId);

    const node: ProcessTreeNode = {
      nodeId,
      branchId: branch.branchId,
      parentNodeId,
      fileBaseNodeId,
      kind: resolvedKind,
      seq: Math.max(0, Math.floor(Number(checkpoint.seq) || 0)),
      timestamp: ts,
      label: cleanLabel,
      ...(cleanNote ? { note: cleanNote } : {}),
      trigger: checkpoint.trigger,
      checkpointId: checkpoint.checkpointId,
      sharedFolderSnapshots: sanitizedSnaps,
      changedFileCount: Math.max(0, Math.floor(checkpoint.changedFileCount || 0)),
      ...(checkpoint.privacyRedacted ? { privacyRedacted: true } : {}),
      ...(safeAgent ? { agent: safeAgent } : {}),
    };

    const rollbackSnap = this.captureMemorySnapshot();
    let wroteThumb = false;
    try {
      this.nodes.set(nodeId, node);
      this.nodeOrder.push(nodeId);
      branch.headNodeId = nodeId;
      if (branch.branchId === this.positions.liveBranchId) {
        this.positions.liveHeadNodeId = nodeId;
      }
      if (cleanThumb) {
        wroteThumb = this.writeNodeThumbnail(node, cleanThumb, ts);
      }
      this.persist();
    } catch (err) {
      this.restoreMemorySnapshot(rollbackSnap);
      if (wroteThumb) {
        this.thumbCache.delete(nodeId);
        this.thumbAccessSeq.delete(nodeId);
        deleteSidecarThumbSafe(this.thumbsDir, nodeId);
      }
      throw err;
    }
    return this.materializeNodeCopy(node, true);
  }

  /**
   * Asynchronously backfills or clears a node's sanitized desktop JPEG thumbnail in sidecar storage
   * (`tree-thumbs/<nodeId>.jpg`, `0o600` atomic) and updates `thumbnailCapturedAt` in `process-tree.json`.
   * When `opts.privacyRedacted === true` (or node is already privacy-redacted), strictly wipes the
   * sidecar thumbnail and marks `privacyRedacted: true`.
   * Returns `null` if `nodeId` does not exist.
   */
  setNodeThumbnail(
    nodeId: string,
    thumbnailBase64: string | undefined,
    opts?: { privacyRedacted?: boolean },
  ): ProcessTreeNode | null {
    const node = this.nodes.get(nodeId);
    if (!node) {
      return null;
    }

    if (opts?.privacyRedacted === true || (node.privacyRedacted === true && opts?.privacyRedacted !== false)) {
      const hadRedacted = node.privacyRedacted === true;
      const cleared = this.clearNodeThumbnail(node);
      node.privacyRedacted = true;
      if (cleared || !hadRedacted) {
        this.persist();
      }
      return this.materializeNodeCopy(node, true);
    }

    let metaChanged = false;
    if (opts?.privacyRedacted === false && node.privacyRedacted) {
      delete node.privacyRedacted;
      metaChanged = true;
    }

    if (thumbnailBase64 === undefined || thumbnailBase64 === '') {
      const cleared = this.clearNodeThumbnail(node);
      if (cleared || metaChanged) {
        this.persist();
      }
      return this.materializeNodeCopy(node, true);
    }

    const cleanThumb = sanitizeThumbnailBase64(thumbnailBase64);
    if (!cleanThumb) {
      // Reject malformed or oversized thumbnails fail-closed without mutating valid data
      return this.materializeNodeCopy(node, true);
    }
    const existingThumb = this.getThumbnailBase64(node);
    if (existingThumb !== cleanThumb || metaChanged || node.thumbnailCapturedAt === undefined) {
      this.writeNodeThumbnail(node, cleanThumb, this.now());
      this.persist();
    }
    return this.materializeNodeCopy(node, true);
  }

  /**
   * Updates Position 1 (read-only inspection focus) ONLY.
   * Strictly NEVER mutates Position 2 (`liveBranchId` / `liveHeadNodeId`) or Position 3 (`candidate*`).
   */
  setViewNode(nodeId: string | null): ProcessTreeThreePositions {
    if (nodeId === null) {
      this.positions.viewNodeId = null;
      this.positions.viewBranchId = null;
      this.persist();
      return clonePositions(this.positions);
    }
    const node = this.nodes.get(nodeId);
    if (!node) {
      throw new ProcessTreeError('NODE_NOT_FOUND', `Process tree node not found: "${nodeId}"`);
    }
    this.positions.viewNodeId = node.nodeId;
    this.positions.viewBranchId = node.branchId;
    this.persist();
    return clonePositions(this.positions);
  }

  /** Syncs host live execution metadata (`workspaceGeneration`, `controlOwner`) into Position 2. */
  setLiveExecutionContext(update: {
    workspaceGeneration?: number;
    controlOwner?: FloorSnapshot['state'];
  }): ProcessTreeThreePositions {
    let changed = false;
    if (
      typeof update.workspaceGeneration === 'number' &&
      Number.isFinite(update.workspaceGeneration) &&
      update.workspaceGeneration >= 1 &&
      update.workspaceGeneration !== this.positions.workspaceGeneration
    ) {
      this.positions.workspaceGeneration = Math.floor(update.workspaceGeneration);
      changed = true;
    }
    if (update.controlOwner && update.controlOwner !== this.positions.controlOwner) {
      this.positions.controlOwner = update.controlOwner;
      changed = true;
    }
    if (changed) {
      this.persist();
    }
    return clonePositions(this.positions);
  }

  /** Updates Position 3 candidate status without touching Position 1 or Position 2. */
  setCandidateStatus(status: ProcessTreeCandidateStatus): ProcessTreeThreePositions {
    if (status === 'none') {
      this.positions.candidateBranchId = null;
      this.positions.candidateNodeId = null;
      this.positions.candidateStatus = 'none';
    } else {
      if (!this.positions.candidateBranchId || !this.positions.candidateNodeId) {
        throw new ProcessTreeError(
          'INVALID_OPERATION',
          `Cannot set candidate status to "${status}" when no candidate branch exists`,
        );
      }
      this.positions.candidateStatus = status;
    }
    this.persist();
    return clonePositions(this.positions);
  }

  /**
   * Independent star toggle: pins snapshot survival against rolling `N=5` pruning.
   * Strictly NEVER alters `rejected` (star !== business acceptance; unstarring !== un-rejecting).
   */
  toggleStar(nodeId: string): ProcessTreeNode {
    const node = this.nodes.get(nodeId);
    if (!node) {
      throw new ProcessTreeError('NODE_NOT_FOUND', `Process tree node not found: "${nodeId}"`);
    }
    if (node.starred) {
      delete node.starred;
    } else {
      node.starred = true;
    }
    this.persist();
    return this.materializeNodeCopy(node, true);
  }

  /**
   * Independent reject toggle: marks an explored path as rejected for collaborative memory.
   * Strictly NEVER alters `starred`.
   */
  toggleReject(nodeId: string): ProcessTreeNode {
    const node = this.nodes.get(nodeId);
    if (!node) {
      throw new ProcessTreeError('NODE_NOT_FOUND', `Process tree node not found: "${nodeId}"`);
    }
    if (node.rejected) {
      delete node.rejected;
    } else {
      node.rejected = true;
    }
    this.persist();
    return this.materializeNodeCopy(node, true);
  }

  /**
   * Switches active live execution (Position 2) cleanly onto `branchId` (and optional `targetNodeId`):
   * - Validates `branchId` exists and is not `'archived'`.
   * - If `targetNodeId` is specified, strictly verifies it belongs to `branchId`, is the current
   *   branch tip (`isBranchTip(branchId, targetNodeId)` — Codex P1-1 fail-closed non-tip protection),
   *   and is `'sealed'` with at least one snapshot; otherwise uses `branch.headNodeId` and verifies
   *   it is sealed or anchored to an existing `'sealed'` `fileBaseNodeId`.
   * - Marks the previous live branch `'saved'` (preserving its `headNodeId` and all snapshots intact!).
   * - Marks `branchId` `'active'`, updates Position 2 (`liveBranchId`, `liveHeadNodeId`), clears
   *   Position 3 candidate placeholder if that candidate branch just became active, and persists atomically `0o600`.
   */
  activateBranch(branchId: string, targetNodeId?: string): ProcessTreeThreePositions {
    const targetBranch = this.branches.get(branchId);
    if (!targetBranch) {
      throw new ProcessTreeError('BRANCH_NOT_FOUND', `Process tree branch not found: "${branchId}"`);
    }
    if (targetBranch.status === 'archived') {
      throw new ProcessTreeError(
        'BRANCH_ARCHIVED',
        `Cannot activate archived process tree branch "${branchId}"`,
      );
    }

    let resolvedNodeId: string;
    if (targetNodeId !== undefined) {
      const explicitNode = this.nodes.get(targetNodeId);
      if (!explicitNode) {
        throw new ProcessTreeError(
          'NODE_NOT_FOUND',
          `Target node "${targetNodeId}" not found for branch "${branchId}"`,
        );
      }
      if (explicitNode.branchId !== branchId) {
        throw new ProcessTreeError(
          'INVALID_OPERATION',
          `Target node "${targetNodeId}" belongs to branch "${explicitNode.branchId}", not "${branchId}"`,
        );
      }
      if (!this.isBranchTip(branchId, targetNodeId)) {
        throw new ProcessTreeError(
          'INVALID_OPERATION',
          `目标节点 "${targetNodeId}" 不是分支 "${targetBranch.label}" 的当前末端节点（当前末端为 "${targetBranch.headNodeId ?? 'none'}"），禁止直接倒拨；请改用 forkBranchFromNode 从该历史节点创建新分支`,
          { fileBaseNodeId: explicitNode.fileBaseNodeId },
        );
      }
      if (explicitNode.kind !== 'sealed' || explicitNode.sharedFolderSnapshots.length === 0) {
        throw new ProcessTreeError(
          'NODE_NOT_SEALED',
          `目标节点 "${targetNodeId}" 未封存完整快照（kind=${explicitNode.kind}），无法作为切支起点`,
          { fileBaseNodeId: explicitNode.fileBaseNodeId },
        );
      }
      resolvedNodeId = explicitNode.nodeId;
    } else {
      if (!targetBranch.headNodeId) {
        throw new ProcessTreeError(
          'NODE_NOT_SEALED',
          `分支 "${targetBranch.label}" 尚无可核实的封存节点，无法激活`,
        );
      }
      const headNode = this.nodes.get(targetBranch.headNodeId);
      if (!headNode || headNode.branchId !== branchId) {
        throw new ProcessTreeError(
          'NODE_NOT_FOUND',
          `Branch "${branchId}" head node "${targetBranch.headNodeId}" is missing`,
        );
      }
      const headIsSealed = headNode.kind === 'sealed' && headNode.sharedFolderSnapshots.length > 0;
      const baseNode = headNode.fileBaseNodeId ? this.nodes.get(headNode.fileBaseNodeId) : null;
      const baseIsSealed = Boolean(
        baseNode && baseNode.kind === 'sealed' && baseNode.sharedFolderSnapshots.length > 0,
      );
      if (!headIsSealed && !baseIsSealed) {
        throw new ProcessTreeError(
          'NODE_NOT_SEALED',
          `分支 "${targetBranch.label}" 末端节点 "${headNode.nodeId}" 及其祖先均无已封存快照，无法安全切支`,
          { fileBaseNodeId: headNode.fileBaseNodeId },
        );
      }
      resolvedNodeId = headNode.nodeId;
    }

    const prevBranch = this.branches.get(this.positions.liveBranchId);
    if (prevBranch && prevBranch.branchId !== branchId && prevBranch.status === 'active') {
      prevBranch.status = 'saved';
    }

    targetBranch.status = 'active';
    this.positions.liveBranchId = branchId;
    this.positions.liveHeadNodeId = resolvedNodeId;

    if (this.positions.candidateBranchId === branchId) {
      this.positions.candidateBranchId = null;
      this.positions.candidateNodeId = null;
      this.positions.candidateStatus = 'none';
    }

    this.persist();
    return clonePositions(this.positions);
  }

  /** Archives a non-live draft/saved branch without reusing its branchId or slug. */
  archiveBranch(branchId: string): ProcessTreeBranch {
    if (branchId === this.positions.liveBranchId || branchId === MAIN_BRANCH_ID) {
      throw new ProcessTreeError(
        'INVALID_OPERATION',
        `Refusing to archive active live branch "${branchId}"`,
      );
    }
    const branch = this.branches.get(branchId);
    if (!branch) {
      throw new ProcessTreeError('BRANCH_NOT_FOUND', `Process tree branch not found: "${branchId}"`);
    }
    branch.status = 'archived';
    if (this.positions.candidateBranchId === branchId) {
      this.positions.candidateBranchId = null;
      this.positions.candidateNodeId = null;
      this.positions.candidateStatus = 'none';
    }
    this.persist();
    return cloneBranch(branch, false);
  }

  /**
   * Collects every snapshot ID that MUST be protected from `ApfsFolderTimeMachine`'s rolling
   * `N=5` snapshot pruning:
   * - All non-archived branch heads (plus their `fileBaseNodeId` when head is a marker/partial),
   * - All starred nodes (plus their `fileBaseNodeId`),
   * - All fork origin nodes (`forkedFromNodeId`) of non-archived branches,
   * - All active three-position anchors (`viewNodeId`, `liveHeadNodeId`, `candidateNodeId`),
   * - Most recent sealed nodes (default `recentLimit = 5`).
   */
  getProtectedSnapshotIdsByGrant(opts?: { recentLimit?: number }): Map<string, string[]> {
    const recentLimit = Math.max(0, Math.floor(opts?.recentLimit ?? 5));
    const protectedNodeIds = new Set<string>();

    const addNodeAndBase = (nodeId: string | null | undefined) => {
      if (!nodeId) return;
      const node = this.nodes.get(nodeId);
      if (!node) return;
      protectedNodeIds.add(node.nodeId);
      if (node.fileBaseNodeId) {
        protectedNodeIds.add(node.fileBaseNodeId);
      }
    };

    // 1. Non-archived branch heads & fork bases
    for (const branch of this.branches.values()) {
      if (branch.status === 'archived') continue;
      addNodeAndBase(branch.headNodeId);
      addNodeAndBase(branch.forkedFromNodeId);
    }

    // 2. Active three-position anchors
    addNodeAndBase(this.positions.viewNodeId);
    addNodeAndBase(this.positions.liveHeadNodeId);
    addNodeAndBase(this.positions.candidateNodeId);

    // 3. All starred nodes (across any branch so starred versions survive!)
    for (const node of this.nodes.values()) {
      if (node.starred) {
        addNodeAndBase(node.nodeId);
      }
    }

    // 4. Recent sealed nodes
    if (recentLimit > 0) {
      const sealedRecent = this.nodeOrder
        .map((id) => this.nodes.get(id)!)
        .filter((n) => n.kind === 'sealed' && n.sharedFolderSnapshots.length > 0)
        .slice(-recentLimit);
      for (const n of sealedRecent) {
        protectedNodeIds.add(n.nodeId);
      }
    }

    const byGrant = new Map<string, Set<string>>();
    for (const nodeId of protectedNodeIds) {
      const node = this.nodes.get(nodeId);
      if (!node) continue;
      for (const snap of node.sharedFolderSnapshots) {
        let set = byGrant.get(snap.grantId);
        if (!set) {
          set = new Set<string>();
          byGrant.set(snap.grantId, set);
        }
        set.add(snap.snapshotId);
      }
    }

    const result = new Map<string, string[]>();
    for (const [grantId, set] of byGrant.entries()) {
      result.set(grantId, [...set]);
    }
    return result;
  }

  private allocateUniqueBranchIdentity(): { seq: number; branchId: string; slug: string } {
    for (let attempt = 0; attempt < 10_000; attempt += 1) {
      const seq = this.nextBranchSeq;
      this.nextBranchSeq += 1;
      const suffix = crypto.randomBytes(3).toString('hex');
      const branchId = `br_${String(seq).padStart(4, '0')}_${suffix}`;
      const slug = `draft-${String(seq).padStart(4, '0')}-${suffix}`;
      if (!this.allocatedBranchIds.has(branchId) && !this.allocatedSlugs.has(slug)) {
        this.allocatedBranchIds.add(branchId);
        this.allocatedSlugs.add(slug);
        return { seq, branchId, slug };
      }
    }
    throw new ProcessTreeError('INVALID_OPERATION', 'Unable to allocate unique branch identifier');
  }

  /**
   * Forks a brand-new, isolated APFS CoW draft branch from a verified `'sealed'` node:
   * - Fail-closed on `'marker'` or `'partial'` nodes, returning `fileBaseNodeId` guidance.
   * - Allocates strictly unique, never-reused `branchId` and `workspacePathSlug`.
   * - Materializes every snapshot under private `draftsDir/<branchId>/<mountName>` via APFS CoW
   *   (supports both materialized and CAS snapshots, skips `.git`, blocks symlink escape).
   * - NEVER touches original host folders or live mounts.
   * - Updates Position 3 (`candidateBranchId`, `candidateNodeId`, `candidateStatus: 'draft_ready'`)
   *   ONLY — strictly NEVER modifies Position 2 (`liveBranchId`, `liveHeadNodeId`)!
   */
  async forkBranchFromNode(params: ForkBranchFromNodeParams): Promise<ForkBranchResult> {
    const sourceNode = this.nodes.get(params.nodeId);
    if (!sourceNode) {
      throw new ProcessTreeError(
        'NODE_NOT_FOUND',
        `Cannot fork: process tree node "${params.nodeId}" not found`,
      );
    }

    if (sourceNode.kind !== 'sealed') {
      const baseHint = sourceNode.fileBaseNodeId
        ? `请改为从最近的已封存基线节点 "${sourceNode.fileBaseNodeId}" 分叉`
        : '当前分支尚无已封存基线快照可供分叉';
      throw new ProcessTreeError(
        'NODE_NOT_SEALED',
        `节点 "${sourceNode.nodeId}" 类型为 "${sourceNode.kind}"，不可直接分叉；${baseHint}`,
        { fileBaseNodeId: sourceNode.fileBaseNodeId },
      );
    }

    if (!sourceNode.sharedFolderSnapshots || sourceNode.sharedFolderSnapshots.length === 0) {
      throw new ProcessTreeError(
        'NO_VALID_SNAPSHOTS',
        `节点 "${sourceNode.nodeId}" 不包含有效的共享目录快照，无法创建草稿分叉`,
        { fileBaseNodeId: sourceNode.fileBaseNodeId },
      );
    }

    // Pre-verify every referenced snapshot exists on disk BEFORE mutating any draft folder or state
    for (const snapRef of sourceNode.sharedFolderSnapshots) {
      const available = params.timeMachine.listSnapshots(snapRef.grantId);
      const found = available.find((s) => s.snapshotId === snapRef.snapshotId);
      if (!found) {
        throw new ProcessTreeError(
          'SNAPSHOT_MISSING',
          `无法分叉：目录 "${snapRef.mountName}" 缺少快照 "${snapRef.snapshotId}"`,
          { fileBaseNodeId: sourceNode.fileBaseNodeId },
        );
      }
      if (params.resolveGrant) {
        // Optional grant lookup is informational only (snapshots remain forkable even if live grant toggled RO)
        params.resolveGrant(snapRef.grantId);
      }
    }

    const { seq, branchId, slug } = this.allocateUniqueBranchIdentity();
    const ts = this.now();
    const cleanLabel =
      (params.label ? sanitizeTrajectoryText(params.label, 120) : '') ||
      formatDefaultBranchLabel(seq);
    const shouldMaterializeDraft = params.materializeDraft !== false;

    const materializedFolders: ForkBranchResult['materializedFolders'] = [];
    let draftRoot: string | undefined;

    if (shouldMaterializeDraft) {
      ensurePrivateUserDir(this.draftsDir);
      draftRoot = ensurePrivateUserDir(path.join(this.draftsDir, branchId));
      const usedFolderNames = new Set<string>();

      try {
        for (const snapRef of sourceNode.sharedFolderSnapshots) {
          let folderSeg = sanitizeDraftFolderSegment(snapRef.mountName, snapRef.grantId);
          if (usedFolderNames.has(folderSeg.toLowerCase())) {
            folderSeg = `${folderSeg}_${snapRef.grantId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 24)}`;
          }
          usedFolderNames.add(folderSeg.toLowerCase());
          const targetDir = path.join(draftRoot, folderSeg);

          const mat = await params.timeMachine.materializeSnapshotToDraftDir(
            snapRef.grantId,
            snapRef.snapshotId,
            targetDir,
          );
          materializedFolders.push({
            grantId: snapRef.grantId,
            mountName: snapRef.mountName,
            guestPath: snapRef.guestPath,
            snapshotId: snapRef.snapshotId,
            draftPath: targetDir,
            fileCount: mat.fileCount,
            method: mat.method,
          });
        }
      } catch (err) {
        // Clean up entire partial draft root on error (zero orphan files on failure)
        try {
          await fs.promises.rm(draftRoot, { recursive: true, force: true });
        } catch {}
        throw err;
      }
    }

    const rootNodeId = `node_${ts}_${crypto.randomBytes(4).toString('hex')}`;
    const newBranch: ProcessTreeBranch = {
      branchId,
      label: cleanLabel,
      parentBranchId: sourceNode.branchId,
      forkedFromNodeId: sourceNode.nodeId,
      headNodeId: rootNodeId,
      workspacePathSlug: slug,
      ...(draftRoot ? { draftRootPath: draftRoot } : {}),
      status: 'draft' as ProcessTreeBranchStatus,
      createdAt: ts,
    };

    const inheritedThumb = sourceNode.privacyRedacted
      ? undefined
      : this.getThumbnailBase64(sourceNode);
    const forkAgent = sanitizeAgentSessionIdentity(params.agent ?? sourceNode.agent);

    const rootNode: ProcessTreeNode = {
      nodeId: rootNodeId,
      branchId,
      parentNodeId: sourceNode.nodeId,
      fileBaseNodeId: rootNodeId,
      kind: 'sealed',
      seq: sourceNode.seq,
      timestamp: ts,
      label: sanitizeTrajectoryText(`${cleanLabel} · 分叉起点`, 160),
      trigger: 'fork',
      ...(sourceNode.checkpointId ? { checkpointId: sourceNode.checkpointId } : {}),
      sharedFolderSnapshots: sourceNode.sharedFolderSnapshots.map(sanitizeSnapshotRef),
      changedFileCount: 0,
      ...(sourceNode.privacyRedacted ? { privacyRedacted: true } : {}),
      ...(forkAgent ? { agent: forkAgent } : {}),
    };

    const rollbackSnap = this.captureMemorySnapshot();
    let wroteThumb = false;
    try {
      this.branches.set(branchId, newBranch);
      this.nodes.set(rootNodeId, rootNode);
      this.nodeOrder.push(rootNodeId);

      // Strictly update Position 3 ONLY — Position 2 (liveBranchId / liveHeadNodeId) remains untouched!
      this.positions.candidateBranchId = branchId;
      this.positions.candidateNodeId = rootNodeId;
      this.positions.candidateStatus = 'draft_ready';

      if (inheritedThumb) {
        wroteThumb = this.writeNodeThumbnail(rootNode, inheritedThumb, ts);
      }
      this.persist();
    } catch (err) {
      this.restoreMemorySnapshot(rollbackSnap);
      if (wroteThumb) {
        this.thumbCache.delete(rootNodeId);
        this.thumbAccessSeq.delete(rootNodeId);
        deleteSidecarThumbSafe(this.thumbsDir, rootNodeId);
      }
      if (draftRoot) {
        try {
          await fs.promises.rm(draftRoot, { recursive: true, force: true });
        } catch {}
      }
      throw err;
    }

    return {
      branch: cloneBranch(newBranch, false),
      rootNode: this.materializeNodeCopy(rootNode, true),
      materializedFolders,
      positions: clonePositions(this.positions),
    };
  }

  private resolveComparableSealedNode(nodeId: string): ProcessTreeNode {
    const node = this.nodes.get(nodeId);
    if (!node) {
      throw new ProcessTreeError('NODE_NOT_FOUND', `Process tree node not found: "${nodeId}"`);
    }
    if (node.kind === 'sealed' && node.sharedFolderSnapshots.length > 0) {
      return node;
    }
    if (node.fileBaseNodeId) {
      const base = this.nodes.get(node.fileBaseNodeId);
      if (base && base.kind === 'sealed' && base.sharedFolderSnapshots.length > 0) {
        return base;
      }
    }
    throw new ProcessTreeError(
      'NODE_NOT_SEALED',
      `节点 "${nodeId}" 及其祖先均无已封存快照，无法对比文件差异`,
      { fileBaseNodeId: node.fileBaseNodeId },
    );
  }

  /**
   * Compares a process tree node (or its nearest sealed `fileBaseNodeId`) against current live
   * host directories via Stage 5A Turbo Core (`previewDiffAsync`).
   * Output is strictly sanitized: ZERO `hostPath`.
   */
  async compareNodeWithLiveAsync(
    params: CompareNodeWithLiveParams,
  ): Promise<ProcessTreeBranchDiffSummary> {
    const baseNode = this.resolveComparableSealedNode(params.nodeId);
    const folders: ProcessTreeFolderDiffItem[] = [];
    let totalAdded = 0;
    let totalModified = 0;
    let totalDeleted = 0;

    for (const snapRef of baseNode.sharedFolderSnapshots) {
      const grant = params.resolveGrant(snapRef.grantId);
      if (!grant) {
        folders.push({
          grantId: snapRef.grantId,
          mountName: snapRef.mountName,
          guestPath: snapRef.guestPath,
          added: [],
          modified: [],
          deleted: [],
          skippedGit: true,
          unavailableReason: 'grant_missing',
        });
        continue;
      }
      if (!grant.enabled) {
        folders.push({
          grantId: snapRef.grantId,
          mountName: snapRef.mountName,
          guestPath: snapRef.guestPath,
          added: [],
          modified: [],
          deleted: [],
          skippedGit: true,
          unavailableReason: 'grant_disabled',
        });
        continue;
      }
      const snaps = params.timeMachine.listSnapshots(snapRef.grantId);
      const snapMeta = snaps.find((s) => s.snapshotId === snapRef.snapshotId);
      if (!snapMeta) {
        folders.push({
          grantId: snapRef.grantId,
          mountName: snapRef.mountName,
          guestPath: snapRef.guestPath,
          added: [],
          modified: [],
          deleted: [],
          skippedGit: true,
          unavailableReason: 'snapshot_missing',
        });
        continue;
      }

      const diff = await params.timeMachine.previewDiffAsync(grant.hostPath, snapMeta.snapshotPath);
      totalAdded += diff.added.length;
      totalModified += diff.modified.length;
      totalDeleted += diff.deleted.length;
      folders.push({
        grantId: snapRef.grantId,
        mountName: snapRef.mountName,
        guestPath: snapRef.guestPath,
        added: [...diff.added],
        modified: [...diff.modified],
        deleted: [...diff.deleted],
        skippedGit: diff.skippedGit,
      });
    }

    return {
      fromNodeId: params.nodeId,
      toNodeId: 'live',
      comparedAt: this.now(),
      totalAdded,
      totalModified,
      totalDeleted,
      totalChanged: totalAdded + totalModified + totalDeleted,
      folders,
    };
  }

  /**
   * Compares two process tree nodes (resolving each to its sealed snapshot base) directly via
   * Stage 5A Turbo Core (`diffSnapshotsAsync` — zero file reads when both snapshots have V1 manifests).
   * Output is strictly sanitized: ZERO `hostPath`.
   */
  async compareNodesAsync(params: CompareNodesParams): Promise<ProcessTreeBranchDiffSummary> {
    const fromBase = this.resolveComparableSealedNode(params.fromNodeId);
    const toBase = this.resolveComparableSealedNode(params.toNodeId);

    const fromByGrant = new Map<string, VmCheckpointFolderSnapshotRef>();
    const toByGrant = new Map<string, VmCheckpointFolderSnapshotRef>();
    const orderedGrantIds: string[] = [];

    for (const ref of fromBase.sharedFolderSnapshots) {
      fromByGrant.set(ref.grantId, ref);
      if (!orderedGrantIds.includes(ref.grantId)) orderedGrantIds.push(ref.grantId);
    }
    for (const ref of toBase.sharedFolderSnapshots) {
      toByGrant.set(ref.grantId, ref);
      if (!orderedGrantIds.includes(ref.grantId)) orderedGrantIds.push(ref.grantId);
    }

    const folders: ProcessTreeFolderDiffItem[] = [];
    let totalAdded = 0;
    let totalModified = 0;
    let totalDeleted = 0;

    for (const grantId of orderedGrantIds) {
      const fromRef = fromByGrant.get(grantId);
      const toRef = toByGrant.get(grantId);
      const metaRef = toRef ?? fromRef!;
      if (!fromRef || !toRef) {
        folders.push({
          grantId,
          mountName: metaRef.mountName,
          guestPath: metaRef.guestPath,
          added: [],
          modified: [],
          deleted: [],
          skippedGit: true,
          unavailableReason: !fromRef ? 'missing_in_from_node' : 'missing_in_to_node',
        });
        continue;
      }

      try {
        const diff = await params.timeMachine.diffSnapshotsAsync(
          grantId,
          fromRef.snapshotId,
          toRef.snapshotId,
        );
        totalAdded += diff.added.length;
        totalModified += diff.modified.length;
        totalDeleted += diff.deleted.length;
        folders.push({
          grantId,
          mountName: metaRef.mountName,
          guestPath: metaRef.guestPath,
          added: [...diff.added],
          modified: [...diff.modified],
          deleted: [...diff.deleted],
          skippedGit: diff.skippedGit,
        });
      } catch {
        folders.push({
          grantId,
          mountName: metaRef.mountName,
          guestPath: metaRef.guestPath,
          added: [],
          modified: [],
          deleted: [],
          skippedGit: true,
          unavailableReason: 'snapshot_missing',
        });
      }
    }

    return {
      fromNodeId: params.fromNodeId,
      toNodeId: params.toNodeId,
      comparedAt: this.now(),
      totalAdded,
      totalModified,
      totalDeleted,
      totalChanged: totalAdded + totalModified + totalDeleted,
      folders,
    };
  }

  /**
   * Produces a strictly sanitized view of the collaborative process tree for host UI / IPC:
   * - Strips `draftRootPath` from every branch,
   * - Strips host home paths and secrets from every label/note and episode step,
   * - Never includes `hostPath` anywhere in the payload,
   * - Computes semantic episodes and node hover summaries (`coreEventSummary`, `coreEvents`, `keyFiles`).
   */
  toSanitizedState(opts?: SanitizedStateOptions): ProcessTreeState {
    const sanitizedBranches = [...this.branches.values()].map((b) => cloneBranch(b, false));
    const sanitizedSteps = (opts?.steps ?? []).map(sanitizeStepForExport);
    const orderedSteps = sanitizedSteps
      .slice()
      .sort((a, b) => (a.seq !== b.seq ? a.seq - b.seq : a.timestamp - b.timestamp));
    const includeThumbnails = opts?.includeThumbnails !== false;

    const sanitizedNodes = this.nodeOrder.map((id) => {
      const rawNode = this.nodes.get(id)!;
      const resolvedThumbnailBase64 = includeThumbnails
        ? this.getThumbnailBase64(rawNode)
        : undefined;
      const exported = sanitizeNodeForExport(rawNode, {
        includeThumbnail: includeThumbnails,
        resolvedThumbnailBase64,
      });
      const parentNode = rawNode.parentNodeId ? (this.nodes.get(rawNode.parentNodeId) ?? null) : null;
      const presentation = buildNodePresentation(exported, parentNode, orderedSteps);
      return {
        ...exported,
        coreEventSummary: presentation.coreEventSummary,
        coreEvents: presentation.coreEvents,
        keyFiles: presentation.keyFiles,
      };
    });
    const positions: ProcessTreeThreePositions = {
      ...clonePositions(this.positions),
      ...(typeof opts?.workspaceGeneration === 'number' && Number.isFinite(opts.workspaceGeneration)
        ? { workspaceGeneration: Math.max(1, Math.floor(opts.workspaceGeneration)) }
        : {}),
      ...(opts?.controlOwner ? { controlOwner: opts.controlOwner } : {}),
    };
    const episodes = buildSemanticEpisodes(
      sanitizedSteps,
      sanitizedNodes,
      positions.liveBranchId,
    );
    return {
      version: 1,
      branches: sanitizedBranches,
      nodes: sanitizedNodes,
      episodes,
      positions,
    };
  }
}
