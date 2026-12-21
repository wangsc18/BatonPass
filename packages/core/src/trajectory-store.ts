/**
 * Unified Semantic Trajectory & Scrubber Timeline Store (Wave 4 — Directions 3 & 5).
 *
 * Security & privacy invariants (strictly enforced, fail-closed):
 * - Bounded ring buffers (`MAX_STEPS = 200`, `MAX_CHECKPOINTS = 16`, `MAX_PUBLIC_RECENT_STEPS = 24`,
 *   `MAX_DEMONSTRATION_STEPS = 24`, `MAX_THUMBNAIL_BASE64_CHARS = 98_304`).
 * - NEVER stores typed plaintext characters, keycodes, raw AX values, or host paths (`hostPath`).
 * - Privacy-redacted steps (password fields / `AXSecureTextField` / sensitive apps) strictly force
 *   `charCount = 0` (zero password-length side-channel) and strip `windowTitle`, `targetLabel`,
 *   `hotkey`, `commandPreview`, and checkpoint `thumbnailBase64`.
 * - Pure `formatTrajectoryJsonl` re-sanitizes every record before output so exported JSONL and
 *   MCP read-only summaries NEVER leak `hostPath`, Bearer tokens, API keys, or private keys.
 */

import crypto from 'node:crypto';
import type {
  AgentSessionIdentity,
  VmCheckpointFolderSnapshotRef,
  VmRecordedStep,
  VmRewindDirective,
  VmTimelineCheckpoint,
  VmTimelineCheckpointTrigger,
  VmTimelineSummary,
  VmTrajectoryRecordingStatus,
  VmTrajectorySource,
  VmTrajectoryStepKind,
} from '@batonpass/protocol';

export const MAX_STEPS = 200;
export const MAX_TRAJECTORY_STEPS = MAX_STEPS;
export const MAX_CHECKPOINTS = 16;
export const MAX_TRAJECTORY_CHECKPOINTS = MAX_CHECKPOINTS;
export const MAX_PUBLIC_RECENT_STEPS = 24;
export const MAX_DEMONSTRATION_STEPS = 24;
export const MAX_THUMBNAIL_BASE64_CHARS = 98_304;
export const DEFAULT_AGENT_ATTRIBUTION_WINDOW_MS = 400;
export const DEFAULT_AGENT_POINT_TOLERANCE_PT = 28;

const VALID_SOURCES = new Set<VmTrajectorySource>(['human', 'agent', 'external_cua', 'system']);

const VALID_STEP_KINDS = new Set<VmTrajectoryStepKind>([
  'click',
  'double_click',
  'right_click',
  'drag',
  'scroll',
  'type_summary',
  'hotkey',
  'app_switch',
  'open_app',
  'exec',
  'file_change',
  'checkpoint',
  'rewind',
]);

const VALID_CHECKPOINT_TRIGGERS = new Set<VmTimelineCheckpointTrigger>([
  'baseline',
  'handoff',
  'file_change',
  'agent_milestone',
  'manual',
  'pre_rewind',
]);

const SENSITIVE_APP_PATTERNS: readonly RegExp[] = [
  /keychain\s*access/i,
  /钥匙串访问/,
  /\b1password\b/i,
  /\bbitwarden\b/i,
  /\bkeepass/i,
  /\blastpass\b/i,
  /\bdashlane\b/i,
  /\benpass\b/i,
  /^passwords$/i,
  /^密码$/,
  /com\.apple\.passwords/i,
  /com\.apple\.keychainaccess/i,
  /com\.agilebits\.onepassword/i,
];

const SENSITIVE_FIELD_PATTERNS: readonly RegExp[] = [
  /\bpass(?:word|wd|code|phrase)\b/i,
  /\bsecret\b/i,
  /\bapi[\s_-]?key\b/i,
  /\baccess[\s_-]?token\b/i,
  /\bprivate[\s_-]?key\b/i,
  /\bkeychain\b/i,
  /\botp\b/i,
  /\bcvv\b/i,
  /\bverification[\s_-]?code\b/i,
  /密码|口令|私钥|密钥|验证码|支付密码|安全码/,
];

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Strips NUL/control characters, host home paths (`/Users/...`, `/home/...`, `C:\Users\...`),
 * and common secret/token formats (Bearer, sk-*, ghp_*, JWT, private keys, password=...).
 */
export function sanitizeTrajectoryText(raw: unknown, maxLen = 200): string {
  if (typeof raw !== 'string') return '';
  let text = raw
    .replace(/\0/g, '')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';

  // 1. Strip PEM private keys completely
  text = text.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*/gi, '[REDACTED_PRIVATE_KEY]');

  // 2. Strip host/user home & temp paths (NEVER leak host username or local filesystem layout)
  text = text
    .replace(/(?:\/System\/Volumes\/Data)?\/Users\/[^\s"'`,;)}\]]+/g, '[path-redacted]')
    .replace(/\/private\/var\/folders\/[^\s"'`,;)}\]]+/g, '[path-redacted]')
    .replace(/\/home\/[^\s"'`,;)}\]]+/g, '[path-redacted]')
    .replace(/[A-Za-z]:\\Users\\[^\s"'`,;)}\]]+/g, '[path-redacted]');

  // 3. Redact Authorization / Bearer / well-known API token prefixes & JWTs
  text = text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, 'Bearer [REDACTED]')
    .replace(/\bBasic\s+[A-Za-z0-9+/=]{8,}/gi, 'Basic [REDACTED]')
    .replace(/\bAuthorization\s*:\s*[^\s,;]+(?:\s+[^\s,;]+)?/gi, 'Authorization: [REDACTED]')
    .replace(
      /\b(?:sk-proj-[A-Za-z0-9_-]{8,}|sk-ant-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{12,}|gho_[A-Za-z0-9]{12,}|ghu_[A-Za-z0-9]{12,}|ghs_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16}|glpat-[A-Za-z0-9_-]{12,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g,
      '[REDACTED]',
    )
    .replace(
      /\b(password|passwd|passcode|passphrase|secret|api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|private[_-]?key|token)\s*([=:])\s*(?:"[^"]*"|'[^']*'|[^\s,;&|]+)/gi,
      '$1$2[REDACTED]',
    );

  text = text.replace(/\s+/g, ' ').trim();
  const limit = Math.max(1, maxLen);
  if (text.length > limit) {
    return `${text.slice(0, Math.max(1, limit - 1)).trimEnd()}…`;
  }
  return text;
}

export function sanitizeThumbnailBase64(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  let cleaned = raw.trim();
  if (!cleaned) return undefined;
  if (cleaned.startsWith('data:image/')) {
    const commaIdx = cleaned.indexOf(',');
    if (commaIdx === -1) return undefined;
    cleaned = cleaned.slice(commaIdx + 1).trim();
  }
  cleaned = cleaned.replace(/\s+/g, '');
  if (!cleaned || cleaned.length > MAX_THUMBNAIL_BASE64_CHARS) {
    return undefined;
  }
  if (!BASE64_RE.test(cleaned)) {
    return undefined;
  }
  return cleaned;
}

/**
 * Sanitizes an optional `AgentSessionIdentity` (`agentId`, `harness`, optional `model`, `label`),
 * stripping NUL/control characters, host paths, and secrets while enforcing bounded field lengths.
 */
export function sanitizeAgentSessionIdentity(raw: unknown): AgentSessionIdentity | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const agentId = sanitizeTrajectoryText(rec.agentId, 80);
  const harness = sanitizeTrajectoryText(rec.harness, 60);
  if (!agentId || !harness) return undefined;
  const model = sanitizeTrajectoryText(rec.model, 80) || undefined;
  const label = sanitizeTrajectoryText(rec.label, 80) || undefined;
  return {
    agentId,
    harness,
    ...(model ? { model } : {}),
    ...(label ? { label } : {}),
  };
}

function sanitizePoint(raw: unknown): { x: number; y: number } | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const rec = raw as Record<string, unknown>;
  const x = typeof rec.x === 'number' && Number.isFinite(rec.x) ? Math.round(rec.x) : null;
  const y = typeof rec.y === 'number' && Number.isFinite(rec.y) ? Math.round(rec.y) : null;
  if (x === null || y === null) return undefined;
  if (Math.abs(x) > 32_768 || Math.abs(y) > 32_768) return undefined;
  return { x, y };
}

function isSensitiveAppName(name: string | null | undefined, bundleId?: string | null): boolean {
  for (const candidate of [name, bundleId]) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;
    const trimmed = candidate.trim();
    if (SENSITIVE_APP_PATTERNS.some((re) => re.test(trimmed))) {
      return true;
    }
  }
  return false;
}

function isSensitiveFieldText(role?: string, label?: string, windowTitle?: string | null): boolean {
  if (role === 'AXSecureTextField') return true;
  for (const candidate of [label, windowTitle]) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;
    if (SENSITIVE_FIELD_PATTERNS.some((re) => re.test(candidate))) {
      return true;
    }
  }
  return false;
}

function defaultStepSummary(
  kind: VmTrajectoryStepKind,
  opts: {
    appName?: string | null;
    targetLabel?: string;
    targetRole?: string;
    point?: { x: number; y: number };
    toPoint?: { x: number; y: number };
    hotkey?: string;
    charCount?: number;
    commandPreview?: string;
  },
): string {
  const appPrefix = opts.appName ? `[${opts.appName}] ` : '';
  const targetDesc = opts.targetLabel
    ? `「${opts.targetLabel}」`
    : opts.targetRole
      ? opts.targetRole
      : opts.point
        ? `(${opts.point.x}, ${opts.point.y})`
        : '';

  switch (kind) {
    case 'click':
      return `${appPrefix}点击 ${targetDesc || '界面'}`.trim();
    case 'double_click':
      return `${appPrefix}双击 ${targetDesc || '界面'}`.trim();
    case 'right_click':
      return `${appPrefix}右键 ${targetDesc || '界面'}`.trim();
    case 'drag':
      return opts.point && opts.toPoint
        ? `${appPrefix}拖拽 (${opts.point.x},${opts.point.y}) → (${opts.toPoint.x},${opts.toPoint.y})`
        : `${appPrefix}拖拽操作`;
    case 'scroll':
      return `${appPrefix}滚动 ${targetDesc || '视口'}`.trim();
    case 'type_summary':
      return `${appPrefix}输入 ${opts.charCount ?? 0} 个字符`;
    case 'hotkey':
      return `${appPrefix}快捷键 ${opts.hotkey ?? ''}`.trim();
    case 'app_switch':
      return opts.appName ? `切换应用 → ${opts.appName}` : '切换应用';
    case 'open_app':
      return opts.appName ? `打开应用 ${opts.appName}` : '打开应用';
    case 'exec':
      return opts.commandPreview ? `执行命令：${opts.commandPreview}` : '执行终端命令';
    case 'file_change':
      return `${appPrefix}共享目录文件变更`;
    case 'checkpoint':
      return '记录时间轴检查点';
    case 'rewind':
      return '倒带至历史检查点';
  }
}

export interface RecordStepInput {
  id?: string;
  timestamp?: number;
  source: VmTrajectorySource;
  kind: VmTrajectoryStepKind;
  appName?: string | null;
  bundleId?: string | null;
  windowTitle?: string | null;
  targetRole?: string;
  targetLabel?: string;
  point?: { x: number; y: number };
  toPoint?: { x: number; y: number };
  hotkey?: string;
  charCount?: number;
  commandPreview?: string;
  summary?: string;
  privacyRedacted?: boolean;
  agent?: AgentSessionIdentity;
}

export interface RawGuestTrajectoryEvent {
  timestamp?: number;
  kind?: string;
  appName?: string | null;
  bundleId?: string | null;
  windowTitle?: string | null;
  targetRole?: string;
  targetLabel?: string;
  point?: { x: number; y: number };
  toPoint?: { x: number; y: number };
  hotkey?: string;
  charCount?: number;
  summary?: string;
  privacyRedacted?: boolean;
  agent?: AgentSessionIdentity;
  [extra: string]: unknown;
}

export interface RecentAgentActionWindowEntry {
  kind: VmTrajectoryStepKind | 'type' | 'move' | 'wait' | string;
  timestamp: number;
  point?: { x: number; y: number };
  toPoint?: { x: number; y: number };
  hotkey?: string;
  appName?: string;
}

export interface GuestEventAttributionContext {
  floorState: string;
  /** True when draining guest events at the end of a human takeover (`completeHumanHandoff`). */
  handoffDrain?: boolean;
  /** Optional takeover start timestamp for handoff filtering. */
  takeoverStartedAt?: number;
  /** Recent BatonPass-dispatched `vm.act` actions used to deduplicate OS echoes. */
  recentAgentActions?: readonly RecentAgentActionWindowEntry[];
  /** Time window in ms around `recentAgentActions` (default `400`). */
  matchWindowMs?: number;
  /** Max coordinate distance in points for click/drag/scroll attribution (default `28`). */
  maxPointDistancePt?: number;
  /** Allow ingestion even when passive recording is toggled off (e.g. explicit handoff drain). */
  force?: boolean;
}

export type GuestEventAttributionResult = 'human' | 'external_cua' | 'dedup_agent';

export interface RecordCheckpointInput {
  checkpointId?: string;
  timestamp?: number;
  label: string;
  trigger: VmTimelineCheckpointTrigger;
  stepId?: string;
  sharedFolderSnapshots?: readonly Partial<VmCheckpointFolderSnapshotRef>[];
  changedFileCount?: number;
  thumbnailBase64?: string;
  privacyRedacted?: boolean;
  /** When true, also records a `'checkpoint'` system step and links its `stepId`. Default `false`. */
  recordAsStep?: boolean;
}

export interface SetPendingRewindInput {
  rewindId?: string;
  targetCheckpointId: string;
  targetSeq: number;
  targetLabel: string;
  restoredMountNames?: readonly string[];
  instruction?: string;
  workspaceRevision?: number;
  createdAt?: number;
}

export interface TrajectoryStoreOptions {
  maxSteps?: number;
  maxCheckpoints?: number;
  /** Passive trajectory recording opt-in flag (P0-5: defaults to `false`). */
  recordingEnabled?: boolean;
  /** Optional explicit initial recording status (defaults to `'on'` if `recordingEnabled: true`, else `'off'`). */
  recordingStatus?: VmTrajectoryRecordingStatus;
  /** Initial workspace revision counter (defaults to `0`). */
  initialWorkspaceRevision?: number;
  /** Initial persistent recovery-required lock state (defaults to `false`). */
  recoveryRequired?: boolean;
}

export function sanitizeFolderSnapshotRef(
  raw: Partial<VmCheckpointFolderSnapshotRef> | null | undefined,
): VmCheckpointFolderSnapshotRef | null {
  if (!raw || typeof raw !== 'object') return null;
  const grantId = sanitizeTrajectoryText(raw.grantId, 96);
  const mountName = sanitizeTrajectoryText(raw.mountName, 128);
  const snapshotId = sanitizeTrajectoryText(raw.snapshotId, 128);
  if (!grantId || !mountName || !snapshotId) return null;

  const rawGuestPath = typeof raw.guestPath === 'string' ? raw.guestPath.replace(/\0/g, '').trim() : '';
  // Strictly allow only guest mount paths (NEVER leak host /Users/... paths)
  const guestPath =
    rawGuestPath &&
    rawGuestPath.startsWith('/') &&
    !/(?:\/System\/Volumes\/Data)?\/Users\//i.test(rawGuestPath) &&
    !/\/home\//i.test(rawGuestPath)
      ? rawGuestPath.slice(0, 512)
      : `/Volumes/My Shared Files/${mountName}`;

  const fileCount =
    typeof raw.fileCount === 'number' && Number.isFinite(raw.fileCount) && raw.fileCount >= 0
      ? Math.min(1_000_000, Math.floor(raw.fileCount))
      : 0;
  const method: 'apfs_clonefile' | 'copy_fallback' =
    raw.method === 'apfs_clonefile' ? 'apfs_clonefile' : 'copy_fallback';

  return {
    grantId,
    mountName,
    guestPath,
    snapshotId,
    fileCount,
    method,
  };
}

/**
 * Produces an explicitly allowlisted, sanitized `VmRecordedStep` with zero unknown/plaintext fields.
 */
export function sanitizeRecordedStep(
  raw: RecordStepInput,
  seq: number,
  fallbackId?: string,
): VmRecordedStep {
  const source: VmTrajectorySource = VALID_SOURCES.has(raw.source) ? raw.source : 'system';
  const kind: VmTrajectoryStepKind = VALID_STEP_KINDS.has(raw.kind) ? raw.kind : 'click';
  const timestamp =
    typeof raw.timestamp === 'number' && Number.isFinite(raw.timestamp) && raw.timestamp > 0
      ? Math.floor(raw.timestamp)
      : Date.now();
  const id =
    typeof raw.id === 'string' && raw.id.trim().length > 0 && !raw.id.includes('\0')
      ? raw.id.trim().slice(0, 96)
      : (fallbackId ?? `step_${seq}_${crypto.randomBytes(3).toString('hex')}`);

  const safeAppName =
    raw.appName === null
      ? null
      : typeof raw.appName === 'string' && raw.appName.trim()
        ? sanitizeTrajectoryText(raw.appName, 80)
        : undefined;
  const safeTargetRole =
    typeof raw.targetRole === 'string' && raw.targetRole.trim()
      ? sanitizeTrajectoryText(raw.targetRole, 48)
      : undefined;

  const redacted =
    raw.privacyRedacted === true ||
    isSensitiveAppName(raw.appName, raw.bundleId) ||
    isSensitiveFieldText(raw.targetRole, raw.targetLabel, raw.windowTitle);

  const safePoint = sanitizePoint(raw.point);
  const safeToPoint = sanitizePoint(raw.toPoint);
  const safeAgent = sanitizeAgentSessionIdentity(raw.agent);

  if (redacted) {
    // Ironclad privacy redaction: ZERO password length side-channel (charCount=0),
    // ZERO hotkey, ZERO windowTitle, ZERO targetLabel, ZERO commandPreview.
    const step: VmRecordedStep = {
      id,
      seq,
      timestamp,
      source,
      kind,
      ...(safeAppName !== undefined ? { appName: safeAppName } : {}),
      ...(safeTargetRole ? { targetRole: safeTargetRole } : {}),
      ...(kind === 'type_summary' ? { charCount: 0 } : {}),
      summary: kind === 'type_summary' ? '隐私输入已致盲' : '隐私操作已致盲',
      privacyRedacted: true,
      ...(safeAgent ? { agent: safeAgent } : {}),
    };
    return step;
  }

  const safeWindowTitle =
    raw.windowTitle === null
      ? null
      : typeof raw.windowTitle === 'string' && raw.windowTitle.trim()
        ? sanitizeTrajectoryText(raw.windowTitle, 120)
        : undefined;
  const safeTargetLabel =
    typeof raw.targetLabel === 'string' && raw.targetLabel.trim()
      ? sanitizeTrajectoryText(raw.targetLabel, 100)
      : undefined;
  const safeHotkey =
    kind === 'hotkey' && typeof raw.hotkey === 'string' && raw.hotkey.trim()
      ? sanitizeTrajectoryText(raw.hotkey, 48)
      : undefined;
  const safeCharCount =
    kind === 'type_summary'
      ? typeof raw.charCount === 'number' && Number.isFinite(raw.charCount) && raw.charCount >= 0
        ? Math.min(100_000, Math.floor(raw.charCount))
        : 0
      : undefined;
  const safeCommandPreview =
    kind === 'exec' && typeof raw.commandPreview === 'string' && raw.commandPreview.trim()
      ? sanitizeTrajectoryText(raw.commandPreview, 140)
      : undefined;

  const providedSummary =
    typeof raw.summary === 'string' && raw.summary.trim()
      ? sanitizeTrajectoryText(raw.summary, 200)
      : '';
  const summary =
    kind === 'type_summary'
      ? providedSummary && !/password|passwd|secret|token/i.test(providedSummary)
        ? providedSummary
        : defaultStepSummary('type_summary', { appName: safeAppName, charCount: safeCharCount })
      : providedSummary ||
        defaultStepSummary(kind, {
          appName: safeAppName,
          targetLabel: safeTargetLabel,
          targetRole: safeTargetRole,
          point: safePoint,
          toPoint: safeToPoint,
          hotkey: safeHotkey,
          charCount: safeCharCount,
          commandPreview: safeCommandPreview,
        });

  return {
    id,
    seq,
    timestamp,
    source,
    kind,
    ...(safeAppName !== undefined ? { appName: safeAppName } : {}),
    ...(safeWindowTitle !== undefined ? { windowTitle: safeWindowTitle } : {}),
    ...(safeTargetRole ? { targetRole: safeTargetRole } : {}),
    ...(safeTargetLabel ? { targetLabel: safeTargetLabel } : {}),
    ...(safePoint ? { point: safePoint } : {}),
    ...(safeToPoint ? { toPoint: safeToPoint } : {}),
    ...(safeHotkey ? { hotkey: safeHotkey } : {}),
    ...(safeCharCount !== undefined ? { charCount: safeCharCount } : {}),
    ...(safeCommandPreview ? { commandPreview: safeCommandPreview } : {}),
    summary,
    ...(safeAgent ? { agent: safeAgent } : {}),
  };
}

function pointDistance(
  a: { x: number; y: number } | undefined,
  b: { x: number; y: number } | undefined,
): number | null {
  if (!a || !b) return null;
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function normalizeHotkeyForMatch(hotkey: string | undefined): string {
  if (!hotkey) return '';
  return hotkey
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/cmd/g, 'command')
    .replace(/ctrl/g, 'control')
    .replace(/opt|alt/g, 'option')
    .split('+')
    .sort()
    .join('+');
}

function matchesRecentAgentAction(
  ev: RawGuestTrajectoryEvent,
  action: RecentAgentActionWindowEntry,
  baseWindowMs: number,
  maxPointDistancePt: number,
): boolean {
  const evTs =
    typeof ev.timestamp === 'number' && Number.isFinite(ev.timestamp) ? ev.timestamp : Date.now();
  const evKind = typeof ev.kind === 'string' ? ev.kind : '';
  const actKind = action.kind;

  // Typing aggregation (700ms idle flush) & app launches need slightly wider attribution windows
  const effectiveWindowMs =
    evKind === 'type_summary'
      ? Math.max(baseWindowMs, 1_200)
      : evKind === 'app_switch' || evKind === 'open_app'
        ? Math.max(baseWindowMs, 1_500)
        : baseWindowMs;

  if (Math.abs(evTs - action.timestamp) > effectiveWindowMs) {
    return false;
  }

  const evPoint = sanitizePoint(ev.point);
  const evToPoint = sanitizePoint(ev.toPoint);

  if (
    (evKind === 'click' || evKind === 'right_click') &&
    (actKind === 'click' || actKind === 'right_click')
  ) {
    const dist = pointDistance(evPoint, action.point);
    return dist === null || dist <= maxPointDistancePt;
  }

  if (evKind === 'double_click' && (actKind === 'double_click' || actKind === 'click')) {
    const dist = pointDistance(evPoint, action.point);
    return dist === null || dist <= maxPointDistancePt;
  }

  if (evKind === 'drag' && actKind === 'drag') {
    const startDist = pointDistance(evPoint, action.point);
    const endDist = pointDistance(evToPoint, action.toPoint);
    return (
      (startDist === null || startDist <= maxPointDistancePt) &&
      (endDist === null || endDist <= maxPointDistancePt)
    );
  }

  if (evKind === 'scroll' && actKind === 'scroll') {
    const dist = pointDistance(evPoint, action.point);
    return dist === null || dist <= Math.max(maxPointDistancePt, 64);
  }

  if (evKind === 'type_summary' && (actKind === 'type' || actKind === 'type_summary')) {
    return true;
  }

  if (evKind === 'hotkey' && actKind === 'hotkey') {
    const a = normalizeHotkeyForMatch(typeof ev.hotkey === 'string' ? ev.hotkey : undefined);
    const b = normalizeHotkeyForMatch(action.hotkey);
    if (a && b) return a === b;
    return true;
  }

  if (
    (evKind === 'app_switch' || evKind === 'open_app') &&
    (actKind === 'open_app' || actKind === 'app_switch')
  ) {
    const evApp = typeof ev.appName === 'string' ? ev.appName.trim().toLowerCase() : '';
    const actApp = typeof action.appName === 'string' ? action.appName.trim().toLowerCase() : '';
    if (evApp && actApp) return evApp === actApp || evApp.includes(actApp) || actApp.includes(evApp);
    return true;
  }

  return false;
}

/**
 * Classifies a raw Guest CGEventTap trajectory event:
 * - `'human'`: captured during `Human`/`TakingOver` floor state or handoff drain.
 * - `'dedup_agent'`: OS echo of a recent BatonPass `vm.act` action (do not duplicate).
 * - `'external_cua'`: autonomous black-box CUA operating inside the Guest VM during `Agent` control.
 */
export function classifyGuestEventSource(
  ev: RawGuestTrajectoryEvent,
  ctx: GuestEventAttributionContext,
): GuestEventAttributionResult {
  if (ctx.handoffDrain || ctx.floorState === 'Human' || ctx.floorState === 'TakingOver') {
    return 'human';
  }

  const windowMs =
    typeof ctx.matchWindowMs === 'number' && ctx.matchWindowMs > 0
      ? ctx.matchWindowMs
      : DEFAULT_AGENT_ATTRIBUTION_WINDOW_MS;
  const maxDist =
    typeof ctx.maxPointDistancePt === 'number' && ctx.maxPointDistancePt > 0
      ? ctx.maxPointDistancePt
      : DEFAULT_AGENT_POINT_TOLERANCE_PT;

  const recent = ctx.recentAgentActions ?? [];
  for (const act of recent) {
    if (matchesRecentAgentAction(ev, act, windowMs, maxDist)) {
      return 'dedup_agent';
    }
  }

  return 'external_cua';
}

function cloneStep(step: VmRecordedStep): VmRecordedStep {
  return {
    ...step,
    ...(step.point ? { point: { ...step.point } } : {}),
    ...(step.toPoint ? { toPoint: { ...step.toPoint } } : {}),
    ...(step.agent ? { agent: { ...step.agent } } : {}),
  };
}

function cloneCheckpoint(
  cp: VmTimelineCheckpoint,
  includeThumbnail: boolean,
): VmTimelineCheckpoint {
  const out: VmTimelineCheckpoint = {
    checkpointId: cp.checkpointId,
    seq: cp.seq,
    timestamp: cp.timestamp,
    label: cp.label,
    trigger: cp.trigger,
    ...(cp.stepId ? { stepId: cp.stepId } : {}),
    sharedFolderSnapshots: cp.sharedFolderSnapshots.map((s) => ({ ...s })),
    changedFileCount: cp.changedFileCount,
    ...(cp.privacyRedacted ? { privacyRedacted: true } : {}),
  };
  if (includeThumbnail && !cp.privacyRedacted && cp.thumbnailBase64) {
    out.thumbnailBase64 = cp.thumbnailBase64;
  }
  return out;
}

function cloneRewindDirective(dir: VmRewindDirective): VmRewindDirective {
  return {
    ...dir,
    restoredMountNames: [...dir.restoredMountNames],
  };
}

/**
 * Pure JSONL serializer for trajectory export (0 hostPath, 0 secrets, 0 password lengths).
 * Omits `thumbnailBase64` by default to keep exported traces compact and scannable.
 */
export function formatTrajectoryJsonl(
  steps: readonly VmRecordedStep[],
  checkpoints: readonly VmTimelineCheckpoint[] = [],
  opts?: { includeThumbnails?: boolean },
): string {
  const includeThumbnails = opts?.includeThumbnails === true;
  type LineRecord = {
    sortTs: number;
    sortSeq: number;
    sortOrder: number;
    payload: Record<string, unknown>;
  };

  const rows: LineRecord[] = [];
  for (const rawStep of steps) {
    const clean = sanitizeRecordedStep(rawStep, rawStep.seq, rawStep.id);
    rows.push({
      sortTs: clean.timestamp,
      sortSeq: clean.seq,
      sortOrder: 0,
      payload: {
        recordType: 'step',
        ...clean,
      },
    });
  }

  for (const rawCp of checkpoints) {
    const safeSnaps: VmCheckpointFolderSnapshotRef[] = [];
    for (const s of rawCp.sharedFolderSnapshots ?? []) {
      const cleanSnap = sanitizeFolderSnapshotRef(s);
      if (cleanSnap) safeSnaps.push(cleanSnap);
    }
    const cleanThumb =
      includeThumbnails && !rawCp.privacyRedacted
        ? sanitizeThumbnailBase64(rawCp.thumbnailBase64)
        : undefined;
    const cleanLabel = sanitizeTrajectoryText(rawCp.label, 120) || '检查点';
    const trigger: VmTimelineCheckpointTrigger = VALID_CHECKPOINT_TRIGGERS.has(rawCp.trigger)
      ? rawCp.trigger
      : 'manual';
    const cpPayload: Record<string, unknown> = {
      recordType: 'checkpoint',
      checkpointId: sanitizeTrajectoryText(rawCp.checkpointId, 96),
      seq: rawCp.seq,
      timestamp: rawCp.timestamp,
      label: cleanLabel,
      trigger,
      ...(rawCp.stepId ? { stepId: sanitizeTrajectoryText(rawCp.stepId, 96) } : {}),
      sharedFolderSnapshots: safeSnaps,
      changedFileCount:
        typeof rawCp.changedFileCount === 'number' && Number.isFinite(rawCp.changedFileCount)
          ? Math.max(0, Math.floor(rawCp.changedFileCount))
          : 0,
      ...(rawCp.privacyRedacted ? { privacyRedacted: true } : {}),
      ...(cleanThumb ? { thumbnailBase64: cleanThumb } : {}),
    };
    rows.push({
      sortTs: rawCp.timestamp,
      sortSeq: rawCp.seq,
      sortOrder: 1,
      payload: cpPayload,
    });
  }

  rows.sort((a, b) => a.sortTs - b.sortTs || a.sortSeq - b.sortSeq || a.sortOrder - b.sortOrder);
  if (rows.length === 0) return '';
  return `${rows.map((r) => JSON.stringify(r.payload)).join('\n')}\n`;
}

/**
 * Bounded in-memory ring-buffer store for unified semantic VM trajectories,
 * APFS-backed timeline checkpoints, and synchronized memory rewind directives.
 */
export class TrajectoryStore {
  private readonly maxSteps: number;
  private readonly maxCheckpoints: number;
  private recordingEnabled: boolean;
  private recordingStatus: VmTrajectoryRecordingStatus;
  private workspaceRevision: number;
  private recoveryRequired: boolean;
  private nextSeq = 1;
  private totalStepsRecorded = 0;
  private steps: VmRecordedStep[] = [];
  private checkpoints: VmTimelineCheckpoint[] = [];
  private lastRewind: VmRewindDirective | null = null;

  constructor(opts: TrajectoryStoreOptions = {}) {
    this.maxSteps = Math.max(1, Math.min(1_000, Math.floor(opts.maxSteps ?? MAX_STEPS)));
    this.maxCheckpoints = Math.max(
      1,
      Math.min(64, Math.floor(opts.maxCheckpoints ?? MAX_CHECKPOINTS)),
    );
    // P0-5: passive recording defaults to OFF (strictly opt-in).
    this.recordingEnabled = opts.recordingEnabled === true;
    this.recordingStatus =
      opts.recordingStatus ?? (this.recordingEnabled ? 'on' : 'off');
    if (this.recordingStatus !== 'on') {
      this.recordingEnabled = false;
    }
    this.workspaceRevision =
      typeof opts.initialWorkspaceRevision === 'number' &&
      Number.isFinite(opts.initialWorkspaceRevision) &&
      opts.initialWorkspaceRevision >= 0
        ? Math.floor(opts.initialWorkspaceRevision)
        : 0;
    this.recoveryRequired = opts.recoveryRequired === true;
  }

  isRecordingEnabled(): boolean {
    return this.recordingEnabled;
  }

  setRecordingEnabled(enabled: boolean): boolean {
    this.recordingEnabled = Boolean(enabled);
    this.recordingStatus = this.recordingEnabled ? 'on' : 'off';
    return this.recordingEnabled;
  }

  getRecordingStatus(): VmTrajectoryRecordingStatus {
    return this.recordingStatus;
  }

  setRecordingStatus(status: VmTrajectoryRecordingStatus): VmTrajectoryRecordingStatus {
    this.recordingStatus = status;
    // Only `'on'` permits passive host ingestion; `'off' | 'pending_stop' | 'unknown'` stop ingestion immediately.
    this.recordingEnabled = status === 'on';
    return this.recordingStatus;
  }

  getWorkspaceRevision(): number {
    return this.workspaceRevision;
  }

  bumpWorkspaceRevision(): number {
    this.workspaceRevision += 1;
    return this.workspaceRevision;
  }

  setWorkspaceRevision(revision: number): number {
    if (typeof revision === 'number' && Number.isFinite(revision) && revision >= 0) {
      this.workspaceRevision = Math.max(this.workspaceRevision, Math.floor(revision));
    }
    return this.workspaceRevision;
  }

  isRecoveryRequired(): boolean {
    return this.recoveryRequired;
  }

  setRecoveryRequired(required: boolean): boolean {
    this.recoveryRequired = Boolean(required);
    return this.recoveryRequired;
  }

  getCurrentSeq(): number {
    return this.nextSeq - 1;
  }

  getTotalSteps(): number {
    return this.totalStepsRecorded;
  }

  recordStep(input: RecordStepInput): VmRecordedStep {
    const seq = this.nextSeq++;
    this.totalStepsRecorded += 1;
    const step = sanitizeRecordedStep(input, seq);
    this.steps.push(step);
    if (this.steps.length > this.maxSteps) {
      this.steps.splice(0, this.steps.length - this.maxSteps);
    }
    return cloneStep(step);
  }

  /**
   * Classifies, deduplicates, sanitizes, and records a batch of raw Guest `CGEventTap` events.
   */
  recordGuestEvents(
    rawEvents: readonly RawGuestTrajectoryEvent[],
    ctx: GuestEventAttributionContext,
  ): VmRecordedStep[] {
    if (!Array.isArray(rawEvents) || rawEvents.length === 0) return [];
    if (!this.recordingEnabled && !ctx.force) return [];

    const recorded: VmRecordedStep[] = [];
    for (const ev of rawEvents) {
      if (!ev || typeof ev !== 'object') continue;
      if (
        ctx.handoffDrain &&
        typeof ctx.takeoverStartedAt === 'number' &&
        typeof ev.timestamp === 'number' &&
        ev.timestamp < ctx.takeoverStartedAt - 1_000
      ) {
        continue;
      }

      const source = classifyGuestEventSource(ev, ctx);
      if (source === 'dedup_agent') continue;

      const rawKind = typeof ev.kind === 'string' ? ev.kind : 'click';
      const kind: VmTrajectoryStepKind = VALID_STEP_KINDS.has(rawKind as VmTrajectoryStepKind)
        ? (rawKind as VmTrajectoryStepKind)
        : 'click';

      const step = this.recordStep({
        timestamp: typeof ev.timestamp === 'number' ? ev.timestamp : undefined,
        source,
        kind,
        appName:
          ev.appName === null || typeof ev.appName === 'string' ? ev.appName : undefined,
        bundleId:
          ev.bundleId === null || typeof ev.bundleId === 'string' ? ev.bundleId : undefined,
        windowTitle:
          ev.windowTitle === null || typeof ev.windowTitle === 'string'
            ? ev.windowTitle
            : undefined,
        targetRole: typeof ev.targetRole === 'string' ? ev.targetRole : undefined,
        targetLabel: typeof ev.targetLabel === 'string' ? ev.targetLabel : undefined,
        point: ev.point,
        toPoint: ev.toPoint,
        hotkey: typeof ev.hotkey === 'string' ? ev.hotkey : undefined,
        charCount: typeof ev.charCount === 'number' ? ev.charCount : undefined,
        summary: typeof ev.summary === 'string' ? ev.summary : undefined,
        privacyRedacted: ev.privacyRedacted === true,
        ...(ev.agent ? { agent: ev.agent } : {}),
      });
      recorded.push(step);
    }
    return recorded;
  }

  /**
   * Builds a bounded 1-shot human demonstration list for `VmHumanDelta.demonstration`
   * containing only `source === 'human'` steps at or after `sinceTimestamp`.
   */
  buildHumanDemonstration(
    sinceTimestamp: number,
    maxSteps: number = MAX_DEMONSTRATION_STEPS,
  ): VmRecordedStep[] {
    const limit = Math.max(1, Math.min(MAX_DEMONSTRATION_STEPS, Math.floor(maxSteps)));
    const matching = this.steps.filter(
      (s) => s.source === 'human' && s.timestamp >= sinceTimestamp,
    );
    const sliced = matching.length > limit ? matching.slice(-limit) : matching;
    return sliced.map(cloneStep);
  }

  recordCheckpoint(input: RecordCheckpointInput): VmTimelineCheckpoint {
    const timestamp =
      typeof input.timestamp === 'number' && Number.isFinite(input.timestamp) && input.timestamp > 0
        ? Math.floor(input.timestamp)
        : Date.now();
    const label = sanitizeTrajectoryText(input.label, 120) || '时间轴检查点';
    const trigger: VmTimelineCheckpointTrigger = VALID_CHECKPOINT_TRIGGERS.has(input.trigger)
      ? input.trigger
      : 'manual';

    let stepId =
      typeof input.stepId === 'string' && input.stepId.trim()
        ? sanitizeTrajectoryText(input.stepId, 96)
        : undefined;
    if (!stepId && input.recordAsStep) {
      const cpStep = this.recordStep({
        timestamp,
        source: 'system',
        kind: 'checkpoint',
        summary: `检查点：${label}`,
        privacyRedacted: input.privacyRedacted === true,
      });
      stepId = cpStep.id;
    }

    const seq = this.getCurrentSeq();
    const checkpointId =
      typeof input.checkpointId === 'string' &&
      input.checkpointId.trim() &&
      !input.checkpointId.includes('\0')
        ? input.checkpointId.trim().slice(0, 96)
        : `cp_${seq}_${crypto.randomBytes(4).toString('hex')}`;

    const sharedFolderSnapshots: VmCheckpointFolderSnapshotRef[] = [];
    for (const rawSnap of input.sharedFolderSnapshots ?? []) {
      const cleanSnap = sanitizeFolderSnapshotRef(rawSnap);
      if (cleanSnap) sharedFolderSnapshots.push(cleanSnap);
    }

    const changedFileCount =
      typeof input.changedFileCount === 'number' &&
      Number.isFinite(input.changedFileCount) &&
      input.changedFileCount >= 0
        ? Math.min(1_000_000, Math.floor(input.changedFileCount))
        : 0;

    const privacyRedacted = input.privacyRedacted === true;
    const thumbnailBase64 = privacyRedacted
      ? undefined
      : sanitizeThumbnailBase64(input.thumbnailBase64);

    const checkpoint: VmTimelineCheckpoint = {
      checkpointId,
      seq,
      timestamp,
      label,
      trigger,
      ...(stepId ? { stepId } : {}),
      sharedFolderSnapshots,
      changedFileCount,
      ...(thumbnailBase64 ? { thumbnailBase64 } : {}),
      ...(privacyRedacted ? { privacyRedacted: true } : {}),
    };

    this.checkpoints.push(checkpoint);
    if (this.checkpoints.length > this.maxCheckpoints) {
      this.checkpoints.splice(0, this.checkpoints.length - this.maxCheckpoints);
    }
    return cloneCheckpoint(checkpoint, true);
  }

  getCheckpoint(checkpointId: string): VmTimelineCheckpoint | null {
    if (typeof checkpointId !== 'string' || !checkpointId) return null;
    const found = this.checkpoints.find((c) => c.checkpointId === checkpointId);
    return found ? cloneCheckpoint(found, true) : null;
  }

  listCheckpoints(opts?: { includeThumbnails?: boolean }): VmTimelineCheckpoint[] {
    const includeThumb = opts?.includeThumbnails !== false;
    return this.checkpoints.map((c) => cloneCheckpoint(c, includeThumb));
  }

  listSteps(opts?: {
    source?: VmTrajectorySource;
    limit?: number;
    sinceSeq?: number;
  }): VmRecordedStep[] {
    let filtered = this.steps;
    if (opts?.source && VALID_SOURCES.has(opts.source)) {
      filtered = filtered.filter((s) => s.source === opts.source);
    }
    if (typeof opts?.sinceSeq === 'number' && Number.isFinite(opts.sinceSeq)) {
      filtered = filtered.filter((s) => s.seq > opts.sinceSeq!);
    }
    if (typeof opts?.limit === 'number' && Number.isFinite(opts.limit) && opts.limit > 0) {
      const cap = Math.floor(opts.limit);
      if (filtered.length > cap) {
        filtered = filtered.slice(-cap);
      }
    }
    return filtered.map(cloneStep);
  }

  /**
   * Returns all APFS `snapshotId`s currently referenced by active timeline checkpoints, grouped by `grantId`.
   * Pass these into `ApfsFolderTimeMachine.createSnapshot(..., { protectedSnapshotIds })` and
   * `restoreSnapshot(..., { protectedSnapshotIds })` so `N=5` auto-pruning NEVER evicts timeline nodes.
   */
  listActiveSnapshotIdsByGrant(): Map<string, string[]> {
    const byGrant = new Map<string, Set<string>>();
    for (const cp of this.checkpoints) {
      for (const snap of cp.sharedFolderSnapshots) {
        let set = byGrant.get(snap.grantId);
        if (!set) {
          set = new Set<string>();
          byGrant.set(snap.grantId, set);
        }
        set.add(snap.snapshotId);
      }
    }
    const out = new Map<string, string[]>();
    for (const [grantId, set] of byGrant.entries()) {
      out.set(grantId, [...set]);
    }
    return out;
  }

  setPendingRewind(input: SetPendingRewindInput): VmRewindDirective {
    const createdAt =
      typeof input.createdAt === 'number' && Number.isFinite(input.createdAt) && input.createdAt > 0
        ? Math.floor(input.createdAt)
        : Date.now();
    const rewindId =
      typeof input.rewindId === 'string' &&
      input.rewindId.trim() &&
      !input.rewindId.includes('\0')
        ? input.rewindId.trim().slice(0, 80)
        : `rwd_${createdAt}_${crypto.randomBytes(4).toString('hex')}`;
    const targetCheckpointId = sanitizeTrajectoryText(input.targetCheckpointId, 96);
    const targetSeq =
      typeof input.targetSeq === 'number' && Number.isFinite(input.targetSeq) && input.targetSeq >= 0
        ? Math.floor(input.targetSeq)
        : 0;
    const targetLabel = sanitizeTrajectoryText(input.targetLabel, 120) || targetCheckpointId;
    const restoredMountNames = Array.from(
      new Set(
        (input.restoredMountNames ?? [])
          .map((m) => sanitizeTrajectoryText(m, 128))
          .filter(Boolean),
      ),
    );
    const instruction =
      typeof input.instruction === 'string' && input.instruction.trim()
        ? sanitizeTrajectoryText(input.instruction, 280)
        : undefined;

    const nextRevision =
      typeof input.workspaceRevision === 'number' &&
      Number.isFinite(input.workspaceRevision) &&
      Math.floor(input.workspaceRevision) > this.workspaceRevision
        ? Math.floor(input.workspaceRevision)
        : this.workspaceRevision + 1;
    this.workspaceRevision = nextRevision;

    const directive: VmRewindDirective = {
      rewindId,
      targetCheckpointId,
      targetSeq,
      targetLabel,
      restoredMountNames,
      ...(instruction ? { instruction } : {}),
      workspaceRevision: nextRevision,
      status: 'pending',
      createdAt,
    };

    this.lastRewind = directive;
    this.recordStep({
      timestamp: createdAt,
      source: 'system',
      kind: 'rewind',
      summary: instruction
        ? `已倒带至「${targetLabel}」：${instruction}`
        : `已倒带至「${targetLabel}」`,
    });

    return cloneRewindDirective(directive);
  }

  getPendingRewind(): VmRewindDirective | null {
    if (!this.lastRewind || this.lastRewind.status !== 'pending') return null;
    return cloneRewindDirective(this.lastRewind);
  }

  getLastRewind(): VmRewindDirective | null {
    return this.lastRewind ? cloneRewindDirective(this.lastRewind) : null;
  }

  acknowledgeRewind(rewindId: string): {
    acknowledged: boolean;
    directive: VmRewindDirective | null;
  } {
    if (
      typeof rewindId !== 'string' ||
      !rewindId.trim() ||
      !this.lastRewind ||
      this.lastRewind.status !== 'pending' ||
      this.lastRewind.rewindId !== rewindId.trim()
    ) {
      return {
        acknowledged: false,
        directive: this.getPendingRewind(),
      };
    }

    this.lastRewind = {
      ...this.lastRewind,
      status: 'acknowledged',
      acknowledgedAt: Date.now(),
    };
    return {
      acknowledged: true,
      directive: cloneRewindDirective(this.lastRewind),
    };
  }

  /**
   * Bounded read-only summary safe to embed in MCP `vm.status` / `vm.observe` responses
   * (omits checkpoint `thumbnailBase64` by default to keep MCP payloads compact).
   */
  getPublicSummary(opts?: {
    includeThumbnails?: boolean;
    recentStepsLimit?: number;
  }): VmTimelineSummary {
    const limit = Math.max(
      1,
      Math.min(MAX_PUBLIC_RECENT_STEPS, Math.floor(opts?.recentStepsLimit ?? MAX_PUBLIC_RECENT_STEPS)),
    );
    const includeThumbnails = opts?.includeThumbnails === true;
    const recent = this.steps.length > limit ? this.steps.slice(-limit) : this.steps;
    return {
      recordingEnabled: this.recordingEnabled,
      recordingStatus: this.recordingStatus,
      workspaceRevision: this.workspaceRevision,
      recoveryRequired: this.recoveryRequired,
      totalSteps: this.totalStepsRecorded,
      recentSteps: recent.map(cloneStep),
      checkpoints: this.checkpoints.map((c) => cloneCheckpoint(c, includeThumbnails)),
      pendingRewind: this.getPendingRewind(),
    };
  }

  /**
   * Host-only full timeline snapshot for the interactive Timeline modal window
   * (up to `MAX_STEPS = 200` buffered steps and full checkpoint JPEG thumbnails).
   */
  getHostTimelineState(): VmTimelineSummary {
    return {
      recordingEnabled: this.recordingEnabled,
      recordingStatus: this.recordingStatus,
      workspaceRevision: this.workspaceRevision,
      recoveryRequired: this.recoveryRequired,
      totalSteps: this.totalStepsRecorded,
      recentSteps: this.steps.map(cloneStep),
      checkpoints: this.checkpoints.map((c) => cloneCheckpoint(c, true)),
      pendingRewind: this.getPendingRewind(),
    };
  }

  exportJsonl(opts?: { includeThumbnails?: boolean }): string {
    return formatTrajectoryJsonl(this.steps, this.checkpoints, opts);
  }

  clear(): void {
    this.steps = [];
    this.checkpoints = [];
    this.lastRewind = null;
  }
}
