/**
 * Stage 8A · Layer S0 Deterministic Tree Steward Policy, Task-Scope Authorization & Audit Kernel.
 *
 * Architecture & Security Invariants (TREE_STEWARD_DESIGN.md + TREE_STEWARD_REVIEW.md Q1/Q4):
 * - **Zero LLM / zero network in S0**: 100% deterministic policy gatekeeper, task-scope registry,
 *   run lifecycle recovery, and bounded audit log — works completely standalone with zero API keys.
 * - **Strict 0o600 atomic persistence** (`O_CREAT | O_EXCL | O_NOFOLLOW` + `fchmod(0o600)` +
 *   `fsync` + `rename` + parent dir `fsync`) inside a verified `0o700` private directory:
 *   1. `steward-config.json`: policy, active/revoked task scopes, monotonic grant floor (NEVER plaintext API keys!).
 *   2. `steward-audit.jsonl`: rolling <= 2 MiB append/compact audit log (STRICTLY ZERO `hostPath` or secrets).
 *   3. `steward-runs.json`: bounded run state; on startup, any unterminated `fusing`/`auditing`/`repairing`
 *      run is deterministically marked `interrupted_after_restart` + audited (NEVER auto-resumes live writes!).
 * - **Codex Q1 default safety**: new tasks default to `explorationApprovalMode: 'ask_human'`; upgrades from
 *   `legacyExplorationEnabled === false` preserve `'off'`. Empty `taskId` is rejected to prevent quota bypass.
 * - **Codex Q4 floor/takeover safety**: checks `canAgentAct` (blocking `Human`, `TakingOver`, `Paused`,
 *   AND `Reconciling`) plus `vmState` and `recoveryRequired`.
 * - **SSRF-safe provider URL validation**: allows only public `https://` or explicit loopback
 *   `http://127.0.0.1` / `http://localhost` / `http://[::1]`; blocks credentials, RFC1918, CGNAT,
 *   link-local/cloud metadata (`169.254.169.254`, `fe80::`, `fc00::/7`, IPv4-mapped IPv6).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  DecisionImpactMap,
  HumanConstraintRevision,
  StewardAuditEntry,
  StewardAuditOutcome,
  StewardChannelARunPublicView,
  StewardExplorationApprovalMode,
  StewardLlmProviderKind,
  StewardLlmProviderPublicConfig,
  StewardMergeExecutorMode,
  StewardPolicyConfig,
  StewardPublicSnapshot,
  StewardRunStatus,
  StewardTaskScopeAuthorization,
} from '@batonpass/protocol';
import { writeAllFdSync } from './fast-fs-client.js';
import { DEFAULT_USER_STATE_DIR, ensurePrivateUserDir } from './live-state.js';
import { sanitizeTrajectoryText } from './trajectory-store.js';

export const DEFAULT_STEWARD_CONFIG_PATH = path.join(DEFAULT_USER_STATE_DIR, 'steward-config.json');
export const DEFAULT_STEWARD_AUDIT_PATH = path.join(DEFAULT_USER_STATE_DIR, 'steward-audit.jsonl');
export const DEFAULT_STEWARD_RUNS_PATH = path.join(DEFAULT_USER_STATE_DIR, 'steward-runs.json');
export const DEFAULT_STEWARD_API_KEY_SECRET_NAME = 'steward.llm.apiKey';

export const MAX_STEWARD_CONFIG_BYTES = 512 * 1024; // 512 KiB
export const MAX_STEWARD_AUDIT_BYTES = 2 * 1024 * 1024; // 2 MiB rolling cap
export const MAX_STEWARD_RUNS_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MAX_STEWARD_RUN_HISTORY = 64;
export const MAX_TASK_SCOPES = 64;
export const DEFAULT_TASK_SCOPE_TTL_MS = 2 * 60 * 60 * 1_000; // 2 hours
export const MIN_TASK_SCOPE_TTL_MS = 60 * 1_000; // 1 minute
export const MAX_TASK_SCOPE_TTL_MS = 24 * 60 * 60 * 1_000; // 24 hours
export const DEFAULT_MAX_AUTO_CLONE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
export const DEFAULT_MAX_AUTO_CLONE_FILES = 20_000;
export const DEFAULT_MAX_AUTO_APPROVALS_PER_MIN = 4;
export const DEFAULT_LLM_TIMEOUT_MS = 45_000;
export const DEFAULT_MAX_SINGLE_FILE_REWRITE_BYTES = 32 * 1024; // 32 KiB (Codex Q5)
export const DEFAULT_MAX_TOTAL_INPUT_BYTES = 256 * 1024; // 256 KiB

export const DEFAULT_STEWARD_POLICY: Readonly<StewardPolicyConfig> = Object.freeze({
  version: 1,
  enabled: true,
  explorationApprovalMode: 'ask_human',
  maxAutoCloneBytes: DEFAULT_MAX_AUTO_CLONE_BYTES,
  maxAutoCloneFiles: DEFAULT_MAX_AUTO_CLONE_FILES,
  maxAutoApprovalsPerMinutePerHarness: DEFAULT_MAX_AUTO_APPROVALS_PER_MIN,
  autoPruneEmptyAbortedBranches: false,
  autoSealBeforeTtlExpiry: true,
  autoFoldBootBaselines: false,
  defaultMergeExecutor: 'auto',
  enableConsistencyAudit: true,
  maxModelCallsPerRun: 4,
  totalRunBudgetMs: DEFAULT_LLM_TIMEOUT_MS,
});

const VALID_APPROVAL_MODES = new Set<StewardExplorationApprovalMode>([
  'auto_isolated',
  'ask_human',
  'off',
]);
const VALID_EXECUTOR_MODES = new Set<StewardMergeExecutorMode>([
  'auto',
  'channel_a_llm',
  'channel_c_manual',
]);
const VALID_PROVIDER_KINDS = new Set<StewardLlmProviderKind>(['openai_compatible', 'gemini']);
const VALID_RUN_STATUSES = new Set<StewardRunStatus>([
  'idle',
  'awaiting_consent',
  'fusing',
  'auditing',
  'repairing',
  'ready_for_confirm',
  'interrupted_after_restart',
  'cancelled',
  'failed',
]);
const UNTERMINATED_RUN_STATUSES = new Set<StewardRunStatus>(['fusing', 'auditing', 'repairing']);

const BLOCKED_METADATA_HOSTS = new Set<string>([
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'instance-data.ec2.internal',
]);

// ---------------------------------------------------------------------------
// Error & Port Types
// ---------------------------------------------------------------------------

export type TreeStewardErrorCode =
  | 'INVALID_STORE'
  | 'INVALID_POLICY'
  | 'INVALID_LLM_BASE_URL'
  | 'INVALID_TASK_SCOPE'
  | 'STALE_GRANT_GENERATION'
  | 'SECRET_STORE_UNAVAILABLE'
  | 'RUN_NOT_FOUND';

export class TreeStewardError extends Error {
  readonly code: TreeStewardErrorCode;

  constructor(code: TreeStewardErrorCode, message: string) {
    super(message);
    this.name = 'TreeStewardError';
    this.code = code;
  }
}

/**
 * Host secret storage abstraction (implemented by macOS Keychain / Electron `safeStorage`
 * in the desktop app, or `InMemoryStewardSecretStore` in headless unit tests).
 * Plaintext API keys are NEVER persisted into `steward-config.json`.
 */
export interface StewardSecretStorePort {
  getSecret(keyName: string): Promise<string | null> | string | null;
  setSecret(keyName: string, secretValue: string): Promise<void> | void;
  deleteSecret(keyName: string): Promise<void> | void;
  hasSecret(keyName: string): Promise<boolean> | boolean;
}

/** Deterministic in-memory secret store for headless tests and non-persisted runs. */
export class InMemoryStewardSecretStore implements StewardSecretStorePort {
  private readonly secrets = new Map<string, string>();

  getSecret(keyName: string): string | null {
    return this.secrets.get(keyName) ?? null;
  }

  setSecret(keyName: string, secretValue: string): void {
    this.secrets.set(keyName, secretValue);
  }

  deleteSecret(keyName: string): void {
    this.secrets.delete(keyName);
  }

  hasSecret(keyName: string): boolean {
    const v = this.secrets.get(keyName);
    return typeof v === 'string' && v.length > 0;
  }
}

// ---------------------------------------------------------------------------
// SSRF-Safe Base URL Validation
// ---------------------------------------------------------------------------

export type StewardBaseUrlValidationResult =
  | {
      ok: true;
      normalizedUrl: string;
      host: string;
      isLoopback: boolean;
    }
  | {
      ok: false;
      reason: string;
    };

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function classifyIpv4(octets: [number, number, number, number]): 'loopback_exact' | 'blocked' | 'public' {
  const [a, b, c, d] = octets;
  // Exact 127.0.0.1 is explicit loopback; other 127.x.x.x are blocked unless exact 127.0.0.1
  if (a === 127 && b === 0 && c === 0 && d === 1) return 'loopback_exact';
  if (a === 127) return 'blocked';
  if (a === 0) return 'blocked'; // 0.0.0.0/8
  if (a === 10) return 'blocked'; // RFC1918 10.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return 'blocked'; // RFC1918 172.16.0.0/12
  if (a === 192 && b === 168) return 'blocked'; // RFC1918 192.168.0.0/16
  if (a === 169 && b === 254) return 'blocked'; // Link-local & cloud metadata 169.254.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return 'blocked'; // CGNAT 100.64.0.0/10
  if (a === 198 && (b === 18 || b === 19)) return 'blocked'; // Benchmark / Clash TUN 198.18.0.0/15
  if (a >= 224) return 'blocked'; // Multicast & reserved 224.0.0.0/4+
  return 'public';
}

function decodeIpv4MappedIpv6(ipv6Lower: string): [number, number, number, number] | null {
  // Node WHATWG URL normalizes `::ffff:169.254.169.254` to `::ffff:a9fe:a9fe`
  const dottedMatch = ipv6Lower.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (dottedMatch?.[1]) {
    return parseIpv4Octets(dottedMatch[1]);
  }
  const hexMatch = ipv6Lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (hexMatch?.[1] && hexMatch[2]) {
    const hi = Number.parseInt(hexMatch[1], 16);
    const lo = Number.parseInt(hexMatch[2], 16);
    if (Number.isFinite(hi) && Number.isFinite(lo)) {
      return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
    }
  }
  return null;
}

/**
 * Strictly validates an LLM provider `baseUrl` against SSRF & credential-in-URL attacks:
 * - Rejects embedded `user:pass@` credentials and control characters.
 * - Allows `https://` for public (non-private, non-link-local, non-metadata) hosts, OR explicit
 *   loopback `http://127.0.0.1` / `http://localhost` / `http://[::1]` (and `https://` loopback).
 * - Blocks RFC1918 (`10/8`, `172.16/12`, `192.168/16`), cloud metadata (`169.254/16`, `metadata.google.internal`),
 *   CGNAT (`100.64/10`), `0.0.0.0/8`, `198.18/15`, IPv6 ULA (`fc00::/7`), link-local (`fe80::/10`),
 *   and IPv4-mapped IPv6 bypasses (`::ffff:169.254.169.254` / `::ffff:a9fe:a9fe`).
 */
export function validateStewardPolicyBaseUrl(rawUrl: string): StewardBaseUrlValidationResult {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { ok: false, reason: 'LLM provider baseUrl must be a non-empty URL' };
  }
  if (/[\x00-\x1f\x7f]/.test(rawUrl)) {
    return { ok: false, reason: 'LLM provider baseUrl contains illegal control characters' };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, reason: 'LLM provider baseUrl is not a valid URL' };
  }

  if (parsed.username || parsed.password) {
    return {
      ok: false,
      reason: 'LLM provider baseUrl must not embed username or password credentials',
    };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return {
      ok: false,
      reason: `Unsupported protocol "${parsed.protocol}"; only https:// or loopback http:// is allowed`,
    };
  }

  const rawHostname = parsed.hostname.toLowerCase();
  if (!rawHostname) {
    return { ok: false, reason: 'LLM provider baseUrl is missing a hostname' };
  }
  const hostNoBrackets =
    rawHostname.startsWith('[') && rawHostname.endsWith(']')
      ? rawHostname.slice(1, -1)
      : rawHostname;

  if (BLOCKED_METADATA_HOSTS.has(hostNoBrackets)) {
    return {
      ok: false,
      reason: `Refusing blocked cloud metadata hostname "${hostNoBrackets}"`,
    };
  }

  let isLoopback = false;

  if (hostNoBrackets === 'localhost' || hostNoBrackets === '::1') {
    isLoopback = true;
  } else if (hostNoBrackets.includes(':')) {
    // IPv6 literal
    if (hostNoBrackets === '::' || hostNoBrackets === '0:0:0:0:0:0:0:0') {
      return { ok: false, reason: 'Refusing unspecified IPv6 address' };
    }
    const mappedV4 = decodeIpv4MappedIpv6(hostNoBrackets);
    if (mappedV4) {
      const cls = classifyIpv4(mappedV4);
      if (cls === 'loopback_exact') {
        isLoopback = true;
      } else if (cls === 'blocked') {
        return {
          ok: false,
          reason: `Refusing private/metadata IPv4-mapped IPv6 address "${hostNoBrackets}"`,
        };
      }
    } else if (
      /^fe[89ab][0-9a-f]?:/i.test(hostNoBrackets) ||
      /^f[cd][0-9a-f]{0,2}:/i.test(hostNoBrackets) ||
      /^ff[0-9a-f]{0,2}:/i.test(hostNoBrackets)
    ) {
      return {
        ok: false,
        reason: `Refusing private/link-local/multicast IPv6 address "${hostNoBrackets}"`,
      };
    } else {
      // Non-loopback IPv6 public literal requires https
      isLoopback = false;
    }
  } else {
    const octets = parseIpv4Octets(hostNoBrackets);
    if (octets) {
      const cls = classifyIpv4(octets);
      if (cls === 'loopback_exact') {
        isLoopback = true;
      } else if (cls === 'blocked') {
        return {
          ok: false,
          reason: `Refusing private, link-local, or reserved IPv4 address "${hostNoBrackets}"`,
        };
      }
    } else {
      // Domain name: block trailing dot bypasses on metadata hosts and single-label localhost aliases
      const trimmedDot = hostNoBrackets.replace(/\.+$/, '');
      if (BLOCKED_METADATA_HOSTS.has(trimmedDot)) {
        return {
          ok: false,
          reason: `Refusing blocked cloud metadata hostname "${trimmedDot}"`,
        };
      }
      if (trimmedDot === 'localhost' || trimmedDot.endsWith('.localhost')) {
        isLoopback = true;
      }
    }
  }

  if (parsed.protocol === 'http:' && !isLoopback) {
    return {
      ok: false,
      reason: `Plaintext http:// is only allowed for explicit loopback (127.0.0.1 / localhost / [::1]); use https:// for "${hostNoBrackets}"`,
    };
  }

  // Strip trailing slash from pathname for clean normalized URL while preserving path prefix (e.g. /v1)
  const cleanPathname = parsed.pathname.replace(/\/+$/, '');
  const normalizedUrl = `${parsed.protocol}//${parsed.host}${cleanPathname}`;
  return {
    ok: true,
    normalizedUrl,
    host: parsed.host,
    isLoopback,
  };
}

// ---------------------------------------------------------------------------
// Kernel Option, Input & Result Types
// ---------------------------------------------------------------------------

export interface TreeStewardKernelOptions {
  /** Override base directory holding `steward-config.json`, `steward-audit.jsonl`, `steward-runs.json`. */
  stateDir?: string;
  configPath?: string;
  auditPath?: string;
  runsPath?: string;
  /** Optional host secret store (Keychain / Electron safeStorage / in-memory). */
  secretStore?: StewardSecretStorePort;
  /** Secret key identifier in `secretStore` (default `'steward.llm.apiKey'`). */
  apiKeySecretName?: string;
  /**
   * Legacy exploration toggle value from pre-Stage-8 installations (Codex Q1):
   * - When `steward-config.json` does not yet exist and `legacyExplorationEnabled === false`,
   *   preserves `explorationApprovalMode: 'off'` instead of unexpectedly enabling exploration.
   * - Otherwise new installations default to `'ask_human'`.
   */
  legacyExplorationEnabled?: boolean;
  /**
   * Optional startup grant-generation resolver: any persisted active task scope whose
   * `grantGeneration` no longer matches `resolveGrantGeneration(scope.grantId)` (or returns `null`)
   * is immediately revoked on startup so old generations never survive restarts.
   */
  resolveGrantGeneration?: (grantId: string) => number | null | undefined;
  /** Override rolling audit byte cap (defaults to 2 MiB; mainly for deterministic unit tests). */
  maxAuditBytes?: number;
  /** Injectable wall-clock for deterministic unit tests. */
  now?: () => number;
}

export interface UpdateStewardLlmProviderInput {
  kind: StewardLlmProviderKind;
  baseUrl: string;
  model: string;
  externalDataConsentGranted?: boolean;
  timeoutMs?: number;
  maxSingleFileRewriteBytes?: number;
  maxTotalInputBytes?: number;
}

export interface UpdateStewardPolicyInput {
  enabled?: boolean;
  explorationApprovalMode?: StewardExplorationApprovalMode;
  maxAutoCloneBytes?: number;
  maxAutoCloneFiles?: number;
  maxAutoApprovalsPerMinutePerHarness?: number;
  autoPruneEmptyAbortedBranches?: boolean;
  autoSealBeforeTtlExpiry?: boolean;
  autoFoldBootBaselines?: boolean;
  defaultMergeExecutor?: StewardMergeExecutorMode;
  enableConsistencyAudit?: boolean;
  maxModelCallsPerRun?: number;
  totalRunBudgetMs?: number;
  /** Set provider config, or pass `null` to clear configured provider. */
  llmProvider?: UpdateStewardLlmProviderInput | null;
}

export interface AuthorizeTaskScopeInput {
  taskId: string;
  grantId: string;
  baseNodeId: string;
  grantGeneration: number;
  allowedHarnesses?: readonly string[];
  maxSlots?: number;
  maxBranches?: number;
  allowExternalLlm?: boolean;
  ttlMs?: number;
}

export interface EvaluateExplorationApprovalRequest {
  taskId: string;
  grantId: string;
  grantEnabled: boolean;
  grantMode: 'ro' | 'rw';
  grantGeneration: number;
  baseNodeId: string;
  premise: string;
  harness?: string;
  initiatedBy?: 'agent' | 'host_user';
  recoveryRequired?: boolean;
  /** Authoritative `FloorArbiter` flag (`false` in `Human`, `TakingOver`, `Paused`, AND `Reconciling`). */
  canAgentAct: boolean;
  /** Optional explicit floor state label for audit clarity. */
  floorState?: string;
  /** Current VM lifecycle state (`'running' | 'paused' | 'stopped' | ...`). */
  vmState?: string;
  activeSlotCount: number;
  maxConcurrentSlots?: number;
  taskBranchCount: number;
  maxBranchesPerTask?: number;
  taskActiveSlotCount?: number;
  sourceBytes?: number;
  sourceFileCount?: number;
  scopeId?: string;
}

export type ExplorationApprovalVerdict = 'approve' | 'needs_human_confirm' | 'deny';

export type ExplorationApprovalCode =
  | 'APPROVED_HOST_USER'
  | 'APPROVED_TASK_SCOPE'
  | 'APPROVED_AUTO_ISOLATED'
  | 'NEEDS_TASK_SCOPE_CONFIRM'
  | 'NEEDS_SIZE_CONFIRM'
  | 'DENIED_RECOVERY_REQUIRED'
  | 'DENIED_FLOOR_BLOCKED'
  | 'DENIED_VM_PAUSED'
  | 'DENIED_GRANT_UNAVAILABLE'
  | 'DENIED_EMPTY_PREMISE'
  | 'DENIED_EMPTY_TASK_ID'
  | 'DENIED_POLICY_OFF'
  | 'DENIED_RATE_LIMITED'
  | 'DENIED_CONCURRENT_BUDGET'
  | 'DENIED_TASK_BRANCH_BUDGET'
  | 'DENIED_STALE_GRANT_GENERATION';

export interface ExplorationApprovalDecision {
  verdict: ExplorationApprovalVerdict;
  code: ExplorationApprovalCode;
  reason: string;
  matchedScopeId?: string;
  auditSeq: number;
}

export interface ListStewardAuditFilter {
  limit?: number;
  action?: StewardAuditEntry['action'];
  outcome?: StewardAuditOutcome;
  taskId?: string;
}

// ---------------------------------------------------------------------------
// Internal Persistence Schemas & Atomic 0o600 Helpers
// ---------------------------------------------------------------------------

interface PersistedStewardConfigFile {
  version: 1;
  policy: StewardPolicyConfig;
  taskScopes: StewardTaskScopeAuthorization[];
  minValidGrantGenerationByGrant?: Record<string, number>;
}

interface PersistedStewardRunsFile {
  version: 1;
  runs: StewardChannelARunPublicView[];
}

function fsyncDirectoryBestEffort(dirPath: string): void {
  let dirFd: number | null = null;
  try {
    dirFd = fs.openSync(dirPath, fs.constants.O_RDONLY);
    fs.fsyncSync(dirFd);
  } catch {
    // Best-effort on filesystems/environments disallowing directory fsync
  } finally {
    if (dirFd !== null) {
      try {
        fs.closeSync(dirFd);
      } catch {}
    }
  }
}

function assertSafeTargetFile(resolvedPath: string, label: string): void {
  try {
    const existing = fs.lstatSync(resolvedPath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new TreeStewardError(
        'INVALID_STORE',
        `Refusing unsafe ${label} target (symlink or non-file): ${resolvedPath}`,
      );
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err;
    }
  }
}

function writeBufferAtomic0600(
  filePath: string,
  payload: Buffer,
  maxBytes: number,
  label: string,
): void {
  if (payload.length > maxBytes) {
    throw new TreeStewardError(
      'INVALID_STORE',
      `${label} serialized payload (${payload.length} bytes) exceeds ${maxBytes} bytes`,
    );
  }
  const resolvedPath = path.resolve(filePath);
  const parentDir = ensurePrivateUserDir(path.dirname(resolvedPath));
  assertSafeTargetFile(resolvedPath, label);

  const tmpPath = path.join(
    parentDir,
    `.${path.basename(resolvedPath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`,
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
  fsyncDirectoryBestEffort(parentDir);
}

function readTextStrict0600(filePath: string, maxBytes: number, label: string): string | null {
  const resolvedPath = path.resolve(filePath);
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
    throw new TreeStewardError(
      'INVALID_STORE',
      `Refusing unsafe ${label} (symlink or non-file): ${resolvedPath}`,
    );
  }
  if (typeof process.getuid === 'function' && (lst.mode & 0o077) !== 0) {
    throw new TreeStewardError(
      'INVALID_STORE',
      `${label} has overly broad permissions (0${(lst.mode & 0o777).toString(8)}); expected 0600`,
    );
  }

  const fd = fs.openSync(resolvedPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) {
      throw new TreeStewardError(
        'INVALID_STORE',
        `${label} invalid or exceeds ${maxBytes} bytes`,
      );
    }
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

// ---------------------------------------------------------------------------
// Sanitization & Cloning Helpers (Zero Host Paths / Zero Plaintext Keys)
// ---------------------------------------------------------------------------

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(raw)));
}

function normalizeHarnessName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return sanitizeTrajectoryText(raw, 64).trim().toLowerCase();
}

function normalizeHarnessList(raw: readonly string[] | undefined): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const norm = normalizeHarnessName(item);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
    if (out.length >= 16) break;
  }
  return out;
}

function cloneLlmProvider(
  p: StewardLlmProviderPublicConfig,
  hasApiKeyOverride?: boolean,
): StewardLlmProviderPublicConfig {
  return {
    kind: p.kind,
    baseUrl: p.baseUrl,
    model: p.model,
    externalDataConsentGranted: p.externalDataConsentGranted === true,
    hasApiKey: hasApiKeyOverride !== undefined ? hasApiKeyOverride : p.hasApiKey === true,
    timeoutMs: p.timeoutMs,
    maxSingleFileRewriteBytes: p.maxSingleFileRewriteBytes,
    maxTotalInputBytes: p.maxTotalInputBytes,
  };
}

function clonePolicy(
  policy: StewardPolicyConfig,
  hasApiKeyOverride?: boolean,
): StewardPolicyConfig {
  return {
    version: 1,
    enabled: policy.enabled === true,
    explorationApprovalMode: policy.explorationApprovalMode,
    maxAutoCloneBytes: policy.maxAutoCloneBytes,
    maxAutoCloneFiles: policy.maxAutoCloneFiles,
    maxAutoApprovalsPerMinutePerHarness: policy.maxAutoApprovalsPerMinutePerHarness,
    autoPruneEmptyAbortedBranches: policy.autoPruneEmptyAbortedBranches === true,
    autoSealBeforeTtlExpiry: policy.autoSealBeforeTtlExpiry === true,
    autoFoldBootBaselines: policy.autoFoldBootBaselines === true,
    defaultMergeExecutor: policy.defaultMergeExecutor,
    enableConsistencyAudit: policy.enableConsistencyAudit === true,
    maxModelCallsPerRun: policy.maxModelCallsPerRun,
    totalRunBudgetMs: policy.totalRunBudgetMs,
    ...(policy.llmProvider
      ? { llmProvider: cloneLlmProvider(policy.llmProvider, hasApiKeyOverride) }
      : {}),
  };
}

function cloneTaskScope(scope: StewardTaskScopeAuthorization): StewardTaskScopeAuthorization {
  return {
    scopeId: scope.scopeId,
    taskId: scope.taskId,
    grantId: scope.grantId,
    baseNodeId: scope.baseNodeId,
    allowedHarnesses: [...scope.allowedHarnesses],
    maxSlots: scope.maxSlots,
    maxBranches: scope.maxBranches,
    allowExternalLlm: scope.allowExternalLlm === true,
    grantGeneration: scope.grantGeneration,
    createdAt: scope.createdAt,
    expiresAt: scope.expiresAt,
    ...(scope.revokedAt !== undefined ? { revokedAt: scope.revokedAt } : {}),
    ...(scope.revokeReason ? { revokeReason: scope.revokeReason } : {}),
  };
}

function sanitizePersistedLlmProvider(
  raw: unknown,
  hasApiKey: boolean,
): StewardLlmProviderPublicConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const kind: StewardLlmProviderKind = VALID_PROVIDER_KINDS.has(r.kind as StewardLlmProviderKind)
    ? (r.kind as StewardLlmProviderKind)
    : 'openai_compatible';
  const baseUrlRaw = typeof r.baseUrl === 'string' ? r.baseUrl : '';
  const urlCheck = validateStewardPolicyBaseUrl(baseUrlRaw);
  if (!urlCheck.ok) return undefined;
  const model = sanitizeTrajectoryText(r.model, 128);
  if (!model) return undefined;

  return {
    kind,
    baseUrl: urlCheck.normalizedUrl,
    model,
    externalDataConsentGranted: r.externalDataConsentGranted === true,
    hasApiKey,
    timeoutMs: clampInt(r.timeoutMs, DEFAULT_LLM_TIMEOUT_MS, 5_000, 180_000),
    maxSingleFileRewriteBytes: clampInt(
      r.maxSingleFileRewriteBytes,
      DEFAULT_MAX_SINGLE_FILE_REWRITE_BYTES,
      1_024,
      64 * 1024,
    ),
    maxTotalInputBytes: clampInt(
      r.maxTotalInputBytes,
      DEFAULT_MAX_TOTAL_INPUT_BYTES,
      4_096,
      512 * 1024,
    ),
  };
}

function sanitizeTaskScopeRecord(raw: unknown): StewardTaskScopeAuthorization | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const scopeId = sanitizeTrajectoryText(r.scopeId, 96);
  const taskId = sanitizeTrajectoryText(r.taskId, 96);
  const grantId = sanitizeTrajectoryText(r.grantId, 96);
  const baseNodeId = sanitizeTrajectoryText(r.baseNodeId, 96);
  if (!scopeId || !taskId || !grantId || !baseNodeId) return null;
  const grantGeneration = clampInt(r.grantGeneration, 0, 0, 1_000_000_000);
  const createdAt = clampInt(r.createdAt, 0, 0, Number.MAX_SAFE_INTEGER);
  const expiresAt = clampInt(r.expiresAt, 0, 0, Number.MAX_SAFE_INTEGER);
  const revokedAt =
    typeof r.revokedAt === 'number' && Number.isFinite(r.revokedAt) && r.revokedAt > 0
      ? Math.floor(r.revokedAt)
      : undefined;
  const revokeReason = r.revokeReason ? sanitizeTrajectoryText(r.revokeReason, 240) || undefined : undefined;
  return {
    scopeId,
    taskId,
    grantId,
    baseNodeId,
    allowedHarnesses: normalizeHarnessList(r.allowedHarnesses as string[] | undefined),
    maxSlots: clampInt(r.maxSlots, 2, 1, 16),
    maxBranches: clampInt(r.maxBranches, 4, 1, 32),
    allowExternalLlm: r.allowExternalLlm === true,
    grantGeneration,
    createdAt,
    expiresAt,
    ...(revokedAt !== undefined ? { revokedAt } : {}),
    ...(revokeReason ? { revokeReason } : {}),
  };
}

function sanitizeRelativePathList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const clean = sanitizeTrajectoryText(item, 240);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 200) break;
  }
  return out;
}

function sanitizeRunRecord(raw: unknown): StewardChannelARunPublicView | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const runId = sanitizeTrajectoryText(r.runId, 96);
  const mergeId = sanitizeTrajectoryText(r.mergeId, 96);
  if (!runId || !mergeId) return null;
  const status: StewardRunStatus = VALID_RUN_STATUSES.has(r.status as StewardRunStatus)
    ? (r.status as StewardRunStatus)
    : 'failed';
  const executor = r.executor === 'channel_c_manual' ? 'channel_c_manual' : 'channel_a_llm';

  const providerLabel = r.providerLabel ? sanitizeTrajectoryText(r.providerLabel, 96) || undefined : undefined;
  const endpointHost = r.endpointHost ? sanitizeTrajectoryText(r.endpointHost, 128) || undefined : undefined;
  const model = r.model ? sanitizeTrajectoryText(r.model, 128) || undefined : undefined;
  const summary = r.summary ? sanitizeTrajectoryText(r.summary, 600) || undefined : undefined;
  const error = r.error ? sanitizeTrajectoryText(r.error, 400) || undefined : undefined;
  const approvalToken = r.approvalToken ? sanitizeTrajectoryText(r.approvalToken, 128) || undefined : undefined;

  const firstDiffMs =
    typeof r.firstDiffMs === 'number' && Number.isFinite(r.firstDiffMs) && r.firstDiffMs >= 0
      ? Math.floor(r.firstDiffMs)
      : undefined;
  const completedAt =
    typeof r.completedAt === 'number' && Number.isFinite(r.completedAt) && r.completedAt > 0
      ? Math.floor(r.completedAt)
      : undefined;

  return {
    runId,
    mergeId,
    planRevision: clampInt(r.planRevision, 1, 1, 1_000_000),
    status,
    executor,
    ...(providerLabel ? { providerLabel } : {}),
    ...(endpointHost ? { endpointHost } : {}),
    ...(model ? { model } : {}),
    approvedRelativePaths: sanitizeRelativePathList(r.approvedRelativePaths),
    excludedRelativePaths: sanitizeRelativePathList(r.excludedRelativePaths),
    callCount: clampInt(r.callCount, 0, 0, 16),
    maxCalls: clampInt(r.maxCalls, 4, 1, 4),
    startedAt: clampInt(r.startedAt, 0, 0, Number.MAX_SAFE_INTEGER),
    updatedAt: clampInt(r.updatedAt, 0, 0, Number.MAX_SAFE_INTEGER),
    ...(firstDiffMs !== undefined ? { firstDiffMs } : {}),
    ...(completedAt !== undefined ? { completedAt } : {}),
    ...(summary ? { summary } : {}),
    ...(error ? { error } : {}),
    ...(approvalToken ? { approvalToken } : {}),
  };
}

function cloneRunRecord(run: StewardChannelARunPublicView): StewardChannelARunPublicView {
  return {
    ...run,
    approvedRelativePaths: [...run.approvedRelativePaths],
    excludedRelativePaths: [...run.excludedRelativePaths],
  };
}

function sanitizeAuditEntry(
  seq: number,
  timestamp: number,
  input: Omit<StewardAuditEntry, 'seq' | 'timestamp'>,
): StewardAuditEntry {
  const summary = sanitizeTrajectoryText(input.summary, 400) || input.action;
  const reason = input.reason ? sanitizeTrajectoryText(input.reason, 300) || undefined : undefined;
  const taskId = input.taskId ? sanitizeTrajectoryText(input.taskId, 96) || undefined : undefined;
  const harness = input.harness ? normalizeHarnessName(input.harness) || undefined : undefined;
  const slotId = input.slotId ? sanitizeTrajectoryText(input.slotId, 96) || undefined : undefined;
  const mergeId = input.mergeId ? sanitizeTrajectoryText(input.mergeId, 96) || undefined : undefined;
  return {
    seq,
    timestamp,
    action: input.action,
    outcome: input.outcome,
    ...(taskId ? { taskId } : {}),
    ...(harness ? { harness } : {}),
    ...(slotId ? { slotId } : {}),
    ...(mergeId ? { mergeId } : {}),
    summary,
    ...(reason ? { reason } : {}),
  };
}

// ---------------------------------------------------------------------------
// Layer S0 · TreeStewardKernel
// ---------------------------------------------------------------------------

export class TreeStewardKernel {
  private readonly configPath: string;
  private readonly auditPath: string;
  private readonly runsPath: string;
  private readonly secretStore?: StewardSecretStorePort;
  private readonly apiKeySecretName: string;
  private readonly maxAuditBytes: number;
  private readonly now: () => number;

  private policy: StewardPolicyConfig;
  private readonly taskScopes = new Map<string, StewardTaskScopeAuthorization>();
  private readonly taskScopeOrder: string[] = [];
  private readonly minValidGrantGenerationByGrant = new Map<string, number>();

  private readonly runs = new Map<string, StewardChannelARunPublicView>();
  private readonly runOrder: string[] = [];
  private startupInterruptedRuns: StewardChannelARunPublicView[] = [];

  private readonly auditEntries: StewardAuditEntry[] = [];
  private nextAuditSeq = 1;

  /** Sliding 60s window of approval timestamps per normalized harness name. */
  private readonly approvalTimestampsByHarness = new Map<string, number[]>();

  /** Cached sync flag derived from `secretStore` (updated on key mutations & sync reads). */
  private cachedHasApiKey = false;

  constructor(opts: TreeStewardKernelOptions = {}) {
    const baseDir = opts.stateDir ? path.resolve(opts.stateDir) : DEFAULT_USER_STATE_DIR;
    this.configPath = path.resolve(opts.configPath ?? path.join(baseDir, 'steward-config.json'));
    this.auditPath = path.resolve(opts.auditPath ?? path.join(baseDir, 'steward-audit.jsonl'));
    this.runsPath = path.resolve(opts.runsPath ?? path.join(baseDir, 'steward-runs.json'));
    this.secretStore = opts.secretStore;
    this.apiKeySecretName = opts.apiKeySecretName ?? DEFAULT_STEWARD_API_KEY_SECRET_NAME;
    this.maxAuditBytes = clampInt(opts.maxAuditBytes, MAX_STEWARD_AUDIT_BYTES, 4_096, 16 * 1024 * 1024);
    this.now = opts.now ?? (() => Date.now());

    this.refreshCachedHasApiKeySync();

    // Default policy respects Codex Q1: preserve legacy `off`, default new installs to `ask_human`
    this.policy = clonePolicy({
      ...DEFAULT_STEWARD_POLICY,
      explorationApprovalMode: opts.legacyExplorationEnabled === false ? 'off' : 'ask_human',
    });

    this.loadAuditFromDisk();
    this.loadConfigFromDisk(opts);
    this.loadAndReconcileRunsOnStartup();
  }

  private refreshCachedHasApiKeySync(): void {
    if (!this.secretStore) {
      this.cachedHasApiKey = false;
      return;
    }
    try {
      const res = this.secretStore.hasSecret(this.apiKeySecretName);
      if (typeof res === 'boolean') {
        this.cachedHasApiKey = res;
      }
    } catch {
      this.cachedHasApiKey = false;
    }
  }

  private loadAuditFromDisk(): void {
    const raw = readTextStrict0600(this.auditPath, this.maxAuditBytes, 'steward audit log');
    if (!raw) return;
    const lines = raw.split('\n');
    let maxSeq = 0;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const r = parsed as Record<string, unknown>;
      if (typeof r.seq !== 'number' || typeof r.timestamp !== 'number' || typeof r.action !== 'string') {
        continue;
      }
      const entry = sanitizeAuditEntry(Math.floor(r.seq), Math.floor(r.timestamp), {
        action: r.action as StewardAuditEntry['action'],
        outcome: (r.outcome as StewardAuditOutcome) ?? 'completed',
        taskId: typeof r.taskId === 'string' ? r.taskId : undefined,
        harness: typeof r.harness === 'string' ? r.harness : undefined,
        slotId: typeof r.slotId === 'string' ? r.slotId : undefined,
        mergeId: typeof r.mergeId === 'string' ? r.mergeId : undefined,
        summary: typeof r.summary === 'string' ? r.summary : r.action,
        reason: typeof r.reason === 'string' ? r.reason : undefined,
      });
      this.auditEntries.push(entry);
      if (entry.seq > maxSeq) maxSeq = entry.seq;
    }
    this.nextAuditSeq = maxSeq + 1;
  }

  private loadConfigFromDisk(opts: TreeStewardKernelOptions): void {
    const raw = readTextStrict0600(this.configPath, MAX_STEWARD_CONFIG_BYTES, 'steward config');
    if (!raw) return;

    let parsed: Partial<PersistedStewardConfigFile>;
    try {
      parsed = JSON.parse(raw) as Partial<PersistedStewardConfigFile>;
    } catch (err) {
      throw new TreeStewardError(
        'INVALID_STORE',
        `Corrupted steward-config JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!parsed || typeof parsed !== 'object' || parsed.version !== 1 || !parsed.policy) {
      throw new TreeStewardError('INVALID_STORE', 'Steward config schema validation failed');
    }

    const rp = parsed.policy as Partial<StewardPolicyConfig>;
    const provider = sanitizePersistedLlmProvider(rp.llmProvider, this.cachedHasApiKey);
    this.policy = {
      version: 1,
      enabled: rp.enabled !== false,
      explorationApprovalMode: VALID_APPROVAL_MODES.has(
        rp.explorationApprovalMode as StewardExplorationApprovalMode,
      )
        ? (rp.explorationApprovalMode as StewardExplorationApprovalMode)
        : 'ask_human',
      maxAutoCloneBytes: clampInt(
        rp.maxAutoCloneBytes,
        DEFAULT_MAX_AUTO_CLONE_BYTES,
        1024 * 1024,
        64 * 1024 * 1024 * 1024,
      ),
      maxAutoCloneFiles: clampInt(rp.maxAutoCloneFiles, DEFAULT_MAX_AUTO_CLONE_FILES, 10, 500_000),
      maxAutoApprovalsPerMinutePerHarness: clampInt(
        rp.maxAutoApprovalsPerMinutePerHarness,
        DEFAULT_MAX_AUTO_APPROVALS_PER_MIN,
        1,
        60,
      ),
      autoPruneEmptyAbortedBranches: rp.autoPruneEmptyAbortedBranches === true,
      autoSealBeforeTtlExpiry: rp.autoSealBeforeTtlExpiry !== false,
      autoFoldBootBaselines: rp.autoFoldBootBaselines === true,
      defaultMergeExecutor: VALID_EXECUTOR_MODES.has(
        rp.defaultMergeExecutor as StewardMergeExecutorMode,
      )
        ? (rp.defaultMergeExecutor as StewardMergeExecutorMode)
        : 'auto',
      enableConsistencyAudit: rp.enableConsistencyAudit !== false,
      maxModelCallsPerRun: clampInt(rp.maxModelCallsPerRun, 4, 1, 4),
      totalRunBudgetMs: clampInt(rp.totalRunBudgetMs, DEFAULT_LLM_TIMEOUT_MS, 5_000, 180_000),
      ...(provider ? { llmProvider: provider } : {}),
    };

    if (
      parsed.minValidGrantGenerationByGrant &&
      typeof parsed.minValidGrantGenerationByGrant === 'object'
    ) {
      for (const [grantId, gen] of Object.entries(parsed.minValidGrantGenerationByGrant)) {
        const cleanGrant = sanitizeTrajectoryText(grantId, 96);
        if (cleanGrant && typeof gen === 'number' && Number.isFinite(gen) && gen >= 0) {
          this.minValidGrantGenerationByGrant.set(cleanGrant, Math.floor(gen));
        }
      }
    }

    const ts = this.now();
    let scopesMutatedOnStartup = false;
    const loadedScopes = Array.isArray(parsed.taskScopes) ? parsed.taskScopes : [];
    for (const rawScope of loadedScopes) {
      const clean = sanitizeTaskScopeRecord(rawScope);
      if (!clean) continue;

      // Re-verify active scopes on startup against expiry and live grant generation (Codex Q1)
      if (clean.revokedAt === undefined) {
        if (clean.expiresAt <= ts) {
          clean.revokedAt = ts;
          clean.revokeReason = 'expired_before_restart';
          scopesMutatedOnStartup = true;
        } else {
          const minGen = this.minValidGrantGenerationByGrant.get(clean.grantId) ?? 0;
          if (clean.grantGeneration < minGen) {
            clean.revokedAt = ts;
            clean.revokeReason = 'stale_grant_generation_after_restart';
            scopesMutatedOnStartup = true;
          } else if (opts.resolveGrantGeneration) {
            const liveGen = opts.resolveGrantGeneration(clean.grantId);
            if (liveGen === null || liveGen === undefined || liveGen !== clean.grantGeneration) {
              clean.revokedAt = ts;
              clean.revokeReason = 'grant_generation_changed_on_restart';
              scopesMutatedOnStartup = true;
            }
          }
        }
      }

      if (!this.taskScopes.has(clean.scopeId)) {
        this.taskScopeOrder.push(clean.scopeId);
      }
      this.taskScopes.set(clean.scopeId, clean);
    }

    if (scopesMutatedOnStartup) {
      this.commitConfigCandidate(
        this.policy,
        this.taskScopes,
        this.taskScopeOrder,
        this.minValidGrantGenerationByGrant,
      );
      this.appendAuditInternal({
        action: 'startup_reconcile',
        outcome: 'completed',
        summary: 'Revoked expired or stale-generation task scopes on startup',
      });
    }
  }

  private loadAndReconcileRunsOnStartup(): void {
    const raw = readTextStrict0600(this.runsPath, MAX_STEWARD_RUNS_BYTES, 'steward runs store');
    if (!raw) return;

    let parsed: Partial<PersistedStewardRunsFile>;
    try {
      parsed = JSON.parse(raw) as Partial<PersistedStewardRunsFile>;
    } catch (err) {
      throw new TreeStewardError(
        'INVALID_STORE',
        `Corrupted steward-runs JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!parsed || typeof parsed !== 'object' || parsed.version !== 1 || !Array.isArray(parsed.runs)) {
      throw new TreeStewardError('INVALID_STORE', 'Steward runs store schema validation failed');
    }

    const ts = this.now();
    const interrupted: StewardChannelARunPublicView[] = [];

    for (const rawRun of parsed.runs) {
      const clean = sanitizeRunRecord(rawRun);
      if (!clean) continue;

      if (UNTERMINATED_RUN_STATUSES.has(clean.status)) {
        const previousStatus = clean.status;
        clean.status = 'interrupted_after_restart';
        clean.updatedAt = ts;
        clean.completedAt = ts;
        delete clean.approvalToken;
        clean.error = `Interrupted during "${previousStatus}" by host restart; live workspace untouched`;
        interrupted.push(cloneRunRecord(clean));
      }

      if (!this.runs.has(clean.runId)) {
        this.runOrder.push(clean.runId);
      }
      this.runs.set(clean.runId, clean);
    }

    if (interrupted.length > 0) {
      this.commitRunsCandidate(this.runs, this.runOrder);
      this.startupInterruptedRuns = interrupted;
      for (const run of interrupted) {
        this.appendAuditInternal({
          action: 'startup_reconcile',
          outcome: 'cancelled',
          mergeId: run.mergeId,
          summary: `Marked unterminated Steward run "${run.runId}" as interrupted_after_restart`,
          reason: run.error,
        });
      }
    }
  }

  private commitConfigCandidate(
    nextPolicy: StewardPolicyConfig,
    nextScopes: Map<string, StewardTaskScopeAuthorization>,
    nextOrder: string[],
    nextMinGrantGen: Map<string, number>,
  ): void {
    // Strip any derived runtime secret values defensively; config stores ONLY `hasApiKey` boolean
    const cleanPolicy = clonePolicy(nextPolicy, this.cachedHasApiKey);
    const minGenObj: Record<string, number> = {};
    for (const [k, v] of nextMinGrantGen.entries()) {
      minGenObj[k] = v;
    }
    const fileData: PersistedStewardConfigFile = {
      version: 1,
      policy: cleanPolicy,
      taskScopes: nextOrder
        .map((id) => nextScopes.get(id))
        .filter((s): s is StewardTaskScopeAuthorization => Boolean(s))
        .map(cloneTaskScope),
      ...(Object.keys(minGenObj).length > 0 ? { minValidGrantGenerationByGrant: minGenObj } : {}),
    };
    const buf = Buffer.from(`${JSON.stringify(fileData, null, 2)}\n`, 'utf8');
    writeBufferAtomic0600(this.configPath, buf, MAX_STEWARD_CONFIG_BYTES, 'steward config');

    // Commit in-memory ONLY AFTER durable disk write succeeds (CoW; guard self-aliasing!)
    this.policy = cleanPolicy;
    if (nextScopes !== this.taskScopes) {
      this.taskScopes.clear();
      for (const [k, v] of nextScopes.entries()) {
        this.taskScopes.set(k, v);
      }
    }
    if (nextOrder !== this.taskScopeOrder) {
      this.taskScopeOrder.length = 0;
      this.taskScopeOrder.push(...nextOrder);
    }
    if (nextMinGrantGen !== this.minValidGrantGenerationByGrant) {
      this.minValidGrantGenerationByGrant.clear();
      for (const [k, v] of nextMinGrantGen.entries()) {
        this.minValidGrantGenerationByGrant.set(k, v);
      }
    }
  }

  private commitRunsCandidate(
    nextRuns: Map<string, StewardChannelARunPublicView>,
    nextOrder: string[],
  ): void {
    const fileData: PersistedStewardRunsFile = {
      version: 1,
      runs: nextOrder
        .map((id) => nextRuns.get(id))
        .filter((r): r is StewardChannelARunPublicView => Boolean(r))
        .map(cloneRunRecord),
    };
    const buf = Buffer.from(`${JSON.stringify(fileData, null, 2)}\n`, 'utf8');
    writeBufferAtomic0600(this.runsPath, buf, MAX_STEWARD_RUNS_BYTES, 'steward runs store');

    if (nextRuns !== this.runs) {
      this.runs.clear();
      for (const [k, v] of nextRuns.entries()) {
        this.runs.set(k, v);
      }
    }
    if (nextOrder !== this.runOrder) {
      this.runOrder.length = 0;
      this.runOrder.push(...nextOrder);
    }
  }

  private appendAuditInternal(
    input: Omit<StewardAuditEntry, 'seq' | 'timestamp'>,
  ): StewardAuditEntry {
    const seq = this.nextAuditSeq;
    const entry = sanitizeAuditEntry(seq, this.now(), input);
    const line = `${JSON.stringify(entry)}\n`;
    const lineBuf = Buffer.from(line, 'utf8');

    const resolvedAuditPath = path.resolve(this.auditPath);
    const parentDir = ensurePrivateUserDir(path.dirname(resolvedAuditPath));
    assertSafeTargetFile(resolvedAuditPath, 'steward audit log');

    let currentSize = 0;
    try {
      const st = fs.lstatSync(resolvedAuditPath);
      currentSize = st.size;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw err;
      }
    }

    if (currentSize + lineBuf.length <= this.maxAuditBytes) {
      const flags =
        fs.constants.O_WRONLY |
        fs.constants.O_CREAT |
        fs.constants.O_APPEND |
        (fs.constants.O_NOFOLLOW ?? 0);
      const fd = fs.openSync(resolvedAuditPath, flags, 0o600);
      try {
        writeAllFdSync(fd, lineBuf, lineBuf.length);
        if (typeof process.getuid === 'function') {
          fs.fchmodSync(fd, 0o600);
        }
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      if (currentSize === 0) {
        fsyncDirectoryBestEffort(parentDir);
      }
    } else {
      // Rolling 2 MiB compaction: keep newest half of entries + the new entry within maxAuditBytes
      const candidateEntries = [...this.auditEntries, entry];
      const keptLines: string[] = [];
      let keptBytes = 0;
      const targetBudget = Math.max(lineBuf.length, Math.floor(this.maxAuditBytes * 0.6));
      for (let i = candidateEntries.length - 1; i >= 0; i -= 1) {
        const serialized = `${JSON.stringify(candidateEntries[i])}\n`;
        const bLen = Buffer.byteLength(serialized, 'utf8');
        if (keptLines.length > 0 && keptBytes + bLen > targetBudget) {
          break;
        }
        keptLines.push(serialized);
        keptBytes += bLen;
      }
      keptLines.reverse();
      const compactedBuf = Buffer.from(keptLines.join(''), 'utf8');
      writeBufferAtomic0600(
        resolvedAuditPath,
        compactedBuf,
        this.maxAuditBytes,
        'steward audit log',
      );
      this.auditEntries.length = 0;
      for (const rawLine of keptLines) {
        try {
          this.auditEntries.push(JSON.parse(rawLine) as StewardAuditEntry);
        } catch {}
      }
      this.nextAuditSeq = seq + 1;
      return { ...entry };
    }

    this.auditEntries.push(entry);
    // Keep bounded in-memory audit mirror to avoid unbounded RAM growth
    if (this.auditEntries.length > 2_000) {
      this.auditEntries.splice(0, this.auditEntries.length - 1_000);
    }
    this.nextAuditSeq = seq + 1;
    return { ...entry };
  }

  // -------------------------------------------------------------------------
  // Public Accessors
  // -------------------------------------------------------------------------

  getConfigPath(): string {
    return this.configPath;
  }

  getAuditPath(): string {
    return this.auditPath;
  }

  getRunsPath(): string {
    return this.runsPath;
  }

  getPolicy(): StewardPolicyConfig {
    this.refreshCachedHasApiKeySync();
    return clonePolicy(this.policy, this.cachedHasApiKey);
  }

  getStartupInterruptedRuns(): StewardChannelARunPublicView[] {
    return this.startupInterruptedRuns.map(cloneRunRecord);
  }

  // -------------------------------------------------------------------------
  // Secret Store Delegation (NEVER persisted in steward-config.json)
  // -------------------------------------------------------------------------

  async hasLlmApiKey(): Promise<boolean> {
    if (!this.secretStore) {
      this.cachedHasApiKey = false;
      return false;
    }
    const exists = Boolean(await this.secretStore.hasSecret(this.apiKeySecretName));
    this.cachedHasApiKey = exists;
    return exists;
  }

  async getLlmApiKey(): Promise<string | null> {
    if (!this.secretStore) return null;
    const val = await this.secretStore.getSecret(this.apiKeySecretName);
    this.cachedHasApiKey = typeof val === 'string' && val.length > 0;
    return val;
  }

  async setLlmApiKey(secretValue: string): Promise<void> {
    if (!this.secretStore) {
      throw new TreeStewardError(
        'SECRET_STORE_UNAVAILABLE',
        'No StewardSecretStorePort is configured; refusing to store API key without secure storage',
      );
    }
    const trimmed = typeof secretValue === 'string' ? secretValue.trim() : '';
    if (!trimmed) {
      throw new TreeStewardError('INVALID_POLICY', 'API key must be a non-empty string');
    }
    await this.secretStore.setSecret(this.apiKeySecretName, trimmed);
    this.cachedHasApiKey = true;
    if (this.policy.llmProvider) {
      const nextPolicy = clonePolicy(this.policy, true);
      this.commitConfigCandidate(
        nextPolicy,
        new Map(this.taskScopes),
        [...this.taskScopeOrder],
        new Map(this.minValidGrantGenerationByGrant),
      );
    }
    this.appendAuditInternal({
      action: 'policy_update',
      outcome: 'completed',
      summary: 'Updated Steward LLM API key in host secret store',
    });
  }

  async deleteLlmApiKey(): Promise<void> {
    if (!this.secretStore) {
      this.cachedHasApiKey = false;
      return;
    }
    await this.secretStore.deleteSecret(this.apiKeySecretName);
    this.cachedHasApiKey = false;
    if (this.policy.llmProvider) {
      const nextPolicy = clonePolicy(this.policy, false);
      this.commitConfigCandidate(
        nextPolicy,
        new Map(this.taskScopes),
        [...this.taskScopeOrder],
        new Map(this.minValidGrantGenerationByGrant),
      );
    }
    this.appendAuditInternal({
      action: 'policy_update',
      outcome: 'completed',
      summary: 'Deleted Steward LLM API key from host secret store',
    });
  }

  // -------------------------------------------------------------------------
  // Policy Updates (Strict SSRF & Bound Validation)
  // -------------------------------------------------------------------------

  updatePolicy(patch: UpdateStewardPolicyInput): StewardPolicyConfig {
    this.refreshCachedHasApiKeySync();
    const next = clonePolicy(this.policy, this.cachedHasApiKey);

    if (patch.enabled !== undefined) {
      next.enabled = Boolean(patch.enabled);
    }
    if (patch.explorationApprovalMode !== undefined) {
      if (!VALID_APPROVAL_MODES.has(patch.explorationApprovalMode)) {
        throw new TreeStewardError(
          'INVALID_POLICY',
          `Invalid explorationApprovalMode "${String(patch.explorationApprovalMode)}"`,
        );
      }
      next.explorationApprovalMode = patch.explorationApprovalMode;
    }
    if (patch.maxAutoCloneBytes !== undefined) {
      next.maxAutoCloneBytes = clampInt(
        patch.maxAutoCloneBytes,
        next.maxAutoCloneBytes,
        1024 * 1024,
        64 * 1024 * 1024 * 1024,
      );
    }
    if (patch.maxAutoCloneFiles !== undefined) {
      next.maxAutoCloneFiles = clampInt(patch.maxAutoCloneFiles, next.maxAutoCloneFiles, 10, 500_000);
    }
    if (patch.maxAutoApprovalsPerMinutePerHarness !== undefined) {
      next.maxAutoApprovalsPerMinutePerHarness = clampInt(
        patch.maxAutoApprovalsPerMinutePerHarness,
        next.maxAutoApprovalsPerMinutePerHarness,
        1,
        60,
      );
    }
    if (patch.autoPruneEmptyAbortedBranches !== undefined) {
      next.autoPruneEmptyAbortedBranches = Boolean(patch.autoPruneEmptyAbortedBranches);
    }
    if (patch.autoSealBeforeTtlExpiry !== undefined) {
      next.autoSealBeforeTtlExpiry = Boolean(patch.autoSealBeforeTtlExpiry);
    }
    if (patch.autoFoldBootBaselines !== undefined) {
      next.autoFoldBootBaselines = Boolean(patch.autoFoldBootBaselines);
    }
    if (patch.defaultMergeExecutor !== undefined) {
      if (!VALID_EXECUTOR_MODES.has(patch.defaultMergeExecutor)) {
        throw new TreeStewardError(
          'INVALID_POLICY',
          `Invalid defaultMergeExecutor "${String(patch.defaultMergeExecutor)}"`,
        );
      }
      next.defaultMergeExecutor = patch.defaultMergeExecutor;
    }
    if (patch.enableConsistencyAudit !== undefined) {
      next.enableConsistencyAudit = Boolean(patch.enableConsistencyAudit);
    }
    if (patch.maxModelCallsPerRun !== undefined) {
      next.maxModelCallsPerRun = clampInt(patch.maxModelCallsPerRun, next.maxModelCallsPerRun, 1, 4);
    }
    if (patch.totalRunBudgetMs !== undefined) {
      next.totalRunBudgetMs = clampInt(
        patch.totalRunBudgetMs,
        next.totalRunBudgetMs,
        5_000,
        180_000,
      );
    }

    if (patch.llmProvider === null) {
      delete next.llmProvider;
    } else if (patch.llmProvider !== undefined) {
      const lp = patch.llmProvider;
      if (!VALID_PROVIDER_KINDS.has(lp.kind)) {
        throw new TreeStewardError('INVALID_POLICY', `Unsupported LLM provider kind "${String(lp.kind)}"`);
      }
      const urlCheck = validateStewardPolicyBaseUrl(lp.baseUrl);
      if (!urlCheck.ok) {
        throw new TreeStewardError('INVALID_LLM_BASE_URL', urlCheck.reason);
      }
      const cleanModel = sanitizeTrajectoryText(lp.model, 128);
      if (!cleanModel) {
        throw new TreeStewardError('INVALID_POLICY', 'LLM provider model must be non-empty');
      }

      // Codex Q2: changing endpoint host resets externalDataConsentGranted unless explicitly re-confirmed
      let prevHost: string | null = null;
      if (this.policy.llmProvider?.baseUrl) {
        try {
          prevHost = new URL(this.policy.llmProvider.baseUrl).host;
        } catch {}
      }
      const hostChanged = prevHost !== null && prevHost !== urlCheck.host;
      const consent =
        lp.externalDataConsentGranted !== undefined
          ? Boolean(lp.externalDataConsentGranted)
          : hostChanged
            ? false
            : this.policy.llmProvider?.externalDataConsentGranted === true;

      next.llmProvider = {
        kind: lp.kind,
        baseUrl: urlCheck.normalizedUrl,
        model: cleanModel,
        externalDataConsentGranted: consent,
        hasApiKey: this.cachedHasApiKey,
        timeoutMs: clampInt(lp.timeoutMs, DEFAULT_LLM_TIMEOUT_MS, 5_000, 180_000),
        maxSingleFileRewriteBytes: clampInt(
          lp.maxSingleFileRewriteBytes,
          DEFAULT_MAX_SINGLE_FILE_REWRITE_BYTES,
          1_024,
          64 * 1024,
        ),
        maxTotalInputBytes: clampInt(
          lp.maxTotalInputBytes,
          DEFAULT_MAX_TOTAL_INPUT_BYTES,
          4_096,
          512 * 1024,
        ),
      };
    }

    this.commitConfigCandidate(
      next,
      new Map(this.taskScopes),
      [...this.taskScopeOrder],
      new Map(this.minValidGrantGenerationByGrant),
    );
    this.appendAuditInternal({
      action: 'policy_update',
      outcome: 'completed',
      summary: `Updated Steward policy (mode=${next.explorationApprovalMode}, executor=${next.defaultMergeExecutor})`,
    });
    return clonePolicy(this.policy, this.cachedHasApiKey);
  }

  // -------------------------------------------------------------------------
  // Task-Scoped Exploration Authorization (Codex Q1)
  // -------------------------------------------------------------------------

  authorizeTaskScope(input: AuthorizeTaskScopeInput): StewardTaskScopeAuthorization {
    const taskId = sanitizeTrajectoryText(input.taskId, 96);
    if (!taskId) {
      throw new TreeStewardError(
        'INVALID_TASK_SCOPE',
        'Task scope authorization requires a non-empty host taskId',
      );
    }
    const grantId = sanitizeTrajectoryText(input.grantId, 96);
    if (!grantId) {
      throw new TreeStewardError('INVALID_TASK_SCOPE', 'Task scope requires a non-empty grantId');
    }
    const baseNodeId = sanitizeTrajectoryText(input.baseNodeId, 96);
    if (!baseNodeId) {
      throw new TreeStewardError('INVALID_TASK_SCOPE', 'Task scope requires a non-empty baseNodeId');
    }
    if (
      typeof input.grantGeneration !== 'number' ||
      !Number.isFinite(input.grantGeneration) ||
      input.grantGeneration < 0
    ) {
      throw new TreeStewardError(
        'INVALID_TASK_SCOPE',
        'Task scope requires a valid non-negative grantGeneration',
      );
    }
    const grantGeneration = Math.floor(input.grantGeneration);
    const minValid = this.minValidGrantGenerationByGrant.get(grantId) ?? 0;
    if (grantGeneration < minValid) {
      throw new TreeStewardError(
        'STALE_GRANT_GENERATION',
        `Cannot authorize task scope on stale grantGeneration ${grantGeneration} (minimum valid: ${minValid})`,
      );
    }

    const ts = this.now();
    const ttlMs = clampInt(
      input.ttlMs,
      DEFAULT_TASK_SCOPE_TTL_MS,
      MIN_TASK_SCOPE_TTL_MS,
      MAX_TASK_SCOPE_TTL_MS,
    );
    const scopeId = `tscope_${ts}_${crypto.randomBytes(4).toString('hex')}`;
    const scope: StewardTaskScopeAuthorization = {
      scopeId,
      taskId,
      grantId,
      baseNodeId,
      allowedHarnesses: normalizeHarnessList(input.allowedHarnesses),
      maxSlots: clampInt(input.maxSlots, 2, 1, 16),
      maxBranches: clampInt(input.maxBranches, 4, 1, 32),
      allowExternalLlm: input.allowExternalLlm === true,
      grantGeneration,
      createdAt: ts,
      expiresAt: ts + ttlMs,
    };

    const nextScopes = new Map<string, StewardTaskScopeAuthorization>(this.taskScopes);
    const nextOrder = [...this.taskScopeOrder];
    while (nextOrder.length >= MAX_TASK_SCOPES) {
      // Evict oldest revoked/expired scope first, else oldest
      let evictIdx = nextOrder.findIndex((id) => {
        const s = nextScopes.get(id);
        return !s || s.revokedAt !== undefined || s.expiresAt <= ts;
      });
      if (evictIdx === -1) evictIdx = 0;
      const [evicted] = nextOrder.splice(evictIdx, 1);
      if (evicted) nextScopes.delete(evicted);
    }
    nextScopes.set(scopeId, scope);
    nextOrder.push(scopeId);

    this.commitConfigCandidate(
      this.policy,
      nextScopes,
      nextOrder,
      new Map(this.minValidGrantGenerationByGrant),
    );
    this.appendAuditInternal({
      action: 'task_scope_authorize',
      outcome: 'approved',
      taskId,
      summary: `Authorized task scope "${scopeId}" (grant=${grantId}@gen${grantGeneration}, maxSlots=${scope.maxSlots}, maxBranches=${scope.maxBranches})`,
    });
    return cloneTaskScope(scope);
  }

  revokeTaskScope(scopeId: string, reason = 'manual_revoke'): StewardTaskScopeAuthorization | null {
    const existing = this.taskScopes.get(scopeId);
    if (!existing) return null;
    if (existing.revokedAt !== undefined) {
      return cloneTaskScope(existing);
    }
    const ts = this.now();
    const cleanReason = sanitizeTrajectoryText(reason, 240) || 'manual_revoke';
    const updated: StewardTaskScopeAuthorization = {
      ...cloneTaskScope(existing),
      revokedAt: ts,
      revokeReason: cleanReason,
    };
    const nextScopes = new Map<string, StewardTaskScopeAuthorization>(this.taskScopes);
    nextScopes.set(scopeId, updated);

    this.commitConfigCandidate(
      this.policy,
      nextScopes,
      [...this.taskScopeOrder],
      new Map(this.minValidGrantGenerationByGrant),
    );
    this.appendAuditInternal({
      action: 'task_scope_revoke',
      outcome: 'completed',
      taskId: updated.taskId,
      summary: `Revoked task scope "${scopeId}"`,
      reason: cleanReason,
    });
    return cloneTaskScope(updated);
  }

  /**
   * Immediately revokes all active task scopes bound to `grantId` when the source grant is
   * revoked, disabled, downgraded to RO, or bumps to `newGrantGeneration`. Also persists the
   * monotonic `newGrantGeneration` floor so stale generations can never be re-authorized across restarts.
   */
  revokeTaskScopesForGrant(
    grantId: string,
    newGrantGeneration?: number,
    reason = 'grant_revoked_or_generation_changed',
  ): StewardTaskScopeAuthorization[] {
    const cleanGrantId = sanitizeTrajectoryText(grantId, 96);
    if (!cleanGrantId) return [];
    const ts = this.now();
    const cleanReason = sanitizeTrajectoryText(reason, 240) || 'grant_revoked_or_generation_changed';

    const nextScopes = new Map<string, StewardTaskScopeAuthorization>(this.taskScopes);
    const nextMinGen = new Map<string, number>(this.minValidGrantGenerationByGrant);
    if (
      typeof newGrantGeneration === 'number' &&
      Number.isFinite(newGrantGeneration) &&
      newGrantGeneration >= 0
    ) {
      const floorGen = Math.floor(newGrantGeneration);
      nextMinGen.set(cleanGrantId, Math.max(nextMinGen.get(cleanGrantId) ?? 0, floorGen));
    }

    const revoked: StewardTaskScopeAuthorization[] = [];
    for (const [id, scope] of nextScopes.entries()) {
      if (scope.grantId !== cleanGrantId || scope.revokedAt !== undefined) continue;
      const updated: StewardTaskScopeAuthorization = {
        ...cloneTaskScope(scope),
        revokedAt: ts,
        revokeReason: cleanReason,
      };
      nextScopes.set(id, updated);
      revoked.push(cloneTaskScope(updated));
    }

    if (
      revoked.length > 0 ||
      nextMinGen.get(cleanGrantId) !== this.minValidGrantGenerationByGrant.get(cleanGrantId)
    ) {
      this.commitConfigCandidate(this.policy, nextScopes, [...this.taskScopeOrder], nextMinGen);
      if (revoked.length > 0) {
        this.appendAuditInternal({
          action: 'task_scope_revoke',
          outcome: 'completed',
          summary: `Revoked ${revoked.length} task scope(s) for grant "${cleanGrantId}"`,
          reason: cleanReason,
        });
      }
    }
    return revoked;
  }

  /** Marks all expired active task scopes as revoked and persists atomically. */
  revokeExpiredScopes(): StewardTaskScopeAuthorization[] {
    const ts = this.now();
    const nextScopes = new Map<string, StewardTaskScopeAuthorization>(this.taskScopes);
    const expired: StewardTaskScopeAuthorization[] = [];
    for (const [id, scope] of nextScopes.entries()) {
      if (scope.revokedAt !== undefined) continue;
      if (scope.expiresAt <= ts) {
        const updated: StewardTaskScopeAuthorization = {
          ...cloneTaskScope(scope),
          revokedAt: ts,
          revokeReason: 'expired',
        };
        nextScopes.set(id, updated);
        expired.push(cloneTaskScope(updated));
      }
    }
    if (expired.length > 0) {
      this.commitConfigCandidate(
        this.policy,
        nextScopes,
        [...this.taskScopeOrder],
        new Map(this.minValidGrantGenerationByGrant),
      );
      this.appendAuditInternal({
        action: 'task_scope_revoke',
        outcome: 'completed',
        summary: `Revoked ${expired.length} expired task scope(s)`,
        reason: 'expired',
      });
    }
    return expired;
  }

  getTaskScope(scopeId: string): StewardTaskScopeAuthorization | null {
    const found = this.taskScopes.get(scopeId);
    return found ? cloneTaskScope(found) : null;
  }

  listActiveTaskScopes(opts?: { taskId?: string; grantId?: string }): StewardTaskScopeAuthorization[] {
    this.revokeExpiredScopes();
    const ts = this.now();
    const out: StewardTaskScopeAuthorization[] = [];
    for (let i = this.taskScopeOrder.length - 1; i >= 0; i -= 1) {
      const scope = this.taskScopes.get(this.taskScopeOrder[i]!);
      if (!scope || scope.revokedAt !== undefined || scope.expiresAt <= ts) continue;
      if (opts?.taskId && scope.taskId !== opts.taskId) continue;
      if (opts?.grantId && scope.grantId !== opts.grantId) continue;
      out.push(cloneTaskScope(scope));
    }
    return out;
  }

  // -------------------------------------------------------------------------
  // Layer S0 Deterministic Exploration Approval Gatekeeper
  // -------------------------------------------------------------------------

  private pruneAndCountHarnessRate(harnessKey: string, ts: number): number {
    const cutoff = ts - 60_000;
    const prev = this.approvalTimestampsByHarness.get(harnessKey) ?? [];
    const recent = prev.filter((t) => t > cutoff);
    if (recent.length > 0) {
      this.approvalTimestampsByHarness.set(harnessKey, recent);
    } else {
      this.approvalTimestampsByHarness.delete(harnessKey);
    }
    return recent.length;
  }

  private recordHarnessRateHit(harnessKey: string, ts: number): void {
    const cutoff = ts - 60_000;
    const prev = this.approvalTimestampsByHarness.get(harnessKey) ?? [];
    const recent = prev.filter((t) => t > cutoff);
    recent.push(ts);
    this.approvalTimestampsByHarness.set(harnessKey, recent);
  }

  private findMatchingTaskScope(
    req: EvaluateExplorationApprovalRequest,
    cleanTaskId: string,
    cleanHarness: string,
    ts: number,
  ): { scope: StewardTaskScopeAuthorization | null; mismatchHint?: string } {
    let seenTaskScope = false;
    let lastHint: string | undefined;

    for (let i = this.taskScopeOrder.length - 1; i >= 0; i -= 1) {
      const scope = this.taskScopes.get(this.taskScopeOrder[i]!);
      if (!scope || scope.revokedAt !== undefined || scope.expiresAt <= ts) continue;
      if (req.scopeId && scope.scopeId !== req.scopeId) continue;
      if (scope.taskId !== cleanTaskId) continue;
      seenTaskScope = true;

      if (scope.grantId !== req.grantId) {
        lastHint = `Task scope "${scope.scopeId}" authorizes grant "${scope.grantId}", not "${req.grantId}"`;
        continue;
      }
      if (scope.grantGeneration !== req.grantGeneration) {
        lastHint = `Task scope "${scope.scopeId}" bound to grantGeneration ${scope.grantGeneration}, current is ${req.grantGeneration}`;
        continue;
      }
      if (scope.baseNodeId !== req.baseNodeId) {
        lastHint = `Task scope "${scope.scopeId}" bound to baseNode "${scope.baseNodeId}", requested "${req.baseNodeId}"`;
        continue;
      }
      if (
        scope.allowedHarnesses.length > 0 &&
        (!cleanHarness || !scope.allowedHarnesses.includes(cleanHarness))
      ) {
        lastHint = `Harness "${cleanHarness || 'unknown'}" is not in allowedHarnesses for scope "${scope.scopeId}"`;
        continue;
      }
      const taskSlots = req.taskActiveSlotCount ?? req.activeSlotCount;
      if (taskSlots >= scope.maxSlots) {
        lastHint = `Task scope "${scope.scopeId}" active slot quota reached (${taskSlots}/${scope.maxSlots})`;
        continue;
      }
      if (req.taskBranchCount >= scope.maxBranches) {
        lastHint = `Task scope "${scope.scopeId}" branch quota reached (${req.taskBranchCount}/${scope.maxBranches})`;
        continue;
      }
      return { scope };
    }

    return {
      scope: null,
      mismatchHint: seenTaskScope
        ? lastHint
        : `No active human-approved task scope found for task "${cleanTaskId}"`,
    };
  }

  /**
   * Deterministic Layer S0 gatekeeper evaluating whether an exploration slot fork may proceed
   * automatically, must ask the human for confirmation, or must be hard-denied.
   * Every decision is recorded in `steward-audit.jsonl` (ZERO `hostPath`).
   */
  evaluateExplorationApproval(
    req: EvaluateExplorationApprovalRequest,
  ): ExplorationApprovalDecision {
    this.revokeExpiredScopes();
    const ts = this.now();
    const cleanTaskId = sanitizeTrajectoryText(req.taskId, 96);
    const cleanPremise = sanitizeTrajectoryText(req.premise, 400);
    const cleanHarness = normalizeHarnessName(req.harness);
    const isHostUser = req.initiatedBy === 'host_user';

    const finish = (
      verdict: ExplorationApprovalVerdict,
      code: ExplorationApprovalCode,
      outcome: StewardAuditOutcome,
      reason: string,
      matchedScopeId?: string,
    ): ExplorationApprovalDecision => {
      const entry = this.appendAuditInternal({
        action: 'explore_approval',
        outcome,
        ...(cleanTaskId ? { taskId: cleanTaskId } : {}),
        ...(cleanHarness ? { harness: cleanHarness } : {}),
        summary: `Exploration ${verdict} (${code}) for grant "${sanitizeTrajectoryText(req.grantId, 96) || 'none'}"`,
        reason,
      });
      return {
        verdict,
        code,
        reason,
        ...(matchedScopeId ? { matchedScopeId } : {}),
        auditSeq: entry.seq,
      };
    };

    // 1. Unconditional hard safety gates
    if (req.recoveryRequired === true) {
      return finish(
        'deny',
        'DENIED_RECOVERY_REQUIRED',
        'denied',
        'Workspace is locked in recovery_required; acknowledge recovery before opening exploration slots',
      );
    }
    if (req.vmState === 'paused' || req.vmState === 'stopped') {
      return finish(
        'deny',
        'DENIED_VM_PAUSED',
        'denied',
        `VM is currently "${req.vmState}"; exploration forks require a running VM`,
      );
    }
    if (!isHostUser) {
      if (!req.canAgentAct || (req.floorState && req.floorState !== 'Agent')) {
        return finish(
          'deny',
          'DENIED_FLOOR_BLOCKED',
          'denied',
          `Agent action blocked by floor state (${req.floorState ?? 'non-Agent'}, canAgentAct=${String(req.canAgentAct)})`,
        );
      }
    }
    if (!req.grantId || !req.grantId.trim() || !req.grantEnabled || req.grantMode !== 'rw') {
      return finish(
        'deny',
        'DENIED_GRANT_UNAVAILABLE',
        'denied',
        'Source folder grant is missing, disabled, or read-only (RO)',
      );
    }
    const minValidGen = this.minValidGrantGenerationByGrant.get(req.grantId) ?? 0;
    if (
      typeof req.grantGeneration !== 'number' ||
      !Number.isFinite(req.grantGeneration) ||
      req.grantGeneration < minValidGen
    ) {
      return finish(
        'deny',
        'DENIED_STALE_GRANT_GENERATION',
        'denied',
        `Grant generation ${String(req.grantGeneration)} is stale (minimum valid: ${minValidGen})`,
      );
    }
    if (!cleanPremise) {
      return finish(
        'deny',
        'DENIED_EMPTY_PREMISE',
        'denied',
        'Exploration fork requires a non-empty premise explaining the branch hypothesis',
      );
    }
    if (!cleanTaskId) {
      return finish(
        'deny',
        'DENIED_EMPTY_TASK_ID',
        'denied',
        'Exploration fork requires a non-empty host-bound taskId (empty taskId cannot bypass quotas)',
      );
    }

    const maxConcurrent = clampInt(req.maxConcurrentSlots, 4, 1, 16);
    const maxBranches = clampInt(req.maxBranchesPerTask, 8, 1, 64);

    // 2. Host-user explicit UI action bypasses agent approval mode (still honors concurrent slot cap)
    if (isHostUser) {
      if (req.activeSlotCount >= maxConcurrent) {
        return finish(
          'deny',
          'DENIED_CONCURRENT_BUDGET',
          'denied',
          `Active concurrent slot limit reached (${req.activeSlotCount}/${maxConcurrent})`,
        );
      }
      return finish(
        'approve',
        'APPROVED_HOST_USER',
        'approved',
        'Explicitly initiated by host user',
      );
    }

    // 3. Policy mode === 'off' or Steward disabled
    if (!this.policy.enabled || this.policy.explorationApprovalMode === 'off') {
      return finish(
        'deny',
        'DENIED_POLICY_OFF',
        'denied',
        'Autonomous exploration is turned off by host Steward policy',
      );
    }

    // 4. Global hard budgets
    if (req.activeSlotCount >= maxConcurrent) {
      return finish(
        'deny',
        'DENIED_CONCURRENT_BUDGET',
        'denied',
        `Active concurrent slot limit reached (${req.activeSlotCount}/${maxConcurrent})`,
      );
    }
    if (req.taskBranchCount >= maxBranches) {
      return finish(
        'deny',
        'DENIED_TASK_BRANCH_BUDGET',
        'denied',
        `Per-task exploration branch budget reached (${req.taskBranchCount}/${maxBranches})`,
      );
    }

    // 5. Per-harness sliding 60s rate limit
    const rateKey = cleanHarness || 'unknown_agent';
    const recentRate = this.pruneAndCountHarnessRate(rateKey, ts);
    if (recentRate >= this.policy.maxAutoApprovalsPerMinutePerHarness) {
      return finish(
        'deny',
        'DENIED_RATE_LIMITED',
        'denied',
        `Harness "${rateKey}" exceeded auto-approval rate limit (${recentRate}/${this.policy.maxAutoApprovalsPerMinutePerHarness} per minute)`,
      );
    }

    // 6. Directory volume / file count threshold -> degrade to human confirmation
    if (
      (typeof req.sourceBytes === 'number' &&
        Number.isFinite(req.sourceBytes) &&
        req.sourceBytes > this.policy.maxAutoCloneBytes) ||
      (typeof req.sourceFileCount === 'number' &&
        Number.isFinite(req.sourceFileCount) &&
        req.sourceFileCount > this.policy.maxAutoCloneFiles)
    ) {
      return finish(
        'needs_human_confirm',
        'NEEDS_SIZE_CONFIRM',
        'degraded',
        `Source directory exceeds auto-clone budget (bytes=${req.sourceBytes ?? 0}/${this.policy.maxAutoCloneBytes}, files=${req.sourceFileCount ?? 0}/${this.policy.maxAutoCloneFiles}); human confirmation required`,
      );
    }

    // 7. Mode-specific authorization ('ask_human' vs 'auto_isolated')
    const { scope: matchedScope, mismatchHint } = this.findMatchingTaskScope(
      req,
      cleanTaskId,
      cleanHarness,
      ts,
    );

    if (this.policy.explorationApprovalMode === 'ask_human') {
      if (!matchedScope) {
        return finish(
          'needs_human_confirm',
          'NEEDS_TASK_SCOPE_CONFIRM',
          'degraded',
          mismatchHint ?? 'Human confirmation required to authorize task exploration scope',
        );
      }
      this.recordHarnessRateHit(rateKey, ts);
      return finish(
        'approve',
        'APPROVED_TASK_SCOPE',
        'approved',
        `Approved within authorized task scope "${matchedScope.scopeId}"`,
        matchedScope.scopeId,
      );
    }

    // mode === 'auto_isolated'
    this.recordHarnessRateHit(rateKey, ts);
    if (matchedScope) {
      return finish(
        'approve',
        'APPROVED_TASK_SCOPE',
        'approved',
        `Approved in auto_isolated mode matching task scope "${matchedScope.scopeId}"`,
        matchedScope.scopeId,
      );
    }
    return finish(
      'approve',
      'APPROVED_AUTO_ISOLATED',
      'approved',
      'Approved in auto_isolated mode within hard concurrency, task, volume, and rate budgets',
    );
  }

  // -------------------------------------------------------------------------
  // Run State Persistence (`steward-runs.json`, 0o600 CoW)
  // -------------------------------------------------------------------------

  recordRun(run: StewardChannelARunPublicView): StewardChannelARunPublicView {
    const clean = sanitizeRunRecord(run);
    if (!clean) {
      throw new TreeStewardError('INVALID_POLICY', 'Invalid Steward run record (missing runId/mergeId)');
    }

    const nextRuns = new Map<string, StewardChannelARunPublicView>(this.runs);
    const nextOrder = [...this.runOrder];
    if (!nextRuns.has(clean.runId)) {
      while (nextOrder.length >= MAX_STEWARD_RUN_HISTORY) {
        const evictIdx = nextOrder.findIndex((id) => {
          const r = nextRuns.get(id);
          return !r || !UNTERMINATED_RUN_STATUSES.has(r.status);
        });
        const [evicted] = nextOrder.splice(evictIdx === -1 ? 0 : evictIdx, 1);
        if (evicted) nextRuns.delete(evicted);
      }
      nextOrder.push(clean.runId);
    }
    nextRuns.set(clean.runId, clean);
    this.commitRunsCandidate(nextRuns, nextOrder);
    return cloneRunRecord(clean);
  }

  updateRun(
    runId: string,
    patch: Partial<Omit<StewardChannelARunPublicView, 'runId' | 'mergeId'>>,
  ): StewardChannelARunPublicView {
    const existing = this.runs.get(runId);
    if (!existing) {
      throw new TreeStewardError('RUN_NOT_FOUND', `Steward run "${runId}" not found`);
    }
    const merged = sanitizeRunRecord({
      ...cloneRunRecord(existing),
      ...patch,
      runId: existing.runId,
      mergeId: existing.mergeId,
      updatedAt: patch.updatedAt ?? this.now(),
    });
    if (!merged) {
      throw new TreeStewardError('INVALID_POLICY', `Invalid update payload for run "${runId}"`);
    }
    const nextRuns = new Map<string, StewardChannelARunPublicView>(this.runs);
    nextRuns.set(runId, merged);
    this.commitRunsCandidate(nextRuns, [...this.runOrder]);
    return cloneRunRecord(merged);
  }

  getRun(runId: string): StewardChannelARunPublicView | null {
    const found = this.runs.get(runId);
    return found ? cloneRunRecord(found) : null;
  }

  getActiveRun(): StewardChannelARunPublicView | null {
    for (let i = this.runOrder.length - 1; i >= 0; i -= 1) {
      const r = this.runs.get(this.runOrder[i]!);
      if (
        r &&
        (r.status === 'awaiting_consent' ||
          r.status === 'fusing' ||
          r.status === 'auditing' ||
          r.status === 'repairing' ||
          r.status === 'ready_for_confirm')
      ) {
        return cloneRunRecord(r);
      }
    }
    return null;
  }

  listRuns(opts?: {
    mergeId?: string;
    status?: StewardRunStatus;
    limit?: number;
  }): StewardChannelARunPublicView[] {
    const out: StewardChannelARunPublicView[] = [];
    for (let i = this.runOrder.length - 1; i >= 0; i -= 1) {
      const r = this.runs.get(this.runOrder[i]!);
      if (!r) continue;
      if (opts?.mergeId && r.mergeId !== opts.mergeId) continue;
      if (opts?.status && r.status !== opts.status) continue;
      out.push(cloneRunRecord(r));
      if (opts?.limit && opts.limit > 0 && out.length >= opts.limit) break;
    }
    return out;
  }

  // -------------------------------------------------------------------------
  // Audit & Public Snapshot
  // -------------------------------------------------------------------------

  recordAuditEntry(input: Omit<StewardAuditEntry, 'seq' | 'timestamp'>): StewardAuditEntry {
    return this.appendAuditInternal(input);
  }

  listAudit(filter?: ListStewardAuditFilter): StewardAuditEntry[] {
    const out: StewardAuditEntry[] = [];
    for (let i = this.auditEntries.length - 1; i >= 0; i -= 1) {
      const e = this.auditEntries[i]!;
      if (filter?.action && e.action !== filter.action) continue;
      if (filter?.outcome && e.outcome !== filter.outcome) continue;
      if (filter?.taskId && e.taskId !== filter.taskId) continue;
      out.push({ ...e });
      if (filter?.limit && filter.limit > 0 && out.length >= filter.limit) break;
    }
    return out;
  }

  getPublicSnapshot(opts?: {
    activeImpactMap?: DecisionImpactMap | null;
    activeRevisions?: HumanConstraintRevision[];
    auditLimit?: number;
  }): StewardPublicSnapshot {
    return {
      policy: this.getPolicy(),
      activeTaskScopes: this.listActiveTaskScopes(),
      recentAudit: this.listAudit({ limit: opts?.auditLimit ?? 30 }),
      activeRun: this.getActiveRun(),
      activeImpactMap: opts?.activeImpactMap ?? null,
      activeRevisions: opts?.activeRevisions ? opts.activeRevisions.map((r) => ({ ...r })) : [],
    };
  }
}
