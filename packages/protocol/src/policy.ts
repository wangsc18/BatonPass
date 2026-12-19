/**
 * Policy engine and L4 gate worker IPC contracts.
 * Day-1 default-deny; LOG is an audit attribute, never a permissive verdict.
 */

import type { BusinessFields } from './approval.js';
import type { SeatState } from './floor.js';

export type PolicyDecisionKind = 'ALLOW' | 'HOLD' | 'BLOCK';

export type RiskLevel = 'R0' | 'R2' | 'R3' | 'R4';

export type UnreadableBodyReason =
  | 'blob_too_large'
  | 'stream'
  | 'file'
  | 'binary_unknown';

export interface PolicyRequestContext {
  seatId: string;
  seatInstanceId: string;
  principalId: string;
  url: string;
  method: string;
  resourceType: string;
  headers?: Record<string, string>;
  bodyText?: string;
  bodyBytesLength?: number;
  bodyUnreadableReason?: UnreadableBodyReason;
  tainted: boolean;
  /** Authoritative FloorArbiter state at request time (distinguishes Agent vs Human takeover). */
  actorState?: SeatState;
  /** Current seat main-document URL (used in `open-web` mode to classify same-site vs cross-site requests). */
  pageUrl?: string;
}

export interface PolicyDecision {
  decision: PolicyDecisionKind;
  auditLog: boolean;
  risk: RiskLevel;
  ruleId: string;
  reason: string;
  policyVersion: string;
  siteId?: string;
  operationId?: string;
  businessFields?: BusinessFields;
  summaryText?: string;
}

export interface SiteReadEndpoint {
  method: 'GET' | 'HEAD' | 'OPTIONS';
  pathPrefix: string;
  /** Optional host filter within the site rule (exact or strict leading wildcard like "*.notion.site"). */
  hostPatterns?: string[];
}

/** Explicitly verified read-only RPC POST endpoint (e.g. Notion /api/v3/loadCachedPageChunk). */
export interface SiteReadPostEndpoint {
  operationId: string;
  /** Exact pathname or prefix ending with `*` (e.g. `/api/v3/loadCachedPageChunk*`). */
  pathPattern: string;
  hostPatterns?: string[];
}

export interface SiteWriteEndpoint {
  operationId: string;
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** Exact normalized pathname match (used by strict M1 rules). */
  pathname?: string;
  /**
   * Optional path pattern where `*` matches a single non-empty path segment (`[^/]+`)
   * or trailing `*` matches a suffix without `..` traversal (e.g. `/api/file/:id/comments` written with segment wildcard).
   */
  pathPattern?: string;
  /** Optional host filter within the site rule (prevents write matching on CDN hosts). */
  hostPatterns?: string[];
  /** Allowed Content-Type prefixes, e.g. ["application/json", "application/x-www-form-urlencoded"]. */
  contentTypes: string[];
  /** Explicit allowlist of business field names (when `payloadMode !== 'json_summary'`, unknown fields cause BLOCK). */
  allowedFields: string[];
  requiredFields?: string[];
  /**
   * - `'strict_flat'` (default): requires flat scalar fields strictly within `allowedFields` (M1 quote demo).
   * - `'json_summary'`: validates bounded JSON/form payload for complex SaaS writes (Notion/GitHub/Figma)
   *   and extracts bounded summary fields into Commit Card while ALWAYS entering HOLD in Agent mode.
   */
  payloadMode?: 'strict_flat' | 'json_summary';
  /** Default false (blocks query-string smuggling on write endpoints). */
  allowQueryParams?: boolean;
  risk?: 'R3' | 'R4';
  summaryPrefix?: string;
}

export interface SitePolicyRule {
  siteId: string;
  /** Exact allowed origins, e.g. ["http://127.0.0.1:4100"]. */
  allowedOrigins: string[];
  /**
   * Exact hostnames or strict leading single-wildcard patterns (e.g. `"github.com"`, `"*.githubusercontent.com"`).
   * Bare `"*"` is strictly forbidden.
   */
  allowedHosts?: string[];
  /**
   * Optional explicit host denylist evaluated BEFORE `allowedHosts` (e.g. to reject known
   * tracking/marketing subdomains under a broader official wildcard like `*.figma.com`).
   */
  deniedHosts?: string[];
  /**
   * When true, this rule is ONLY active when `SeatPolicyConfig.allowHumanBypassWriteGate === true`
   * AND `actorState === 'Human'` (e.g. OAuth IdP & human-verification challenges).
   * Agent / TakingOver / Reconciling / Paused / undefined states are 100% blocked.
   */
  humanOnly?: boolean;
  /** Allowed schemes for `allowedHosts` (defaults to `['https', 'http']`). */
  allowedSchemes?: Array<'http' | 'https'>;
  /** Allowed ports for `allowedHosts` (defaults to 443 for https, 80 for http). */
  allowedPorts?: number[];
  readEndpoints: SiteReadEndpoint[];
  /** Explicitly verified read-only RPC POST endpoints (never inferred by heuristics). */
  readPostEndpoints?: SiteReadPostEndpoint[];
  writeEndpoints: SiteWriteEndpoint[];
  /** Per-site WebSocket host allowlist (e.g. `['www.figma.com']` for public canvas multiplayer). */
  allowedWebSocketHosts?: string[];
}

export type SeatPolicyMode = 'strict' | 'open-web';

export interface SeatPolicyConfig {
  policyVersion: string;
  /**
   * - `'strict'` (default): strict allowlist Airlock (M1 quote demo & locked-down site packs).
   * - `'open-web'`: public-internet default mode with Stage A pre-click approval + cross-site exfil blocking
   *   + optional community site-pack write HOLD overlays.
   */
  mode?: SeatPolicyMode;
  sites: SitePolicyRule[];
  /** Optional policy-wide explicit host denylist (e.g. trackers blocked even in `open-web` mode). */
  deniedHosts?: string[];
  /** Default false in M1; when false, per-site `allowedWebSocketHosts` still allows explicitly scoped WS hosts. */
  allowWebSockets: boolean;
  /**
   * When true AND `actorState === 'Human'` AND target is inside an allowlisted site domain
   * (non-private, non-loopback, non-198.18), permits human-initiated login/browsing/editing
   * during Human takeover. Agent / Reconciling / TakingOver / Paused ALWAYS enforce strict Agent policy.
   */
  allowHumanBypassWriteGate?: boolean;
  /** Maximum request body bytes inspected before rejecting/holding (default 256 KiB). */
  maxInspectableBodyBytes: number;
}

export type RealWebSiteId = 'github' | 'notion' | 'figma';

/** Minimal read-only target element metadata probed prior to Agent click in `open-web` Stage A gate. */
export interface PreClickElementInfo {
  tag: string;
  inputType?: string;
  role?: string;
  text: string;
  ariaLabel?: string;
  title?: string;
  name?: string;
  isInsideForm: boolean;
  formAction?: string;
}

/** Stage A generic pre-click risk classification result. */
export interface PreClickRiskAssessment {
  risky: boolean;
  risk: RiskLevel;
  reason: string;
  matchedKeyword?: string;
  displayAction: string;
}

export interface L4AllowTarget {
  /** Exact hostname/IP or strict leading wildcard (e.g. `"*.githubusercontent.com"`). Never `"*"`. */
  host: string;
  port: number;
  protocols?: Array<'http' | 'connect'>;
}

export interface L4SeatGrant {
  seatId: string;
  seatInstanceId: string;
  proxyToken: string;
  policyVersion: string;
  allowedTargets: L4AllowTarget[];
  /**
   * When `true` (`open-web` mode), allows any valid public DNS hostname on ports 443/80
   * while STILL unconditionally blocking all IP literals, loopback, private ranges,
   * IPv4-mapped IPv6, NAT64, Clash 198.18/15, 7890/9090, upstream proxy port, and `deniedHosts`.
   */
  allowPublicInternet?: boolean;
  /** Optional explicit L4 host denylist evaluated before `allowedTargets` / `allowPublicInternet`. */
  deniedHosts?: string[];
}

export interface L4UpstreamProxyConfig {
  mode: 'direct' | 'http' | 'socks5h';
  host?: string;
  port?: number;
  /**
   * When `mode === 'direct'` on a host with Clash TUN (`198.18.0.0/15`), permits DNS-resolved
   * `198.18.x.x` ONLY for allowlisted hostnames while STILL blocking raw `198.18.x.x` IP literals from seats.
   */
  allowClashTunResolvedFakeIp?: boolean;
}

/** Control messages sent from Electron main to l4-gate-worker (utilityProcess). */
export type L4WorkerControlMessage =
  | {
      type: 'start';
      listenHost?: string;
      listenPort?: number;
      upstreamProxy?: L4UpstreamProxyConfig;
    }
  | { type: 'set_upstream_proxy'; upstreamProxy: L4UpstreamProxyConfig }
  | { type: 'grant_seat'; grant: L4SeatGrant }
  | { type: 'revoke_seat'; seatId: string; seatInstanceId?: string }
  | { type: 'shutdown' };

/** Events emitted from l4-gate-worker back to Electron main. */
export type L4WorkerEventMessage =
  | { type: 'ready'; host: string; port: number; pid: number }
  | { type: 'grant_acked'; seatId: string; seatInstanceId: string; policyVersion: string }
  | { type: 'revoke_acked'; seatId: string; destroyedSockets: number }
  | {
      type: 'audit';
      ts: number;
      seatId: string | null;
      protocol: 'http' | 'connect';
      targetHost: string;
      targetPort: number;
      decision: 'ALLOW' | 'DENY';
      reason: string;
    }
  | { type: 'error'; message: string };
