import net from 'node:net';
import type { SeatPolicyConfig, SeatPolicyMode, SeatState } from '@batonpass/protocol';
import {
  isSameSiteHost,
  isValidHostPattern,
  normalizeHostname,
  PolicyEngine,
} from '@batonpass/policy';

/**
 * Fast fail-closed pre-filter executed in `webRequest.onBeforeRequest` BEFORE buffering upload bytes
 * and BEFORE Chromium opens a TCP/TLS CONNECT tunnel for disallowed write targets (#66 #4 / #79 #2).
 *
 * Delegates directly to `PolicyEngine.isWritePrecheckAllowed` so there is a single authoritative
 * policy implementation across `packages/policy` and `apps/batonpass` (zero rule drift).
 */
export function evaluateWritePrecheck(params: {
  url: string;
  method: string;
  resourceType?: string;
  policyEngine?: PolicyEngine;
  policyConfig?: SeatPolicyConfig;
  actorState?: SeatState;
  pageUrl?: string;
}): { allowed: boolean; reason: string } {
  if (params.resourceType === 'ping') {
    return { allowed: false, reason: 'deny-beacon-ping' };
  }
  const engine = params.policyEngine ?? (params.policyConfig ? new PolicyEngine(params.policyConfig) : null);
  if (!engine) {
    return { allowed: false, reason: 'missing-policy-engine' };
  }
  const res = engine.isWritePrecheckAllowed(params.url, params.actorState, params.pageUrl);
  return { allowed: res.allowed, reason: res.reason };
}

export function canPreAllowWriteInBeforeRequest(params: {
  url: string;
  method: string;
  resourceType?: string;
  policyEngine?: PolicyEngine;
  policyConfig?: SeatPolicyConfig;
  actorState?: SeatState;
  pageUrl?: string;
}): boolean {
  return evaluateWritePrecheck(params).allowed;
}

/**
 * Validates that a hostname eligible for Human-only temporary session allowlisting (`[放行此域]`)
 * is a strict multi-label public DNS hostname — never an IP literal, wildcard, loopback,
 * `.local`/`.internal`, or Clash fake-IP.
 */
export function isPublicHostnameForSessionAllow(rawHost: string): string | null {
  const host = normalizeHostname(rawHost);
  if (!host || host.includes('*') || host.includes(':')) return null;
  if (net.isIP(host) !== 0) return null;
  if (!isValidHostPattern(host)) return null;
  const labels = host.split('.');
  if (labels.length < 2) return null;
  const tld = labels[labels.length - 1]!;
  // Reject numeric TLDs (blocks shorthand IPv4 like `127.1` / octal `0177.0.0.1`)
  if (/^\d+$/.test(tld)) return null;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    tld === 'local' ||
    tld === 'internal' ||
    tld === 'lan' ||
    tld === 'home' ||
    tld === 'arpa'
  ) {
    return null;
  }
  return host;
}

export interface NullWcProxyAuthSeatCandidate {
  seatId: string;
  principalId: string;
  osProcessId: number | null;
  pageUrl?: string;
  isAllowlisted: () => boolean;
}

function tryParseHttpUrl(rawUrl?: string): URL | null {
  if (!rawUrl) return null;
  try {
    const u = new URL(rawUrl);
    if (u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'ws:' || u.protocol === 'wss:') {
      return u;
    }
    return null;
  } catch {
    return null;
  }
}

function pickUniqueOrSamePrincipalActive<T extends NullWcProxyAuthSeatCandidate>(
  matches: ReadonlyArray<T>,
  activeSeatId: string | null,
): T | null {
  if (matches.length === 0) return null;
  if (matches.length === 1) return matches[0]!;
  const firstPrincipal = matches[0]!.principalId;
  if (!matches.every((m) => m.principalId === firstPrincipal)) {
    // Refuse cross-principal ambiguity (fail-closed)
    return null;
  }
  if (!activeSeatId) return null;
  return matches.find((m) => m.seatId === activeSeatId) ?? null;
}

/**
 * Selects the owning seat for a null-`webContents` proxy 407 auth event (ServiceWorker/SharedWorker)
 * without leaking another tab's or another principal's `proxyToken` (#89 #4).
 *
 * 1. Exact renderer OS process ID match (unique).
 * 2. Exact origin match against `seat.pageUrl` (unique, or same-principal active tab).
 * 3. Same eTLD+1 site match against `seat.pageUrl` (unique, or same-principal active tab).
 * 4. In `open-web` mode: FAIL-CLOSED (`null`) if neither origin nor eTLD+1 matches!
 *    In `strict` mode: fall back to allowlisted seat if unique or same-principal active tab.
 */
export function selectSeatForNullWebContentsProxyAuth<T extends NullWcProxyAuthSeatCandidate>(params: {
  requestUrl: string;
  requestPid: number;
  policyMode: SeatPolicyMode;
  activeSeatId: string | null;
  seats: ReadonlyArray<T>;
}): T | null {
  if (params.requestPid > 0) {
    const pidMatches = params.seats.filter(
      (s) => s.osProcessId !== null && s.osProcessId === params.requestPid,
    );
    if (pidMatches.length === 1) {
      return pidMatches[0]!;
    }
  }

  const allowlisted = params.seats.filter((s) => s.isAllowlisted());
  if (allowlisted.length === 0) return null;

  const reqUrl = tryParseHttpUrl(params.requestUrl);
  if (reqUrl) {
    const originMatches = allowlisted.filter((s) => {
      const pageParsed = tryParseHttpUrl(s.pageUrl);
      return pageParsed !== null && pageParsed.origin === reqUrl.origin;
    });
    if (originMatches.length > 0) {
      return pickUniqueOrSamePrincipalActive(originMatches, params.activeSeatId);
    }

    const siteMatches = allowlisted.filter((s) => {
      const pageParsed = tryParseHttpUrl(s.pageUrl);
      return pageParsed !== null && isSameSiteHost(reqUrl.hostname, pageParsed.hostname);
    });
    if (siteMatches.length > 0) {
      return pickUniqueOrSamePrincipalActive(siteMatches, params.activeSeatId);
    }
  }

  // In open-web mode, isUrlAllowlisted() is true for all public hosts: NEVER guess across unrelated tabs!
  if (params.policyMode === 'open-web') {
    return null;
  }
  return pickUniqueOrSamePrincipalActive(allowlisted, params.activeSeatId);
}
