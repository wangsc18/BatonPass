import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type BrowserWindow,
  WebContentsView,
  session,
  type OnBeforeRequestListenerDetails,
  type OnBeforeSendHeadersListenerDetails,
  type Session,
  type WebContents,
} from 'electron';
import type {
  ApprovalTransaction,
  FormSnapshot,
  SeatPolicyConfig,
  SeatState,
  UnreadableBodyReason,
} from '@batonpass/protocol';
import { assessPreClickRisk, PolicyEngine } from '@batonpass/policy';
import { sanitizeUrl, type ApprovalManager, type FloorArbiter } from '@batonpass/core';
import { installClipboardGuard } from './clipboard-guard.js';
import { buildPreClickBusinessFields, SeatCdpDriver, type AgentCursorEvent } from './cdp-driver.js';
import type { GlassWindowHost } from './glass-window-host.js';
import type { L4GateHost } from './l4-host.js';
import { BATONPASS_UI_ORIGIN } from './protocol-scheme.js';
import {
  applyCdpUserAgentOverride,
  buildChromeUserAgentProfile,
  sanitizeRequestUaHeaders,
  type ChromeUserAgentProfile,
} from './ua-hardening.js';
import { evaluateWritePrecheck } from './write-precheck.js';

export {
  DEFAULT_GLASS_HEIGHT,
  DEFAULT_GLASS_WIDTH,
  GLASS_BORDER_PX,
  GLASS_FOOTER_HEIGHT,
  GLASS_TABBAR_HEIGHT,
  GLASS_TOOLBAR_HEIGHT,
  GLASS_TOPBAR_HEIGHT,
  REAL_WEB_GLASS_HEIGHT,
  REAL_WEB_GLASS_WIDTH,
} from './glass-window-host.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Local zero-network blank bootstrap document loaded into a newly created seat WebContentsView
 * so Chromium spawns its sandboxed renderer & RenderFrameHost BEFORE attaching CDP
 * (calling `debugger.sendCommand` on an uninitialized WebContents before any loadURL hangs!).
 */
export const SEAT_BOOTSTRAP_URL = 'data:text/html;charset=utf-8,%3C!doctype%20html%3E';

/**
 * Polished zero-script, zero-network dark welcome page rendered ONLY for blank tabs (`!initialUrl`).
 * Uses `data:text/html` so `isBlankTab` stays true while eliminating harsh white/blank flashes.
 */
export const SEAT_WELCOME_URL =
  'data:text/html;charset=utf-8,' +
  encodeURIComponent(`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
<title>BatonPass 新隔离座席</title>
<style>
  html, body {
    margin: 0; padding: 0; width: 100%; height: 100%;
    background: radial-gradient(circle at 50% 35%, #172554 0%, #0f172a 65%);
    color: #e2e8f0;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
    display: flex; align-items: center; justify-content: center;
    user-select: none;
  }
  .card {
    max-width: 520px; padding: 32px 36px; border-radius: 18px;
    background: rgba(15, 23, 42, 0.72);
    border: 1px solid rgba(56, 189, 248, 0.25);
    box-shadow: 0 20px 50px rgba(0, 0, 0, 0.45);
    text-align: center;
  }
  .mark {
    display: inline-flex; align-items: center; justify-content: center;
    width: 48px; height: 48px; border-radius: 14px; margin-bottom: 16px;
    background: linear-gradient(135deg, rgba(56, 189, 248, 0.22), rgba(245, 158, 11, 0.2));
    border: 1px solid rgba(56, 189, 248, 0.45);
    font-size: 24px; color: #38bdf8;
  }
  h1 { margin: 0 0 10px; font-size: 19px; font-weight: 600; letter-spacing: 0.2px; color: #f8fafc; }
  p { margin: 0 0 18px; font-size: 13px; line-height: 1.65; color: #94a3b8; }
  .pills { display: flex; flex-wrap: wrap; gap: 8px; justify-content: center; }
  .pill {
    font-size: 11px; padding: 5px 10px; border-radius: 999px;
    background: rgba(30, 41, 59, 0.85); border: 1px solid rgba(148, 163, 184, 0.22);
    color: #cbd5e1;
  }
</style>
</head>
<body>
  <main class="card">
    <div class="mark">⬡</div>
    <h1>BatonPass 隔离座席已就绪</h1>
    <p>在上方地址栏输入任意公网网址回车、点击右下角快捷站点，<br>或直接让外部 MCP Agent 接入此玻璃窗协作。</p>
    <div class="pills">
      <span class="pill">内存隔离分区</span>
      <span class="pill">不抢宿主焦点与剪贴板</span>
      <span class="pill">高危操作可信审批卡</span>
    </div>
  </main>
</body>
</html>`);

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Seat init timeout (${ms}ms) at stage: ${label}`)), ms);
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function logSeatStage(seatId: string, stage: string, t0: number): void {
  if (process.env.BATONPASS_DEBUG === '1' || process.argv.includes('--demo-week1-harness')) {
    console.error(`[batonpass:seat:${seatId}] ${stage} (+${Date.now() - t0}ms)`);
  }
}

function shouldLogAirlockBlocks(): boolean {
  return (
    process.env.BATONPASS_DEBUG === '1' ||
    process.argv.includes('--mode=real-web') ||
    process.argv.includes('--demo-week1-harness')
  );
}

function extractSafeHostForLog(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    return u.host || u.protocol;
  } catch {
    return 'invalid-url';
  }
}

interface PendingBodyInfo {
  bodyText?: string;
  bodyBytesLength?: number;
  bodyUnreadableReason?: UnreadableBodyReason;
  /** Deferred blobUUID so we check Content-Length in onBeforeSendHeaders BEFORE allocating in main (Codex Q3 #5). */
  deferredBlobUUID?: string;
  createdAt: number;
}

export interface ApprovedRequestBinding {
  txId: string;
  url: string;
  method: string;
}

export interface ManagedSeat {
  seatId: string;
  seatInstanceId: string;
  principalId: string;
  partitionName: string;
  proxyToken: string;
  title: string;
  autoTitle: boolean;
  ses: Session;
  policyEngine: PolicyEngine;
  glassHost: GlassWindowHost;
  window: BrowserWindow;
  seatView: WebContentsView;
  membraneView: WebContentsView;
  commitCardView: WebContentsView;
  driver: SeatCdpDriver;
  tainted: boolean;
  baselineSnapshot: FormSnapshot | null;
  lastMembraneSeq: number;
  recentTxIds: string[];
  activeCommitTxId: string | null;
  commitCardQueue: Array<{ tx: ApprovalTransaction; trustedUiNonce: string }>;
  lastAckedDeltaSummary: string | null;
  agentActionText: string | null;
  lastBlockedHost: string | null;
  lastBlockedUrl: string | null;
  handoffInFlight: boolean;
  pendingBodies: Map<number, PendingBodyInfo>;
  approvedRequestTx: Map<number, ApprovedRequestBinding>;
  closed: boolean;
}

export interface CreateSeatOptions {
  seatId: string;
  principalId: string;
  title: string;
  autoTitle?: boolean;
  initialUrl?: string;
  glassHost: GlassWindowHost;
  uaProfile?: ChromeUserAgentProfile;
  policyConfig: SeatPolicyConfig;
  l4Host: L4GateHost;
  arbiter: FloorArbiter;
  approvalManager: ApprovalManager;
  onSeatRegistered: (seat: ManagedSeat) => void;
  onSeatRollback: (seatId: string) => void;
  onSeatStatePush: (seat: ManagedSeat, navNotice?: string) => void;
  onMainFrameBlocked?: (seat: ManagedSeat, info: { host: string; url: string; reason: string }) => void;
  onAgentCursor: (seat: ManagedSeat, ev: AgentCursorEvent) => void;
  onCommitCardShow: (seat: ManagedSeat, tx: ApprovalTransaction, trustedUiNonce: string) => void;
  onSeatDebuggerDetached: (seat: ManagedSeat, reason: string) => void;
}

function inspectUploadDataMetadata(
  details: OnBeforeRequestListenerDetails,
  maxBytes: number,
): PendingBodyInfo {
  const items = details.uploadData;
  if (!items || items.length === 0) {
    return { bodyText: '', bodyBytesLength: 0, createdAt: Date.now() };
  }

  // If a single blobUUID is present, defer getBlobData until onBeforeSendHeaders verifies Content-Length <= maxBytes
  if (items.length === 1 && items[0]?.blobUUID) {
    return { deferredBlobUUID: items[0].blobUUID, createdAt: Date.now() };
  }

  const buffers: Buffer[] = [];
  let totalBytes = 0;

  for (const item of items) {
    if (item.file) {
      return { bodyUnreadableReason: 'file', createdAt: Date.now() };
    }
    if (item.blobUUID) {
      // Multi-part mixed blob uploads cannot be size-bounded before allocation -> fail-closed
      return { bodyUnreadableReason: 'stream', createdAt: Date.now() };
    }
    if (item.bytes) {
      totalBytes += item.bytes.length;
      if (totalBytes > maxBytes) {
        return {
          bodyBytesLength: totalBytes,
          bodyUnreadableReason: 'blob_too_large',
          createdAt: Date.now(),
        };
      }
      buffers.push(item.bytes);
      continue;
    }
    return { bodyUnreadableReason: 'stream', createdAt: Date.now() };
  }

  const combined = Buffer.concat(buffers);
  return {
    bodyText: combined.toString('utf8'),
    bodyBytesLength: combined.length,
    createdAt: Date.now(),
  };
}

function getHeaderCI(headers: Record<string, string> | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return v;
  }
  return undefined;
}

async function getBlobDataWithTimeout(ses: Session, uuid: string, timeoutMs = 5000): Promise<Buffer> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      ses.getBlobData(uuid),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('getBlobData timeout')), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function parsePageTargetSafe(rawUrl: string): { origin: string; pathname: string; url: string } {
  try {
    const u = new URL(rawUrl);
    return {
      origin: u.origin,
      pathname: u.pathname || '/',
      url: sanitizeUrl(rawUrl),
    };
  } catch {
    return {
      origin: 'unknown',
      pathname: '/',
      url: rawUrl ? sanitizeUrl(rawUrl) : 'about:blank',
    };
  }
}

function preloadPath(filename: string): string {
  return path.join(__dirname, 'preload', filename);
}

/**
 * Guardrails-FIRST seat factory (Codex PHASE_1_REVIEW Q3 #1 & Q6):
 * 1. Fresh per-task in-memory partition (no `persist:`, never reused across tasks).
 * 2. Grant L4 proxy token & wait for `grant_acked`.
 * 3. Attach deny-all permissions, deny-all downloads, single webRequest dispatcher,
 *    and `setProxy(fixed_servers + <-loopback>)` BEFORE creating any WebContentsView.
 * 4. Create panel window + seatView + membraneView + commitCardView.
 * 5. Apply WebRTC policy, windowOpen deny, navigation gate, CDP isolated-world clipboard guard,
 *    file chooser interception, and focus emulation BEFORE loading initialUrl.
 */
export async function createManagedSeat(opts: CreateSeatOptions): Promise<ManagedSeat> {
  if (!opts.l4Host.isHealthy()) {
    throw new Error('L4 gate worker is unavailable; refusing to open seat (fail-closed)');
  }

  const seatInstanceId = `inst_${crypto.randomUUID()}`;
  const partitionName = `bp-seat-${opts.seatId}-${seatInstanceId}`; // in-memory ONLY (no `persist:`)
  const proxyToken = crypto.randomBytes(24).toString('hex');
  const policyEngine = new PolicyEngine(opts.policyConfig);
  const uaProfile = opts.uaProfile ?? buildChromeUserAgentProfile();

  const t0 = Date.now();
  let stage = 'validate_initial_url';
  const mark = (s: string) => {
    stage = s;
    logSeatStage(opts.seatId, s, t0);
  };

  // Validate initialUrl up front BEFORE spawning any view
  if (opts.initialUrl) {
    const preCheck = policyEngine.evaluate({
      seatId: opts.seatId,
      seatInstanceId,
      principalId: opts.principalId,
      url: opts.initialUrl,
      method: 'GET',
      resourceType: 'mainFrame',
      tainted: false,
    });
    if (preCheck.decision !== 'ALLOW') {
      throw new Error(`Initial URL blocked by policy (${preCheck.ruleId}): ${preCheck.reason}`);
    }
  }

  // Step 1: Register L4 seat grant (including L4 deniedHosts defense-in-depth) and wait for ack BEFORE creating view
  mark('l4_grant_seat');
  const l4Addr = opts.l4Host.getAddress();
  await opts.l4Host.grantSeat({
    seatId: opts.seatId,
    seatInstanceId,
    proxyToken,
    policyVersion: policyEngine.policyVersion,
    allowedTargets: policyEngine.deriveL4AllowTargets(),
    allowPublicInternet: opts.policyConfig.mode === 'open-web',
    deniedHosts: policyEngine.deriveL4DeniedHosts(),
  });

  // Track created resources so any error during initialization rolls back cleanly (never destroys shared glassHost)
  let ses: Session | null = null;
  let seatView: WebContentsView | null = null;
  let membraneView: WebContentsView | null = null;
  let commitCardView: WebContentsView | null = null;
  let arbiterRegistered = false;
  let managerRegistered = false;
  let seatRef: ManagedSeat | null = null;
  let bootstrappingBlank = true;
  const bootstrapUrl = opts.initialUrl ? SEAT_BOOTSTRAP_URL : SEAT_WELCOME_URL;
  const glassWin = opts.glassHost.window;

  try {
    // Step 2: Configure fresh in-memory session with fail-closed guardrails FIRST
    mark('session_setup');
    ses = session.fromPartition(partitionName, { cache: false });
    // Mode 5 UA sanitization on the seat session
    ses.setUserAgent(uaProfile.userAgent);

    // Deny ALL permissions (camera, mic, geolocation, notifications, clipboard-read, clipboard-sanitized-write, etc.)
    ses.setPermissionCheckHandler(() => false);
    ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));

    // Deny ALL downloads by default in M1
    ses.on('will-download', (_ev, item) => {
      item.cancel();
    });

    // Enforce single L4 proxy for ALL schemes (TYPE_SINGLE_PROXY covers http/https/ws/wss with zero DIRECT fallback)
    // and mandatory `<-loopback>` bypass rule so localhost cannot skip L4 (#66 #4).
    mark('session_set_proxy');
    const proxyEndpoint = `http://${l4Addr.host}:${l4Addr.port}`;
    await withTimeout(
      ses.setProxy({
        mode: 'fixed_servers',
        proxyRules: proxyEndpoint,
        proxyBypassRules: '<-loopback>',
      }),
      5000,
      'ses.setProxy',
    );

    // Mutable seat state populated once views are constructed; handlers reference `seatRef`
    const pendingBodies = new Map<number, PendingBodyInfo>();
    const approvedRequestTx = new Map<number, ApprovedRequestBinding>();
    const blockLogDedup = new Map<string, number>();
    const maxBodyBytes = opts.policyConfig.maxInspectableBodyBytes;
    const seatSes = ses;
    const currentPageUrl = (): string | undefined => {
      if (!seatView) return undefined;
      const u = getWebContentsUrlSafe(seatView.webContents);
      return u && u !== 'about:blank' && !u.startsWith('data:') ? u : undefined;
    };

    const logBlock = (
      actor: SeatState | undefined,
      method: string,
      resourceType: string,
      rawUrl: string,
      reason: string,
    ) => {
      if (!shouldLogAirlockBlocks()) return;
      const host = extractSafeHostForLog(rawUrl);
      const dedupKey = `${actor ?? 'none'}|${method}|${resourceType}|${host}|${reason}`;
      const now = Date.now();
      const prevTs = blockLogDedup.get(dedupKey);
      if (prevTs !== undefined && now - prevTs < 5000) return;
      blockLogDedup.set(dedupKey, now);
      if (blockLogDedup.size > 200) {
        const cutoff = now - 5000;
        for (const [k, ts] of blockLogDedup.entries()) {
          if (ts < cutoff) blockLogDedup.delete(k);
        }
      }
      console.error(
        `[airlock:block] seat=${opts.seatId} actor=${actor ?? 'none'} method=${method} type=${resourceType} host=${host} reason=${reason}`,
      );
    };

    // Single onBeforeRequest dispatcher per session (fail-closed try/finally)
    seatSes.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
      let settled = false;
      const finish = (cancel: boolean) => {
        if (settled) return;
        settled = true;
        callback({ cancel });
      };

      const timeout = setTimeout(() => {
        logBlock(undefined, details.method, details.resourceType, details.url, 'before_request_timeout');
        finish(true);
      }, 10_000);
      timeout.unref?.();

      void (async () => {
        try {
          if (!opts.l4Host.isHealthy() || (seatRef && seatRef.closed)) {
            finish(true);
            return;
          }
          if (details.url === 'about:blank' || (bootstrappingBlank && details.url === bootstrapUrl)) {
            finish(false);
            return;
          }

          const method = details.method.toUpperCase();
          // While handoffInFlight is true, immediately revoke Human write/navigation privileges (#66 #5)
          const effectiveActorState: SeatState | undefined = seatRef?.handoffInFlight
            ? 'Reconciling'
            : opts.arbiter.getSnapshot(opts.seatId)?.state;

          const pageUrl = currentPageUrl();

          if (WRITE_METHODS.has(method)) {
            // Fast fail-closed pre-check BEFORE buffering upload bytes or opening TLS CONNECT (#66 #4 / #79 #2)
            const pre = evaluateWritePrecheck({
              url: details.url,
              method,
              resourceType: details.resourceType,
              policyEngine,
              actorState: effectiveActorState,
              pageUrl,
            });
            if (!pre.allowed) {
              logBlock(effectiveActorState, method, details.resourceType, details.url, pre.reason);
              finish(true);
              return;
            }

            const bodyInfo = inspectUploadDataMetadata(details, maxBodyBytes);
            pendingBodies.set(details.id, bodyInfo);
            // Prune stale pending bodies (>60s)
            const cutoff = Date.now() - 60_000;
            for (const [reqId, info] of pendingBodies.entries()) {
              if (info.createdAt < cutoff) pendingBodies.delete(reqId);
            }
            // Proceed to onBeforeSendHeaders where exact Content-Type header is available
            finish(false);
            return;
          }

          // Non-write requests (GET/HEAD/OPTIONS/WebSocket/ping): decide immediately
          const verdict = policyEngine.evaluate({
            seatId: opts.seatId,
            seatInstanceId,
            principalId: opts.principalId,
            url: details.url,
            method,
            resourceType: details.resourceType,
            actorState: effectiveActorState,
            pageUrl,
            tainted: seatRef?.tainted ?? false,
          });
          if (verdict.decision !== 'ALLOW') {
            logBlock(effectiveActorState, method, details.resourceType, details.url, verdict.ruleId);
            finish(true);
            return;
          }
          finish(false);
        } catch {
          logBlock(undefined, details.method, details.resourceType, details.url, 'before_request_exception');
          finish(true); // Fail-closed on any exception
        } finally {
          clearTimeout(timeout);
        }
      })();
    });

    // Single onBeforeSendHeaders dispatcher per session (enforces exact write policy + Mode 5 UA + ApprovalManager HOLD)
    seatSes.webRequest.onBeforeSendHeaders(
      { urls: ['<all_urls>'] },
      (details: OnBeforeSendHeadersListenerDetails, callback) => {
        let settled = false;
        const finish = (cancel: boolean) => {
          if (settled) return;
          settled = true;
          if (cancel) {
            callback({ cancel: true });
          } else {
            callback({
              cancel: false,
              requestHeaders: sanitizeRequestUaHeaders(details.requestHeaders, uaProfile),
            });
          }
        };

        void (async () => {
          try {
            if (!opts.l4Host.isHealthy() || (seatRef && seatRef.closed)) {
              finish(true);
              return;
            }
            if (details.url === 'about:blank' || (bootstrappingBlank && details.url === bootstrapUrl)) {
              finish(false);
              return;
            }

            const method = details.method.toUpperCase();
            if (!WRITE_METHODS.has(method)) {
              finish(false);
              return;
            }

            // If Chromium retries an already-approved exact request ID (e.g. after 407 proxy auth),
            // allow ONLY if URL & method are identical (prevents 307 same-origin redirect bypass!)
            const existingApproved = approvedRequestTx.get(details.id);
            if (existingApproved) {
              if (existingApproved.url === details.url && existingApproved.method === method) {
                finish(false);
                return;
              }
              approvedRequestTx.delete(details.id);
            }

            let bodyInfo = pendingBodies.get(details.id);
            pendingBodies.delete(details.id);

            // Codex Q3 #5: check Content-Length BEFORE allocating blob via getBlobData in main (with timeout!)
            if (bodyInfo?.deferredBlobUUID) {
              const clRaw = getHeaderCI(details.requestHeaders, 'content-length');
              const cl = clRaw !== undefined ? Number(clRaw) : Number.NaN;
              if (!Number.isInteger(cl) || cl < 0) {
                bodyInfo = { bodyUnreadableReason: 'stream', createdAt: bodyInfo.createdAt };
              } else if (cl > maxBodyBytes) {
                bodyInfo = {
                  bodyBytesLength: cl,
                  bodyUnreadableReason: 'blob_too_large',
                  createdAt: bodyInfo.createdAt,
                };
              } else {
                try {
                  const buf = await getBlobDataWithTimeout(seatSes, bodyInfo.deferredBlobUUID, 5000);
                  if (buf.length > maxBodyBytes) {
                    bodyInfo = {
                      bodyBytesLength: buf.length,
                      bodyUnreadableReason: 'blob_too_large',
                      createdAt: bodyInfo.createdAt,
                    };
                  } else {
                    bodyInfo = {
                      bodyText: buf.toString('utf8'),
                      bodyBytesLength: buf.length,
                      createdAt: bodyInfo.createdAt,
                    };
                  }
                } catch {
                  bodyInfo = { bodyUnreadableReason: 'binary_unknown', createdAt: bodyInfo.createdAt };
                }
              }
            }

            const floorNow = opts.arbiter.getSnapshot(opts.seatId);
            // If handoffInFlight is true, treat as Reconciling immediately so Human write bypass closes (#66 #5)
            const effectiveActorState: SeatState | undefined = seatRef?.handoffInFlight
              ? 'Reconciling'
              : floorNow?.state;
            const verdict = policyEngine.evaluate({
              seatId: opts.seatId,
              seatInstanceId,
              principalId: opts.principalId,
              url: details.url,
              method,
              resourceType: details.resourceType,
              headers: details.requestHeaders,
              bodyText: bodyInfo?.bodyText,
              bodyBytesLength: bodyInfo?.bodyBytesLength,
              bodyUnreadableReason: bodyInfo?.bodyUnreadableReason,
              actorState: effectiveActorState,
              pageUrl: currentPageUrl(),
              tainted: seatRef?.tainted ?? false,
            });

            if (verdict.decision === 'BLOCK') {
              logBlock(effectiveActorState, method, details.resourceType, details.url, verdict.ruleId);
              finish(true);
              return;
            }
            if (verdict.decision === 'ALLOW') {
              finish(false);
              return;
            }

            // HOLD -> bind to single-winner ApprovalManager transaction and present trusted Commit Card.
            // Reject late writes arriving during handoffInFlight / TakingOver / Reconciling / Paused (fail-closed).
            const floor = opts.arbiter.getSnapshot(opts.seatId);
            if (!floor || !seatRef || seatRef.handoffInFlight || (floor.state !== 'Agent' && floor.state !== 'Human')) {
              logBlock(effectiveActorState, method, details.resourceType, details.url, 'hold_rejected_in_state');
              finish(true);
              return;
            }

            const parsedUrl = new URL(details.url);
            // Avoid TDZ if callback were ever triggered synchronously inside hold()
            let heldTxId = '';
            let releasedSyncAllow = false;
            const created = opts.approvalManager.hold(
              {
                principalId: opts.principalId,
                seatId: opts.seatId,
                seatInstanceId,
                epoch: floor.epoch,
                docGen: floor.docGen,
                policyVersion: verdict.policyVersion,
                target: {
                  origin: parsedUrl.origin,
                  method,
                  pathname: parsedUrl.pathname,
                  url: sanitizeUrl(details.url),
                  siteId: verdict.siteId,
                  operationId: verdict.operationId,
                },
                businessFields: verdict.businessFields ?? {},
                summaryText: verdict.summaryText ?? `${method} ${parsedUrl.pathname}`,
                timeoutMs: 45_000,
              },
              (outcome) => {
                if (outcome.allow) {
                  if (heldTxId) {
                    approvedRequestTx.set(details.id, {
                      txId: heldTxId,
                      url: details.url,
                      method,
                    });
                  } else {
                    releasedSyncAllow = true;
                  }
                  finish(false);
                } else {
                  finish(true);
                }
              },
            );
            heldTxId = created.transaction.txId;
            if (releasedSyncAllow) {
              approvedRequestTx.set(details.id, {
                txId: heldTxId,
                url: details.url,
                method,
              });
            }

            seatRef.recentTxIds.push(heldTxId);
            if (seatRef.recentTxIds.length > 50) seatRef.recentTxIds.shift();
            opts.onCommitCardShow(seatRef, created.transaction, created.trustedUiNonce);
          } catch {
            finish(true);
          }
        })();
      },
    );

    seatSes.webRequest.onCompleted({ urls: ['<all_urls>'] }, (details) => {
      pendingBodies.delete(details.id);
      const binding = approvedRequestTx.get(details.id);
      if (binding) {
        approvedRequestTx.delete(details.id);
        const delivered = details.statusCode >= 200 && details.statusCode < 400;
        opts.approvalManager.markDeliveryOutcome(binding.txId, delivered ? 'delivered' : 'unknown');
      }
    });

    seatSes.webRequest.onErrorOccurred({ urls: ['<all_urls>'] }, (details) => {
      pendingBodies.delete(details.id);
      const binding = approvedRequestTx.get(details.id);
      if (binding) {
        approvedRequestTx.delete(details.id);
        opts.approvalManager.markDeliveryOutcome(binding.txId, 'unknown');
      }
    });

    // Step 3: Attach isolated seat views to shared non-activating GlassWindowHost
    if (opts.glassHost.closed || glassWin.isDestroyed()) {
      throw new Error('GlassWindowHost closed during seat initialization');
    }
    const vpBounds = opts.glassHost.getViewportBounds();

    // Step 4: Create isolated seat WebContentsView explicitly bound to `seatSes`
    mark('create_seat_view');
    seatView = new WebContentsView({
      webPreferences: {
        session: seatSes,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        disableDialogs: true,
        backgroundThrottling: false,
      },
    });
    seatView.setVisible(false);
    seatView.webContents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
    // Never spawn untracked popup windows; if a target="_blank" link is allowlisted, navigate inside this seat.
    seatView.webContents.setWindowOpenHandler((details) => {
      const floorState = seatRef?.handoffInFlight
        ? 'Reconciling'
        : opts.arbiter.getSnapshot(opts.seatId)?.state;
      const verdict = policyEngine.evaluate({
        seatId: opts.seatId,
        seatInstanceId,
        principalId: opts.principalId,
        url: details.url,
        method: 'GET',
        resourceType: 'mainFrame',
        actorState: floorState,
        pageUrl: currentPageUrl(),
        tainted: seatRef?.tainted ?? false,
      });
      if (
        verdict.decision === 'ALLOW' &&
        !seatRef?.handoffInFlight &&
        (floorState === 'Agent' || floorState === 'Human') &&
        seatView &&
        !seatView.webContents.isDestroyed()
      ) {
        void seatView.webContents.loadURL(details.url).catch(() => {});
      } else if (seatRef && !seatRef.closed) {
        const blockedHost = extractSafeHostForLog(details.url);
        logBlock(floorState, 'GET', 'windowOpen', details.url, verdict.ruleId);
        opts.onMainFrameBlocked?.(seatRef, {
          host: blockedHost,
          url: details.url,
          reason: verdict.ruleId,
        });
      }
      return { action: 'deny' };
    });

    // Single per-seat L4 proxy 407 authentication handler (never duplicated on app.on('login'))
    seatView.webContents.on('login', (ev, details, authInfo, callback) => {
      if (ev.defaultPrevented) return;
      if (!authInfo.isProxy || !opts.l4Host.isHealthy()) return;
      if (authInfo.host !== l4Addr.host || authInfo.port !== l4Addr.port) return;
      ev.preventDefault();
      let answered = false;
      const reply = (user?: string, pass?: string) => {
        if (answered) return;
        answered = true;
        if (user !== undefined) callback(user, pass);
        else callback();
      };
      if (!details.firstAuthAttempt || seatRef?.closed) {
        console.error(
          `[batonpass:seat:${opts.seatId}] proxy 407 denied (firstAuth=${details.firstAuthAttempt} closed=${Boolean(seatRef?.closed)})`,
        );
        reply();
        return;
      }
      logSeatStage(opts.seatId, `proxy_407_auth (${authInfo.host}:${authInfo.port})`, t0);
      reply(opts.seatId, proxyToken);
    });

    seatView.webContents.on('did-fail-load', (_ev, code, desc, url, isMainFrame) => {
      // -3 ERR_ABORTED occurs normally during SPA/redirect navigation
      if (code === -3) return;
      console.error(
        `[batonpass:seat:${opts.seatId}] seatView did-fail-load (${code} ${desc}) mainFrame=${isMainFrame} url=${sanitizeUrl(url)}`,
      );
      // Surface main-frame airlock/proxy blocks in trusted glass bar (never silent white screen, #79 #1)
      if (
        isMainFrame &&
        seatRef &&
        !seatRef.closed &&
        (code === -20 || code === -130 || code === -111 || code === -336)
      ) {
        const blockedHost = extractSafeHostForLog(url);
        opts.onMainFrameBlocked?.(seatRef, {
          host: blockedHost,
          url,
          reason: `${code} ${desc}`,
        });
      }
    });

    seatView.webContents.on('will-navigate', (ev, targetUrl) => {
      if (targetUrl === 'about:blank') return;
      if (seatRef?.handoffInFlight) {
        ev.preventDefault();
        return;
      }
      const floorState = opts.arbiter.getSnapshot(opts.seatId)?.state;
      const verdict = policyEngine.evaluate({
        seatId: opts.seatId,
        seatInstanceId,
        principalId: opts.principalId,
        url: targetUrl,
        method: 'GET',
        resourceType: 'mainFrame',
        actorState: floorState,
        pageUrl: currentPageUrl(),
        tainted: seatRef?.tainted ?? false,
      });
      if (verdict.decision !== 'ALLOW') {
        ev.preventDefault();
        if (seatRef && !seatRef.closed) {
          const blockedHost = extractSafeHostForLog(targetUrl);
          logBlock(floorState, 'GET', 'mainFrame', targetUrl, verdict.ruleId);
          opts.onMainFrameBlocked?.(seatRef, {
            host: blockedHost,
            url: targetUrl,
            reason: verdict.ruleId,
          });
        }
      }
    });

    glassWin.contentView.addChildView(seatView);
    seatView.setBounds(vpBounds);

    // Bootstrap empty local renderer context BEFORE attaching CDP debugger so sendCommand never hangs
    mark('load_seat_bootstrap_blank');
    await withTimeout(seatView.webContents.loadURL(bootstrapUrl), 8000, 'load seat bootstrap blank');
    bootstrappingBlank = false;

    // Step 5: Create transparent membrane WebContentsView ABOVE seatView (shares batonpass://ui renderer)
    mark('load_membrane_html');
    membraneView = new WebContentsView({
      webPreferences: {
        preload: preloadPath('membrane-preload.cjs'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
    membraneView.setVisible(false);
    membraneView.webContents.on('preload-error', (_ev, p, err) => {
      console.error(`[batonpass:seat:${opts.seatId}] membrane preload-error (${p}):`, err);
    });
    membraneView.webContents.on('did-fail-load', (_ev, code, desc, url) => {
      console.error(`[batonpass:seat:${opts.seatId}] membrane did-fail-load (${code} ${desc}) url=${url}`);
    });
    membraneView.setBackgroundColor('#00000000');
    glassWin.contentView.addChildView(membraneView);
    membraneView.setBounds(vpBounds);
    await withTimeout(membraneView.webContents.loadURL(`${BATONPASS_UI_ORIGIN}/membrane.html`), 8000, 'load membrane.html');

    // Step 6: Create trusted Commit Card overlay ABOVE membraneView (hidden until HOLD)
    mark('load_commit_card_html');
    commitCardView = new WebContentsView({
      webPreferences: {
        preload: preloadPath('commit-card-preload.cjs'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
    commitCardView.setVisible(false);
    commitCardView.webContents.on('preload-error', (_ev, p, err) => {
      console.error(`[batonpass:seat:${opts.seatId}] commit-card preload-error (${p}):`, err);
    });
    commitCardView.webContents.on('did-fail-load', (_ev, code, desc, url) => {
      console.error(`[batonpass:seat:${opts.seatId}] commit-card did-fail-load (${code} ${desc}) url=${url}`);
    });
    commitCardView.setBackgroundColor('#00000000');
    glassWin.contentView.addChildView(commitCardView);
    commitCardView.setBounds(vpBounds);
    await withTimeout(
      commitCardView.webContents.loadURL(`${BATONPASS_UI_ORIGIN}/commit-card.html`),
      8000,
      'load commit-card.html',
    );
    commitCardView.setVisible(false);

    const sv = seatView;
    const mv = membraneView;
    const cv = commitCardView;

    // Step 7: Attach CDP debugger, clipboard guard, Mode-5 UA override, file chooser deny, and focus emulation BEFORE first external nav
    mark('cdp_attach_and_guardrails');
    const dbg = sv.webContents.debugger;
    dbg.attach('1.3');
    await withTimeout(installClipboardGuard(dbg), 5000, 'installClipboardGuard');
    await withTimeout(applyCdpUserAgentOverride(dbg, uaProfile), 5000, 'Emulation.setUserAgentOverride');
    await withTimeout(
      dbg.sendCommand('Page.setInterceptFileChooserDialog', { enabled: true }),
      5000,
      'Page.setInterceptFileChooserDialog',
    );
    await withTimeout(
      dbg.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true }),
      5000,
      'Emulation.setFocusEmulationEnabled',
    );

    const isOpenWeb = opts.policyConfig.mode === 'open-web';
    const driver = new SeatCdpDriver({
      seatId: opts.seatId,
      seatInstanceId,
      webContents: sv.webContents,
      arbiter: opts.arbiter,
      isUrlAllowedForNavigate: (url: string) => {
        const floorState = opts.arbiter.getSnapshot(opts.seatId)?.state;
        const v = policyEngine.evaluate({
          seatId: opts.seatId,
          seatInstanceId,
          principalId: opts.principalId,
          url,
          method: 'GET',
          resourceType: 'mainFrame',
          actorState: floorState,
          pageUrl: currentPageUrl(),
          tainted: seatRef?.tainted ?? false,
        });
        return v.decision === 'ALLOW' ? { ok: true } : { ok: false, reason: `${v.ruleId}: ${v.reason}` };
      },
      onAgentCursor: (ev) => {
        if (seatRef && !seatRef.closed) {
          opts.onAgentCursor(seatRef, ev);
        }
      },
      ...(isOpenWeb
        ? {
            preClickGate: async (info, ctx) => {
              const assessment = assessPreClickRisk(info);
              if (!assessment.risky) {
                return { allow: true };
              }
              const floor = opts.arbiter.getSnapshot(opts.seatId);
              if (
                !floor ||
                !seatRef ||
                seatRef.closed ||
                seatRef.handoffInFlight ||
                floor.state !== 'Agent' ||
                floor.epoch !== ctx.epoch ||
                (ctx.docGen !== undefined && floor.docGen !== ctx.docGen)
              ) {
                return { allow: false, reason: 'Seat is not in matching Agent state for pre-click approval' };
              }

              // Capture bounded non-sensitive form snapshot summary directly (captureFormSnapshot does not enter driver queue)
              const formSnap = await withTimeout(
                seatRef.driver.captureFormSnapshot(floor.docGen),
                1500,
                'stage_a_form_snapshot',
              ).catch(() => null);

              const floorNow = opts.arbiter.getSnapshot(opts.seatId);
              if (
                !floorNow ||
                seatRef.closed ||
                seatRef.handoffInFlight ||
                floorNow.state !== 'Agent' ||
                floorNow.epoch !== ctx.epoch ||
                (ctx.docGen !== undefined && floorNow.docGen !== ctx.docGen)
              ) {
                return { allow: false, reason: 'Seat context changed before Stage A HOLD' };
              }

              const target = parsePageTargetSafe(currentPageUrl() ?? '');
              const businessFields = buildPreClickBusinessFields(info, assessment, formSnap);
              const activeSeat = seatRef;

              return await new Promise((resolve) => {
                let heldTxId = '';
                const created = opts.approvalManager.hold(
                  {
                    principalId: opts.principalId,
                    seatId: opts.seatId,
                    seatInstanceId,
                    epoch: floorNow.epoch,
                    docGen: floorNow.docGen,
                    policyVersion: policyEngine.policyVersion,
                    target: {
                      origin: target.origin,
                      method: 'CLICK',
                      pathname: target.pathname,
                      url: target.url,
                      operationId: 'stage_a.pre_click',
                    },
                    businessFields,
                    summaryText: assessment.displayAction,
                    // Strictly < 30s MCP bridge requestTimeoutMs to prevent orphan post-timeout clicks (#89 #3)
                    timeoutMs: 25_000,
                  },
                  (outcome) => {
                    resolve({
                      allow: outcome.allow,
                      held: true,
                      reason: outcome.allow ? undefined : `Stage A pre-click denied (${outcome.reason})`,
                      ...(outcome.allow
                        ? {
                            onDispatched: (delivery) => {
                              if (heldTxId) opts.approvalManager.markDeliveryOutcome(heldTxId, delivery);
                            },
                          }
                        : {}),
                    });
                  },
                );
                heldTxId = created.transaction.txId;
                activeSeat.recentTxIds.push(heldTxId);
                if (activeSeat.recentTxIds.length > 50) activeSeat.recentTxIds.shift();
                opts.onCommitCardShow(activeSeat, created.transaction, created.trustedUiNonce);
              });
            },
          }
        : {}),
    });

    // Register seat in FloorArbiter BEFORE loading page so HOLD/nav hooks are active immediately
    opts.arbiter.registerSeat({
      seatId: opts.seatId,
      seatInstanceId,
      principalId: opts.principalId,
      initialState: 'Agent',
    });
    arbiterRegistered = true;

    const managed: ManagedSeat = {
      seatId: opts.seatId,
      seatInstanceId,
      principalId: opts.principalId,
      partitionName,
      proxyToken,
      title: opts.title,
      autoTitle: Boolean(opts.autoTitle),
      ses: seatSes,
      policyEngine,
      glassHost: opts.glassHost,
      window: glassWin,
      seatView: sv,
      membraneView: mv,
      commitCardView: cv,
      driver,
      tainted: false,
      baselineSnapshot: null,
      lastMembraneSeq: 0,
      recentTxIds: [],
      activeCommitTxId: null,
      commitCardQueue: [],
      lastAckedDeltaSummary: null,
      agentActionText: null,
      lastBlockedHost: null,
      lastBlockedUrl: null,
      handoffInFlight: false,
      pendingBodies,
      approvedRequestTx,
      closed: false,
    };
    seatRef = managed;
    // Register seat in manager maps & activate tab BEFORE first navigation so proxy 407 auth & IPC lookup work immediately
    opts.onSeatRegistered(managed);
    managerRegistered = true;

    // Debugger detach -> pause seat immediately (Codex Q3 #1)
    dbg.on('detach', (_ev, reason) => {
      if (!managed.closed) {
        opts.onSeatDebuggerDetached(managed, reason);
      }
    });

    // Main-frame navigation -> bump docGen, clear prior blocked-host banner & cancel stale holds
    sv.webContents.on('did-navigate', () => {
      if (!managed.closed) {
        managed.lastBlockedHost = null;
        managed.lastBlockedUrl = null;
        opts.arbiter.bumpDocGen(managed.seatId);
        opts.onSeatStatePush(managed);
      }
    });

    // SPA in-page route updates (GitHub Turbo, Notion, Figma) -> refresh address bar & nav history state
    sv.webContents.on('did-navigate-in-page', (_ev, _url, isMainFrame) => {
      if (isMainFrame && !managed.closed) {
        opts.onSeatStatePush(managed);
      }
    });

    // Update auto-titled tabs cleanly once a real page sets document.title
    sv.webContents.on('page-title-updated', (_ev, pageTitle) => {
      if (!managed.closed && managed.autoTitle && pageTitle && !pageTitle.startsWith('data:')) {
        const clean = pageTitle.trim().slice(0, 26);
        if (clean) {
          managed.title = clean;
          opts.onSeatStatePush(managed);
        }
      }
    });

    // Wait for membrane compositor frame readiness (with bounded fallback so occluded/inactive panels never stall)
    mark('membrane_raf_ready');
    await withTimeout(
      mv.webContents.executeJavaScript(
        'new Promise(r => { const t = setTimeout(r, 500); requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(t); r(); })); })',
      ),
      2000,
      'membrane rAF readiness',
    ).catch(() => {});

    // Navigate to initial URL after ALL guardrails are active
    if (opts.initialUrl) {
      mark('load_initial_url');
      await withTimeout(sv.webContents.loadURL(opts.initialUrl), 22_000, `load initialUrl (${opts.initialUrl})`);
      // Clear bootstrap `data:` entry from navigationHistory so Back button stays cleanly disabled (#66 #6)
      try {
        if (!sv.webContents.isDestroyed()) {
          sv.webContents.navigationHistory.clear();
        }
      } catch {}
      mark('capture_initial_baseline');
      const snap = opts.arbiter.getSnapshot(managed.seatId);
      if (!managed.closed && snap && snap.state === 'Agent') {
        const initSnap = await managed.driver.captureFormSnapshot(snap.docGen);
        const postSnap = opts.arbiter.getSnapshot(managed.seatId);
        if (!managed.closed && postSnap && postSnap.state === 'Agent' && postSnap.epoch === snap.epoch && postSnap.docGen === snap.docGen) {
          managed.baselineSnapshot = initSnap;
        }
      }
    }

    mark('seat_ready');
    opts.onSeatStatePush(managed);
    return managed;
  } catch (err) {
    console.error(
      `[batonpass:seat:${opts.seatId}] init failed at stage=${stage} (+${Date.now() - t0}ms):`,
      err instanceof Error ? err.message : err,
    );
    // Full rollback on initialization failure (no leaked L4 grant, arbiter entry, views, or window)
    if (seatRef) {
      seatRef.closed = true;
      seatRef.driver.markDisposed();
      seatRef.commitCardQueue.length = 0;
    }
    try { opts.approvalManager.cancelForSeat(opts.seatId, 'seat_closed'); } catch {}
    if (managerRegistered) {
      try { opts.onSeatRollback(opts.seatId); } catch {}
    }
    if (arbiterRegistered) {
      try { opts.arbiter.unregisterSeat(opts.seatId); } catch {}
    }
    try { await opts.l4Host.revokeSeat(opts.seatId, seatInstanceId); } catch {}
    try {
      if (seatView) {
        if (!glassWin.isDestroyed()) {
          try { glassWin.contentView.removeChildView(seatView); } catch {}
        }
        if (!seatView.webContents.isDestroyed()) {
          if (seatView.webContents.debugger.isAttached()) seatView.webContents.debugger.detach();
          seatView.webContents.close();
        }
      }
    } catch {}
    try {
      if (membraneView) {
        if (!glassWin.isDestroyed()) {
          try { glassWin.contentView.removeChildView(membraneView); } catch {}
        }
        if (!membraneView.webContents.isDestroyed()) membraneView.webContents.close();
      }
    } catch {}
    try {
      if (commitCardView) {
        if (!glassWin.isDestroyed()) {
          try { glassWin.contentView.removeChildView(commitCardView); } catch {}
        }
        if (!commitCardView.webContents.isDestroyed()) commitCardView.webContents.close();
      }
    } catch {}
    if (ses) {
      try { await ses.closeAllConnections(); } catch {}
      try { await ses.clearData(); } catch {}
      try { await ses.clearAuthCache(); } catch {}
    }
    throw err;
  }
}

export function getWebContentsUrlSafe(wc: WebContents): string {
  return wc.isDestroyed() ? '' : sanitizeUrl(wc.getURL());
}
