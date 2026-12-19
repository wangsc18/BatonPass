import net from 'node:net';

const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function normalizeHostname(raw: string): string {
  let h = raw.trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) {
    h = h.slice(1, -1);
  }
  // Strip ALL trailing DNS dots (prevents `github.com..` bypass)
  h = h.replace(/\.+$/, '');
  return h;
}

/**
 * Validates an allowed-host pattern:
 * - Exact IP literal or valid DNS hostname (e.g. `"github.com"`, `"127.0.0.1"`).
 * - Strict leading single-wildcard DNS pattern `"*.<domain>"` where `<domain>` has at least
 *   2 valid DNS labels (e.g. `"*.githubusercontent.com"`, `"*.notion.site"`).
 * - Rejects bare `"*"`, TLD wildcards (`"*.com"`), embedded wildcards (`"api.*.com"`),
 *   prefix-less wildcards (`"*github.com"`), empty labels (`".."`), or wildcards over IPs.
 */
export function isValidHostPattern(rawPattern: string): boolean {
  const p = normalizeHostname(rawPattern);
  if (!p || /[\s/\\@?#]/.test(p)) return false;

  if (p.includes('*')) {
    if (p.includes(':') || !p.startsWith('*.')) return false;
    const base = p.slice(2);
    if (!base || base.includes('*') || net.isIP(base) !== 0) return false;
    const labels = base.split('.');
    // Require at least 2 labels after `*.` (forbids `*.com`, `*.io`, etc.)
    if (labels.length < 2) return false;
    return labels.every((lbl) => DNS_LABEL_RE.test(lbl));
  }

  if (net.isIP(p) !== 0) return true;
  if (p.includes(':')) return false;
  const labels = p.split('.');
  return labels.length >= 1 && labels.every((lbl) => DNS_LABEL_RE.test(lbl));
}

/**
 * Strict host matcher shared between L7 PolicyEngine and L4GateServer.
 *
 * Examples for `pattern = "*.github.com"`:
 * - `"api.github.com"`        -> true
 * - `"a.b.github.com"`        -> true
 * - `"github.com"`            -> false (bare apex does NOT match `*.`)
 * - `"evilgithub.com"`        -> false
 * - `"github.com.evil.com"`   -> false
 * - `".github.com"`           -> false (empty label)
 * - `"a..github.com"`         -> false (empty label)
 */
export function matchesAllowedHost(rawHost: string, rawPattern: string): boolean {
  if (!isValidHostPattern(rawPattern)) return false;
  const host = normalizeHostname(rawHost);
  const pattern = normalizeHostname(rawPattern);
  if (!host || /[\s/\\@?#*]/.test(host)) return false;
  if (net.isIP(host) === 0 && host.includes(':')) return false;

  if (!pattern.startsWith('*.')) {
    return host === pattern;
  }

  // Wildcard patterns NEVER match IP literals
  if (net.isIP(host) !== 0) return false;

  const base = pattern.slice(2);
  const suffix = '.' + base;
  if (!host.endsWith(suffix)) return false;

  const sub = host.slice(0, host.length - suffix.length);
  if (!sub || sub.startsWith('.') || sub.endsWith('.') || sub.includes('..')) {
    return false;
  }
  const subLabels = sub.split('.');
  return subLabels.every((lbl) => DNS_LABEL_RE.test(lbl));
}

export function matchesAnyHostPattern(rawHost: string, patterns: readonly string[]): boolean {
  return patterns.some((p) => matchesAllowedHost(rawHost, p));
}

const LOCAL_RESERVED_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.lan',
  '.home.arpa',
  '.localdomain',
  '.arpa',
];

/**
 * Common two-label public suffixes (ccTLDs + multi-tenant SaaS hosting) so eTLD+1
 * same-site checks neither collapse distinct UK/CN/JP domains nor allow cross-tenant
 * exfiltration across `*.github.io` / `*.vercel.app` / `*.cloudfront.net`.
 */
const MULTI_PART_PUBLIC_SUFFIXES = new Set([
  // Common ccTLD 2nd-level domains
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'net.uk', 'ltd.uk', 'plc.uk',
  'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'ac.cn',
  'com.hk', 'org.hk', 'edu.hk', 'gov.hk', 'net.hk',
  'com.tw', 'org.tw', 'edu.tw', 'gov.tw', 'net.tw',
  'co.jp', 'ne.jp', 'or.jp', 'ac.jp', 'go.jp', 'ed.jp',
  'co.kr', 'or.kr', 'go.kr', 'ac.kr', 'ne.kr',
  'com.sg', 'org.sg', 'edu.sg', 'gov.sg',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au',
  'co.nz', 'net.nz', 'org.nz', 'govt.nz', 'ac.nz',
  'co.in', 'net.in', 'org.in', 'gov.in', 'ac.in', 'edu.in',
  'com.br', 'net.br', 'org.br', 'gov.br', 'edu.br',
  'co.za', 'org.za', 'gov.za', 'ac.za',
  'co.il', 'org.il', 'ac.il', 'gov.il',
  'com.tr', 'org.tr', 'edu.tr', 'gov.tr',
  'com.mx', 'org.mx', 'gob.mx', 'edu.mx',
  'com.ar', 'org.ar', 'gov.ar',
  'co.id', 'or.id', 'go.id', 'ac.id',
  'com.my', 'org.my', 'gov.my', 'edu.my',
  'co.th', 'or.th', 'go.th', 'ac.th',
  'com.vn', 'org.vn', 'gov.vn', 'edu.vn',
  'com.ph', 'org.ph', 'gov.ph',
  'com.ua', 'org.ua', 'gov.ua',
  'com.pl', 'net.pl', 'org.pl',
  'com.es', 'org.es', 'gob.es',
  // Multi-tenant SaaS / CDN hosting domains (tenant isolation boundary)
  'github.io',
  'vercel.app',
  'netlify.app',
  'pages.dev',
  'workers.dev',
  'cloudfront.net',
  'herokuapp.com',
  'appspot.com',
  'web.app',
  'firebaseapp.com',
  'r2.dev',
  's3.amazonaws.com',
]);

/**
 * Returns true iff `rawHost` is a valid public DNS hostname (shared by L7 PolicyEngine & L4GateServer).
 * Strictly rejects:
 * - Wildcards (`*`, `*.com`)
 * - All IPv4/IPv6 literals (incl. `127.0.0.1`, `198.18.0.1`, `::1`, `::ffff:198.18.0.1`, `64:ff9b::c612:1`)
 * - Shorthand/octal/hex numeric IPv4 forms (`127.1`, `0177.0.0.1`, `0x7f.0.0.1`) via ICANN non-numeric TLD check
 * - Single-label hostnames (`localhost`, `intranet`) and reserved local suffixes (`.localhost`, `.local`, `.internal`, `.lan`, `.home.arpa`, `.localdomain`, `.arpa`)
 */
export function isPublicDnsHostname(rawHost: string): boolean {
  const host = normalizeHostname(rawHost);
  if (!host || host.length > 253 || /[\s/\\@:?#*\0]/.test(host)) return false;
  if (net.isIP(host) !== 0) return false;
  if (host === 'localhost' || LOCAL_RESERVED_SUFFIXES.some((s) => host.endsWith(s))) {
    return false;
  }
  const labels = host.split('.');
  if (labels.length < 2) return false;
  if (!labels.every((lbl) => DNS_LABEL_RE.test(lbl))) return false;
  const tld = labels[labels.length - 1]!;
  if (!/^[a-z]{2,63}$/.test(tld) && !/^xn--[a-z0-9-]{2,59}$/.test(tld)) {
    return false;
  }
  return true;
}

/**
 * Computes the registrable domain (eTLD+1) of a public DNS hostname,
 * handling common 2-label ccTLDs (`.co.uk`, `.com.cn`, `.co.jp`, etc.)
 * and multi-tenant hosting suffixes (`github.io`, `vercel.app`, `cloudfront.net`).
 * Returns `null` for non-public hosts, IPs, or bare public suffixes (e.g. `co.uk`).
 */
export function getRegistrableDomain(rawHost: string): string | null {
  const host = normalizeHostname(rawHost);
  if (!isPublicDnsHostname(host)) return null;
  const labels = host.split('.');
  if (labels.length === 2) {
    if (MULTI_PART_PUBLIC_SUFFIXES.has(host)) return null;
    return host;
  }
  const last2 = labels.slice(-2).join('.');
  if (MULTI_PART_PUBLIC_SUFFIXES.has(last2)) {
    if (labels.length < 3) return null;
    return labels.slice(-3).join('.');
  }
  return last2;
}

/**
 * Returns true iff two hostnames share the same registrable domain (eTLD+1).
 */
export function isSameSiteHost(hostA: string, hostB: string): boolean {
  const regA = getRegistrableDomain(hostA);
  const regB = getRegistrableDomain(hostB);
  return regA !== null && regA === regB;
}

/**
 * Strict path matcher blocking `..` traversal segments.
 * Supports:
 * - Exact pathname (`"/api/v3/getPublicPageData"`)
 * - Prefix wildcard (`"/api/v3/loadCachedPageChunk*"`)
 * - Single-segment wildcards (`"/api/file/<star>/comments"`, `"/<star>/<star>/issues"`)
 */
export function matchesPathPattern(pathname: string, pattern: string): boolean {
  if (!pathname.startsWith('/') || !pattern.startsWith('/')) return false;
  // Decode percent-encoded dots defensively to block `/%2e%2e/` traversal
  let decoded = pathname;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return false;
  }
  if (decoded.includes('\\') || decoded.includes('\0')) return false;
  const rawSegs = pathname.split('/');
  const decSegs = decoded.split('/');
  // Reject path traversal and encoded slash smuggling (`%2F` creating extra decoded segments)
  if (
    decSegs.length !== rawSegs.length ||
    rawSegs.includes('..') ||
    decSegs.includes('..') ||
    rawSegs.includes('.') ||
    decSegs.includes('.')
  ) {
    return false;
  }

  if (!pattern.includes('*')) {
    return pathname === pattern;
  }

  // Prefix wildcard within a single segment (e.g. `/api/v3/loadCachedPageChunk*`)
  if (pattern.endsWith('*') && !pattern.endsWith('/*') && pattern.indexOf('*') === pattern.length - 1) {
    const prefix = pattern.slice(0, -1);
    return pathname.startsWith(prefix) && !pathname.slice(prefix.length).includes('/');
  }

  const patSegs = pattern.split('/');
  // Trailing `/*` matches 1+ non-empty segments
  if (patSegs[patSegs.length - 1] === '*') {
    const fixedPat = patSegs.slice(0, -1);
    if (rawSegs.length < patSegs.length) return false;
    for (let i = 0; i < fixedPat.length; i += 1) {
      const pSeg = fixedPat[i]!;
      const rSeg = rawSegs[i]!;
      if (pSeg === '*') {
        if (!rSeg) return false;
      } else if (pSeg !== rSeg) {
        return false;
      }
    }
    return rawSegs.slice(fixedPat.length).every((s) => s.length > 0);
  }

  if (rawSegs.length !== patSegs.length) return false;
  for (let i = 0; i < patSegs.length; i += 1) {
    const pSeg = patSegs[i]!;
    const rSeg = rawSegs[i]!;
    if (pSeg === '*') {
      if (!rSeg) return false;
    } else if (pSeg !== rSeg) {
      return false;
    }
  }
  return true;
}
