import fs from 'node:fs';
import path from 'node:path';
import type {
  FolderDiffSummary,
  FolderHandoffBrief,
  FolderHandoffFileEntry,
  SharedFolderGrant,
} from '@batonpass/protocol';
import { resolveSnapshotFile } from './apfs-clone.js';

export const GUEST_SHARED_FILES_ROOT = '/Volumes/My Shared Files';
export const MAX_HANDOFF_TEXT_READ_BYTES = 64 * 1024;
export const MAX_HANDOFF_DETAIL_ENTRIES = 12;
export const MAX_HANDOFF_PROMPT_CHARS = 3000;

const MAX_EXCERPT_SNIPPETS = 3;
const MAX_SNIPPET_CHARS = 84;
const MAX_LCS_CELLS = 250_000;

const SENSITIVE_EXACT_NAMES = new Set([
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.git-credentials',
  '.htpasswd',
  '.pgpass',
  'authorized_keys',
  'known_hosts',
  'kubeconfig',
  'credentials',
]);

const SENSITIVE_EXT_RE =
  /\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk|der|crt|cer|csr|ovpn|mobileprovision)$/i;
const SENSITIVE_ENV_RE = /^\.env(?:\..+)?$/i;
const SENSITIVE_SSH_KEY_RE = /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\..+)?$/i;
const SENSITIVE_KEYWORD_RE =
  /(secret|token|credential|password|passwd|private[_-]?key|api[_-]?key|auth[_-]?key|master[_-]?key)/i;

const OFFICE_DOC_EXTS = new Set([
  '.docx',
  '.doc',
  '.xlsx',
  '.xls',
  '.pptx',
  '.ppt',
  '.pdf',
  '.pages',
  '.numbers',
  '.keynote',
  '.odt',
  '.ods',
  '.odp',
]);

const IMAGE_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.bmp',
  '.ico',
  '.tiff',
  '.tif',
  '.heic',
  '.psd',
  '.ai',
  '.sketch',
  '.fig',
]);

const OTHER_BINARY_EXTS = new Set([
  '.mp3',
  '.wav',
  '.flac',
  '.aac',
  '.m4a',
  '.mp4',
  '.mov',
  '.avi',
  '.mkv',
  '.webm',
  '.zip',
  '.tar',
  '.gz',
  '.bz2',
  '.xz',
  '.7z',
  '.rar',
  '.dmg',
  '.pkg',
  '.iso',
  '.ipsw',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.wasm',
  '.o',
  '.a',
  '.bin',
  '.dat',
  '.sqlite',
  '.db',
  '.parquet',
  '.pb',
  '.ttf',
  '.otf',
  '.woff',
  '.woff2',
]);

export interface FolderHandoffBuildInput {
  grant: SharedFolderGrant;
  diff: FolderDiffSummary;
  snapshotPath: string;
}

function normalizeRelPath(relPath: string): string[] | null {
  const normalized = relPath.replaceAll('\\', '/').trim();
  if (!normalized || normalized.startsWith('/') || normalized.includes('\0')) {
    return null;
  }
  const segs = normalized.split('/').filter((s) => s.length > 0);
  if (segs.length === 0) return null;
  for (const seg of segs) {
    if (seg === '.' || seg === '..' || seg.includes('\0')) {
      return null;
    }
  }
  return segs;
}

/**
 * Classifies whether a relative path refers to a sensitive credential/key/env file whose contents
 * MUST NEVER be opened or included in handoff prompts.
 */
export function isSensitiveHandoffFilename(relPath: string): boolean {
  const normalized = relPath.replaceAll('\\', '/');
  const segs = normalized.split('/').filter(Boolean);
  if (segs.length === 0) return false;
  const base = segs[segs.length - 1]!;
  const lowerBase = base.toLowerCase();

  if (SENSITIVE_EXACT_NAMES.has(lowerBase)) return true;
  if (SENSITIVE_ENV_RE.test(base)) return true;
  if (SENSITIVE_SSH_KEY_RE.test(base)) return true;
  if (SENSITIVE_EXT_RE.test(base)) return true;
  if (SENSITIVE_KEYWORD_RE.test(base)) return true;

  for (let i = 0; i < segs.length - 1; i += 1) {
    const dir = segs[i]!.toLowerCase();
    if (dir === '.ssh' || dir === '.gnupg' || dir === '.aws' || dir === 'secrets') {
      return true;
    }
  }
  return false;
}

/**
 * Redacts common API keys, bearer tokens, JWTs, PEM blocks, URL passwords, and inline key=value secrets.
 */
export function redactInlineSecrets(input: string): { text: string; redacted: boolean } {
  let out = input;
  let redacted = false;

  const replaceWith = (
    re: RegExp,
    replacer: string | ((...args: string[]) => string),
  ): void => {
    const next =
      typeof replacer === 'string'
        ? out.replace(re, replacer)
        : out.replace(re, replacer as (...args: unknown[]) => string);
    if (next !== out) {
      redacted = true;
      out = next;
    }
  };

  // PEM private key blocks & headers
  replaceWith(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    '[REDACTED_PRIVATE_KEY]',
  );
  replaceWith(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]');

  // JWTs
  replaceWith(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]');

  // Known provider key prefixes (OpenAI, Anthropic, Stripe, GitHub, GitLab, Slack, Google, AWS, npm)
  replaceWith(/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}\b/g, '[REDACTED]');
  replaceWith(/\b(?:pk|rk)_(?:live|test)_[A-Za-z0-9]{12,}\b/g, '[REDACTED]');
  replaceWith(/\bgh[pousr]_[A-Za-z0-9_]{16,}\b/g, '[REDACTED]');
  replaceWith(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED]');
  replaceWith(/\bglpat-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED]');
  replaceWith(/\bxox[baprs]-[A-Za-z0-9-]{12,}\b/g, '[REDACTED]');
  replaceWith(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[REDACTED]');
  replaceWith(/\b(?:AKIA|ASIA|AGPA|AIDA)[0-9A-Z]{16}\b/g, '[REDACTED]');
  replaceWith(/\bnpm_[A-Za-z0-9]{20,}\b/g, '[REDACTED]');

  // Authorization headers (Bearer / Basic / Token)
  replaceWith(/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]');

  // URL embedded credentials
  replaceWith(/(https?:\/\/[^/\s:@]+:)([^/\s@]+)(@)/gi, '$1[REDACTED]$3');

  // Key-value secret assignments (password=..., api_key: "...", secret=...)
  replaceWith(
    /(\b(?:password|passwd|pwd|api[_-]?key|secret[_-]?key|client[_-]?secret|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?key|secret)\b\s*[:=]\s*)(["']?)([^\s"',;}\]]{3,})\2/gi,
    '$1$2[REDACTED]$2',
  );

  return { text: out, redacted };
}

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb >= 100 ? Math.round(kb) : kb.toFixed(1).replace(/\.0$/, '')} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(1).replace(/\.0$/, '')} MB`;
}

function classifyExtBinaryKind(relPath: string): 'office' | 'image' | 'binary' | null {
  const ext = path.extname(relPath).toLowerCase();
  if (!ext) return null;
  if (OFFICE_DOC_EXTS.has(ext)) return 'office';
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (OTHER_BINARY_EXTS.has(ext)) return 'binary';
  return null;
}

type SafeReadResult =
  | { status: 'missing' }
  | { status: 'symlink' }
  | { status: 'too_large'; sizeBytes: number }
  | { status: 'binary'; sizeBytes: number }
  | { status: 'text'; sizeBytes: number; text: string };

function safeReadVerifiedRegularFilePath(absPath: string, logicalRelPath: string): SafeReadResult {
  let leafSt: fs.Stats;
  try {
    leafSt = fs.lstatSync(absPath);
  } catch {
    return { status: 'missing' };
  }
  if (leafSt.isSymbolicLink()) {
    return { status: 'symlink' };
  }
  if (!leafSt.isFile()) {
    return { status: 'missing' };
  }

  const extKind = classifyExtBinaryKind(logicalRelPath);
  if (extKind !== null) {
    return { status: 'binary', sizeBytes: leafSt.size };
  }
  if (leafSt.size > MAX_HANDOFF_TEXT_READ_BYTES) {
    return { status: 'too_large', sizeBytes: leafSt.size };
  }

  let fd: number | null = null;
  try {
    fd = fs.openSync(absPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { status: 'missing' };
    if (st.size > MAX_HANDOFF_TEXT_READ_BYTES) {
      return { status: 'too_large', sizeBytes: st.size };
    }
    const buf = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = fs.readSync(fd, buf, offset, st.size - offset, null);
      if (n <= 0) break;
      offset += n;
    }
    const slice = buf.subarray(0, offset);
    if (isBinaryBuffer(slice)) {
      return { status: 'binary', sizeBytes: st.size };
    }
    try {
      const decoder = new TextDecoder('utf-8', { fatal: true });
      const text = decoder.decode(slice);
      return { status: 'text', sizeBytes: st.size, text };
    } catch {
      return { status: 'binary', sizeBytes: st.size };
    }
  } catch (err) {
    if (err && (err as NodeJS.ErrnoException).code === 'ELOOP') {
      return { status: 'symlink' };
    }
    return { status: 'missing' };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Safely reads a regular UTF-8 file from EITHER a materialized `data/` snapshot OR a CAS
 * `manifest.nul` + `_objects/<aa>/<sha256>` snapshot via `resolveSnapshotFile`.
 */
function safeReadSnapshotRegularTextFile(snapshotPath: string, normalizedRel: string): SafeReadResult {
  const resolved = resolveSnapshotFile(snapshotPath, normalizedRel);
  if (resolved.kind === 'symlink') return { status: 'symlink' };
  if (resolved.kind !== 'file') return { status: 'missing' };
  return safeReadVerifiedRegularFilePath(resolved.absPath, normalizedRel);
}

/**
 * Safely reads a regular UTF-8 file under `rootDir` without following ANY symlinks along
 * intermediate segments or at the leaf (`lstatSync` chain + `openSync(..., O_NOFOLLOW)`).
 */
function safeReadRegularTextFile(rootDir: string, relSegs: readonly string[]): SafeReadResult {
  let rootSt: fs.Stats;
  try {
    rootSt = fs.lstatSync(rootDir);
  } catch {
    return { status: 'missing' };
  }
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
    return { status: 'symlink' };
  }

  let cur = rootDir;
  for (let i = 0; i < relSegs.length - 1; i += 1) {
    cur = path.join(cur, relSegs[i]!);
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) return { status: 'symlink' };
      if (!st.isDirectory()) return { status: 'missing' };
    } catch {
      return { status: 'missing' };
    }
  }

  const leafPath = path.join(cur, relSegs[relSegs.length - 1]!);
  return safeReadVerifiedRegularFilePath(leafPath, relSegs.join('/'));
}

function isBinaryBuffer(buf: Buffer): boolean {
  if (buf.length === 0) return false;
  let controlCount = 0;
  const sampleLen = Math.min(buf.length, 8192);
  for (let i = 0; i < sampleLen; i += 1) {
    const byte = buf[i]!;
    if (byte === 0) return true;
    if (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d && byte !== 0x0c) {
      controlCount += 1;
    }
  }
  return controlCount / sampleLen > 0.1;
}

function splitLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

function cleanSnippet(line: string): string {
  const collapsed = line.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= MAX_SNIPPET_CHARS) return collapsed;
  return `${collapsed.slice(0, MAX_SNIPPET_CHARS - 1)}…`;
}

function computeLineDiff(
  oldLines: readonly string[],
  newLines: readonly string[],
): { added: number; removed: number; snippets: string[] } {
  // Trim common prefix and suffix first so LCS only runs on the changed core
  let start = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (start < minLen && oldLines[start] === newLines[start]) {
    start += 1;
  }
  let endOld = oldLines.length - 1;
  let endNew = newLines.length - 1;
  while (endOld >= start && endNew >= start && oldLines[endOld] === newLines[endNew]) {
    endOld -= 1;
    endNew -= 1;
  }

  const a = oldLines.slice(start, endOld + 1);
  const b = newLines.slice(start, endNew + 1);

  const removedLines: string[] = [];
  const addedLines: string[] = [];

  if (a.length * b.length <= MAX_LCS_CELLS) {
    const m = a.length;
    const n = b.length;
    const cols = n + 1;
    const dp = new Int32Array((m + 1) * cols);

    for (let i = m - 1; i >= 0; i -= 1) {
      const rowOffset = i * cols;
      const nextRowOffset = (i + 1) * cols;
      for (let j = n - 1; j >= 0; j -= 1) {
        if (a[i] === b[j]) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1]! + 1;
        } else {
          const down = dp[nextRowOffset + j]!;
          const right = dp[rowOffset + j + 1]!;
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (a[i] === b[j]) {
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + j + 1]!) {
        removedLines.push(a[i]!);
        i += 1;
      } else {
        addedLines.push(b[j]!);
        j += 1;
      }
    }
    while (i < m) {
      removedLines.push(a[i]!);
      i += 1;
    }
    while (j < n) {
      addedLines.push(b[j]!);
      j += 1;
    }
  } else {
    // Fallback for very large changed regions: multiset line diff
    const oldCounts = new Map<string, number>();
    for (const l of a) oldCounts.set(l, (oldCounts.get(l) ?? 0) + 1);
    for (const l of b) {
      const c = oldCounts.get(l) ?? 0;
      if (c > 0) {
        oldCounts.set(l, c - 1);
      } else {
        addedLines.push(l);
      }
    }
    const newCounts = new Map<string, number>();
    for (const l of b) newCounts.set(l, (newCounts.get(l) ?? 0) + 1);
    for (const l of a) {
      const c = newCounts.get(l) ?? 0;
      if (c > 0) {
        newCounts.set(l, c - 1);
      } else {
        removedLines.push(l);
      }
    }
  }

  const snippets: string[] = [];
  const nonEmptyAdded = addedLines.map(cleanSnippet).filter(Boolean);
  const nonEmptyRemoved = removedLines.map(cleanSnippet).filter(Boolean);

  // If a single line was replaced cleanly, show compact `old -> new` pair
  if (nonEmptyRemoved.length === 1 && nonEmptyAdded.length === 1) {
    snippets.push(`"${nonEmptyRemoved[0]}" → "${nonEmptyAdded[0]}"`);
  } else {
    for (const line of nonEmptyAdded.slice(0, 2)) {
      snippets.push(`+ ${line}`);
    }
    if (snippets.length < MAX_EXCERPT_SNIPPETS && nonEmptyRemoved.length > 0) {
      const remainingSlots = MAX_EXCERPT_SNIPPETS - snippets.length;
      for (const line of nonEmptyRemoved.slice(0, remainingSlots)) {
        snippets.push(`- ${line}`);
      }
    }
  }

  return {
    added: addedLines.length,
    removed: removedLines.length,
    snippets: snippets.slice(0, MAX_EXCERPT_SNIPPETS),
  };
}

function formatBinaryExcerpt(
  relPath: string,
  kind: 'added' | 'modified' | 'deleted',
  sizeBytes?: number,
): string {
  const extKind = classifyExtBinaryKind(relPath);
  const sizePart = typeof sizeBytes === 'number' ? `，${formatByteSize(sizeBytes)}` : '';
  if (extKind === 'office') {
    if (kind === 'added') return `新增文档${sizePart}`;
    if (kind === 'deleted') return `已删除文档${sizePart}`;
    return `文档已更新${sizePart}`;
  }
  if (extKind === 'image') {
    if (kind === 'added') return `新增图片${sizePart}`;
    if (kind === 'deleted') return `已删除图片${sizePart}`;
    return `图片已更新${sizePart}`;
  }
  if (kind === 'added') return `新增二进制文件${sizePart}`;
  if (kind === 'deleted') return `已删除二进制文件${sizePart}`;
  return `二进制文件已更新${sizePart}`;
}

function buildEntry(
  grant: SharedFolderGrant,
  snapshotPath: string,
  relPath: string,
  kind: 'added' | 'modified' | 'deleted',
): FolderHandoffFileEntry | null {
  const segs = normalizeRelPath(relPath);
  if (!segs) return null;
  const normalizedRel = segs.join('/');
  const guestPath = `${GUEST_SHARED_FILES_ROOT}/${grant.mountName}/${normalizedRel}`;

  // 1. Sensitive filename gate: NEVER open or read file bytes
  if (isSensitiveHandoffFilename(normalizedRel)) {
    return {
      relPath: normalizedRel,
      guestPath,
      kind,
      binary: false,
      redacted: true,
      excerpt: '（敏感文件，内容已脱敏）',
    };
  }

  // 2. Read target file(s) safely via non-symlink lstat chain + O_NOFOLLOW (CAS & materialized snapshot aware)
  const curRead =
    kind === 'deleted' ? { status: 'missing' as const } : safeReadRegularTextFile(grant.hostPath, segs);
  const snapRead =
    kind === 'added' ? { status: 'missing' as const } : safeReadSnapshotRegularTextFile(snapshotPath, normalizedRel);

  // Symlink guard: refuse to dereference symlinks
  if (curRead.status === 'symlink' || snapRead.status === 'symlink') {
    return {
      relPath: normalizedRel,
      guestPath,
      kind,
      binary: false,
      redacted: false,
      excerpt: '符号链接（已跳过读取目标内容）',
    };
  }

  // Binary / Office / media file handling
  if (curRead.status === 'binary' || snapRead.status === 'binary') {
    const sizeBytes =
      curRead.status === 'binary'
        ? curRead.sizeBytes
        : snapRead.status === 'binary'
          ? snapRead.sizeBytes
          : undefined;
    return {
      relPath: normalizedRel,
      guestPath,
      kind,
      binary: true,
      redacted: false,
      ...(sizeBytes !== undefined ? { sizeBytes } : {}),
      excerpt: formatBinaryExcerpt(normalizedRel, kind, sizeBytes),
    };
  }

  // Large text file (> 64 KiB): skip body excerpt cleanly
  if (curRead.status === 'too_large' || snapRead.status === 'too_large') {
    const sizeBytes =
      curRead.status === 'too_large'
        ? curRead.sizeBytes
        : snapRead.status === 'too_large'
          ? snapRead.sizeBytes
          : undefined;
    const sizeStr = sizeBytes !== undefined ? formatByteSize(sizeBytes) : '>64 KB';
    return {
      relPath: normalizedRel,
      guestPath,
      kind,
      binary: false,
      redacted: false,
      ...(sizeBytes !== undefined ? { sizeBytes } : {}),
      excerpt: `大文件（${sizeStr}，已跳过正文摘录）`,
    };
  }

  // UTF-8 text file <= 64 KiB: redact secrets FIRST, then compute line stats & compact excerpts
  if (kind === 'added' && curRead.status === 'text') {
    const { text, redacted } = redactInlineSecrets(curRead.text);
    const lines = splitLines(text);
    const snippets = lines.map(cleanSnippet).filter(Boolean).slice(0, 2);
    const excerpt = snippets.length > 0 ? snippets.map((s) => `+ ${s}`).join('；') : undefined;
    return {
      relPath: normalizedRel,
      guestPath,
      kind,
      binary: false,
      redacted,
      sizeBytes: curRead.sizeBytes,
      lineStats: { added: lines.length, removed: 0 },
      ...(excerpt ? { excerpt } : {}),
    };
  }

  if (kind === 'deleted' && snapRead.status === 'text') {
    const { text, redacted } = redactInlineSecrets(snapRead.text);
    const lines = splitLines(text);
    return {
      relPath: normalizedRel,
      guestPath,
      kind,
      binary: false,
      redacted,
      sizeBytes: snapRead.sizeBytes,
      lineStats: { added: 0, removed: lines.length },
      excerpt: `原文件 ${lines.length} 行已删除`,
    };
  }

  if (kind === 'modified' && curRead.status === 'text' && snapRead.status === 'text') {
    const oldClean = redactInlineSecrets(snapRead.text);
    const newClean = redactInlineSecrets(curRead.text);
    const redacted = oldClean.redacted || newClean.redacted;
    const diff = computeLineDiff(splitLines(oldClean.text), splitLines(newClean.text));
    const excerpt = diff.snippets.length > 0 ? diff.snippets.join('；') : undefined;
    return {
      relPath: normalizedRel,
      guestPath,
      kind,
      binary: false,
      redacted,
      sizeBytes: curRead.sizeBytes,
      lineStats: { added: diff.added, removed: diff.removed },
      ...(excerpt ? { excerpt } : {}),
    };
  }

  // Fallback if one side was missing/unreadable
  const fallbackSize =
    curRead.status === 'text'
      ? curRead.sizeBytes
      : snapRead.status === 'text'
        ? snapRead.sizeBytes
        : undefined;
  return {
    relPath: normalizedRel,
    guestPath,
    kind,
    binary: false,
    redacted: false,
    ...(fallbackSize !== undefined ? { sizeBytes: fallbackSize } : {}),
  };
}

function formatEntryLine(entry: FolderHandoffFileEntry, includeExcerpt: boolean): string {
  const verb = entry.kind === 'added' ? '新增' : entry.kind === 'modified' ? '修改' : '删除';
  if (entry.redacted && entry.excerpt === '（敏感文件，内容已脱敏）') {
    return `- [${verb}] ${entry.guestPath}（敏感文件，内容已脱敏）`;
  }

  const parts: string[] = [];
  if (entry.lineStats) {
    if (entry.kind === 'added') {
      parts.push(`+${entry.lineStats.added} 行`);
    } else if (entry.kind === 'deleted') {
      parts.push(`-${entry.lineStats.removed} 行`);
    } else {
      parts.push(`+${entry.lineStats.added}/-${entry.lineStats.removed} 行`);
    }
  }
  if (includeExcerpt && entry.excerpt) {
    parts.push(entry.excerpt);
  } else if (entry.binary && entry.excerpt) {
    parts.push(entry.excerpt);
  } else if (entry.sizeBytes !== undefined && !entry.lineStats) {
    parts.push(formatByteSize(entry.sizeBytes));
  }
  if (entry.redacted && entry.excerpt !== '（敏感文件，内容已脱敏）') {
    parts.push('已脱敏敏感词');
  }

  return parts.length > 0
    ? `- [${verb}] ${entry.guestPath}（${parts.join('；')}）`
    : `- [${verb}] ${entry.guestPath}`;
}

function formatPromptText(
  folders: FolderHandoffBrief['folders'],
  totalChangedCount: number,
): string {
  if (totalChangedCount === 0) {
    if (folders.length === 1) {
      return `[BatonPass 交接同步] 共享目录 ${folders[0]!.guestRoot} 相对最近快照暂无文件改动。`;
    }
    return '[BatonPass 交接同步] 当前受控共享目录相对最近快照暂无文件改动。';
  }

  const footer = '请基于上述最新版本继续执行任务，保留我的修改，不要覆写。';

  const renderWithLimit = (maxEntries: number, includeExcerpt: boolean): string => {
    const lines: string[] = [];
    const activeFolders = folders.filter((f) => f.entries.length > 0);
    const anySkippedGit = activeFolders.some((f) => f.skippedGit);
    const gitNote = anySkippedGit ? '，已跳过 .git' : '';

    if (activeFolders.length === 1) {
      const f = activeFolders[0]!;
      lines.push(
        `[BatonPass 交接同步] 我刚在宿主机更新了共享目录 ${f.guestRoot}（共 ${totalChangedCount} 处改动：新增 ${f.addedCount} / 修改 ${f.modifiedCount} / 删除 ${f.deletedCount}${gitNote}）：`,
      );
    } else {
      lines.push(
        `[BatonPass 交接同步] 我刚在宿主机更新了 ${activeFolders.length} 个共享目录（共 ${totalChangedCount} 处改动${gitNote}）：`,
      );
    }

    let shown = 0;
    for (const f of activeFolders) {
      if (shown >= maxEntries) break;
      if (activeFolders.length > 1) {
        lines.push(
          `目录 ${f.guestRoot}（+${f.addedCount}/~${f.modifiedCount}/-${f.deletedCount}）：`,
        );
      }
      for (const entry of f.entries) {
        if (shown >= maxEntries) break;
        lines.push(formatEntryLine(entry, includeExcerpt));
        shown += 1;
      }
    }

    const hiddenCount = totalChangedCount - shown;
    if (hiddenCount > 0) {
      lines.push(`…另有 ${hiddenCount} 项改动未展开，请以共享目录内最新文件为准。`);
    }
    lines.push(footer);
    return lines.join('\n');
  };

  let text = renderWithLimit(MAX_HANDOFF_DETAIL_ENTRIES, true);
  if (text.length <= MAX_HANDOFF_PROMPT_CHARS) return text;

  // Step 1: Drop inline excerpts if verbose diffs pushed us past 3000 chars
  text = renderWithLimit(MAX_HANDOFF_DETAIL_ENTRIES, false);
  if (text.length <= MAX_HANDOFF_PROMPT_CHARS) return text;

  // Step 2: Progressively reduce detail count while preserving header + overflow count + footer
  for (let limit = MAX_HANDOFF_DETAIL_ENTRIES - 1; limit >= 0; limit -= 1) {
    text = renderWithLimit(limit, false);
    if (text.length <= MAX_HANDOFF_PROMPT_CHARS) return text;
  }

  return `${text.slice(0, MAX_HANDOFF_PROMPT_CHARS - 1)}…`;
}

function buildFolderSection(input: FolderHandoffBuildInput): FolderHandoffBrief['folders'][number] {
  const guestRoot = `${GUEST_SHARED_FILES_ROOT}/${input.grant.mountName}`;
  const entries: FolderHandoffFileEntry[] = [];

  for (const rel of input.diff.modified) {
    const entry = buildEntry(input.grant, input.snapshotPath, rel, 'modified');
    if (entry) entries.push(entry);
  }
  for (const rel of input.diff.added) {
    const entry = buildEntry(input.grant, input.snapshotPath, rel, 'added');
    if (entry) entries.push(entry);
  }
  for (const rel of input.diff.deleted) {
    const entry = buildEntry(input.grant, input.snapshotPath, rel, 'deleted');
    if (entry) entries.push(entry);
  }

  return {
    grantId: input.grant.id,
    mountName: input.grant.mountName,
    guestRoot,
    addedCount: input.diff.added.length,
    modifiedCount: input.diff.modified.length,
    deletedCount: input.diff.deleted.length,
    skippedGit: input.diff.skippedGit,
    entries,
  };
}

/**
 * Generates a privacy-redacted, guest-path-mapped BatonPass handoff brief for a single shared folder.
 */
export function buildFolderHandoffBrief(input: FolderHandoffBuildInput): FolderHandoffBrief {
  return buildMultiFolderHandoffBrief([input]);
}

/**
 * Generates a unified, privacy-redacted BatonPass handoff brief across multiple shared folders.
 */
export function buildMultiFolderHandoffBrief(
  items: readonly FolderHandoffBuildInput[],
): FolderHandoffBrief {
  const folders = items.map(buildFolderSection);
  const totalChangedCount = folders.reduce((sum, f) => sum + f.entries.length, 0);
  const promptText = formatPromptText(folders, totalChangedCount);
  return {
    generatedAt: Date.now(),
    folders,
    totalChangedCount,
    promptText,
  };
}
