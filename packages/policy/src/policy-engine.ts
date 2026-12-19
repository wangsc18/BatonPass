import type {
  BusinessFields,
  BusinessFieldValue,
  L4AllowTarget,
  PolicyDecision,
  PolicyRequestContext,
  SeatPolicyConfig,
  SeatState,
  SitePolicyRule,
  SiteWriteEndpoint,
} from '@batonpass/protocol';
import {
  isPublicDnsHostname,
  isSameSiteHost,
  isValidHostPattern,
  matchesAnyHostPattern,
  matchesPathPattern,
  normalizeHostname,
} from './host-match.js';
import { HUMAN_WRITABLE_HOSTS_BY_SITE } from './site-packs.js';

export const DEFAULT_MAX_INSPECTABLE_BODY_BYTES = 256 * 1024; // 256 KiB

export function createDefaultDenyPolicy(policyVersion = 'deny-all-v1'): SeatPolicyConfig {
  return {
    policyVersion,
    sites: [],
    allowWebSockets: false,
    maxInspectableBodyBytes: DEFAULT_MAX_INSPECTABLE_BODY_BYTES,
  };
}

/**
 * Controlled Week-1 Quote Demo policy: ONLY allows the specified local quote origin.
 * Read endpoints: GET/HEAD/OPTIONS on `/quote`, `/`, `/assets/`.
 * Write endpoint: POST `/quote/submit` with exact allowlisted business fields -> HOLD.
 */
export function createQuoteDemoPolicy(
  quoteOrigin: string,
  policyVersion = 'quote-demo-v1',
): SeatPolicyConfig {
  const normalizedOrigin = new URL(quoteOrigin).origin;
  return {
    policyVersion,
    allowWebSockets: false,
    maxInspectableBodyBytes: DEFAULT_MAX_INSPECTABLE_BODY_BYTES,
    sites: [
      {
        siteId: 'controlled-quote-demo',
        allowedOrigins: [normalizedOrigin],
        readEndpoints: [
          { method: 'GET', pathPrefix: '/' },
          { method: 'HEAD', pathPrefix: '/' },
          { method: 'OPTIONS', pathPrefix: '/' },
        ],
        writeEndpoints: [
          {
            operationId: 'quote.submit',
            method: 'POST',
            pathname: '/quote/submit',
            contentTypes: [
              'application/json',
              'application/x-www-form-urlencoded',
            ],
            allowedFields: ['customer', 'item', 'amount', 'note'],
            requiredFields: ['customer', 'item', 'amount'],
            risk: 'R3',
            summaryPrefix: 'Submit Quote',
          },
        ],
      },
    ],
  };
}

/**
 * Derive exact + strict-wildcard L4 host:port allow targets from a SeatPolicyConfig
 * so L4 and L7 never drift. Invalid patterns (e.g. bare "*" or "*.com") are skipped.
 */
export function deriveL4AllowTargets(config: SeatPolicyConfig): L4AllowTarget[] {
  const seen = new Set<string>();
  const targets: L4AllowTarget[] = [];

  const pushTarget = (host: string, port: number, protocol: 'http' | 'connect') => {
    const normHost = normalizeHostname(host);
    if (!isValidHostPattern(normHost)) return;
    const key = `${normHost}:${port}:${protocol}`;
    if (seen.has(key)) return;
    seen.add(key);
    targets.push({ host: normHost, port, protocols: [protocol] });
  };

  for (const site of config.sites) {
    for (const origin of site.allowedOrigins) {
      const u = new URL(origin);
      const port = u.port
        ? Number(u.port)
        : u.protocol === 'https:'
          ? 443
          : 80;
      pushTarget(u.hostname, port, u.protocol === 'https:' ? 'connect' : 'http');
    }

    const hosts = site.allowedHosts ?? [];
    if (hosts.length > 0) {
      const schemes = site.allowedSchemes ?? ['https', 'http'];
      const explicitPorts = site.allowedPorts;
      for (const hostPat of hosts) {
        if (!isValidHostPattern(hostPat)) continue;
        for (const scheme of schemes) {
          const ports =
            explicitPorts && explicitPorts.length > 0
              ? explicitPorts
              : [scheme === 'https' ? 443 : 80];
          for (const port of ports) {
            pushTarget(hostPat, port, scheme === 'https' ? 'connect' : 'http');
          }
        }
      }
    }
  }
  return targets;
}

/**
 * Derive explicit host denylist entries from a SeatPolicyConfig (e.g. tracking subdomains
 * carved out of a broader wildcard like `*.figma.com`).
 */
export function deriveL4DeniedHosts(config: SeatPolicyConfig): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const pushDenied = (pat: string) => {
    const norm = normalizeHostname(pat);
    if (!isValidHostPattern(norm) || seen.has(norm)) return;
    seen.add(norm);
    out.push(norm);
  };
  for (const pat of config.deniedHosts ?? []) {
    pushDenied(pat);
  }
  for (const site of config.sites) {
    for (const pat of site.deniedHosts ?? []) {
      pushDenied(pat);
    }
  }
  return out;
}

/**
 * Computes Shannon entropy in bits/char (used by `open-web` cross-site GET exfiltration guard).
 */
export function computeShannonEntropy(str: string): number {
  if (!str) return 0;
  const counts = new Map<string, number>();
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i]!;
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  let entropy = 0;
  const len = str.length;
  for (const count of counts.values()) {
    const p = count / len;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

const EXFIL_SECRET_TOKEN_RE =
  /(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|gho_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|AKIA[0-9A-Z]{16})/;

const EXFIL_SENSITIVE_QUERY_KEY_RE =
  /^(?:password|passwd|pwd|secret|api[-_]?key|access[-_]?token|id[-_]?token|refresh[-_]?token|private[-_]?key|auth[-_]?token|authorization|cookie|session[-_]?id|bearer)$/i;

const SIGNED_ASSET_PARAM_KEYS = new Set([
  'x-amz-algorithm',
  'x-amz-credential',
  'x-amz-date',
  'x-amz-expires',
  'x-amz-signature',
  'x-amz-signedheaders',
  'x-amz-security-token',
  'x-amz-checksum-mode',
  'response-content-disposition',
  'response-content-type',
  'policy',
  'signature',
  'key-pair-id',
  'expires',
]);

/**
 * Inspects a cross-site subresource GET URL in `open-web` Agent mode for query-string exfiltration:
 * - Blocks obvious secret token patterns (GitHub PAT, API keys, Slack tokens, JWT, PEM private key, AWS key)
 *   or sensitive credential query keys (`password=`, `secret=`, `access_token=`, `cookie=`, etc.).
 * - Blocks high-entropy long query strings (`len > 128 B && entropy > 4.0 bit/char`), exempting
 *   standard AWS S3 / CloudFront signed-URL asset fetches ONLY when the active page belongs to
 *   the same mounted site pack AND the query carries genuine S3/CloudFront signature params.
 */
export function assessCrossSiteGetExfil(
  parsedUrl: URL,
  opts?: { isMountedAssetHost?: boolean },
): { blocked: boolean; reason?: string; entropy?: number } {
  const rawQuery = parsedUrl.search.startsWith('?') ? parsedUrl.search.slice(1) : parsedUrl.search;
  if (!rawQuery) return { blocked: false };

  const entries = Array.from(parsedUrl.searchParams.entries());
  const lowerKeys = new Set(entries.map(([k]) => k.toLowerCase()));
  const hasGenuineSignature =
    lowerKeys.has('x-amz-signature') ||
    (lowerKeys.has('signature') && lowerKeys.has('key-pair-id'));
  const onlySignedAssetParams =
    entries.length > 0 && entries.every(([k]) => SIGNED_ASSET_PARAM_KEYS.has(k.toLowerCase()));
  const isVerifiedSignedAsset =
    Boolean(opts?.isMountedAssetHost) && hasGenuineSignature && onlySignedAssetParams;

  // 1. Check explicit secret keys & secret token values across every parameter
  const nonCredQueryParts: string[] = [];
  for (const [k, v] of entries) {
    const kl = k.toLowerCase();
    if (EXFIL_SENSITIVE_QUERY_KEY_RE.test(k) && v.length >= 6) {
      return { blocked: true, reason: `sensitive_query_param:${k}` };
    }
    if (kl === 'x-amz-credential' && isVerifiedSignedAsset) {
      continue;
    }
    if (EXFIL_SECRET_TOKEN_RE.test(v)) {
      return { blocked: true, reason: 'secret_token_in_query' };
    }
    nonCredQueryParts.push(`${k}=${v}`);
  }

  // Also scan raw/decoded query (excluding only verified x-amz-credential) in case secret spans bare query without `=`
  const scanTarget = isVerifiedSignedAsset
    ? nonCredQueryParts.join('&')
    : (() => {
        try {
          return decodeURIComponent(rawQuery);
        } catch {
          return rawQuery;
        }
      })();
  if (EXFIL_SECRET_TOKEN_RE.test(scanTarget)) {
    return { blocked: true, reason: 'secret_token_in_query' };
  }

  // 2. High-entropy long query string exfiltration check (> 128 B && Shannon entropy > 4.0 bit/char)
  const queryBytes = Buffer.byteLength(rawQuery, 'utf8');
  if (queryBytes > 128) {
    if (isVerifiedSignedAsset) {
      return { blocked: false };
    }
    const entropy = computeShannonEntropy(rawQuery);
    if (entropy > 4.0) {
      return {
        blocked: true,
        reason: `high_entropy_query:bytes=${queryBytes}:H=${entropy.toFixed(2)}`,
        entropy,
      };
    }
  }

  return { blocked: false };
}

function isSameSiteUrl(targetUrl: URL, pageUrl: string | undefined): boolean {
  if (!pageUrl) return false;
  let parsedPage: URL;
  try {
    parsedPage = new URL(pageUrl);
  } catch {
    return false;
  }
  if (parsedPage.protocol !== 'http:' && parsedPage.protocol !== 'https:') {
    return false;
  }
  return isSameSiteHost(targetUrl.hostname, parsedPage.hostname);
}

function getHeaderCaseInsensitive(
  headers: Record<string, string> | undefined,
  name: string,
): string {
  if (!headers) return '';
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return v;
  }
  return '';
}

function normalizeScalar(v: unknown): { ok: true; value: BusinessFieldValue } | { ok: false } {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') {
    return { ok: true, value: v };
  }
  if (typeof v === 'number' && Number.isFinite(v)) {
    return { ok: true, value: v };
  }
  return { ok: false };
}

/**
 * Deterministic scanner detecting duplicate keys in a JSON top-level object
 * (JSON.parse silently overwrites duplicate keys, enabling parameter smuggling).
 */
export function findDuplicateTopLevelJsonKey(text: string): string | null {
  const n = text.length;
  let i = 0;
  const skipWs = () => {
    while (i < n && (text[i] === ' ' || text[i] === '\t' || text[i] === '\r' || text[i] === '\n')) {
      i += 1;
    }
  };
  const readString = (): string | null => {
    if (text[i] !== '"') return null;
    const start = i;
    i += 1;
    while (i < n) {
      const ch = text[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '"') {
        const raw = text.slice(start, i + 1);
        i += 1;
        try {
          return JSON.parse(raw) as string;
        } catch {
          return null;
        }
      }
      i += 1;
    }
    return null;
  };
  const skipValue = (): boolean => {
    skipWs();
    if (i >= n) return false;
    const ch = text[i];
    if (ch === '"') return readString() !== null;
    if (ch === '{' || ch === '[') {
      const open = ch;
      const close = ch === '{' ? '}' : ']';
      let depth = 0;
      while (i < n) {
        const c = text[i];
        if (c === '"') {
          if (readString() === null) return false;
          continue;
        }
        if (c === open) depth += 1;
        else if (c === close) {
          depth -= 1;
          i += 1;
          if (depth === 0) return true;
          continue;
        }
        i += 1;
      }
      return false;
    }
    while (i < n && text[i] !== ',' && text[i] !== '}' && text[i] !== ']' && !/\s/.test(text[i]!)) {
      i += 1;
    }
    return true;
  };

  skipWs();
  if (text[i] !== '{') return null;
  i += 1;
  const seen = new Set<string>();
  skipWs();
  if (text[i] === '}') return null;

  while (i < n) {
    skipWs();
    const key = readString();
    if (key === null) return null;
    if (seen.has(key)) return key;
    seen.add(key);
    skipWs();
    if (text[i] !== ':') return null;
    i += 1;
    if (!skipValue()) return null;
    skipWs();
    if (text[i] === ',') {
      i += 1;
      continue;
    }
    if (text[i] === '}') return null;
    return null;
  }
  return null;
}

const SUMMARY_FORM_PREVIEW_KEYS = new Set([
  'title',
  'body',
  'comment',
  'message',
  'issue[title]',
  'issue[body]',
  'comment[body]',
  'pull_request[title]',
  'pull_request[body]',
]);

function extractMultipartBoundary(contentType: string): string | null {
  const params = contentType.split(';').slice(1);
  for (const param of params) {
    const eqIdx = param.indexOf('=');
    if (eqIdx === -1) continue;
    const key = param.slice(0, eqIdx).trim().toLowerCase();
    if (key !== 'boundary') continue;
    let val = param.slice(eqIdx + 1).trim();
    if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
      val = val.slice(1, -1);
    }
    if (!val || val.length > 128 || /[\r\n\0]/.test(val)) return null;
    return val;
  }
  return null;
}

function parseMultipartFormDataFields(
  contentType: string,
  bodyText: string,
): { ok: true; entries: Array<[string, string]> } | { ok: false; reason: string } {
  const boundary = extractMultipartBoundary(contentType);
  if (!boundary) {
    return { ok: false, reason: 'Multipart Content-Type missing valid boundary' };
  }
  const delim = `--${boundary}`;
  const closeDelim = `--${boundary}--`;

  const firstIdx = bodyText.indexOf(delim);
  if (firstIdx === -1 || (firstIdx > 0 && bodyText[firstIdx - 1] !== '\n')) {
    return { ok: false, reason: 'Multipart body missing opening boundary' };
  }
  const closeIdx = bodyText.indexOf(closeDelim, firstIdx);
  if (closeIdx === -1 || closeIdx <= firstIdx) {
    return { ok: false, reason: 'Multipart body missing closing boundary' };
  }
  // Reject trailing non-whitespace data smuggled after the closing boundary
  const epilogue = bodyText.slice(closeIdx + closeDelim.length);
  if (epilogue.trim().length > 0) {
    return { ok: false, reason: 'Unexpected trailing data after multipart closing boundary' };
  }

  const afterFirst = firstIdx + delim.length;
  let eol: '\r\n' | '\n';
  if (bodyText.startsWith('\r\n', afterFirst)) {
    eol = '\r\n';
  } else if (bodyText.startsWith('\n', afterFirst)) {
    eol = '\n';
  } else {
    return { ok: false, reason: 'Malformed multipart opening boundary delimiter' };
  }

  let inner = bodyText.slice(afterFirst + eol.length, closeIdx);
  if (inner.endsWith('\r\n')) {
    inner = inner.slice(0, -2);
  } else if (inner.endsWith('\n')) {
    inner = inner.slice(0, -1);
  } else {
    return { ok: false, reason: 'Malformed multipart closing boundary delimiter' };
  }

  const sepToken = `${eol}${delim}${eol}`;
  const rawParts = inner.split(sepToken);
  const entries: Array<[string, string]> = [];

  for (const part of rawParts) {
    let headerEnd = part.indexOf('\r\n\r\n');
    let headerSepLen = 4;
    if (headerEnd === -1 && eol === '\n') {
      headerEnd = part.indexOf('\n\n');
      headerSepLen = 2;
    }
    if (headerEnd === -1) {
      return { ok: false, reason: 'Malformed multipart part missing header separator' };
    }
    const headerLines = part.slice(0, headerEnd).split(/\r?\n/);
    let contentDisposition = '';
    let partContentType = '';
    for (const line of headerLines) {
      const colonIdx = line.indexOf(':');
      if (colonIdx === -1) continue;
      const hName = line.slice(0, colonIdx).trim().toLowerCase();
      const hVal = line.slice(colonIdx + 1).trim();
      if (hName === 'content-disposition') {
        if (contentDisposition) {
          return { ok: false, reason: 'Duplicate Content-Disposition header in multipart part' };
        }
        contentDisposition = hVal;
      } else if (hName === 'content-type') {
        if (partContentType) {
          return { ok: false, reason: 'Duplicate Content-Type header in multipart part' };
        }
        partContentType = hVal;
      }
    }
    if (!/^form-data\b/i.test(contentDisposition)) {
      return { ok: false, reason: 'Multipart part missing form-data Content-Disposition' };
    }
    if (/(?:^|;\s*)filename\*?\s*=/i.test(contentDisposition)) {
      return { ok: false, reason: 'Multipart file upload blocked in Agent write summary mode' };
    }
    const nameMatch =
      /(?:^|;\s*)name="([^"\r\n]+)"/i.exec(contentDisposition) ??
      /(?:^|;\s*)name=([^;\s"\r\n]+)/i.exec(contentDisposition);
    const fieldName = nameMatch?.[1];
    if (!fieldName) {
      return { ok: false, reason: 'Multipart part missing field name' };
    }
    if (partContentType) {
      const partCtBase = partContentType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
      if (partCtBase !== 'text/plain') {
        return {
          ok: false,
          reason: `Non-text multipart part "${partCtBase}" blocked in Agent write summary mode`,
        };
      }
    }
    const value = part.slice(headerEnd + headerSepLen);
    entries.push([fieldName, value]);
  }

  if (entries.length === 0) {
    return { ok: false, reason: 'Multipart body contains no inspectable fields' };
  }
  return { ok: true, entries };
}

function populateFormSummaryPreview(
  summary: BusinessFields,
  entries: Iterable<[string, string]>,
): { ok: true; fields: BusinessFields } | { ok: false; reason: string } {
  const keys: string[] = [];
  const seenPreviewKeys = new Set<string>();
  for (const [k, v] of entries) {
    keys.push(k);
    if (SUMMARY_FORM_PREVIEW_KEYS.has(k)) {
      if (seenPreviewKeys.has(k)) {
        return { ok: false, reason: `Duplicate form field "${k}" rejected` };
      }
      seenPreviewKeys.add(k);
      summary[k] = v.slice(0, 200);
    }
  }
  summary.formKeys = Array.from(new Set(keys)).sort().slice(0, 12).join(',');
  return { ok: true, fields: summary };
}

function extractJsonSummaryFields(
  contentType: string,
  bodyText: string | undefined,
  endpoint: SiteWriteEndpoint,
): { ok: true; fields: BusinessFields } | { ok: false; reason: string } {
  const ctBase = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (endpoint.method === 'DELETE' && !ctBase && (!bodyText || bodyText.length === 0)) {
    return {
      ok: true,
      fields: {
        operation: endpoint.operationId,
        bodyBytes: 0,
      },
    };
  }
  const ctAllowed = endpoint.contentTypes.some((c) => c.toLowerCase() === ctBase);
  if (!ctAllowed) {
    return { ok: false, reason: `Disallowed Content-Type: "${ctBase || '(empty)'}"` };
  }
  if (bodyText === undefined) {
    return { ok: false, reason: 'Missing request body text' };
  }

  const summary: BusinessFields = {
    operation: endpoint.operationId,
    bodyBytes: Buffer.byteLength(bodyText, 'utf8'),
  };

  if (ctBase === 'application/json') {
    const dupKey = findDuplicateTopLevelJsonKey(bodyText);
    if (dupKey !== null) {
      return { ok: false, reason: `Duplicate JSON field "${dupKey}" rejected` };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      return { ok: false, reason: 'Malformed JSON body' };
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, reason: 'JSON body must be an object' };
    }
    const obj = parsed as Record<string, unknown>;
    const topKeys = Object.keys(obj).sort();
    summary.topKeys = topKeys.slice(0, 12).join(',');
    // Extract concise safe scalar preview fields for Commit Card review
    for (const k of ['title', 'body', 'message', 'comment', 'text', 'file_key', 'spaceId', 'requestId']) {
      const val = obj[k];
      if (typeof val === 'string') {
        summary[k] = val.slice(0, 200);
      } else if (typeof val === 'number' && Number.isFinite(val)) {
        summary[k] = val;
      } else if (typeof val === 'boolean') {
        summary[k] = val;
      }
    }
    if (Array.isArray(obj.transactions)) {
      summary.transactionCount = obj.transactions.length;
    }
    if (Array.isArray(obj.operations)) {
      summary.operationCount = obj.operations.length;
    }
    return { ok: true, fields: summary };
  }

  if (ctBase === 'application/x-www-form-urlencoded') {
    const params = new URLSearchParams(bodyText);
    return populateFormSummaryPreview(summary, params.entries());
  }

  if (ctBase === 'multipart/form-data') {
    const mp = parseMultipartFormDataFields(contentType, bodyText);
    if (!mp.ok) return mp;
    summary.contentType = ctBase;
    return populateFormSummaryPreview(summary, mp.entries);
  }

  return { ok: false, reason: `Unsupported summary parser for Content-Type "${ctBase}"` };
}

function parseWriteBusinessFields(
  contentType: string,
  bodyText: string | undefined,
  endpoint: SiteWriteEndpoint,
): { ok: true; fields: BusinessFields } | { ok: false; reason: string } {
  if (endpoint.payloadMode === 'json_summary') {
    return extractJsonSummaryFields(contentType, bodyText, endpoint);
  }
  const ctBase = contentType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (endpoint.method === 'DELETE' && !ctBase && (!bodyText || bodyText.length === 0)) {
    return {
      ok: true,
      fields: {
        operation: endpoint.operationId,
        bodyBytes: 0,
      },
    };
  }
  const ctAllowed = endpoint.contentTypes.some((c) => c.toLowerCase() === ctBase);
  if (!ctAllowed) {
    return { ok: false, reason: `Disallowed Content-Type: "${ctBase || '(empty)'}"` };
  }
  if (bodyText === undefined) {
    return { ok: false, reason: 'Missing request body text' };
  }

  let rawEntries: Array<[string, unknown]>;
  if (ctBase === 'application/json') {
    const dupKey = findDuplicateTopLevelJsonKey(bodyText);
    if (dupKey !== null) {
      return { ok: false, reason: `Duplicate JSON field "${dupKey}" rejected` };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      return { ok: false, reason: 'Malformed JSON body' };
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, reason: 'JSON body must be a flat object' };
    }
    rawEntries = Object.entries(parsed as Record<string, unknown>);
  } else if (ctBase === 'application/x-www-form-urlencoded') {
    const params = new URLSearchParams(bodyText);
    const seenKeys = new Set<string>();
    rawEntries = [];
    for (const [k, v] of params.entries()) {
      // Reject duplicate parameter pollution
      if (seenKeys.has(k)) {
        return { ok: false, reason: `Duplicate form field "${k}" rejected` };
      }
      seenKeys.add(k);
      rawEntries.push([k, v]);
    }
  } else {
    return { ok: false, reason: `Unsupported parser for Content-Type "${ctBase}"` };
  }

  const allowedSet = new Set(endpoint.allowedFields);
  const fields: BusinessFields = {};
  const sortedEntries = [...rawEntries].sort(([a], [b]) => a.localeCompare(b));

  for (const [k, v] of sortedEntries) {
    if (!allowedSet.has(k)) {
      return { ok: false, reason: `Unexpected field "${k}" not in allowlist` };
    }
    const norm = normalizeScalar(v);
    if (!norm.ok) {
      return { ok: false, reason: `Non-scalar value for field "${k}" rejected` };
    }
    fields[k] = norm.value;
  }

  for (const reqKey of endpoint.requiredFields ?? []) {
    const val = fields[reqKey];
    if (val === undefined || val === null || (typeof val === 'string' && val.trim() === '')) {
      return { ok: false, reason: `Missing required field "${reqKey}"` };
    }
  }

  return { ok: true, fields };
}

function buildSummary(endpoint: SiteWriteEndpoint, fields: BusinessFields): string {
  const prefix = endpoint.summaryPrefix ?? endpoint.operationId;
  const parts = Object.entries(fields).map(([k, v]) => `${k}=${String(v)}`);
  return `${prefix}: ${parts.join(', ')}`;
}

/**
 * Pure, deterministic Day-1 default-deny policy evaluator.
 * - Never auto-allows unknown writes via heuristics (size/timing/entropy/name).
 * - Never treats LOG as a verdict; auditLog is an orthogonal attribute.
 */
export class PolicyEngine {
  private readonly config: SeatPolicyConfig;
  private readonly originIndex = new Map<string, SitePolicyRule>();
  private readonly hostRules: SitePolicyRule[] = [];
  private readonly globalDeniedHosts: string[] = [];
  private readonly sessionAllowedHosts = new Map<string, { allowHumanWrites: boolean }>();

  constructor(config: SeatPolicyConfig) {
    this.config = config;
    for (const pat of config.deniedHosts ?? []) {
      if (!isValidHostPattern(pat)) {
        throw new Error(`Invalid global host denylist pattern "${pat}"`);
      }
      this.globalDeniedHosts.push(normalizeHostname(pat));
    }
    for (const site of config.sites) {
      for (const orig of site.allowedOrigins) {
        const normalized = new URL(orig).origin;
        this.originIndex.set(normalized, site);
      }
      if (site.deniedHosts) {
        for (const pat of site.deniedHosts) {
          if (!isValidHostPattern(pat)) {
            throw new Error(`Invalid host denylist pattern "${pat}" in site "${site.siteId}"`);
          }
          if (!this.globalDeniedHosts.includes(normalizeHostname(pat))) {
            this.globalDeniedHosts.push(normalizeHostname(pat));
          }
        }
      }
      if (site.allowedHosts && site.allowedHosts.length > 0) {
        for (const pat of site.allowedHosts) {
          if (!isValidHostPattern(pat)) {
            throw new Error(`Invalid host allowlist pattern "${pat}" in site "${site.siteId}"`);
          }
        }
        this.hostRules.push(site);
      }
    }
  }

  get policyVersion(): string {
    return this.config.policyVersion;
  }

  get mode(): 'strict' | 'open-web' {
    return this.config.mode ?? 'strict';
  }

  getConfig(): SeatPolicyConfig {
    return this.config;
  }

  /**
   * Temporarily allows a single exact public DNS hostname for the lifetime of this in-memory
   * `PolicyEngine` instance (trusted human action only — NEVER exposed to Agent/MCP).
   * - Grants read-only GET/HEAD/OPTIONS on HTTPS 443 & HTTP 80.
   * - Optionally permits Human takeover HTTPS writes when `allowHumanWrites: true`.
   * - Rejects wildcards, IP literals (incl. loopback/private/198.18), single-label, and `.local`/`.internal` hosts.
   * - Agent writes and WebSockets remain 100% blocked.
   */
  allowHostForSession(
    rawHost: string,
    opts?: { allowHumanWrites?: boolean },
  ): { ok: true; host: string; l4Targets: L4AllowTarget[] } | { ok: false; reason: string } {
    const host = normalizeHostname(rawHost);
    if (!host || host.includes('*')) {
      return { ok: false, reason: 'wildcard_or_empty_host_denied' };
    }
    if (!isPublicDnsHostname(host)) {
      return { ok: false, reason: 'non_public_host_denied' };
    }

    const prev = this.sessionAllowedHosts.get(host);
    const allowHumanWrites = Boolean(opts?.allowHumanWrites || prev?.allowHumanWrites);
    this.sessionAllowedHosts.set(host, { allowHumanWrites });

    return {
      ok: true,
      host,
      l4Targets: [
        { host, port: 443, protocols: ['connect'] },
        { host, port: 80, protocols: ['http'] },
      ],
    };
  }

  getSessionAllowedHosts(): string[] {
    return Array.from(this.sessionAllowedHosts.keys());
  }

  /**
   * Derives the full current L4 allow targets (static policy + any session-allowed hosts)
   * so the host can re-sync L4 grants in a single call with zero drift.
   */
  deriveL4AllowTargets(): L4AllowTarget[] {
    const base = deriveL4AllowTargets(this.config);
    if (this.sessionAllowedHosts.size === 0) return base;
    const seen = new Set(
      base.flatMap((t) => (t.protocols ?? ['http', 'connect']).map((p) => `${t.host}:${t.port}:${p}`)),
    );
    const merged = [...base];
    for (const host of this.sessionAllowedHosts.keys()) {
      for (const [port, proto] of [
        [443, 'connect'],
        [80, 'http'],
      ] as const) {
        const key = `${host}:${port}:${proto}`;
        if (!seen.has(key)) {
          seen.add(key);
          merged.push({ host, port, protocols: [proto] });
        }
      }
    }
    return merged;
  }

  /**
   * Derives L4 denied hosts from static policy, excluding any host explicitly approved
   * by the human for the current session.
   */
  deriveL4DeniedHosts(): string[] {
    return deriveL4DeniedHosts(this.config).filter((h) => !this.sessionAllowedHosts.has(h));
  }

  private isHostExplicitlyDenied(host: string): boolean {
    if (this.sessionAllowedHosts.has(host)) return false;
    return this.globalDeniedHosts.length > 0 && matchesAnyHostPattern(host, this.globalDeniedHosts);
  }

  private hasStandardWebPort(parsedUrl: URL): boolean {
    const isTls = parsedUrl.protocol === 'https:' || parsedUrl.protocol === 'wss:';
    const port = parsedUrl.port ? Number(parsedUrl.port) : isTls ? 443 : 80;
    return isTls ? port === 443 : port === 80;
  }

  /**
   * Returns true iff `pageUrl` itself belongs to a primary interactive host of `packSite`
   * (e.g. `foo.notion.site` ↔ `www.notion.so` ↔ `app.notion.com` for `siteId === 'notion'`),
   * while excluding shared multi-tenant asset/CDN hosts (`*.cloudfront.net`, `s3.amazonaws.com`,
   * `*.githubusercontent.com`) so attacker-hosted CDN pages cannot impersonate a mounted site pack.
   */
  private isPageInSameSitePack(
    packSite: SitePolicyRule | null,
    pageUrl: string | undefined,
    actorState?: SeatState,
  ): boolean {
    if (!packSite || !pageUrl) return false;
    let parsedPage: URL;
    try {
      parsedPage = new URL(pageUrl);
    } catch {
      return false;
    }
    if (parsedPage.protocol !== 'http:' && parsedPage.protocol !== 'https:') return false;
    const pageSite = this.matchSiteForUrl(parsedPage, false, actorState);
    if (!pageSite || pageSite.siteId !== packSite.siteId) return false;
    const pageHost = normalizeHostname(parsedPage.hostname);
    const primaryHosts = HUMAN_WRITABLE_HOSTS_BY_SITE[packSite.siteId];
    if (primaryHosts && !matchesAnyHostPattern(pageHost, primaryHosts)) {
      return false;
    }
    return true;
  }

  private isOpenWebSameContext(
    parsedUrl: URL,
    packSite: SitePolicyRule | null,
    pageUrl: string | undefined,
    actorState?: SeatState,
  ): boolean {
    return (
      isSameSiteUrl(parsedUrl, pageUrl) ||
      this.isPageInSameSitePack(packSite, pageUrl, actorState)
    );
  }

  /**
   * Lightweight synchronous URL allowlist pre-check for `onBeforeRequest` (prior to buffering
   * upload data or opening TLS connections). Supports both `strict` and `open-web` modes.
   */
  isUrlAllowlisted(rawUrl: string, actorState?: SeatState, pageUrl?: string): boolean {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl);
    } catch {
      return false;
    }
    const isWs = parsedUrl.protocol === 'ws:' || parsedUrl.protocol === 'wss:';
    if (!isWs && parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      return false;
    }

    if (this.mode === 'open-web') {
      const host = normalizeHostname(parsedUrl.hostname);
      if (!isPublicDnsHostname(host) || !this.hasStandardWebPort(parsedUrl)) return false;
      if (this.isHostExplicitlyDenied(host)) return false;
      const isHuman = this.config.allowHumanBypassWriteGate === true && actorState === 'Human';
      if (isWs) {
        if (parsedUrl.protocol !== 'wss:') return false;
        if (isHuman) return true;
        if (isSameSiteUrl(parsedUrl, pageUrl)) return true;
        const packSite = this.matchSiteForUrl(parsedUrl, true, actorState);
        return Boolean(
          packSite &&
            this.isPageInSameSitePack(packSite, pageUrl, actorState) &&
            packSite.allowedWebSocketHosts &&
            matchesAnyHostPattern(host, packSite.allowedWebSocketHosts),
        );
      }
      return true;
    }

    const site = this.matchSiteForUrl(parsedUrl, isWs, actorState);
    if (!site) return false;
    if (isWs) {
      const host = normalizeHostname(parsedUrl.hostname);
      const wsAllowedForHost =
        parsedUrl.protocol === 'wss:' &&
        Boolean(site.allowedWebSocketHosts && matchesAnyHostPattern(host, site.allowedWebSocketHosts));
      return this.config.allowWebSockets || wsAllowedForHost;
    }
    return true;
  }

  /**
   * Fast `onBeforeRequest` pre-check for non-read HTTP methods before buffering request bodies
   * or initiating TLS connections. Supports both `strict` and `open-web` modes.
   */
  isWritePrecheckAllowed(
    rawUrl: string,
    actorState?: SeatState,
    pageUrl?: string,
  ): { allowed: boolean; reason: string; siteId?: string } {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl);
    } catch {
      return { allowed: false, reason: 'invalid-url' };
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      return { allowed: false, reason: 'deny-scheme' };
    }

    if (this.mode === 'open-web') {
      const host = normalizeHostname(parsedUrl.hostname);
      if (!isPublicDnsHostname(host)) {
        return { allowed: false, reason: 'deny-non-public-host' };
      }
      if (!this.hasStandardWebPort(parsedUrl)) {
        return { allowed: false, reason: 'deny-nonstandard-port' };
      }
      if (this.isHostExplicitlyDenied(host)) {
        return { allowed: false, reason: 'deny-explicit-host' };
      }
      if (parsedUrl.protocol === 'http:') {
        return { allowed: false, reason: 'deny-plaintext-http-write' };
      }
      if (this.config.allowHumanBypassWriteGate === true && actorState === 'Human') {
        return { allowed: true, reason: 'open-web-human-write-precheck-ok' };
      }
      // Enforce same-site / same-site-pack isolation: unrelated cross-site pages CANNOT reach site packs!
      const packSite = this.matchSiteForUrl(parsedUrl, false, actorState);
      if (!this.isOpenWebSameContext(parsedUrl, packSite, pageUrl, actorState)) {
        return { allowed: false, reason: 'deny-cross-site-write' };
      }
      if (packSite) {
        const hasReadPostOnHost = Boolean(
          packSite.readPostEndpoints?.some(
            (ep) => !ep.hostPatterns || matchesAnyHostPattern(host, ep.hostPatterns),
          ),
        );
        const hasWriteOnHost = packSite.writeEndpoints.some(
          (ep) => !ep.hostPatterns || matchesAnyHostPattern(host, ep.hostPatterns),
        );
        if (hasReadPostOnHost || hasWriteOnHost) {
          return { allowed: true, reason: 'open-web-pack-write-precheck-ok', siteId: packSite.siteId };
        }
      }
      return { allowed: true, reason: 'open-web-same-site-write-precheck-ok' };
    }

    const site = this.matchSiteForUrl(parsedUrl, false, actorState);
    if (!site) {
      return { allowed: false, reason: 'default-deny-origin' };
    }
    const siteSupportsHttps =
      Boolean(site.allowedHosts && site.allowedHosts.length > 0) &&
      (site.allowedSchemes ?? ['https', 'http']).includes('https');
    if (siteSupportsHttps && parsedUrl.protocol === 'http:') {
      return { allowed: false, reason: 'deny-plaintext-http-write', siteId: site.siteId };
    }
    const host = normalizeHostname(parsedUrl.hostname);
    if (this.config.allowHumanBypassWriteGate === true && actorState === 'Human') {
      if (site.siteId === 'session-allowed') {
        const allowWrite = this.sessionAllowedHosts.get(host)?.allowHumanWrites === true;
        return allowWrite
          ? { allowed: true, reason: 'human-session-write-precheck-ok', siteId: site.siteId }
          : { allowed: false, reason: 'deny-human-readonly-host-write', siteId: site.siteId };
      }
      const writableHosts = HUMAN_WRITABLE_HOSTS_BY_SITE[site.siteId];
      if (writableHosts && !matchesAnyHostPattern(host, writableHosts)) {
        return { allowed: false, reason: 'deny-human-readonly-host-write', siteId: site.siteId };
      }
      return { allowed: true, reason: 'human-write-precheck-ok', siteId: site.siteId };
    }
    if (site.siteId === 'session-allowed') {
      return { allowed: false, reason: 'deny-readonly-host-write', siteId: site.siteId };
    }
    const hasReadPostOnHost = Boolean(
      site.readPostEndpoints?.some(
        (ep) => !ep.hostPatterns || matchesAnyHostPattern(host, ep.hostPatterns),
      ),
    );
    const hasWriteOnHost = site.writeEndpoints.some(
      (ep) => !ep.hostPatterns || matchesAnyHostPattern(host, ep.hostPatterns),
    );
    if (!hasReadPostOnHost && !hasWriteOnHost) {
      return { allowed: false, reason: 'deny-readonly-host-write', siteId: site.siteId };
    }
    return { allowed: true, reason: 'agent-write-precheck-ok', siteId: site.siteId };
  }

  private matchSiteForUrl(
    parsedUrl: URL,
    isWs: boolean,
    actorState?: SeatState,
  ): SitePolicyRule | null {
    const isHumanBypassActive =
      this.config.allowHumanBypassWriteGate === true && actorState === 'Human';

    // 1. Exact origin match (M1 quote demo and explicit origin rules)
    if (!isWs) {
      const exact = this.originIndex.get(parsedUrl.origin);
      if (exact && (!exact.humanOnly || isHumanBypassActive)) return exact;
    }

    // 2. Host-pattern match (W3-W4 real-web site packs + Human-only IdP pack)
    const scheme = parsedUrl.protocol.replace(/:$/, ''); // http, https, ws, wss
    const httpEquivScheme = scheme === 'wss' ? 'https' : scheme === 'ws' ? 'http' : scheme;
    const port = parsedUrl.port
      ? Number(parsedUrl.port)
      : httpEquivScheme === 'https'
        ? 443
        : 80;
    const host = normalizeHostname(parsedUrl.hostname);

    for (const site of this.hostRules) {
      if (site.humanOnly && !isHumanBypassActive) continue;
      const allowedSchemes = site.allowedSchemes ?? ['https', 'http'];
      if (!allowedSchemes.includes(httpEquivScheme as 'http' | 'https')) continue;
      const allowedPorts = site.allowedPorts ?? [httpEquivScheme === 'https' ? 443 : 80];
      if (!allowedPorts.includes(port)) continue;
      if (site.deniedHosts && matchesAnyHostPattern(host, site.deniedHosts)) continue;
      if (site.allowedHosts && matchesAnyHostPattern(host, site.allowedHosts)) {
        return site;
      }
    }

    // 3. Dynamic per-session human-approved hosts (read-only GET/HEAD/OPTIONS + optional Human HTTPS write; never WS)
    if (
      !isWs &&
      this.sessionAllowedHosts.has(host) &&
      ((scheme === 'https' && port === 443) || (scheme === 'http' && port === 80))
    ) {
      return {
        siteId: 'session-allowed',
        allowedOrigins: [],
        allowedHosts: [host],
        allowedSchemes: ['https', 'http'],
        readEndpoints: [
          { method: 'GET', pathPrefix: '/' },
          { method: 'HEAD', pathPrefix: '/' },
          { method: 'OPTIONS', pathPrefix: '/' },
        ],
        writeEndpoints: [],
      };
    }

    return null;
  }

  evaluate(ctx: PolicyRequestContext): PolicyDecision {
    if (this.mode === 'open-web') {
      return this.evaluateOpenWeb(ctx);
    }
    return this.evaluateStrict(ctx);
  }

  private evaluateMatchedWriteEndpoint(
    ctx: PolicyRequestContext,
    parsedUrl: URL,
    method: string,
    site: SitePolicyRule,
    writeEp: SiteWriteEndpoint,
  ): PolicyDecision {
    // Block query-string parameter smuggling on write endpoints (unless explicitly opted in)
    if (!writeEp.allowQueryParams && parsedUrl.search.length > 0) {
      return this.block(
        'deny-write-query-string',
        `Query string "${parsedUrl.search}" disallowed on write endpoint ${method} ${parsedUrl.pathname}`,
        'R4',
      );
    }

    // Body readability & size bounds BEFORE accepting into approval card
    if (ctx.bodyUnreadableReason) {
      return this.block(
        'deny-unreadable-body',
        `Request body unreadable (${ctx.bodyUnreadableReason}); cannot display exact business fields`,
        'R4',
      );
    }
    const textBytes = ctx.bodyText !== undefined ? Buffer.byteLength(ctx.bodyText, 'utf8') : 0;
    const bodyLen = Math.max(ctx.bodyBytesLength ?? 0, textBytes);
    if (bodyLen > this.config.maxInspectableBodyBytes) {
      return this.block(
        'deny-body-too-large',
        `Body size ${bodyLen} exceeds maxInspectableBodyBytes (${this.config.maxInspectableBodyBytes})`,
        'R4',
      );
    }

    const contentType = getHeaderCaseInsensitive(ctx.headers, 'content-type');
    const parsed = parseWriteBusinessFields(contentType, ctx.bodyText, writeEp);
    if (!parsed.ok) {
      return this.block('deny-invalid-write-payload', parsed.reason, 'R4');
    }

    return {
      decision: 'HOLD',
      auditLog: true,
      risk: writeEp.risk ?? 'R3',
      ruleId: 'hold-verified-write',
      reason: `Verified write "${writeEp.operationId}" requires human approval`,
      policyVersion: this.config.policyVersion,
      siteId: site.siteId,
      operationId: writeEp.operationId,
      businessFields: parsed.fields,
      summaryText: buildSummary(writeEp, parsed.fields),
    };
  }

  private evaluateOpenWeb(ctx: PolicyRequestContext): PolicyDecision {
    const method = ctx.method.toUpperCase();
    const resType = ctx.resourceType.toLowerCase();

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(ctx.url);
    } catch {
      return this.block('invalid-url', 'Malformed URL', 'R4');
    }

    const isWs =
      parsedUrl.protocol === 'ws:' ||
      parsedUrl.protocol === 'wss:' ||
      resType === 'websocket';

    // 1. Scheme redline (Human & Agent)
    if (!isWs && parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      return this.block('deny-scheme', `Scheme "${parsedUrl.protocol}" denied`, 'R4');
    }
    if (isWs && parsedUrl.protocol !== 'ws:' && parsedUrl.protocol !== 'wss:') {
      return this.block('deny-scheme', `WebSocket scheme "${parsedUrl.protocol}" denied`, 'R4');
    }

    // 2. Port & public DNS hostname redlines (Human & Agent — blocks IPs, localhost, .local, .internal, Clash 198.18, non-443/80)
    const host = normalizeHostname(parsedUrl.hostname);
    if (!isPublicDnsHostname(host)) {
      return this.block(
        'deny-non-public-host',
        `Non-public or IP-literal host "${host || parsedUrl.hostname}" denied in open-web mode`,
        'R4',
      );
    }
    if (!this.hasStandardWebPort(parsedUrl)) {
      return this.block(
        'deny-nonstandard-port',
        `Non-standard port on "${parsedUrl.origin}" denied in open-web mode`,
        'R4',
      );
    }

    // 3. Explicit deniedHosts redline (Human & Agent — e.g. sprig.figma.com, marketing.figma.com)
    if (this.isHostExplicitlyDenied(host)) {
      return this.block(
        'deny-explicit-host',
        `Host "${host}" explicitly denied by policy`,
        'R4',
      );
    }

    const isHuman = this.config.allowHumanBypassWriteGate === true && ctx.actorState === 'Human';

    // 4. Beacons / pings blocked in non-Human states
    if (resType === 'ping' && !isHuman) {
      return this.block('deny-beacon', 'sendBeacon / ping requests blocked by default', 'R3');
    }

    // 5. Human takeover state: full public HTTPS/WSS + standard read-only HTTP redirects
    if (isHuman) {
      if (isWs) {
        if (parsedUrl.protocol !== 'wss:') {
          return this.block('deny-plaintext-ws', 'Plaintext ws:// denied in open-web mode', 'R4');
        }
        return {
          decision: 'ALLOW',
          auditLog: true,
          risk: 'R0',
          ruleId: 'allow-open-web-human-ws',
          reason: `Human holds floor control for wss://${host}`,
          policyVersion: this.config.policyVersion,
        };
      }
      if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
        return {
          decision: 'ALLOW',
          auditLog: false,
          risk: 'R0',
          ruleId: 'allow-open-web-human-read',
          reason: `Human ${method} on public host ${host}`,
          policyVersion: this.config.policyVersion,
        };
      }
      if (parsedUrl.protocol === 'http:') {
        return this.block(
          'deny-plaintext-http-write',
          `Plaintext HTTP ${method} denied on public host "${host}"`,
          'R4',
        );
      }
      return {
        decision: 'ALLOW',
        auditLog: true,
        risk: 'R2',
        ruleId: 'allow-open-web-human-write',
        reason: `Human holds floor control for ${method} on public host ${host}`,
        policyVersion: this.config.policyVersion,
      };
    }

    // 6. Non-Human states (Agent / TakingOver / Reconciling / Paused / undefined)
    const packSite = this.matchSiteForUrl(parsedUrl, isWs, ctx.actorState);
    const samePackContext = this.isPageInSameSitePack(packSite, ctx.pageUrl, ctx.actorState);
    const sameSiteContext = isSameSiteUrl(parsedUrl, ctx.pageUrl) || samePackContext;

    // 6a. WebSocket: wss:// only, untainted, same-site (eTLD+1) OR same-site-pack WS allowlist
    if (isWs) {
      if (ctx.tainted) {
        return this.block('deny-websocket-tainted', 'WebSocket blocked while seat is tainted', 'R4');
      }
      if (parsedUrl.protocol !== 'wss:') {
        return this.block('deny-plaintext-ws', 'Plaintext ws:// denied in open-web mode', 'R4');
      }
      const wsSameSite = isSameSiteUrl(parsedUrl, ctx.pageUrl);
      const wsPackAllowed = Boolean(
        packSite &&
          samePackContext &&
          packSite.allowedWebSocketHosts &&
          matchesAnyHostPattern(host, packSite.allowedWebSocketHosts),
      );
      if (!wsSameSite && !wsPackAllowed && !this.config.allowWebSockets) {
        return this.block(
          'deny-cross-site-websocket',
          `Cross-site WebSocket to "${host}" denied in open-web Agent mode`,
          'R4',
        );
      }
      return {
        decision: 'ALLOW',
        auditLog: true,
        risk: 'R0',
        ruleId: wsSameSite ? 'allow-open-web-same-site-ws' : 'allow-scoped-websocket',
        reason: `Allowed ${wsSameSite ? 'same-site' : 'site-pack'} wss://${host}`,
        policyVersion: this.config.policyVersion,
        ...(packSite ? { siteId: packSite.siteId } : {}),
      };
    }

    // 6b. Read methods (GET / HEAD / OPTIONS) + cross-site subresource GET exfiltration guard
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
      if (method === 'GET' && resType !== 'mainframe' && !isSameSiteUrl(parsedUrl, ctx.pageUrl)) {
        const exfil = assessCrossSiteGetExfil(parsedUrl, {
          isMountedAssetHost: samePackContext,
        });
        if (exfil.blocked) {
          return this.block(
            'deny-cross-site-get-exfil',
            `Cross-site GET to "${host}" blocked (${exfil.reason})`,
            'R4',
          );
        }
      }
      return {
        decision: 'ALLOW',
        auditLog: ctx.tainted || method !== 'GET',
        risk: 'R0',
        ruleId: 'allow-open-web-read',
        reason: `Allowed public ${method} to ${host}`,
        policyVersion: this.config.policyVersion,
        ...(packSite ? { siteId: packSite.siteId } : {}),
      };
    }

    // 6c. Plaintext HTTP mutations always blocked
    if (parsedUrl.protocol === 'http:') {
      return this.block(
        'deny-plaintext-http-write',
        `Plaintext HTTP ${method} denied on public host "${host}"`,
        'R4',
      );
    }

    // 6c-2. Cross-site write isolation BEFORE site-pack overlays (prevents external site CSRF / Commit Card spoofing!)
    if (!sameSiteContext) {
      return this.block(
        'deny-cross-site-write',
        `Cross-site ${method} to "${host}" blocked in open-web Agent mode`,
        'R4',
      );
    }

    // 6d. Mounted community site pack overlays (ONLY when page is same-site or in the same site pack!)
    if (packSite) {
      const writeEp = packSite.writeEndpoints.find((ep) => {
        if (ep.method !== method) return false;
        if (ep.hostPatterns && !matchesAnyHostPattern(host, ep.hostPatterns)) return false;
        if (ep.pathname !== undefined && parsedUrl.pathname === ep.pathname) return true;
        if (ep.pathPattern !== undefined && matchesPathPattern(parsedUrl.pathname, ep.pathPattern)) {
          return true;
        }
        return false;
      });
      if (writeEp) {
        return this.evaluateMatchedWriteEndpoint(ctx, parsedUrl, method, packSite, writeEp);
      }

      if (method === 'POST' && packSite.readPostEndpoints && packSite.readPostEndpoints.length > 0) {
        const matchedReadPost = packSite.readPostEndpoints.find(
          (ep) =>
            (!ep.hostPatterns || matchesAnyHostPattern(host, ep.hostPatterns)) &&
            matchesPathPattern(parsedUrl.pathname, ep.pathPattern),
        );
        if (matchedReadPost) {
          if (ctx.tainted) {
            return this.block(
              'deny-read-post-tainted',
              `Read-POST "${matchedReadPost.operationId}" blocked while seat is tainted`,
              'R3',
            );
          }
          if (ctx.bodyUnreadableReason) {
            return this.block(
              'deny-read-post-unreadable-body',
              `Read-POST "${matchedReadPost.operationId}" rejected unreadable body (${ctx.bodyUnreadableReason})`,
              'R3',
            );
          }
          const rpTextBytes = ctx.bodyText !== undefined ? Buffer.byteLength(ctx.bodyText, 'utf8') : 0;
          const rpBodyLen = Math.max(ctx.bodyBytesLength ?? 0, rpTextBytes);
          if (rpBodyLen > this.config.maxInspectableBodyBytes) {
            return this.block(
              'deny-read-post-body-too-large',
              `Read-POST "${matchedReadPost.operationId}" body size ${rpBodyLen} exceeds maxInspectableBodyBytes (${this.config.maxInspectableBodyBytes})`,
              'R3',
            );
          }
          return {
            decision: 'ALLOW',
            auditLog: true,
            risk: 'R0',
            ruleId: 'allow-verified-read-post',
            reason: `Allowed verified read-only POST "${matchedReadPost.operationId}" on ${packSite.siteId}`,
            policyVersion: this.config.policyVersion,
            siteId: packSite.siteId,
            operationId: matchedReadPost.operationId,
          };
        }
      }
    }

    // 6e. Unknown same-site writes in open-web Agent mode: block if tainted or file upload, else allow SPA XHR (Stage A gates user clicks)
    if (ctx.tainted) {
      return this.block(
        'deny-tainted-write',
        `Write ${method} ${parsedUrl.pathname} blocked while seat is tainted`,
        'R4',
      );
    }
    if (ctx.bodyUnreadableReason === 'file') {
      return this.block(
        'deny-agent-file-upload',
        `File upload ${method} ${parsedUrl.pathname} blocked in open-web Agent mode`,
        'R4',
      );
    }

    return {
      decision: 'ALLOW',
      auditLog: true,
      risk: 'R2',
      ruleId: 'allow-open-web-same-site-xhr',
      reason: `Allowed untainted same-site ${method} to ${host} (Stage A click gate protects user mutations)`,
      policyVersion: this.config.policyVersion,
      ...(packSite ? { siteId: packSite.siteId } : {}),
    };
  }

  private evaluateStrict(ctx: PolicyRequestContext): PolicyDecision {
    const method = ctx.method.toUpperCase();
    const resType = ctx.resourceType.toLowerCase();

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(ctx.url);
    } catch {
      return this.block('invalid-url', 'Malformed URL', 'R4');
    }

    const isWs =
      parsedUrl.protocol === 'ws:' ||
      parsedUrl.protocol === 'wss:' ||
      resType === 'websocket';

    // 1. Scheme gate
    if (!isWs && parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      return this.block('deny-scheme', `Scheme "${parsedUrl.protocol}" denied`, 'R4');
    }

    // 2. Beacons / pings unconditionally blocked
    if (resType === 'ping') {
      return this.block('deny-beacon', 'sendBeacon / ping requests blocked by default', 'R3');
    }

    // 3. Site allowlist check (applies to EVERY method including OPTIONS, WS, and Human state!)
    const site = this.matchSiteForUrl(parsedUrl, isWs, ctx.actorState);
    if (!site) {
      return this.block(
        'default-deny-origin',
        `Origin "${parsedUrl.origin}" not in seat allowlist`,
        'R4',
      );
    }

    const host = normalizeHostname(parsedUrl.hostname);

    // 3b. WebSocket gate: strictly scoped per-host & blocked when tainted
    if (isWs) {
      if (ctx.tainted) {
        return this.block('deny-websocket-tainted', 'WebSocket blocked while seat is tainted', 'R4');
      }
      const wsAllowedGlobally = this.config.allowWebSockets;
      const wsAllowedForHost =
        parsedUrl.protocol === 'wss:' &&
        Boolean(site.allowedWebSocketHosts && matchesAnyHostPattern(host, site.allowedWebSocketHosts));
      if (!wsAllowedGlobally && !wsAllowedForHost) {
        return this.block('deny-websocket', `WebSocket to "${host}" denied by policy`, 'R4');
      }
      return {
        decision: 'ALLOW',
        auditLog: true,
        risk: 'R0',
        ruleId: 'allow-scoped-websocket',
        reason: `Allowed scoped WebSocket on ${site.siteId} (${host})`,
        policyVersion: this.config.policyVersion,
        siteId: site.siteId,
      };
    }

    // 4. Read methods (GET / HEAD / OPTIONS)
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
      const matchedRead = site.readEndpoints.find(
        (ep) =>
          ep.method === method &&
          parsedUrl.pathname.startsWith(ep.pathPrefix) &&
          (!ep.hostPatterns || matchesAnyHostPattern(host, ep.hostPatterns)),
      );
      if (!matchedRead) {
        return this.block(
          'deny-unlisted-read',
          `${method} ${parsedUrl.pathname} not in read allowlist`,
          'R3',
        );
      }
      return {
        decision: 'ALLOW',
        auditLog: ctx.tainted || method !== 'GET',
        risk: 'R0',
        ruleId: 'allow-verified-read',
        reason: `Allowed ${method} on ${site.siteId}`,
        policyVersion: this.config.policyVersion,
        siteId: site.siteId,
      };
    }

    // 4a. Block plaintext HTTP mutations on HTTPS-capable host-allowlisted sites (allow port 80 for GET/HEAD/OPTIONS redirects only)
    const siteSupportsHttps =
      (site.allowedHosts && site.allowedHosts.length > 0) &&
      (site.allowedSchemes ?? ['https', 'http']).includes('https');
    if (siteSupportsHttps && parsedUrl.protocol === 'http:') {
      return this.block(
        'deny-plaintext-http-write',
        `Plaintext HTTP ${method} denied on HTTPS site "${site.siteId}"`,
        'R4',
      );
    }

    // 4b. Explicitly verified read-only RPC POST endpoints (e.g. Notion loadCachedPageChunk)
    if (method === 'POST' && site.readPostEndpoints && site.readPostEndpoints.length > 0) {
      const matchedReadPost = site.readPostEndpoints.find(
        (ep) =>
          (!ep.hostPatterns || matchesAnyHostPattern(host, ep.hostPatterns)) &&
          matchesPathPattern(parsedUrl.pathname, ep.pathPattern),
      );
      if (matchedReadPost) {
        if (ctx.tainted && ctx.actorState !== 'Human') {
          return this.block(
            'deny-read-post-tainted',
            `Read-POST "${matchedReadPost.operationId}" blocked while seat is tainted`,
            'R3',
          );
        }
        if (ctx.bodyUnreadableReason) {
          return this.block(
            'deny-read-post-unreadable-body',
            `Read-POST "${matchedReadPost.operationId}" rejected unreadable body (${ctx.bodyUnreadableReason})`,
            'R3',
          );
        }
        const rpTextBytes = ctx.bodyText !== undefined ? Buffer.byteLength(ctx.bodyText, 'utf8') : 0;
        const rpBodyLen = Math.max(ctx.bodyBytesLength ?? 0, rpTextBytes);
        if (rpBodyLen > this.config.maxInspectableBodyBytes) {
          return this.block(
            'deny-read-post-body-too-large',
            `Read-POST "${matchedReadPost.operationId}" body size ${rpBodyLen} exceeds maxInspectableBodyBytes (${this.config.maxInspectableBodyBytes})`,
            'R3',
          );
        }
        return {
          decision: 'ALLOW',
          auditLog: true,
          risk: 'R0',
          ruleId: 'allow-verified-read-post',
          reason: `Allowed verified read-only POST "${matchedReadPost.operationId}" on ${site.siteId}`,
          policyVersion: this.config.policyVersion,
          siteId: site.siteId,
          operationId: matchedReadPost.operationId,
        };
      }
    }

    // 4c. Human takeover bypass (ONLY when explicitly enabled, actorState === 'Human', AND host is human-writable within allowlisted site)
    if (this.config.allowHumanBypassWriteGate === true && ctx.actorState === 'Human') {
      const hostWritable =
        site.siteId === 'session-allowed'
          ? this.sessionAllowedHosts.get(host)?.allowHumanWrites === true
          : (() => {
              const writableHosts = HUMAN_WRITABLE_HOSTS_BY_SITE[site.siteId];
              return !writableHosts || matchesAnyHostPattern(host, writableHosts);
            })();
      if (hostWritable) {
        return {
          decision: 'ALLOW',
          auditLog: true,
          risk: 'R2',
          ruleId: 'allow-human-takeover-write',
          reason: `Human holds floor control on allowlisted site "${site.siteId}" (${host})`,
          policyVersion: this.config.policyVersion,
          siteId: site.siteId,
        };
      }
      return this.block(
        'deny-human-readonly-host-write',
        `Host "${host}" is strictly read-only even during Human takeover`,
        'R3',
      );
    }

    // 5. Agent write gate: NEVER auto-allowed; only verified allowlisted endpoints can enter HOLD
    const writeEp = site.writeEndpoints.find((ep) => {
      if (ep.method !== method) return false;
      if (ep.hostPatterns && !matchesAnyHostPattern(host, ep.hostPatterns)) return false;
      if (ep.pathname !== undefined && parsedUrl.pathname === ep.pathname) return true;
      if (ep.pathPattern !== undefined && matchesPathPattern(parsedUrl.pathname, ep.pathPattern)) {
        return true;
      }
      return false;
    });
    if (!writeEp) {
      return this.block(
        'deny-unknown-write',
        `Unverified write ${method} ${parsedUrl.pathname} blocked (no heuristic auto-allow)`,
        'R4',
      );
    }

    return this.evaluateMatchedWriteEndpoint(ctx, parsedUrl, method, site, writeEp);
  }

  private block(ruleId: string, reason: string, risk: 'R3' | 'R4'): PolicyDecision {
    return {
      decision: 'BLOCK',
      auditLog: true,
      risk,
      ruleId,
      reason,
      policyVersion: this.config.policyVersion,
    };
  }
}
