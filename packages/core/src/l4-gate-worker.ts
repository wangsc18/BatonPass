import crypto from 'node:crypto';
import dns from 'node:dns';
import http from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import {
  isPublicDnsHostname,
  isValidHostPattern,
  matchesAllowedHost,
  normalizeHostname,
} from '@batonpass/policy';
import type {
  L4SeatGrant,
  L4UpstreamProxyConfig,
  L4WorkerControlMessage,
  L4WorkerEventMessage,
} from '@batonpass/protocol';

export { isPublicDnsHostname, isValidHostPattern, matchesAllowedHost, normalizeHostname };

/** Host Clash proxy (7890) and external-controller API (9090) ports — never reachable from any seat. */
const RESERVED_HOST_PROXY_PORTS = new Set([7890, 9090]);
const MAX_CONNECT_RESPONSE_HEADER_BYTES = 16 * 1024;

export interface L4AuditEvent {
  ts: number;
  seatId: string | null;
  protocol: 'http' | 'connect';
  targetHost: string;
  targetPort: number;
  decision: 'ALLOW' | 'DENY';
  reason: string;
}

export interface L4GateServerOptions {
  listenHost?: string;
  listenPort?: number;
  /** Handshake / connect timeout in ms (default 30_000). */
  socketTimeoutMs?: number;
  /** Established CONNECT tunnel idle timeout in ms (default 300_000 = 5 min) so HTTP/2 & WSS pools don't drop. */
  tunnelIdleTimeoutMs?: number;
  upstreamProxy?: L4UpstreamProxyConfig;
  onAudit?: (ev: L4AuditEvent) => void;
}

function normalizeHost(raw: string): string {
  let h = raw.trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) {
    h = h.slice(1, -1);
  }
  // Strip ALL trailing DNS dots (prevents `localhost..` bypass)
  h = h.replace(/\.+$/, '');
  return h;
}

/**
 * Parses an IPv4 string into 4 octets, or returns null.
 */
function parseIPv4Octets(ip: string): [number, number, number, number] | null {
  if (!net.isIPv4(ip)) return null;
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return [parts[0]!, parts[1]!, parts[2]!, parts[3]!];
}

/**
 * Parses ANY IPv6 representation (compressed `::`, uncompressed `0:0:0:0:0:0:0:1`,
 * hex IPv4-mapped `::ffff:c612:1`, dotted IPv4-mapped `::ffff:198.18.0.1`)
 * into canonical 8 x 16-bit groups (`Uint16Array(8)`).
 */
export function parseIPv6Groups(raw: string): Uint16Array | null {
  let s = normalizeHost(raw);
  // Strip IPv6 zone index if present (e.g. fe80::1%en0)
  const pctIdx = s.indexOf('%');
  if (pctIdx !== -1) s = s.slice(0, pctIdx);
  if (!net.isIPv6(s)) return null;

  // Handle dotted IPv4 suffix (e.g. ::ffff:198.18.0.1)
  const lastColon = s.lastIndexOf(':');
  if (lastColon !== -1 && s.includes('.')) {
    const v4Part = s.slice(lastColon + 1);
    const oct = parseIPv4Octets(v4Part);
    if (!oct) return null;
    const hi = ((oct[0] << 8) | oct[1]).toString(16);
    const lo = ((oct[2] << 8) | oct[3]).toString(16);
    s = `${s.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const dbl = s.split('::');
  if (dbl.length > 2) return null;

  const left = dbl[0] ? dbl[0].split(':') : [];
  const right = dbl.length === 2 && dbl[1] ? dbl[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (dbl.length === 1 && missing !== 0) return null;
  if (dbl.length === 2 && missing < 1) return null;

  const out = new Uint16Array(8);
  let idx = 0;
  for (const grp of left) {
    const val = parseInt(grp, 16);
    if (!Number.isInteger(val) || val < 0 || val > 0xffff) return null;
    out[idx++] = val;
  }
  if (dbl.length === 2) {
    idx += missing;
  }
  for (const grp of right) {
    const val = parseInt(grp, 16);
    if (!Number.isInteger(val) || val < 0 || val > 0xffff) return null;
    out[idx++] = val;
  }
  return out;
}

/**
 * Extracts embedded IPv4 octets from IPv4-mapped (`::ffff:0:0/96`),
 * IPv4-compatible (`::/96` excluding `::` and `::1`), or NAT64 (`64:ff9b::/96`).
 */
function extractEmbeddedIPv4(groups: Uint16Array): [number, number, number, number] | null {
  const isMapped =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff;
  const isCompat =
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0 &&
    !(groups[6] === 0 && (groups[7] === 0 || groups[7] === 1));
  const isNat64 =
    groups[0] === 0x0064 &&
    groups[1] === 0xff9b &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0;
  if (!isMapped && !isCompat && !isNat64) return null;
  const g6 = groups[6]!;
  const g7 = groups[7]!;
  return [(g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff];
}

function resolveIPv4Octets(raw: string): [number, number, number, number] | null {
  const h = normalizeHost(raw);
  const direct = parseIPv4Octets(h);
  if (direct) return direct;
  const g = parseIPv6Groups(h);
  if (!g) return null;
  return extractEmbeddedIPv4(g);
}

function canonicalizeHostForMatch(raw: string): string {
  const h = normalizeHost(raw);
  const v4 = parseIPv4Octets(h);
  if (v4) return v4.join('.');
  const g = parseIPv6Groups(h);
  if (g) {
    const emb = extractEmbeddedIPv4(g);
    if (emb) return `::ffff:${emb.join('.')}`;
    return Array.from(g, (n) => n.toString(16)).join(':');
  }
  return h;
}

function isLoopbackOrUnspecifiedHost(raw: string): boolean {
  const host = normalizeHost(raw);
  if (host === 'localhost' || host.endsWith('.localhost')) {
    return true;
  }
  const v4 = resolveIPv4Octets(host);
  if (v4) {
    return v4[0] === 127 || v4[0] === 0;
  }
  const g = parseIPv6Groups(host);
  if (g) {
    const allZero = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0;
    if (allZero && (g[7] === 0 || g[7] === 1)) return true; // :: or ::1 (incl 0:0:0:0:0:0:0:1)
  }
  return false;
}

/**
 * Unconditionally blocks Clash fake-IP range 198.18.0.0/15 (both IPv4 and IPv4-mapped IPv6,
 * including URL-normalized hex form like `::ffff:c612:1`).
 */
export function isClashFakeIp(raw: string): boolean {
  const v4 = resolveIPv4Octets(raw);
  if (!v4) return false;
  return v4[0] === 198 && (v4[1] === 18 || v4[1] === 19);
}

/**
 * Returns true ONLY for assignable pure IPv4 Clash TUN fake-IPs (`198.18.0.2`–`198.19.255.254`).
 * Explicitly excludes:
 * - IPv6-mapped / NAT64 forms (`::ffff:198.18.x.x`, `64:ff9b::c612:x`)
 * - Network address `198.18.0.0`
 * - Local `utun` interface gateway `198.18.0.1` (must never be reachable via DNS rebinding!)
 * - Subnet broadcast `198.19.255.255`
 */
export function isClashTunAssignableFakeIpv4(raw: string): boolean {
  const h = normalizeHost(raw);
  if (!net.isIPv4(h)) return false;
  const v4 = parseIPv4Octets(h);
  if (!v4) return false;
  const [a, b, c, d] = v4;
  if (a !== 198 || (b !== 18 && b !== 19)) return false;
  if (b === 18 && c === 0 && (d === 0 || d === 1)) return false;
  if (b === 19 && c === 255 && d === 255) return false;
  return true;
}

/**
 * Validates and sanitizes an incoming HTTP proxy request URL.
 * Rejects non-http schemes, embedded userinfo (`user:pass@host`), and CR/LF control chars,
 * and constructs an explicit upstream absolute-URI stripped of userinfo and fragments (`#...`).
 */
export function sanitizeHttpProxyTargetUrl(
  rawUrl: string,
):
  | { ok: true; parsedUrl: URL; host: string; port: number; upstreamAbsoluteUri: string }
  | { ok: false; status: 400 | 403; reason: string } {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    return { ok: false, status: 400, reason: 'invalid_url' };
  }
  if (parsedUrl.protocol !== 'http:') {
    return { ok: false, status: 403, reason: 'scheme_denied' };
  }
  if (parsedUrl.username || parsedUrl.password) {
    return { ok: false, status: 400, reason: 'url_userinfo_denied' };
  }
  const host = normalizeHost(parsedUrl.hostname);
  const port = parsedUrl.port ? Number(parsedUrl.port) : 80;
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, status: 400, reason: 'invalid_url' };
  }
  const upstreamAbsoluteUri = `http://${parsedUrl.host}${parsedUrl.pathname}${parsedUrl.search}`;
  if (/[\r\n\0]/.test(upstreamAbsoluteUri)) {
    return { ok: false, status: 400, reason: 'invalid_url' };
  }
  return { ok: true, parsedUrl, host, port, upstreamAbsoluteUri };
}

/**
 * Detects private, loopback, link-local, CGNAT, and reserved IPv4/IPv6 literals or `*.localhost`.
 */
export function isPrivateOrReservedHost(raw: string): boolean {
  const host = normalizeHost(raw);
  if (isLoopbackOrUnspecifiedHost(host) || isClashFakeIp(host)) return true;

  const v4 = resolveIPv4Octets(host);
  if (v4) {
    const [a, b] = v4;
    if (a === 10) return true;                          // 10.0.0.0/8
    if (a === 100 && b >= 64 && b <= 127) return true;  // 100.64.0.0/10 (CGNAT)
    if (a === 127 || a === 0) return true;              // loopback / unspecified
    if (a === 169 && b === 254) return true;            // link-local
    if (a === 172 && b >= 16 && b <= 31) return true;   // 172.16.0.0/12
    if (a === 192 && b === 168) return true;            // 192.168.0.0/16
    if (a >= 224) return true;                          // multicast / reserved
    return false;
  }

  const g = parseIPv6Groups(host);
  if (g) {
    const g0 = g[0]!;
    if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((g0 & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  }
  return false;
}

/**
 * Validates that an HTTP Host header matches the normalized target URL authority.
 */
export function isHostHeaderConsistent(
  hostHeader: string | undefined,
  parsedUrl: URL,
): boolean {
  if (!hostHeader) return true;
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed || /[\/\\\s@?#]/.test(trimmed)) return false;
  let parsedHeader: URL;
  try {
    parsedHeader = new URL(`http://${trimmed}`);
  } catch {
    return false;
  }
  if (parsedHeader.username || parsedHeader.password || parsedHeader.pathname !== '/') {
    return false;
  }
  const hHost = canonicalizeHostForMatch(parsedHeader.hostname);
  const uHost = canonicalizeHostForMatch(parsedUrl.hostname);
  const hPort = parsedHeader.port ? Number(parsedHeader.port) : 80;
  const uPort = parsedUrl.port ? Number(parsedUrl.port) : parsedUrl.protocol === 'https:' ? 443 : 80;
  return hHost === uHost && hPort === uPort;
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function parseProxyAuthHeader(headerVal: string | undefined): {
  seatId?: string;
  token: string;
} | null {
  if (!headerVal) return null;
  const trimmed = headerVal.trim();
  if (/^basic\s+/i.test(trimmed)) {
    const b64 = trimmed.replace(/^basic\s+/i, '').trim();
    const decoded = Buffer.from(b64, 'base64').toString('utf8');
    const idx = decoded.indexOf(':');
    if (idx < 0) return null;
    const seatId = decoded.slice(0, idx);
    const token = decoded.slice(idx + 1);
    if (!token) return null;
    return { seatId: seatId || undefined, token };
  }
  if (/^bearer\s+/i.test(trimmed)) {
    const raw = trimmed.replace(/^bearer\s+/i, '').trim();
    const idx = raw.indexOf(':');
    if (idx > 0) {
      return { seatId: raw.slice(0, idx), token: raw.slice(idx + 1) };
    }
    return raw ? { token: raw } : null;
  }
  return null;
}

function parseConnectAuthority(rawTarget: string): { host: string; port: number } | null {
  const t = rawTarget.trim();
  if (!t) return null;
  if (t.startsWith('[')) {
    const endBracket = t.indexOf(']');
    if (endBracket < 0) return null;
    const host = normalizeHost(t.slice(0, endBracket + 1));
    const rest = t.slice(endBracket + 1);
    if (!rest.startsWith(':')) return null;
    const port = Number(rest.slice(1));
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
    return { host, port };
  }
  const colonIdx = t.lastIndexOf(':');
  if (colonIdx <= 0) return null;
  const host = normalizeHost(t.slice(0, colonIdx));
  const port = Number(t.slice(colonIdx + 1));
  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { host, port };
}

/**
 * Minimal RFC 1928 SOCKS5H client handshake (no-auth `0x00`, `ATYP=0x03` for hostnames so
 * zero local DNS lookup occurs). Works on both `net.Socket` and in-memory `Duplex` streams.
 */
export function performSocks5hHandshake(
  stream: Duplex,
  targetHost: string,
  targetPort: number,
  timeoutMs = 15_000,
): Promise<{ leftover: Buffer }> {
  const normHost = normalizeHost(targetHost);
  if (!normHost || /[\r\n\0\s]/.test(normHost)) {
    return Promise.reject(new Error(`SOCKS5_INVALID_HOST:${targetHost}`));
  }
  if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
    return Promise.reject(new Error(`SOCKS5_INVALID_PORT:${targetPort}`));
  }

  let addrPart: Buffer;
  const v4 = parseIPv4Octets(normHost);
  if (v4) {
    addrPart = Buffer.from([0x01, v4[0], v4[1], v4[2], v4[3]]);
  } else {
    const v6 = parseIPv6Groups(normHost);
    if (v6) {
      addrPart = Buffer.alloc(17);
      addrPart[0] = 0x04;
      for (let i = 0; i < 8; i += 1) {
        addrPart.writeUInt16BE(v6[i]!, 1 + i * 2);
      }
    } else {
      if (!/^[\x21-\x7e]+$/.test(normHost)) {
        return Promise.reject(new Error(`SOCKS5_NON_ASCII_HOST:${normHost}`));
      }
      const domainBuf = Buffer.from(normHost, 'ascii');
      if (domainBuf.length === 0 || domainBuf.length > 255) {
        return Promise.reject(new Error(`SOCKS5_HOST_LENGTH_INVALID:${domainBuf.length}`));
      }
      addrPart = Buffer.concat([Buffer.from([0x03, domainBuf.length]), domainBuf]);
    }
  }

  const portBuf = Buffer.from([(targetPort >> 8) & 0xff, targetPort & 0xff]);
  const connectReq = Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrPart, portBuf]);

  return new Promise<{ leftover: Buffer }>((resolve, reject) => {
    let settled = false;
    let stage: 'greeting' | 'connect' = 'greeting';
    let buf: Buffer = Buffer.alloc(0);

    const timer = setTimeout(() => {
      fail(new Error('SOCKS5_TIMEOUT'));
    }, timeoutMs);

    const cleanup = () => {
      clearTimeout(timer);
      stream.off('data', onData);
      stream.off('error', onError);
      stream.off('end', onEnd);
      stream.off('close', onClose);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const succeed = (leftover: Buffer) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ leftover });
    };

    const processBuffer = () => {
      if (stage === 'greeting') {
        if (buf.length < 2) return;
        const ver = buf[0]!;
        const method = buf[1]!;
        if (ver !== 0x05) {
          fail(new Error(`SOCKS5_BAD_VERSION:${ver}`));
          return;
        }
        if (method !== 0x00) {
          fail(new Error(`SOCKS5_AUTH_REJECTED:method=0x${method.toString(16)}`));
          return;
        }
        buf = Buffer.from(buf.subarray(2));
        stage = 'connect';
        stream.write(connectReq);
      }

      if (stage === 'connect') {
        if (buf.length < 4) return;
        const ver = buf[0]!;
        const rep = buf[1]!;
        const atyp = buf[3]!;
        if (ver !== 0x05) {
          fail(new Error(`SOCKS5_BAD_VERSION:${ver}`));
          return;
        }
        if (rep !== 0x00) {
          fail(new Error(`SOCKS5_CONNECT_FAILED:rep=0x${rep.toString(16)}`));
          return;
        }
        let totalLen: number;
        if (atyp === 0x01) {
          totalLen = 10; // 4 header + 4 IPv4 + 2 port
        } else if (atyp === 0x04) {
          totalLen = 22; // 4 header + 16 IPv6 + 2 port
        } else if (atyp === 0x03) {
          if (buf.length < 5) return;
          totalLen = 7 + buf[4]!; // 4 header + 1 len + domain + 2 port
        } else {
          fail(new Error(`SOCKS5_UNSUPPORTED_ATYP:0x${atyp.toString(16)}`));
          return;
        }
        if (buf.length < totalLen) return;
        const leftover = Buffer.from(buf.subarray(totalLen));
        succeed(leftover);
      }
    };

    const onData = (chunk: Buffer | string) => {
      const b = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      buf = buf.length === 0 ? Buffer.from(b) : Buffer.concat([buf, b]);
      processBuffer();
    };
    const onError = (err: Error) => fail(err);
    const onEnd = () => fail(new Error('SOCKS5_EOF'));
    const onClose = () => fail(new Error('SOCKS5_CLOSED'));

    stream.on('data', onData);
    stream.on('error', onError);
    stream.on('end', onEnd);
    stream.on('close', onClose);

    // RFC 1928 Greeting: VER=5, NMETHODS=1, METHODS=[0x00 NO AUTH]
    stream.write(Buffer.from([0x05, 0x01, 0x00]));
  });
}

/**
 * HTTP `CONNECT` tunnel handshake against an upstream HTTP proxy (e.g. `127.0.0.1:7890`).
 * Never forwards client `Proxy-Authorization` headers. Preserves any trailing bytes after `\r\n\r\n`.
 */
export function performHttpConnectHandshake(
  stream: Duplex,
  targetHost: string,
  targetPort: number,
  timeoutMs = 15_000,
): Promise<{ leftover: Buffer }> {
  const normHost = normalizeHost(targetHost);
  if (!normHost || /[\r\n\0\s]/.test(normHost)) {
    return Promise.reject(new Error(`UPSTREAM_CONNECT_INVALID_HOST:${targetHost}`));
  }
  if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
    return Promise.reject(new Error(`UPSTREAM_CONNECT_INVALID_PORT:${targetPort}`));
  }
  const authority = net.isIPv6(normHost) ? `[${normHost}]:${targetPort}` : `${normHost}:${targetPort}`;
  const reqText =
    `CONNECT ${authority} HTTP/1.1\r\n` +
    `Host: ${authority}\r\n` +
    `Proxy-Connection: Keep-Alive\r\n\r\n`;

  return new Promise<{ leftover: Buffer }>((resolve, reject) => {
    let settled = false;
    let buf: Buffer = Buffer.alloc(0);

    const timer = setTimeout(() => {
      fail(new Error('UPSTREAM_CONNECT_TIMEOUT'));
    }, timeoutMs);

    const cleanup = () => {
      clearTimeout(timer);
      stream.off('data', onData);
      stream.off('error', onError);
      stream.off('end', onEnd);
      stream.off('close', onClose);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const succeed = (leftover: Buffer) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ leftover });
    };

    const onData = (chunk: Buffer | string) => {
      const b = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      buf = buf.length === 0 ? Buffer.from(b) : Buffer.concat([buf, b]);
      const headerEnd = buf.indexOf('\r\n\r\n');
      if (headerEnd === -1) {
        if (buf.length > MAX_CONNECT_RESPONSE_HEADER_BYTES) {
          fail(new Error('UPSTREAM_CONNECT_HEADERS_TOO_LARGE'));
        }
        return;
      }
      const headerText = buf.subarray(0, headerEnd).toString('latin1');
      const statusLine = headerText.split('\r\n', 1)[0] ?? '';
      const match = /^HTTP\/1\.[01]\s+(\d{3})(?:\s|$)/i.exec(statusLine);
      if (!match) {
        fail(new Error(`UPSTREAM_CONNECT_MALFORMED_STATUS:${statusLine}`));
        return;
      }
      const status = Number(match[1]);
      if (status !== 200) {
        fail(new Error(`UPSTREAM_CONNECT_FAILED:${status}`));
        return;
      }
      const leftover = Buffer.from(buf.subarray(headerEnd + 4));
      succeed(leftover);
    };
    const onError = (err: Error) => fail(err);
    const onEnd = () => fail(new Error('UPSTREAM_CONNECT_EOF'));
    const onClose = () => fail(new Error('UPSTREAM_CONNECT_CLOSED'));

    stream.on('data', onData);
    stream.on('error', onError);
    stream.on('end', onEnd);
    stream.on('close', onClose);

    stream.write(reqText);
  });
}

/**
 * Isolated L4 HTTP/CONNECT proxy gate designed to run inside an Electron `utilityProcess`
 * (or standalone Node worker / test harness).
 *
 * Security properties:
 * - Default-deny: only explicitly granted exact or strict leading-wildcard `(host, port, protocol)` targets pass.
 * - Per-seat revocable `Proxy-Authorization` tokens verified in constant time.
 * - Unconditionally rejects self-loop, host proxy/controller ports (`7890`/`9090` + configured upstream),
 *   and raw Clash fake-IP literals `198.18.0.0/15` coming from seats.
 * - Supports upstream proxy chaining (`http`, `socks5h` with ATYP=0x03 zero local DNS) and scoped
 *   Clash TUN DNS-resolved fake-IP passthrough (`mode: 'direct', allowClashTunResolvedFakeIp: true`).
 * - Tracks all active sockets per seat and destroys them synchronously upon `revokeSeat`.
 */
export class L4GateServer {
  private readonly grantsBySeat = new Map<string, L4SeatGrant>();
  private readonly socketsBySeat = new Map<string, Set<net.Socket>>();
  private readonly socketTimeoutMs: number;
  private readonly tunnelIdleTimeoutMs: number;
  private readonly onAudit?: (ev: L4AuditEvent) => void;
  private upstreamProxy: L4UpstreamProxyConfig = {
    mode: 'direct',
    allowClashTunResolvedFakeIp: false,
  };
  private server: http.Server | null = null;
  private listenHost = '127.0.0.1';
  private listenPort = 0;

  constructor(opts: L4GateServerOptions = {}) {
    this.listenHost = opts.listenHost ?? '127.0.0.1';
    this.listenPort = opts.listenPort ?? 0;
    this.socketTimeoutMs = opts.socketTimeoutMs ?? 30_000;
    this.tunnelIdleTimeoutMs = opts.tunnelIdleTimeoutMs ?? 300_000;
    this.onAudit = opts.onAudit;
    if (opts.upstreamProxy) {
      this.setUpstreamProxy(opts.upstreamProxy);
    }
  }

  getAddress(): { host: string; port: number } {
    return { host: this.listenHost, port: this.listenPort };
  }

  getTunnelIdleTimeoutMs(): number {
    return this.tunnelIdleTimeoutMs;
  }

  getUpstreamProxy(): L4UpstreamProxyConfig {
    return { ...this.upstreamProxy };
  }

  setUpstreamProxy(cfg: L4UpstreamProxyConfig): void {
    if (cfg.mode === 'http' || cfg.mode === 'socks5h') {
      const host = cfg.host ? normalizeHost(cfg.host) : '';
      const port = cfg.port;
      if (!host || !Number.isInteger(port) || !port || port < 1 || port > 65535) {
        throw new Error(`Invalid upstreamProxy config for mode "${cfg.mode}"`);
      }
      this.upstreamProxy = {
        mode: cfg.mode,
        host,
        port,
        allowClashTunResolvedFakeIp: false,
      };
      return;
    }
    this.upstreamProxy = {
      mode: 'direct',
      allowClashTunResolvedFakeIp: Boolean(cfg.allowClashTunResolvedFakeIp),
    };
  }

  grantSeat(grant: L4SeatGrant): void {
    const normalizedTargets = grant.allowedTargets.map((t) => {
      if (!isValidHostPattern(t.host)) {
        throw new Error(`Invalid L4 allowlist host pattern: "${t.host}"`);
      }
      const norm = normalizeHostname(t.host);
      const storedHost = norm.startsWith('*.') ? norm : canonicalizeHostForMatch(norm);
      return {
        host: storedHost,
        port: t.port,
        protocols: t.protocols ? [...t.protocols] : (['http', 'connect'] as Array<'http' | 'connect'>),
      };
    });
    const normalizedDeniedHosts = grant.deniedHosts?.map((h) => {
      if (!isValidHostPattern(h)) {
        throw new Error(`Invalid L4 denylist host pattern: "${h}"`);
      }
      const norm = normalizeHostname(h);
      return norm.startsWith('*.') ? norm : canonicalizeHostForMatch(norm);
    });
    this.grantsBySeat.set(grant.seatId, {
      ...grant,
      allowedTargets: normalizedTargets,
      ...(normalizedDeniedHosts ? { deniedHosts: normalizedDeniedHosts } : {}),
    });
  }

  revokeSeat(seatId: string, seatInstanceId?: string): number {
    const existing = this.grantsBySeat.get(seatId);
    if (existing && (!seatInstanceId || existing.seatInstanceId === seatInstanceId)) {
      this.grantsBySeat.delete(seatId);
    }
    const sockets = this.socketsBySeat.get(seatId);
    let destroyed = 0;
    if (sockets) {
      for (const sock of [...sockets]) {
        try {
          sock.destroy();
          destroyed += 1;
        } catch {
          // ignore
        }
      }
      sockets.clear();
      this.socketsBySeat.delete(seatId);
    }
    return destroyed;
  }

  async start(): Promise<{ host: string; port: number }> {
    if (this.server) return this.getAddress();

    const srv = http.createServer((req, res) => {
      this.handleHttpProxy(req, res);
    });
    srv.on('connect', (req, clientSock, head) => {
      this.handleConnect(req, clientSock as net.Socket, head);
    });
    srv.on('clientError', (_err, sock) => {
      try {
        sock.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      } catch {
        sock.destroy();
      }
    });

    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(this.listenPort, this.listenHost, () => {
        srv.off('error', reject);
        const addr = srv.address();
        if (addr && typeof addr === 'object') {
          this.listenPort = addr.port;
          this.listenHost = addr.address;
        }
        resolve();
      });
    });

    this.server = srv;
    return this.getAddress();
  }

  async stop(): Promise<void> {
    for (const seatId of [...this.socketsBySeat.keys()]) {
      this.revokeSeat(seatId);
    }
    this.grantsBySeat.clear();
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }

  /**
   * Pure decision helper exposing the exact auth + target evaluation logic used by HTTP/CONNECT
   * handlers (enables deterministic unit testing without OS sockets).
   */
  evaluateAccess(params: {
    authHeader?: string;
    protocol: 'http' | 'connect';
    targetHost: string;
    targetPort: number;
    hostHeader?: string;
  }): { status: 200 | 400 | 403 | 407; seatId: string | null; reason: string } {
    const grant = this.authenticate(params.authHeader);
    if (!grant) {
      return { status: 407, seatId: null, reason: 'proxy_auth_required' };
    }
    const host = canonicalizeHostForMatch(params.targetHost);
    if (params.protocol === 'http' && params.hostHeader !== undefined) {
      const syntheticUrl = new URL(
        `http://${net.isIPv6(params.targetHost.replace(/^\[|\]$/g, '')) ? `[${params.targetHost.replace(/^\[|\]$/g, '')}]` : params.targetHost}:${params.targetPort}/`,
      );
      if (!isHostHeaderConsistent(params.hostHeader, syntheticUrl)) {
        return { status: 400, seatId: grant.seatId, reason: 'host_header_mismatch' };
      }
    }
    const verdict = this.evaluateTarget(grant, params.protocol, host, params.targetPort);
    if (!verdict.allowed) {
      return { status: 403, seatId: grant.seatId, reason: verdict.reason };
    }
    return { status: 200, seatId: grant.seatId, reason: 'allowlisted' };
  }

  /**
   * Pure DNS resolution evaluation helper (called by `createGuardedLookup` and unit tests).
   * - Always blocks self-loop and host proxy/controller targets (`7890`/`9090` + configured upstream).
   * - Exempts Clash TUN DNS-resolved `198.18.0.0/15` ONLY when `upstreamProxy.mode === 'direct'` AND
   *   `allowClashTunResolvedFakeIp === true` AND `originalHostname` is an allowlisted DNS hostname
   *   (NOT an IP literal).
   * - Blocks all other private/loopback/reserved IPs unless that exact IP was explicitly granted.
   */
  evaluateResolvedIpForHostname(
    grant: L4SeatGrant,
    protocol: 'http' | 'connect',
    originalHostname: string,
    resolvedIp: string,
    port: number,
  ): { allowed: true; reason: string } | { allowed: false; reason: string } {
    const origNorm = normalizeHostname(originalHostname);
    const canonIp = canonicalizeHostForMatch(resolvedIp);

    if (isLoopbackOrUnspecifiedHost(canonIp) && port === this.listenPort) {
      return { allowed: false, reason: 'dns_rebinding_self_loop_denied' };
    }
    if (this.isBlockedUpstreamProxyTarget(canonIp, port)) {
      return { allowed: false, reason: 'dns_rebinding_upstream_proxy_denied' };
    }
    if (isClashFakeIp(canonIp)) {
      const canUseClashTunFakeIp =
        this.upstreamProxy.mode === 'direct' &&
        this.upstreamProxy.allowClashTunResolvedFakeIp === true &&
        isClashTunAssignableFakeIpv4(resolvedIp) &&
        net.isIP(origNorm) === 0 &&
        this.evaluateTarget(grant, protocol, origNorm, port).allowed;
      if (canUseClashTunFakeIp) {
        return { allowed: true, reason: 'clash_tun_resolved_fake_ip_allowed' };
      }
      return { allowed: false, reason: 'dns_rebinding_clash_fake_ip_denied' };
    }
    if (isPrivateOrReservedHost(canonIp)) {
      const ipExplicitlyAllowed = grant.allowedTargets.some(
        (entry) =>
          !entry.host.startsWith('*.') &&
          entry.host === canonIp &&
          entry.port === port &&
          (!entry.protocols || entry.protocols.includes(protocol)),
      );
      if (!ipExplicitlyAllowed) {
        return { allowed: false, reason: 'dns_rebinding_private_denied' };
      }
    }
    return { allowed: true, reason: 'resolved_ip_allowed' };
  }

  /**
   * DNS rebinding guard: when dialing an allowlisted hostname directly, verifies every resolved IP
   * via `evaluateResolvedIpForHostname`.
   */
  private createGuardedLookup(
    grant: L4SeatGrant,
    protocol: 'http' | 'connect',
    port: number,
  ): net.LookupFunction {
    return (hostname, options, callback) => {
      const normalized = canonicalizeHostForMatch(hostname);
      // If the request is already for an explicitly allowlisted IP literal (e.g. 127.0.0.1:<quotePort>), bypass DNS
      const ipVer = net.isIP(normalized);
      if (ipVer !== 0) {
        process.nextTick(() => {
          if (options && typeof options === 'object' && options.all) {
            callback(null, [{ address: normalized, family: ipVer }]);
          } else {
            callback(null, normalized, ipVer);
          }
        });
        return;
      }
      dns.lookup(hostname, options, (err, address, family) => {
        if (err) {
          callback(err, address as never, family as never);
          return;
        }
        const addrs: Array<{ address: string; family: number }> = Array.isArray(address)
          ? address
          : [{ address: String(address), family: family ?? 4 }];
        for (const a of addrs) {
          const check = this.evaluateResolvedIpForHostname(
            grant,
            protocol,
            hostname,
            a.address,
            port,
          );
          if (!check.allowed) {
            const canonIp = canonicalizeHostForMatch(a.address);
            this.emitAudit(grant.seatId, protocol, canonIp, port, 'DENY', check.reason);
            callback(new Error(`DNS_REBINDING_DENIED:${canonIp}:${check.reason}`), '' as never, 4);
            return;
          }
        }
        callback(null, address as never, family as never);
      });
    };
  }

  private authenticate(authHeader: string | undefined): L4SeatGrant | null {
    const parsed = parseProxyAuthHeader(authHeader);
    if (!parsed) return null;
    if (parsed.seatId) {
      const grant = this.grantsBySeat.get(parsed.seatId);
      if (!grant) return null;
      return timingSafeEqualStr(parsed.token, grant.proxyToken) ? grant : null;
    }
    for (const grant of this.grantsBySeat.values()) {
      if (timingSafeEqualStr(parsed.token, grant.proxyToken)) {
        return grant;
      }
    }
    return null;
  }

  private isBlockedUpstreamProxyTarget(canonHost: string, port: number): boolean {
    if (isLoopbackOrUnspecifiedHost(canonHost) && RESERVED_HOST_PROXY_PORTS.has(port)) {
      return true;
    }
    if (
      this.upstreamProxy.mode !== 'direct' &&
      this.upstreamProxy.host &&
      this.upstreamProxy.port === port
    ) {
      const upCanon = canonicalizeHostForMatch(this.upstreamProxy.host);
      if (canonHost === upCanon) return true;
      if (isLoopbackOrUnspecifiedHost(upCanon) && isLoopbackOrUnspecifiedHost(canonHost)) {
        return true;
      }
    }
    return false;
  }

  private shouldUseUpstreamProxy(rawTargetHost: string): boolean {
    return (
      (this.upstreamProxy.mode === 'http' || this.upstreamProxy.mode === 'socks5h') &&
      Boolean(this.upstreamProxy.host) &&
      Boolean(this.upstreamProxy.port) &&
      !isPrivateOrReservedHost(rawTargetHost)
    );
  }

  private matchesGrantAllowlist(
    grant: L4SeatGrant,
    protocol: 'http' | 'connect',
    rawHost: string,
    port: number,
  ): boolean {
    const host = canonicalizeHostForMatch(rawHost);
    return grant.allowedTargets.some((entry) => {
      if (entry.port !== port) return false;
      if (entry.protocols && !entry.protocols.includes(protocol)) return false;
      if (entry.host.startsWith('*.')) {
        return matchesAllowedHost(host, entry.host);
      }
      return entry.host === host;
    });
  }

  private evaluateTarget(
    grant: L4SeatGrant,
    protocol: 'http' | 'connect',
    rawHost: string,
    port: number,
  ): { allowed: true } | { allowed: false; reason: string } {
    const host = canonicalizeHostForMatch(rawHost);
    // 1. Unconditionally deny self-loop to L4 gate listen port
    if (isLoopbackOrUnspecifiedHost(host) && port === this.listenPort) {
      return { allowed: false, reason: 'self_loop_denied' };
    }
    // 2. Unconditionally deny direct seat access to configured upstream proxy or Clash ports (7890/9090)
    if (this.isBlockedUpstreamProxyTarget(host, port)) {
      return { allowed: false, reason: 'upstream_proxy_direct_denied' };
    }
    // 3. Unconditionally deny raw Clash fake-IP literals 198.18.0.0/15 from seats (EVEN when TUN passthrough is enabled!)
    if (isClashFakeIp(host)) {
      return { allowed: false, reason: 'clash_fake_ip_denied' };
    }
    // 3b. Explicit per-seat host denylist (e.g. tracking subdomains excluded from a wildcard)
    if (
      grant.deniedHosts &&
      grant.deniedHosts.some((pat) =>
        pat.startsWith('*.') ? matchesAllowedHost(host, pat) : pat === host,
      )
    ) {
      return { allowed: false, reason: 'host_explicitly_denied' };
    }
    // 4. Exact or strict leading-wildcard allowlist match
    const matched = this.matchesGrantAllowlist(grant, protocol, host, port);
    if (matched) {
      return { allowed: true };
    }
    // 5. Open-Web public internet mode: allow any valid public DNS hostname on 443/80 ONLY
    //    (all IP literals, loopback, private, IPv4-mapped IPv6, NAT64, Clash 198.18, 7890/9090,
    //     upstream proxy port, and deniedHosts remain unconditionally blocked!)
    if (grant.allowPublicInternet === true) {
      if (isPrivateOrReservedHost(host)) {
        return { allowed: false, reason: 'private_or_loopback_denied' };
      }
      if (net.isIP(host) !== 0) {
        return { allowed: false, reason: 'ip_literal_denied' };
      }
      if (!isPublicDnsHostname(host)) {
        return { allowed: false, reason: 'non_public_host_denied' };
      }
      const allowedPublicPort =
        (protocol === 'connect' && port === 443) ||
        (protocol === 'http' && (port === 80 || port === 443));
      if (!allowedPublicPort) {
        return { allowed: false, reason: 'port_not_allowed' };
      }
      return { allowed: true };
    }
    const reason = isPrivateOrReservedHost(host)
      ? 'private_or_loopback_denied'
      : 'host_not_in_allowlist';
    return { allowed: false, reason };
  }

  private trackSocket(seatId: string, sock: net.Socket): void {
    let set = this.socketsBySeat.get(seatId);
    if (!set) {
      set = new Set();
      this.socketsBySeat.set(seatId, set);
    }
    set.add(sock);
    const untrack = () => {
      set?.delete(sock);
    };
    sock.once('close', untrack);
    sock.once('error', untrack);
  }

  private emitAudit(
    seatId: string | null,
    protocol: 'http' | 'connect',
    targetHost: string,
    targetPort: number,
    decision: 'ALLOW' | 'DENY',
    reason: string,
  ): void {
    this.onAudit?.({
      ts: Date.now(),
      seatId,
      protocol,
      targetHost,
      targetPort,
      decision,
      reason,
    });
  }

  private sendPlainError(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    status: number,
    body: string,
    extraHeaders: http.OutgoingHttpHeaders = {},
  ): void {
    req.resume();
    const buf = Buffer.from(body, 'utf8');
    res.writeHead(status, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Length': String(buf.length),
      Connection: 'close',
      'Proxy-Connection': 'close',
      ...extraHeaders,
    });
    res.end(buf);
  }

  private stripHopByHopHeaders(
    headers: http.IncomingHttpHeaders,
  ): http.OutgoingHttpHeaders {
    const hopByHop = new Set([
      'connection',
      'keep-alive',
      'proxy-authenticate',
      'proxy-authorization',
      'proxy-connection',
      'te',
      'trailers',
      'transfer-encoding',
      'upgrade',
    ]);
    const connVal = headers.connection;
    if (typeof connVal === 'string') {
      for (const tok of connVal.split(',')) {
        const name = tok.trim().toLowerCase();
        if (name) hopByHop.add(name);
      }
    }
    const out: http.OutgoingHttpHeaders = {};
    for (const [k, v] of Object.entries(headers)) {
      if (v === undefined) continue;
      if (hopByHop.has(k.toLowerCase())) continue;
      out[k] = v;
    }
    return out;
  }

  private handleHttpProxy(req: http.IncomingMessage, res: http.ServerResponse): void {
    const authHeader =
      typeof req.headers['proxy-authorization'] === 'string'
        ? req.headers['proxy-authorization']
        : undefined;
    const grant = this.authenticate(authHeader);

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url ?? '');
    } catch {
      this.emitAudit(grant?.seatId ?? null, 'http', '', 0, 'DENY', 'invalid_url');
      this.sendPlainError(req, res, 400, 'BATONPASS_L4_BAD_REQUEST');
      return;
    }

    const rawHost = normalizeHost(parsedUrl.hostname);
    const rawPort = parsedUrl.port ? Number(parsedUrl.port) : parsedUrl.protocol === 'https:' ? 443 : 80;

    if (!grant) {
      this.emitAudit(null, 'http', rawHost, rawPort, 'DENY', 'proxy_auth_required');
      this.sendPlainError(req, res, 407, 'BATONPASS_L4_AUTH_REQUIRED', {
        'Proxy-Authenticate': 'Basic realm="BatonPass-L4"',
      });
      return;
    }

    const sanitized = sanitizeHttpProxyTargetUrl(req.url ?? '');
    if (!sanitized.ok) {
      this.emitAudit(grant.seatId, 'http', rawHost, rawPort, 'DENY', sanitized.reason);
      this.sendPlainError(req, res, sanitized.status, `BATONPASS_L4_DENIED:${sanitized.reason}`);
      return;
    }

    const { host, port, upstreamAbsoluteUri } = sanitized;
    parsedUrl = sanitized.parsedUrl;

    const hostHeader = typeof req.headers.host === 'string' ? req.headers.host : undefined;
    if (!isHostHeaderConsistent(hostHeader, parsedUrl)) {
      this.emitAudit(grant.seatId, 'http', host, port, 'DENY', 'host_header_mismatch');
      this.sendPlainError(req, res, 400, 'BATONPASS_L4_HOST_MISMATCH');
      return;
    }

    const verdict = this.evaluateTarget(grant, 'http', host, port);
    if (!verdict.allowed) {
      this.emitAudit(grant.seatId, 'http', host, port, 'DENY', verdict.reason);
      this.sendPlainError(req, res, 403, `BATONPASS_L4_DENIED:${verdict.reason}:${host}:${port}`);
      return;
    }

    this.emitAudit(grant.seatId, 'http', host, port, 'ALLOW', 'allowlisted');
    if (req.socket) this.trackSocket(grant.seatId, req.socket);

    const fwdHeaders = this.stripHopByHopHeaders(req.headers);
    fwdHeaders.host = parsedUrl.host;

    const attachHttpForward = (upReq: http.ClientRequest) => {
      upReq.on('socket', (sock) => {
        this.trackSocket(grant.seatId, sock);
      });
      upReq.on('timeout', () => {
        upReq.destroy(new Error('upstream timeout'));
      });
      upReq.on('error', (err) => {
        if (!res.headersSent) {
          this.sendPlainError(req, res, 502, `BATONPASS_L4_UPSTREAM_ERROR:${err.message}`);
        } else {
          res.destroy();
        }
      });
      res.on('close', () => {
        if (!res.writableEnded) {
          upReq.destroy();
        }
      });

      const hasBody =
        req.headers['content-length'] !== undefined ||
        req.headers['transfer-encoding'] !== undefined;
      if (hasBody) {
        req.pipe(upReq);
      } else {
        req.resume();
        upReq.end();
      }
    };

    const onUpResponse = (upRes: http.IncomingMessage) => {
      const respHeaders = this.stripHopByHopHeaders(upRes.headers);
      res.writeHead(upRes.statusCode ?? 502, respHeaders);
      upRes.pipe(res);
    };

    if (this.shouldUseUpstreamProxy(host)) {
      const upHost = this.upstreamProxy.host!;
      const upPort = this.upstreamProxy.port!;
      if (this.upstreamProxy.mode === 'http') {
        const upReq = http.request(
          {
            host: upHost,
            port: upPort,
            method: req.method,
            path: upstreamAbsoluteUri,
            headers: fwdHeaders,
            timeout: this.socketTimeoutMs,
          },
          onUpResponse,
        );
        attachHttpForward(upReq);
        return;
      }

      // mode === 'socks5h': pause request body while negotiating SOCKS5H tunnel (zero local DNS)
      req.pause();
      const upSock = net.connect({ host: upHost, port: upPort });
      this.trackSocket(grant.seatId, upSock);
      upSock.setTimeout(this.socketTimeoutMs, () => upSock.destroy(new Error('upstream timeout')));

      let handshakeStarted = false;
      const failBeforeHttp = (err: Error) => {
        upSock.destroy();
        if (!res.headersSent) {
          this.sendPlainError(req, res, 502, `BATONPASS_L4_UPSTREAM_ERROR:${err.message}`);
        } else {
          res.destroy();
        }
      };

      upSock.once('error', (err) => {
        if (!handshakeStarted) failBeforeHttp(err);
      });
      res.once('close', () => {
        if (!res.writableEnded) upSock.destroy();
      });

      upSock.once('connect', () => {
        handshakeStarted = true;
        performSocks5hHandshake(upSock, host, port, this.socketTimeoutMs)
          .then(({ leftover }) => {
            if (res.destroyed || req.destroyed) {
              upSock.destroy();
              return;
            }
            if (leftover.length > 0) {
              upSock.unshift(leftover);
            }
            const upReq = http.request(
              {
                host,
                port,
                method: req.method,
                path: parsedUrl.pathname + parsedUrl.search,
                headers: fwdHeaders,
                agent: false,
                timeout: this.socketTimeoutMs,
                createConnection: () => upSock,
              },
              onUpResponse,
            );
            attachHttpForward(upReq);
          })
          .catch((err) => {
            failBeforeHttp(err instanceof Error ? err : new Error(String(err)));
          });
      });
      return;
    }

    const upReq = http.request(
      {
        host,
        port,
        method: req.method,
        path: parsedUrl.pathname + parsedUrl.search,
        headers: fwdHeaders,
        timeout: this.socketTimeoutMs,
        lookup: this.createGuardedLookup(grant, 'http', port),
      },
      onUpResponse,
    );
    attachHttpForward(upReq);
  }

  private handleConnect(
    req: http.IncomingMessage,
    clientSock: net.Socket,
    head: Buffer,
  ): void {
    const authHeader =
      typeof req.headers['proxy-authorization'] === 'string'
        ? req.headers['proxy-authorization']
        : undefined;
    const grant = this.authenticate(authHeader);
    const parsed = parseConnectAuthority(req.url ?? '');

    if (!parsed) {
      this.emitAudit(grant?.seatId ?? null, 'connect', req.url ?? '', 0, 'DENY', 'invalid_connect_target');
      clientSock.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      return;
    }

    if (!grant) {
      this.emitAudit(null, 'connect', parsed.host, parsed.port, 'DENY', 'proxy_auth_required');
      clientSock.end(
        'HTTP/1.1 407 Proxy Authentication Required\r\n' +
          'Proxy-Authenticate: Basic realm="BatonPass-L4"\r\n' +
          'Connection: close\r\n\r\n',
      );
      return;
    }

    const verdict = this.evaluateTarget(grant, 'connect', parsed.host, parsed.port);
    if (!verdict.allowed) {
      this.emitAudit(grant.seatId, 'connect', parsed.host, parsed.port, 'DENY', verdict.reason);
      clientSock.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }

    this.emitAudit(grant.seatId, 'connect', parsed.host, parsed.port, 'ALLOW', 'allowlisted');
    this.trackSocket(grant.seatId, clientSock);

    let tunnelEstablished = false;
    const completeTunnel = (upSock: net.Socket, leftover?: Buffer) => {
      if (clientSock.destroyed || upSock.destroyed) {
        upSock.destroy();
        clientSock.destroy();
        return;
      }
      tunnelEstablished = true;
      // Relax short handshake timeout to established tunnel idle timeout (default 5 min)
      // so HTTP/2 multiplexed pools and WSS long-lived connections survive tab switches/idling.
      upSock.setTimeout(this.tunnelIdleTimeoutMs);
      clientSock.setTimeout(this.tunnelIdleTimeoutMs);
      clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (leftover && leftover.length > 0) clientSock.write(leftover);
      if (head.length > 0) upSock.write(head);
      upSock.pipe(clientSock);
      clientSock.pipe(upSock);
    };

    const failTunnel = (upSock: net.Socket) => {
      upSock.destroy();
      if (!clientSock.destroyed) {
        if (!tunnelEstablished) {
          clientSock.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
        } else {
          clientSock.destroy();
        }
      }
    };

    const wireTunnelLifecycle = (upSock: net.Socket) => {
      this.trackSocket(grant.seatId, upSock);
      // Short timeout applies ONLY during TCP connect + upstream proxy handshake;
      // completeTunnel() extends both sockets to tunnelIdleTimeoutMs (300_000 ms).
      upSock.setTimeout(this.socketTimeoutMs, () => failTunnel(upSock));
      clientSock.setTimeout(this.socketTimeoutMs, () => {
        upSock.destroy();
        clientSock.destroy();
      });
      upSock.on('error', () => failTunnel(upSock));
      upSock.on('close', () => {
        if (tunnelEstablished && !clientSock.destroyed) clientSock.destroy();
      });
      clientSock.on('error', () => upSock.destroy());
      clientSock.on('close', () => {
        if (!upSock.destroyed) upSock.destroy();
      });
    };

    if (this.shouldUseUpstreamProxy(parsed.host)) {
      const upHost = this.upstreamProxy.host!;
      const upPort = this.upstreamProxy.port!;
      const mode = this.upstreamProxy.mode;
      const upSock = net.connect({ host: upHost, port: upPort }, () => {
        const hs =
          mode === 'socks5h'
            ? performSocks5hHandshake(upSock, parsed.host, parsed.port, this.socketTimeoutMs)
            : performHttpConnectHandshake(upSock, parsed.host, parsed.port, this.socketTimeoutMs);
        hs.then(({ leftover }) => completeTunnel(upSock, leftover)).catch(() => {
          failTunnel(upSock);
        });
      });
      wireTunnelLifecycle(upSock);
      return;
    }

    const upSock = net.connect(
      {
        host: parsed.host,
        port: parsed.port,
        lookup: this.createGuardedLookup(grant, 'connect', parsed.port),
      },
      () => completeTunnel(upSock),
    );
    wireTunnelLifecycle(upSock);
  }
}

// ---- Worker process harness (Electron utilityProcess or Node child_process.fork) ----

interface ParentPortLike {
  on(event: 'message', listener: (ev: { data: unknown }) => void): void;
  postMessage(msg: unknown): void;
}

function getParentPort(): ParentPortLike | null {
  const proc = process as unknown as { parentPort?: ParentPortLike };
  return proc.parentPort ?? null;
}

export function runL4GateWorkerIfForked(): boolean {
  const parentPort = getParentPort();
  const hasNodeIpc = typeof process.send === 'function';
  if (!parentPort && !hasNodeIpc) return false;

  const post = (msg: L4WorkerEventMessage) => {
    if (parentPort) {
      parentPort.postMessage(msg);
    } else if (process.send) {
      process.send(msg);
    }
  };

  let gate: L4GateServer | null = null;

  const onMessage = async (raw: unknown) => {
    const msg = raw as L4WorkerControlMessage;
    try {
      if (!msg || typeof msg !== 'object' || !('type' in msg)) return;
      if (msg.type === 'start') {
        if (!gate) {
          gate = new L4GateServer({
            listenHost: msg.listenHost ?? '127.0.0.1',
            listenPort: msg.listenPort ?? 0,
            upstreamProxy: msg.upstreamProxy,
            onAudit: (ev) => post({ type: 'audit', ...ev }),
          });
        } else if (msg.upstreamProxy) {
          gate.setUpstreamProxy(msg.upstreamProxy);
        }
        const addr = await gate.start();
        post({ type: 'ready', host: addr.host, port: addr.port, pid: process.pid });
      } else if (msg.type === 'set_upstream_proxy') {
        if (!gate) throw new Error('L4 gate not started');
        gate.setUpstreamProxy(msg.upstreamProxy);
      } else if (msg.type === 'grant_seat') {
        if (!gate) throw new Error('L4 gate not started');
        gate.grantSeat(msg.grant);
        post({
          type: 'grant_acked',
          seatId: msg.grant.seatId,
          seatInstanceId: msg.grant.seatInstanceId,
          policyVersion: msg.grant.policyVersion,
        });
      } else if (msg.type === 'revoke_seat') {
        const destroyedSockets = gate
          ? gate.revokeSeat(msg.seatId, msg.seatInstanceId)
          : 0;
        post({ type: 'revoke_acked', seatId: msg.seatId, destroyedSockets });
      } else if (msg.type === 'shutdown') {
        if (gate) await gate.stop();
        process.exit(0);
      }
    } catch (err) {
      post({ type: 'error', message: err instanceof Error ? err.message : String(err) });
    }
  };

  if (parentPort) {
    parentPort.on('message', (ev) => {
      void onMessage(ev.data);
    });
  } else {
    process.on('message', (data) => {
      void onMessage(data);
    });
  }

  return true;
}

// Auto-run when spawned as Electron utilityProcess or Node fork entrypoint
const isMainModule =
  typeof process.argv[1] === 'string' &&
  (process.argv[1].endsWith('l4-gate-worker.js') ||
    process.argv[1].endsWith('l4-gate-worker.ts'));
if (isMainModule) {
  runL4GateWorkerIfForked();
}
