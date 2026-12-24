import { createHash, randomBytes, randomUUID } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';

/**
 * M3 Host-side 127.0.0.1-only isolated test SMTP server + independent HTTP read-back API
 * + zero-dependency loopback SMTP client (`sendRawSmtpMail` / `sendSmtpMail`).
 *
 * Security invariant: strictly refuses any non-`127.0.0.1` bind host or send target.
 * Zero external runtime dependencies (Node built-ins only: `node:net`, `node:http`, `node:crypto`).
 */

export const LOOPBACK_IPV4_HOST = '127.0.0.1' as const;

export type TestSmtpErrorCode =
  | 'NON_LOOPBACK_HOST'
  | 'INVALID_PORT'
  | 'SERVER_NOT_STARTED'
  | 'SMTP_PROTOCOL_ERROR'
  | 'SMTP_TIMEOUT'
  | 'INVALID_ARGUMENT';

export class TestSmtpError extends Error {
  readonly code: TestSmtpErrorCode;

  constructor(code: TestSmtpErrorCode, message: string) {
    super(message);
    this.name = 'TestSmtpError';
    this.code = code;
  }
}

export function assertLoopbackHost(host: string, context: string): typeof LOOPBACK_IPV4_HOST {
  if (host !== LOOPBACK_IPV4_HOST) {
    throw new TestSmtpError(
      'NON_LOOPBACK_HOST',
      `${context} refuses non-loopback host "${host}"; only "${LOOPBACK_IPV4_HOST}" is permitted.`,
    );
  }
  return LOOPBACK_IPV4_HOST;
}

function assertValidPort(port: number, allowZero: boolean, context: string): number {
  const min = allowZero ? 0 : 1;
  if (!Number.isInteger(port) || port < min || port > 65535) {
    throw new TestSmtpError(
      'INVALID_PORT',
      `${context} received invalid port ${String(port)} (expected integer ${min}..65535).`,
    );
  }
  return port;
}

export function normalizeEmailAddress(raw: string): string {
  const trimmed = raw.trim();
  const angleMatch = trimmed.match(/<([^<>]*)>/);
  const inner = angleMatch ? (angleMatch[1] ?? '') : trimmed;
  return inner.trim().toLowerCase();
}

export function normalizeMessageIdKey(messageId: string): string {
  const trimmed = messageId.trim();
  if (trimmed.startsWith('<') && trimmed.endsWith('>') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function formatMessageIdHeader(messageId: string): string {
  const trimmed = messageId.trim();
  if (trimmed.length === 0) {
    return `<bp-${randomUUID()}@127.0.0.1.local>`;
  }
  if (trimmed.startsWith('<') && trimmed.endsWith('>')) {
    return trimmed;
  }
  return `<${trimmed}>`;
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

function isPureAscii(str: string): boolean {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) {
      return false;
    }
  }
  return true;
}

function encodeRfc2047Utf8(value: string): string {
  const clean = sanitizeHeaderValue(value);
  if (isPureAscii(clean)) {
    return clean;
  }
  // RFC 2047 §5: never split a multi-byte UTF-8 sequence across encoded-words.
  // Keep each chunk <= 30 UTF-8 bytes so `=?UTF-8?B?...?=` stays well under 75 chars.
  const chunks: string[] = [];
  let current = '';
  let currentBytes = 0;
  for (const ch of clean) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (current.length > 0 && currentBytes + chBytes > 30) {
      chunks.push(`=?UTF-8?B?${Buffer.from(current, 'utf8').toString('base64')}?=`);
      current = ch;
      currentBytes = chBytes;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current.length > 0) {
    chunks.push(`=?UTF-8?B?${Buffer.from(current, 'utf8').toString('base64')}?=`);
  }
  return chunks.join(' ');
}

function decodeEncodedWordBytes(encoding: string, encodedText: string): Buffer {
  if (encoding === 'B') {
    return Buffer.from(encodedText, 'base64');
  }
  const bytes: number[] = [];
  for (let i = 0; i < encodedText.length; i += 1) {
    const ch = encodedText[i];
    if (ch === '_') {
      bytes.push(0x20);
    } else if (ch === '=' && i + 2 < encodedText.length) {
      const hex = encodedText.slice(i + 1, i + 3);
      const parsed = Number.parseInt(hex, 16);
      if (!Number.isNaN(parsed)) {
        bytes.push(parsed);
        i += 2;
      } else {
        bytes.push(0x3d);
      }
    } else {
      bytes.push(encodedText.charCodeAt(i));
    }
  }
  return Buffer.from(bytes);
}

function decodeRfc2047(value: string): string {
  // RFC 2047 §6.2: linear whitespace between adjacent encoded-words is ignored.
  // Decode consecutive runs of encoded-words as concatenated byte buffers before UTF-8 conversion
  // so even non-compliant senders that split multi-byte UTF-8 across words decode cleanly.
  const wordRunRe = /(?:=\?[^?]+\?[bBqQ]\?[^?]*\?=)(?:\s+=\?[^?]+\?[bBqQ]\?[^?]*\?=)*/g;
  const singleWordRe = /=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g;
  return value.replace(wordRunRe, (run) => {
    const buffers: Buffer[] = [];
    let allSupported = true;
    for (const match of run.matchAll(singleWordRe)) {
      const charset = (match[1] ?? '').toLowerCase();
      const encoding = (match[2] ?? '').toUpperCase();
      const encodedText = match[3] ?? '';
      if (
        charset !== 'utf-8' &&
        charset !== 'utf8' &&
        charset !== 'us-ascii' &&
        charset !== 'iso-8859-1'
      ) {
        allSupported = false;
        break;
      }
      buffers.push(decodeEncodedWordBytes(encoding, encodedText));
    }
    if (!allSupported || buffers.length === 0) {
      return run;
    }
    return Buffer.concat(buffers).toString('utf8');
  });
}

function encodeRfc2231Value(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (ch) =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`,
  );
}

function decodeRfc2231Value(raw: string): string {
  const unquoted = stripOuterQuotes(raw.trim());
  const firstQuote = unquoted.indexOf("'");
  if (firstQuote === -1) {
    return unquoted;
  }
  const secondQuote = unquoted.indexOf("'", firstQuote + 1);
  if (secondQuote === -1) {
    return unquoted;
  }
  const encoded = unquoted.slice(secondQuote + 1);
  try {
    return decodeURIComponent(encoded);
  } catch {
    return encoded;
  }
}

function stripOuterQuotes(value: string): string {
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    return value.slice(1, -1).replace(/\\(.)/g, '$1');
  }
  return value;
}

function wrapBase64(buf: Buffer): string {
  const b64 = buf.toString('base64');
  if (b64.length === 0) {
    return '';
  }
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 76) {
    lines.push(b64.slice(i, i + 76));
  }
  return lines.join('\r\n');
}

function decodeQuotedPrintable(input: Buffer): Buffer {
  const raw = input.toString('latin1').replace(/=\r?\n/g, '');
  const bytes: number[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '=' && i + 2 < raw.length) {
      const hex = raw.slice(i + 1, i + 3);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        bytes.push(Number.parseInt(hex, 16));
        i += 2;
        continue;
      }
    }
    bytes.push(raw.charCodeAt(i) & 0xff);
  }
  return Buffer.from(bytes);
}

function decodeTransferEncoding(body: Buffer, encodingRaw: string | undefined): Buffer {
  const encoding = (encodingRaw ?? '').trim().toLowerCase();
  if (encoding === 'base64') {
    const cleaned = body.toString('ascii').replace(/[^A-Za-z0-9+/=]/g, '');
    return Buffer.from(cleaned, 'base64');
  }
  if (encoding === 'quoted-printable') {
    return decodeQuotedPrintable(body);
  }
  return Buffer.from(body);
}

interface ParsedHeaderParams {
  value: string;
  params: Record<string, string>;
}

function parseHeaderWithParams(raw: string | undefined): ParsedHeaderParams {
  if (!raw) {
    return { value: '', params: {} };
  }
  const segments: string[] = [];
  let current = '';
  let inQuotes = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && inQuotes) {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
      continue;
    }
    if (ch === ';' && !inQuotes) {
      segments.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim().length > 0) {
    segments.push(current.trim());
  }

  const value = (segments[0] ?? '').trim().toLowerCase();
  const params: Record<string, string> = {};
  for (let i = 1; i < segments.length; i += 1) {
    const seg = segments[i]!;
    const eq = seg.indexOf('=');
    if (eq === -1) {
      continue;
    }
    const key = seg.slice(0, eq).trim().toLowerCase();
    const val = seg.slice(eq + 1).trim();
    if (key.length > 0) {
      params[key] = stripOuterQuotes(val);
    }
  }
  return { value, params };
}

function splitAddressList(raw: string | undefined): string[] {
  if (!raw || raw.trim().length === 0) {
    return [];
  }
  const results: string[] = [];
  let current = '';
  let inQuotes = false;
  let inAngle = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
      continue;
    }
    if (!inQuotes && ch === '<') {
      inAngle = true;
      current += ch;
      continue;
    }
    if (!inQuotes && ch === '>') {
      inAngle = false;
      current += ch;
      continue;
    }
    if (!inQuotes && !inAngle && ch === ',') {
      const cleaned = decodeRfc2047(current.trim());
      if (cleaned.length > 0) {
        results.push(cleaned);
      }
      current = '';
      continue;
    }
    current += ch;
  }
  const tail = decodeRfc2047(current.trim());
  if (tail.length > 0) {
    results.push(tail);
  }
  return results;
}

function splitHeaderAndBody(raw: Buffer): { headers: Record<string, string>; body: Buffer } {
  let separatorIndex = raw.indexOf('\r\n\r\n');
  let separatorLength = 4;
  if (separatorIndex === -1) {
    separatorIndex = raw.indexOf('\n\n');
    separatorLength = 2;
  }

  const headerBuf = separatorIndex === -1 ? raw : raw.subarray(0, separatorIndex);
  const body = separatorIndex === -1 ? Buffer.alloc(0) : raw.subarray(separatorIndex + separatorLength);

  const headerLines = headerBuf.toString('utf8').split(/\r?\n/);
  const unfolded: string[] = [];
  for (const line of headerLines) {
    if ((line.startsWith(' ') || line.startsWith('\t')) && unfolded.length > 0) {
      unfolded[unfolded.length - 1] = `${unfolded[unfolded.length - 1]!} ${line.trim()}`;
    } else if (line.length > 0) {
      unfolded.push(line);
    }
  }

  const headers: Record<string, string> = {};
  for (const line of unfolded) {
    const colon = line.indexOf(':');
    if (colon <= 0) {
      continue;
    }
    const name = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    if (name in headers) {
      headers[name] = `${headers[name]!}, ${val}`;
    } else {
      headers[name] = val;
    }
  }
  return { headers, body };
}

function splitMultipartBody(body: Buffer, boundary: string): Buffer[] {
  const delimiter = `--${boundary}`;
  const closeDelimiter = `--${boundary}--`;
  const parts: Buffer[] = [];

  // Scan line by line using byte offsets to keep binary parts intact.
  const lines: Array<{ start: number; end: number; lineEnd: number; text: string }> = [];
  let offset = 0;
  while (offset < body.length) {
    const nl = body.indexOf(0x0a, offset);
    if (nl === -1) {
      const end = body.length;
      const strippedEnd = end > offset && body[end - 1] === 0x0d ? end - 1 : end;
      lines.push({
        start: offset,
        end: strippedEnd,
        lineEnd: end,
        text: body.subarray(offset, strippedEnd).toString('latin1'),
      });
      break;
    }
    const strippedEnd = nl > offset && body[nl - 1] === 0x0d ? nl - 1 : nl;
    lines.push({
      start: offset,
      end: strippedEnd,
      lineEnd: nl + 1,
      text: body.subarray(offset, strippedEnd).toString('latin1'),
    });
    offset = nl + 1;
  }

  let partStart: number | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmed = line.text.trimEnd();
    if (trimmed === delimiter || trimmed === closeDelimiter) {
      if (partStart !== null) {
        // Per RFC 2046 §5.1.1, the CRLF preceding the boundary belongs to the boundary.
        let partEnd = line.start;
        if (partEnd >= 2 && body[partEnd - 2] === 0x0d && body[partEnd - 1] === 0x0a) {
          partEnd -= 2;
        } else if (partEnd >= 1 && body[partEnd - 1] === 0x0a) {
          partEnd -= 1;
        }
        parts.push(body.subarray(partStart, Math.max(partStart, partEnd)));
      }
      if (trimmed === closeDelimiter) {
        break;
      }
      partStart = line.lineEnd;
    }
  }
  return parts;
}

export interface SmtpAttachmentInput {
  filename: string;
  contentType: string;
  content: Buffer;
}

export interface StoredSmtpAttachment {
  index: number;
  filename: string;
  contentType: string;
  byteLength: number;
  sha256: string;
  content: Buffer;
}

export interface SmtpAttachmentSummary {
  index: number;
  filename: string;
  contentType: string;
  byteLength: number;
  sha256: string;
}

export interface StoredSmtpMessage {
  messageId: string;
  envelopeFrom: string;
  envelopeTo: string[];
  from: string;
  to: string[];
  cc: string[];
  subject: string;
  inReplyTo?: string;
  references: string[];
  contentType: string;
  headers: Record<string, string>;
  bodyText: string;
  rawSize: number;
  rawSha256: string;
  attachments: StoredSmtpAttachment[];
  receivedAt: number;
}

export interface SmtpMessageSummary {
  messageId: string;
  envelopeFrom: string;
  envelopeTo: string[];
  from: string;
  to: string[];
  cc: string[];
  subject: string;
  inReplyTo?: string;
  references: string[];
  contentType: string;
  bodyText: string;
  attachments: SmtpAttachmentSummary[];
  receivedAt: number;
}

export interface StoredSmtpReply {
  replyId: string;
  messageId: string;
  from: string;
  to: string[];
  subject: string;
  bodyText: string;
  inReplyTo?: string;
  references: string[];
  receivedAt: number;
}

export interface InjectReplyInput {
  from: string;
  to: string | string[];
  subject: string;
  bodyText: string;
  inReplyTo?: string;
  references?: string[];
  messageId?: string;
}

function parseMimeEntity(
  rawEntity: Buffer,
  state: { bodyParts: string[]; htmlParts: string[]; attachments: StoredSmtpAttachment[] },
): void {
  const { headers, body } = splitHeaderAndBody(rawEntity);
  const ct = parseHeaderWithParams(headers['content-type']);
  const mediaType = ct.value || 'text/plain';
  const cd = parseHeaderWithParams(headers['content-disposition']);
  const encoding = headers['content-transfer-encoding'];

  if (mediaType.startsWith('multipart/') && ct.params['boundary']) {
    const subparts = splitMultipartBody(body, ct.params['boundary']);
    for (const subpart of subparts) {
      parseMimeEntity(subpart, state);
    }
    return;
  }

  const decoded = decodeTransferEncoding(body, encoding);

  const rawFilename =
    (cd.params['filename*'] ? decodeRfc2231Value(cd.params['filename*']) : undefined) ??
    (cd.params['filename'] ? decodeRfc2047(cd.params['filename']) : undefined) ??
    (ct.params['name*'] ? decodeRfc2231Value(ct.params['name*']) : undefined) ??
    (ct.params['name'] ? decodeRfc2047(ct.params['name']) : undefined);

  const isAttachment =
    cd.value === 'attachment' ||
    Boolean(rawFilename) ||
    (mediaType !== 'text/plain' && mediaType !== 'text/html');

  if (isAttachment) {
    const index = state.attachments.length;
    state.attachments.push({
      index,
      filename: rawFilename ?? `attachment-${index}`,
      contentType: mediaType,
      byteLength: decoded.length,
      sha256: sha256Hex(decoded),
      content: decoded,
    });
    return;
  }

  const text = decoded.toString('utf8');
  if (mediaType === 'text/plain') {
    state.bodyParts.push(text);
  } else if (mediaType === 'text/html') {
    state.htmlParts.push(text);
  }
}

function parseMimeMessage(
  rawData: Buffer,
  envelopeFrom: string,
  envelopeTo: string[],
  receivedAt: number,
): StoredSmtpMessage {
  const { headers } = splitHeaderAndBody(rawData);
  const state: { bodyParts: string[]; htmlParts: string[]; attachments: StoredSmtpAttachment[] } = {
    bodyParts: [],
    htmlParts: [],
    attachments: [],
  };
  parseMimeEntity(rawData, state);

  const messageId =
    headers['message-id'] && headers['message-id'].trim().length > 0
      ? headers['message-id'].trim()
      : `<bp-${randomUUID()}@127.0.0.1.local>`;

  const from = headers['from'] ? decodeRfc2047(headers['from']) : envelopeFrom;
  const to = splitAddressList(headers['to']);
  const cc = splitAddressList(headers['cc']);
  const subject = headers['subject'] ? decodeRfc2047(headers['subject']) : '';
  const inReplyTo = headers['in-reply-to']?.trim() || undefined;
  const references = headers['references']
    ? headers['references']
        .trim()
        .split(/\s+/)
        .filter((token) => token.length > 0)
    : [];
  const contentType = headers['content-type'] ?? 'text/plain; charset=utf-8';
  const bodyText =
    state.bodyParts.length > 0 ? state.bodyParts.join('\n') : state.htmlParts.join('\n');

  return {
    messageId,
    envelopeFrom,
    envelopeTo: [...envelopeTo],
    from,
    to,
    cc,
    subject,
    inReplyTo,
    references,
    contentType,
    headers,
    bodyText,
    rawSize: rawData.length,
    rawSha256: sha256Hex(rawData),
    attachments: state.attachments,
    receivedAt,
  };
}

function toAttachmentSummary(att: StoredSmtpAttachment): SmtpAttachmentSummary {
  return {
    index: att.index,
    filename: att.filename,
    contentType: att.contentType,
    byteLength: att.byteLength,
    sha256: att.sha256,
  };
}

function toMessageSummary(msg: StoredSmtpMessage): SmtpMessageSummary {
  return {
    messageId: msg.messageId,
    envelopeFrom: msg.envelopeFrom,
    envelopeTo: [...msg.envelopeTo],
    from: msg.from,
    to: [...msg.to],
    cc: [...msg.cc],
    subject: msg.subject,
    ...(msg.inReplyTo !== undefined ? { inReplyTo: msg.inReplyTo } : {}),
    references: [...msg.references],
    contentType: msg.contentType,
    bodyText: msg.bodyText,
    attachments: msg.attachments.map(toAttachmentSummary),
    receivedAt: msg.receivedAt,
  };
}

function extractSmtpCommandAddress(rest: string): string | null {
  const angle = rest.match(/<([^<>]*)>/);
  if (angle) {
    return (angle[1] ?? '').trim();
  }
  const firstToken = rest.trim().split(/\s+/)[0] ?? '';
  if (firstToken.length === 0) {
    return null;
  }
  return firstToken;
}

export interface LoopbackTestSmtpServerOptions {
  /** Must strictly be `'127.0.0.1'` (default `'127.0.0.1'`). Any other value throws. */
  host?: string;
  /** SMTP TCP listen port (default `0` for OS-assigned ephemeral port). */
  smtpPort?: number;
  /** Alias for `smtpPort` (used when `smtpPort` is omitted). */
  port?: number;
  /** HTTP read-back API listen port (default `0` for OS-assigned ephemeral port). */
  httpPort?: number;
  /** Maximum accepted SMTP message payload in bytes (default 25 MiB). */
  maxMessageBytes?: number;
}

export interface LoopbackTestSmtpAddress {
  host: typeof LOOPBACK_IPV4_HOST;
  smtpPort: number;
  httpPort: number;
  httpBaseUrl: string;
}

export class LoopbackTestSmtpServer {
  private readonly host: typeof LOOPBACK_IPV4_HOST;
  private readonly requestedSmtpPort: number;
  private readonly requestedHttpPort: number;
  private readonly maxMessageBytes: number;

  private smtpServer: net.Server | null = null;
  private httpServer: http.Server | null = null;
  private activeSockets = new Set<net.Socket>();
  private boundAddress: LoopbackTestSmtpAddress | null = null;

  private readonly inboxes = new Map<string, StoredSmtpMessage[]>();
  private readonly messagesById = new Map<string, StoredSmtpMessage>();
  private readonly allMessages: StoredSmtpMessage[] = [];
  private readonly replies: StoredSmtpReply[] = [];

  constructor(options: LoopbackTestSmtpServerOptions = {}) {
    this.host = assertLoopbackHost(options.host ?? LOOPBACK_IPV4_HOST, 'LoopbackTestSmtpServer');
    this.requestedSmtpPort = assertValidPort(
      options.smtpPort ?? options.port ?? 0,
      true,
      'LoopbackTestSmtpServer smtpPort',
    );
    this.requestedHttpPort = assertValidPort(options.httpPort ?? 0, true, 'LoopbackTestSmtpServer httpPort');
    this.maxMessageBytes = options.maxMessageBytes ?? 25 * 1024 * 1024;
  }

  async start(): Promise<LoopbackTestSmtpAddress> {
    if (this.boundAddress) {
      return this.boundAddress;
    }
    assertLoopbackHost(this.host, 'LoopbackTestSmtpServer.start');

    const smtpServer = net.createServer((socket) => {
      this.handleSmtpConnection(socket);
    });
    const httpServer = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });
    httpServer.on('connection', (socket) => {
      this.trackSocket(socket);
    });

    this.smtpServer = smtpServer;
    this.httpServer = httpServer;

    try {
      const smtpPort = await new Promise<number>((resolve, reject) => {
        const onError = (err: Error) => reject(err);
        smtpServer.once('error', onError);
        smtpServer.listen(this.requestedSmtpPort, this.host, () => {
          smtpServer.removeListener('error', onError);
          const addr = smtpServer.address();
          if (!addr || typeof addr === 'string') {
            reject(new Error('Failed to obtain SMTP TCP bind address'));
            return;
          }
          resolve(addr.port);
        });
      });

      const httpPort = await new Promise<number>((resolve, reject) => {
        const onError = (err: Error) => reject(err);
        httpServer.once('error', onError);
        httpServer.listen(this.requestedHttpPort, this.host, () => {
          httpServer.removeListener('error', onError);
          const addr = httpServer.address();
          if (!addr || typeof addr === 'string') {
            reject(new Error('Failed to obtain HTTP bind address'));
            return;
          }
          resolve(addr.port);
        });
      });

      this.boundAddress = {
        host: LOOPBACK_IPV4_HOST,
        smtpPort,
        httpPort,
        httpBaseUrl: `http://${LOOPBACK_IPV4_HOST}:${httpPort}`,
      };
      return this.boundAddress;
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  async close(): Promise<void> {
    const smtp = this.smtpServer;
    const httpSrv = this.httpServer;
    this.smtpServer = null;
    this.httpServer = null;
    this.boundAddress = null;

    if (httpSrv && typeof httpSrv.closeAllConnections === 'function') {
      httpSrv.closeAllConnections();
    }
    for (const socket of this.activeSockets) {
      socket.destroy();
    }
    this.activeSockets.clear();

    const closePromises: Promise<void>[] = [];
    if (smtp && smtp.listening) {
      closePromises.push(
        new Promise<void>((resolve) => {
          smtp.close(() => resolve());
        }),
      );
    }
    if (httpSrv && httpSrv.listening) {
      closePromises.push(
        new Promise<void>((resolve) => {
          httpSrv.close(() => resolve());
        }),
      );
    }
    await Promise.all(closePromises);
  }

  getAddress(): LoopbackTestSmtpAddress {
    if (!this.boundAddress) {
      throw new TestSmtpError('SERVER_NOT_STARTED', 'LoopbackTestSmtpServer has not been started.');
    }
    return this.boundAddress;
  }

  reset(): void {
    this.inboxes.clear();
    this.messagesById.clear();
    this.allMessages.length = 0;
    this.replies.length = 0;
  }

  getInbox(recipient: string): StoredSmtpMessage[] {
    const key = normalizeEmailAddress(recipient);
    return [...(this.inboxes.get(key) ?? [])];
  }

  getMessage(messageId: string): StoredSmtpMessage | undefined {
    return this.messagesById.get(normalizeMessageIdKey(messageId));
  }

  getReplies(): StoredSmtpReply[] {
    return [...this.replies];
  }

  injectReply(input: InjectReplyInput): StoredSmtpReply {
    const from = typeof input.from === 'string' ? input.from.trim() : '';
    const toList = Array.isArray(input.to)
      ? input.to.map((addr) => String(addr).trim()).filter((addr) => addr.length > 0)
      : typeof input.to === 'string' && input.to.trim().length > 0
        ? [input.to.trim()]
        : [];
    const subject = typeof input.subject === 'string' ? input.subject.trim() : '';
    const bodyText = typeof input.bodyText === 'string' ? input.bodyText : '';

    if (!from || toList.length === 0 || !subject || bodyText.length === 0) {
      throw new TestSmtpError(
        'INVALID_ARGUMENT',
        'Reply requires non-empty `from`, `to`, `subject`, and `bodyText`.',
      );
    }

    const replyId = `reply_${randomUUID()}`;
    const messageId = input.messageId
      ? formatMessageIdHeader(input.messageId)
      : `<${replyId}@127.0.0.1.local>`;
    const references = Array.isArray(input.references)
      ? input.references.map((r) => String(r).trim()).filter((r) => r.length > 0)
      : [];
    const inReplyTo =
      typeof input.inReplyTo === 'string' && input.inReplyTo.trim().length > 0
        ? input.inReplyTo.trim()
        : undefined;

    const stored: StoredSmtpReply = {
      replyId,
      messageId,
      from,
      to: toList,
      subject,
      bodyText,
      ...(inReplyTo !== undefined ? { inReplyTo } : {}),
      references,
      receivedAt: Date.now(),
    };
    this.replies.push(stored);
    return stored;
  }

  private trackSocket(socket: net.Socket): void {
    this.activeSockets.add(socket);
    socket.on('close', () => {
      this.activeSockets.delete(socket);
    });
  }

  private storeDeliveredMessage(msg: StoredSmtpMessage): void {
    this.allMessages.push(msg);
    this.messagesById.set(normalizeMessageIdKey(msg.messageId), msg);

    const seenRecipients = new Set<string>();
    for (const rcpt of msg.envelopeTo) {
      const normalized = normalizeEmailAddress(rcpt);
      if (!normalized || seenRecipients.has(normalized)) {
        continue;
      }
      seenRecipients.add(normalized);
      let inbox = this.inboxes.get(normalized);
      if (!inbox) {
        inbox = [];
        this.inboxes.set(normalized, inbox);
      }
      inbox.push(msg);
    }
  }

  private handleSmtpConnection(socket: net.Socket): void {
    this.trackSocket(socket);

    let greeted = false;
    let mailFrom: string | null = null;
    let rcptTo: string[] = [];
    let inDataMode = false;
    let dataChunks: Buffer[] = [];
    let dataSize = 0;
    let dataOverflow = false;
    let pending: Buffer = Buffer.alloc(0);

    const sendLine = (line: string) => {
      if (!socket.destroyed && socket.writable) {
        socket.write(`${line}\r\n`);
      }
    };

    sendLine('220 127.0.0.1 BatonPass Loopback Test ESMTP ready');

    const processCommandLine = (line: string) => {
      const trimmed = line.trim();
      if (trimmed.length === 0) {
        sendLine('500 5.5.1 Empty command');
        return;
      }

      const spaceIdx = trimmed.indexOf(' ');
      const verb = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toUpperCase();
      const rest = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx + 1).trim();

      switch (verb) {
        case 'EHLO': {
          const domain = rest || '127.0.0.1';
          greeted = true;
          mailFrom = null;
          rcptTo = [];
          sendLine(`250-127.0.0.1 Hello ${domain}`);
          sendLine(`250-SIZE ${this.maxMessageBytes}`);
          sendLine('250-8BITMIME');
          sendLine('250-SMTPUTF8');
          sendLine('250 OK');
          return;
        }
        case 'HELO': {
          const domain = rest || '127.0.0.1';
          greeted = true;
          mailFrom = null;
          rcptTo = [];
          sendLine(`250 127.0.0.1 Hello ${domain}`);
          return;
        }
        case 'MAIL': {
          if (!greeted) {
            sendLine('503 5.5.1 Send EHLO/HELO first');
            return;
          }
          const match = /^FROM\s*:(.*)$/i.exec(rest);
          if (!match) {
            sendLine('501 5.5.4 Syntax: MAIL FROM:<address>');
            return;
          }
          const extracted = extractSmtpCommandAddress(match[1] ?? '');
          if (extracted === null) {
            sendLine('501 5.1.7 Bad sender address syntax');
            return;
          }
          mailFrom = extracted;
          rcptTo = [];
          sendLine('250 2.1.0 Ok');
          return;
        }
        case 'RCPT': {
          if (mailFrom === null) {
            sendLine('503 5.5.1 Need MAIL command');
            return;
          }
          const match = /^TO\s*:(.*)$/i.exec(rest);
          if (!match) {
            sendLine('501 5.5.4 Syntax: RCPT TO:<address>');
            return;
          }
          const extracted = extractSmtpCommandAddress(match[1] ?? '');
          if (!extracted) {
            sendLine('501 5.1.3 Bad recipient address syntax');
            return;
          }
          rcptTo.push(extracted);
          sendLine('250 2.1.5 Ok');
          return;
        }
        case 'DATA': {
          if (mailFrom === null || rcptTo.length === 0) {
            sendLine('503 5.5.1 Need MAIL and RCPT commands');
            return;
          }
          inDataMode = true;
          dataChunks = [];
          dataSize = 0;
          dataOverflow = false;
          sendLine('354 End data with <CR><LF>.<CR><LF>');
          return;
        }
        case 'RSET': {
          mailFrom = null;
          rcptTo = [];
          sendLine('250 2.0.0 Ok');
          return;
        }
        case 'NOOP': {
          sendLine('250 2.0.0 Ok');
          return;
        }
        case 'QUIT': {
          sendLine('221 2.0.0 Bye');
          socket.end();
          return;
        }
        default: {
          sendLine(`502 5.5.2 Command not implemented: ${verb}`);
          return;
        }
      }
    };

    socket.on('data', (chunk: Buffer) => {
      pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);

      while (true) {
        const nlIdx = pending.indexOf(0x0a);
        if (nlIdx === -1) {
          break;
        }
        const lineEnd = nlIdx > 0 && pending[nlIdx - 1] === 0x0d ? nlIdx - 1 : nlIdx;
        const lineBuf = pending.subarray(0, lineEnd);
        pending = pending.subarray(nlIdx + 1);

        if (!inDataMode) {
          processCommandLine(lineBuf.toString('utf8'));
          if (socket.destroyed) {
            return;
          }
        } else {
          // End of DATA: single '.' line
          if (lineBuf.length === 1 && lineBuf[0] === 0x2e) {
            inDataMode = false;
            const sender = mailFrom ?? '';
            const recipients = [...rcptTo];
            const chunks = dataChunks;
            const overflowed = dataOverflow;

            mailFrom = null;
            rcptTo = [];
            dataChunks = [];
            dataSize = 0;
            dataOverflow = false;

            if (overflowed) {
              sendLine('552 5.3.4 Message size exceeds fixed maximum message size');
            } else {
              const rawBuffer = Buffer.concat(chunks);
              const parsed = parseMimeMessage(rawBuffer, sender, recipients, Date.now());
              this.storeDeliveredMessage(parsed);
              sendLine(`250 2.0.0 Ok: queued as ${parsed.messageId}`);
            }
          } else if (!dataOverflow) {
            // RFC 5321 §4.5.2 transparency: strip leading '.' from lines starting with '.'
            const unstuffed =
              lineBuf.length > 0 && lineBuf[0] === 0x2e ? lineBuf.subarray(1) : lineBuf;
            const lineWithCrlf = Buffer.concat([unstuffed, Buffer.from('\r\n', 'ascii')]);
            dataSize += lineWithCrlf.length;
            if (dataSize > this.maxMessageBytes) {
              dataOverflow = true;
              dataChunks = [];
            } else {
              dataChunks.push(lineWithCrlf);
            }
          }
        }
      }
    });

    socket.on('error', () => {
      socket.destroy();
    });
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    const url = new URL(req.url ?? '/', `http://${LOOPBACK_IPV4_HOST}`);
    const pathname = url.pathname;

    const sendJson = (statusCode: number, payload: unknown) => {
      const body = Buffer.from(JSON.stringify(payload), 'utf8');
      res.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': String(body.length),
      });
      res.end(body);
    };

    try {
      if (method === 'GET' && pathname === '/health') {
        const addr = this.getAddress();
        sendJson(200, {
          ok: true,
          host: addr.host,
          smtpPort: addr.smtpPort,
          httpPort: addr.httpPort,
        });
        return;
      }

      if (method === 'GET' && pathname === '/inboxes') {
        const summary: Record<string, number> = {};
        for (const [recipient, msgs] of this.inboxes.entries()) {
          summary[recipient] = msgs.length;
        }
        sendJson(200, { inboxes: summary, totalMessages: this.allMessages.length });
        return;
      }

      const inboxMatch = /^\/inboxes\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && inboxMatch) {
        const recipient = normalizeEmailAddress(decodeURIComponent(inboxMatch[1]!));
        const messages = this.inboxes.get(recipient) ?? [];
        sendJson(200, {
          recipient,
          count: messages.length,
          messages: messages.map(toMessageSummary),
        });
        return;
      }

      const attachmentMatch = /^\/messages\/([^/]+)\/attachments\/(\d+)$/.exec(pathname);
      if (method === 'GET' && attachmentMatch) {
        const rawMessageId = decodeURIComponent(attachmentMatch[1]!);
        const index = Number.parseInt(attachmentMatch[2]!, 10);
        const msg = this.messagesById.get(normalizeMessageIdKey(rawMessageId));
        if (!msg) {
          sendJson(404, { error: 'Message not found', messageId: rawMessageId });
          return;
        }
        const attachment = msg.attachments[index];
        if (!attachment) {
          sendJson(404, { error: 'Attachment not found', messageId: msg.messageId, index });
          return;
        }
        const asciiName = attachment.filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
        res.writeHead(200, {
          'Content-Type': attachment.contentType,
          'Content-Length': String(attachment.byteLength),
          'Content-Disposition': `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeRfc2231Value(attachment.filename)}`,
          'X-Attachment-Sha256': attachment.sha256,
          'X-Attachment-Filename': encodeURIComponent(attachment.filename),
        });
        res.end(attachment.content);
        return;
      }

      const messageMatch = /^\/messages\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && messageMatch) {
        const rawMessageId = decodeURIComponent(messageMatch[1]!);
        const msg = this.messagesById.get(normalizeMessageIdKey(rawMessageId));
        if (!msg) {
          sendJson(404, { error: 'Message not found', messageId: rawMessageId });
          return;
        }
        sendJson(200, {
          ...toMessageSummary(msg),
          headers: { ...msg.headers },
          rawSize: msg.rawSize,
          rawSha256: msg.rawSha256,
        });
        return;
      }

      if (method === 'POST' && pathname === '/replies') {
        const rawBody = await readHttpRequestBody(req, 5 * 1024 * 1024);
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawBody.toString('utf8'));
        } catch {
          sendJson(400, { error: 'Invalid JSON body' });
          return;
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          sendJson(400, { error: 'Body must be a JSON object' });
          return;
        }
        try {
          const stored = this.injectReply(parsed as InjectReplyInput);
          sendJson(201, stored);
        } catch (err) {
          sendJson(400, { error: err instanceof Error ? err.message : 'Invalid reply payload' });
        }
        return;
      }

      if (method === 'GET' && pathname === '/replies') {
        const filterTo = url.searchParams.get('to');
        const filterFrom = url.searchParams.get('from');
        const filterInReplyTo = url.searchParams.get('inReplyTo');

        let matched = [...this.replies];
        if (filterTo) {
          const target = normalizeEmailAddress(filterTo);
          matched = matched.filter((r) =>
            r.to.some((addr) => normalizeEmailAddress(addr) === target),
          );
        }
        if (filterFrom) {
          const target = normalizeEmailAddress(filterFrom);
          matched = matched.filter((r) => normalizeEmailAddress(r.from) === target);
        }
        if (filterInReplyTo) {
          const target = normalizeMessageIdKey(filterInReplyTo);
          matched = matched.filter(
            (r) => r.inReplyTo !== undefined && normalizeMessageIdKey(r.inReplyTo) === target,
          );
        }
        sendJson(200, { count: matched.length, replies: matched });
        return;
      }

      sendJson(404, { error: 'Not found', method, pathname });
    } catch (err) {
      if (!res.headersSent) {
        sendJson(500, { error: err instanceof Error ? err.message : 'Internal server error' });
      }
    }
  }
}

function readHttpRequestBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error(`Request body exceeds limit (${maxBytes} bytes)`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// ---------------------------------------------------------------------------
// Zero-dependency Loopback SMTP Clients (`sendRawSmtpMail` & `sendSmtpMail`)
// ---------------------------------------------------------------------------

export interface SendRawSmtpMailOptions {
  /** Must strictly be `'127.0.0.1'`. Any other host throws immediately. */
  host: string;
  port: number;
  envelopeFrom: string;
  envelopeTo: string[];
  rawMessage: Buffer | string;
  heloDomain?: string;
  timeoutMs?: number;
}

export interface SendSmtpMailOptions {
  /** Must strictly be `'127.0.0.1'`. Any other host throws immediately. */
  host: string;
  port: number;
  envelopeFrom: string;
  envelopeTo: string[];
  /** Optional explicit visible `To:` header (defaults to `envelopeTo` minus `bcc`). */
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  bodyText: string;
  messageId?: string;
  inReplyTo?: string;
  references?: string[];
  attachments?: SmtpAttachmentInput[];
  heloDomain?: string;
  timeoutMs?: number;
}

export interface SmtpSendResult {
  accepted: boolean;
  messageId: string;
  host: typeof LOOPBACK_IPV4_HOST;
  port: number;
  envelopeFrom: string;
  envelopeRecipients: string[];
  lastCode: number;
  lastResponse: string;
  codes: number[];
  transcript: string[];
}

function dotStuffSmtpData(raw: Buffer): Buffer {
  // Normalize line endings to CRLF and dot-stuff lines beginning with '.' per RFC 5321 §4.5.2.
  const lines: Buffer[] = [];
  let offset = 0;
  while (offset < raw.length) {
    const nl = raw.indexOf(0x0a, offset);
    if (nl === -1) {
      const end = raw.length;
      const lineEnd = end > offset && raw[end - 1] === 0x0d ? end - 1 : end;
      const line = raw.subarray(offset, lineEnd);
      if (line.length > 0 && line[0] === 0x2e) {
        lines.push(Buffer.from('.', 'ascii'));
      }
      lines.push(line, Buffer.from('\r\n', 'ascii'));
      break;
    }
    const lineEnd = nl > offset && raw[nl - 1] === 0x0d ? nl - 1 : nl;
    const line = raw.subarray(offset, lineEnd);
    if (line.length > 0 && line[0] === 0x2e) {
      lines.push(Buffer.from('.', 'ascii'));
    }
    lines.push(line, Buffer.from('\r\n', 'ascii'));
    offset = nl + 1;
  }
  lines.push(Buffer.from('.\r\n', 'ascii'));
  return Buffer.concat(lines);
}

interface SmtpReply {
  code: number;
  lines: string[];
  text: string;
}

export async function sendRawSmtpMail(options: SendRawSmtpMailOptions): Promise<SmtpSendResult> {
  const host = assertLoopbackHost(options.host, 'sendRawSmtpMail');
  const port = assertValidPort(options.port, false, 'sendRawSmtpMail');

  const envelopeFrom = sanitizeHeaderValue(options.envelopeFrom);
  const recipients = deduplicateAddresses(options.envelopeTo);
  if (recipients.length === 0) {
    throw new TestSmtpError('INVALID_ARGUMENT', 'sendRawSmtpMail requires at least one recipient.');
  }

  const rawBuf = Buffer.isBuffer(options.rawMessage)
    ? options.rawMessage
    : Buffer.from(options.rawMessage, 'utf8');
  const heloDomain = sanitizeHeaderValue(options.heloDomain ?? 'batonpass.local');
  const timeoutMs = options.timeoutMs ?? 10_000;

  const { headers } = splitHeaderAndBody(rawBuf);
  const extractedMessageId = headers['message-id']?.trim() ?? '';

  const codes: number[] = [];
  const transcript: string[] = [];

  const socket = net.createConnection({ host, port });

  let buffer = '';
  const pendingReplies: Array<{
    resolve: (reply: SmtpReply) => void;
    reject: (err: Error) => void;
  }> = [];
  const queuedReplies: SmtpReply[] = [];
  let currentReplyLines: string[] = [];
  let fatalError: Error | null = null;

  const failAll = (err: Error) => {
    if (fatalError) {
      return;
    }
    fatalError = err;
    while (pendingReplies.length > 0) {
      pendingReplies.shift()!.reject(err);
    }
  };

  const timer = setTimeout(() => {
    const err = new TestSmtpError('SMTP_TIMEOUT', `SMTP transaction timed out after ${timeoutMs}ms`);
    failAll(err);
    socket.destroy(err);
  }, timeoutMs);

  socket.on('error', (err) => {
    failAll(err);
  });

  socket.on('close', () => {
    failAll(new TestSmtpError('SMTP_PROTOCOL_ERROR', 'SMTP connection closed unexpectedly'));
  });

  socket.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    while (true) {
      const nlIdx = buffer.indexOf('\n');
      if (nlIdx === -1) {
        break;
      }
      const line = buffer.slice(0, nlIdx).replace(/\r$/, '');
      buffer = buffer.slice(nlIdx + 1);
      if (line.length === 0) {
        continue;
      }
      currentReplyLines.push(line);
      // RFC 5321 reply terminates when 4th character is space (or line length === 3)
      if (/^\d{3}(?: |$)/.test(line)) {
        const code = Number.parseInt(line.slice(0, 3), 10);
        const reply: SmtpReply = {
          code,
          lines: [...currentReplyLines],
          text: currentReplyLines.join('\n'),
        };
        currentReplyLines = [];
        codes.push(code);
        transcript.push(`S: ${reply.text}`);
        if (pendingReplies.length > 0) {
          pendingReplies.shift()!.resolve(reply);
        } else {
          queuedReplies.push(reply);
        }
      }
    }
  });

  const readReply = (): Promise<SmtpReply> => {
    if (queuedReplies.length > 0) {
      return Promise.resolve(queuedReplies.shift()!);
    }
    if (fatalError) {
      return Promise.reject(fatalError);
    }
    return new Promise<SmtpReply>((resolve, reject) => {
      pendingReplies.push({ resolve, reject });
    });
  };

  const writeCommand = async (cmd: string, expectedCodes: number[]): Promise<SmtpReply> => {
    transcript.push(`C: ${cmd}`);
    await new Promise<void>((resolve, reject) => {
      socket.write(`${cmd}\r\n`, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
    const reply = await readReply();
    if (!expectedCodes.includes(reply.code)) {
      throw new TestSmtpError(
        'SMTP_PROTOCOL_ERROR',
        `Unexpected SMTP response to "${cmd}": ${reply.code} ${reply.text}`,
      );
    }
    return reply;
  };

  try {
    await new Promise<void>((resolve, reject) => {
      const onConnect = () => {
        socket.removeListener('error', onErr);
        resolve();
      };
      const onErr = (err: Error) => {
        socket.removeListener('connect', onConnect);
        reject(err);
      };
      socket.once('connect', onConnect);
      socket.once('error', onErr);
    });

    const greeting = await readReply();
    if (greeting.code !== 220) {
      throw new TestSmtpError('SMTP_PROTOCOL_ERROR', `Unexpected SMTP greeting: ${greeting.text}`);
    }

    await writeCommand(`EHLO ${heloDomain}`, [250]);
    await writeCommand(`MAIL FROM:<${normalizeEmailAddress(envelopeFrom) || envelopeFrom}>`, [250]);
    for (const rcpt of recipients) {
      await writeCommand(`RCPT TO:<${normalizeEmailAddress(rcpt)}>`, [250, 251]);
    }
    await writeCommand('DATA', [354]);

    const stuffed = dotStuffSmtpData(rawBuf);
    transcript.push(`C: <DATA ${rawBuf.length} bytes>`);
    await new Promise<void>((resolve, reject) => {
      socket.write(stuffed, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });

    const dataReply = await readReply();
    if (dataReply.code !== 250) {
      throw new TestSmtpError(
        'SMTP_PROTOCOL_ERROR',
        `SMTP DATA rejected: ${dataReply.code} ${dataReply.text}`,
      );
    }

    // Best-effort QUIT
    try {
      await writeCommand('QUIT', [221]);
    } catch {
      // Server may close right after 221; DATA was already accepted (250).
    }

    return {
      accepted: true,
      messageId: extractedMessageId,
      host,
      port,
      envelopeFrom,
      envelopeRecipients: recipients,
      lastCode: dataReply.code,
      lastResponse: dataReply.text,
      codes,
      transcript,
    };
  } finally {
    clearTimeout(timer);
    if (!socket.destroyed) {
      socket.destroy();
    }
  }
}

function deduplicateAddresses(addresses: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of addresses) {
    const clean = sanitizeHeaderValue(raw);
    const norm = normalizeEmailAddress(clean);
    if (!norm || seen.has(norm)) {
      continue;
    }
    seen.add(norm);
    out.push(clean);
  }
  return out;
}

export function buildMimeMessage(options: {
  envelopeFrom: string;
  envelopeTo: string[];
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  bodyText: string;
  messageId?: string;
  inReplyTo?: string;
  references?: string[];
  attachments?: SmtpAttachmentInput[];
}): { rawMessage: Buffer; messageId: string; envelopeRecipients: string[] } {
  const messageId = formatMessageIdHeader(options.messageId ?? '');
  const ccList = deduplicateAddresses(options.cc ?? []);
  const bccList = deduplicateAddresses(options.bcc ?? []);
  const bccSet = new Set(bccList.map(normalizeEmailAddress));

  const visibleTo = options.to
    ? deduplicateAddresses(options.to)
    : deduplicateAddresses(options.envelopeTo).filter((addr) => !bccSet.has(normalizeEmailAddress(addr)));

  const envelopeRecipients = deduplicateAddresses([
    ...options.envelopeTo,
    ...ccList,
    ...bccList,
  ]);
  if (envelopeRecipients.length === 0) {
    throw new TestSmtpError('INVALID_ARGUMENT', 'sendSmtpMail requires at least one recipient.');
  }

  const attachments = options.attachments ?? [];
  const headers: string[] = [
    `From: ${sanitizeHeaderValue(options.envelopeFrom)}`,
    `To: ${visibleTo.length > 0 ? visibleTo.join(', ') : 'undisclosed-recipients:;'}`,
  ];
  if (ccList.length > 0) {
    headers.push(`Cc: ${ccList.join(', ')}`);
  }
  headers.push(
    `Subject: ${encodeRfc2047Utf8(options.subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${messageId}`,
  );
  if (options.inReplyTo && options.inReplyTo.trim().length > 0) {
    headers.push(`In-Reply-To: ${sanitizeHeaderValue(options.inReplyTo)}`);
  }
  if (options.references && options.references.length > 0) {
    const refs = options.references.map(sanitizeHeaderValue).filter((r) => r.length > 0);
    if (refs.length > 0) {
      headers.push(`References: ${refs.join(' ')}`);
    }
  }
  headers.push('MIME-Version: 1.0');

  if (attachments.length === 0) {
    headers.push(
      'Content-Type: text/plain; charset="utf-8"',
      'Content-Transfer-Encoding: base64',
    );
    const bodyB64 = wrapBase64(Buffer.from(options.bodyText, 'utf8'));
    const raw = `${headers.join('\r\n')}\r\n\r\n${bodyB64}\r\n`;
    return {
      rawMessage: Buffer.from(raw, 'utf8'),
      messageId,
      envelopeRecipients,
    };
  }

  const boundary = `----=_BatonPass_${randomBytes(12).toString('hex')}`;
  headers.push(`Content-Type: multipart/mixed; boundary="${boundary}"`);

  const segments: string[] = [`${headers.join('\r\n')}\r\n\r\n`];

  // Text body part (Base64 encoded for 100% lossless UTF-8 + newline + dot preservation)
  const textPartB64 = wrapBase64(Buffer.from(options.bodyText, 'utf8'));
  segments.push(
    `--${boundary}\r\n`,
    'Content-Type: text/plain; charset="utf-8"\r\n',
    'Content-Transfer-Encoding: base64\r\n',
    'Content-Disposition: inline\r\n',
    '\r\n',
    `${textPartB64}\r\n`,
  );

  // Attachment parts
  for (const att of attachments) {
    const contentType = sanitizeHeaderValue(att.contentType || 'application/octet-stream');
    const filename = sanitizeHeaderValue(att.filename || 'attachment.bin');
    const encodedName = encodeRfc2047Utf8(filename);
    const rfc2231Name = encodeRfc2231Value(filename);
    const attB64 = wrapBase64(Buffer.isBuffer(att.content) ? att.content : Buffer.from(att.content));

    segments.push(
      `--${boundary}\r\n`,
      `Content-Type: ${contentType}; name="${encodedName}"\r\n`,
      `Content-Disposition: attachment; filename="${encodedName}"; filename*=UTF-8''${rfc2231Name}\r\n`,
      'Content-Transfer-Encoding: base64\r\n',
      '\r\n',
      `${attB64}\r\n`,
    );
  }

  segments.push(`--${boundary}--\r\n`);

  return {
    rawMessage: Buffer.from(segments.join(''), 'utf8'),
    messageId,
    envelopeRecipients,
  };
}

export async function sendSmtpMail(options: SendSmtpMailOptions): Promise<SmtpSendResult> {
  const host = assertLoopbackHost(options.host, 'sendSmtpMail');
  const port = assertValidPort(options.port, false, 'sendSmtpMail');

  const { rawMessage, messageId, envelopeRecipients } = buildMimeMessage({
    envelopeFrom: options.envelopeFrom,
    envelopeTo: options.envelopeTo,
    to: options.to,
    cc: options.cc,
    bcc: options.bcc,
    subject: options.subject,
    bodyText: options.bodyText,
    messageId: options.messageId,
    inReplyTo: options.inReplyTo,
    references: options.references,
    attachments: options.attachments,
  });

  const result = await sendRawSmtpMail({
    host,
    port,
    envelopeFrom: options.envelopeFrom,
    envelopeTo: envelopeRecipients,
    rawMessage,
    heloDomain: options.heloDomain,
    timeoutMs: options.timeoutMs,
  });

  return {
    ...result,
    messageId,
  };
}
