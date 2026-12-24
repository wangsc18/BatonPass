import { createHash } from 'node:crypto';
import http from 'node:http';
import type net from 'node:net';

/**
 * M3 Host-side 127.0.0.1-only Demo ERP HTTP server with true idempotency keys
 * and deterministic fault injection (`commit_then_timeout` / `reject_before_commit`).
 *
 * Security invariant: strictly refuses any non-`127.0.0.1` bind host.
 * Zero external runtime dependencies (Node built-ins only: `node:http`, `node:crypto`).
 */

export const ERP_LOOPBACK_HOST = '127.0.0.1' as const;

export type TestErpErrorCode = 'NON_LOOPBACK_HOST' | 'INVALID_PORT' | 'SERVER_NOT_STARTED';

export class TestErpError extends Error {
  readonly code: TestErpErrorCode;

  constructor(code: TestErpErrorCode, message: string) {
    super(message);
    this.name = 'TestErpError';
    this.code = code;
  }
}

function assertErpLoopbackHost(host: string, context: string): typeof ERP_LOOPBACK_HOST {
  if (host !== ERP_LOOPBACK_HOST) {
    throw new TestErpError(
      'NON_LOOPBACK_HOST',
      `${context} refuses non-loopback host "${host}"; only "${ERP_LOOPBACK_HOST}" is permitted.`,
    );
  }
  return ERP_LOOPBACK_HOST;
}

function assertValidErpPort(port: number, context: string): number {
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new TestErpError(
      'INVALID_PORT',
      `${context} received invalid port ${String(port)} (expected integer 0..65535).`,
    );
  }
  return port;
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalizeValue);
  }
  const obj = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    const entry = obj[key];
    if (entry !== undefined) {
      sorted[key] = canonicalizeValue(entry);
    }
  }
  return sorted;
}

function computeCanonicalPayloadSha256(payload: {
  businessId: string;
  companyId: string;
  fields: Record<string, unknown>;
}): string {
  const serialized = JSON.stringify(canonicalizeValue(payload));
  return createHash('sha256').update(serialized, 'utf8').digest('hex');
}

export type ErpFaultMode = 'commit_then_timeout' | 'reject_before_commit';

export interface ErpFaultRule {
  /** Optional business ID filter (e.g. `'V18'`). When omitted, matches any businessId. */
  businessId?: string;
  /**
   * Optional 1-based write attempt number to trigger on.
   * When `businessId` is specified, counted per-`businessId`; otherwise counted globally across writes.
   */
  matchAttempt?: number;
  mode: ErpFaultMode;
  /** Optional delay before dropping the socket (`commit_then_timeout`) or returning 500 (`reject_before_commit`). */
  delayMs?: number;
  /** When true, automatically clears the rule after triggering once. */
  once?: boolean;
}

export interface ErpVisitRecord {
  businessId: string;
  companyId: string;
  fields: Record<string, unknown>;
  version: number;
  idempotencyKey: string;
  payloadSha256: string;
  commitCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface ErpServerStats {
  totalWriteAttempts: number;
  committedCount: number;
  idempotentHitCount: number;
  faultInjectedCount: number;
  conflictCount: number;
  uniqueBusinessCount: number;
}

export interface LoopbackDemoErpServerOptions {
  /** Must strictly be `'127.0.0.1'` (default `'127.0.0.1'`). Any other value throws. */
  host?: string;
  /** Listen port (default `0` for OS-assigned ephemeral port). */
  port?: number;
  /** Maximum request body size in bytes (default 2 MiB). */
  maxBodyBytes?: number;
}

export interface LoopbackDemoErpAddress {
  host: typeof ERP_LOOPBACK_HOST;
  port: number;
  baseUrl: string;
}

interface IdempotencyEntry {
  idempotencyKey: string;
  payloadSha256: string;
  businessId: string;
  recordSnapshot: ErpVisitRecord;
}

function cloneRecord(record: ErpVisitRecord): ErpVisitRecord {
  return {
    ...record,
    fields: structuredClone(record.fields),
  };
}

export class LoopbackDemoErpServer {
  private readonly host: typeof ERP_LOOPBACK_HOST;
  private readonly requestedPort: number;
  private readonly maxBodyBytes: number;

  private httpServer: http.Server | null = null;
  private boundAddress: LoopbackDemoErpAddress | null = null;
  private readonly activeSockets = new Set<net.Socket>();
  private readonly pendingTimers = new Set<NodeJS.Timeout>();

  private faultRule: ErpFaultRule | null = null;

  private readonly visitsByBusinessId = new Map<string, ErpVisitRecord>();
  private readonly idempotencyEntries = new Map<string, IdempotencyEntry>();
  private readonly attemptsByBusinessId = new Map<string, number>();

  private totalWriteAttempts = 0;
  private committedCount = 0;
  private idempotentHitCount = 0;
  private faultInjectedCount = 0;
  private conflictCount = 0;

  constructor(options: LoopbackDemoErpServerOptions = {}) {
    this.host = assertErpLoopbackHost(options.host ?? ERP_LOOPBACK_HOST, 'LoopbackDemoErpServer');
    this.requestedPort = assertValidErpPort(options.port ?? 0, 'LoopbackDemoErpServer port');
    this.maxBodyBytes = options.maxBodyBytes ?? 2 * 1024 * 1024;
  }

  async start(): Promise<LoopbackDemoErpAddress> {
    if (this.boundAddress) {
      return this.boundAddress;
    }
    assertErpLoopbackHost(this.host, 'LoopbackDemoErpServer.start');

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    server.on('connection', (socket) => {
      this.activeSockets.add(socket);
      socket.on('close', () => {
        this.activeSockets.delete(socket);
      });
    });

    this.httpServer = server;

    try {
      const port = await new Promise<number>((resolve, reject) => {
        const onError = (err: Error) => reject(err);
        server.once('error', onError);
        server.listen(this.requestedPort, this.host, () => {
          server.removeListener('error', onError);
          const addr = server.address();
          if (!addr || typeof addr === 'string') {
            reject(new Error('Failed to obtain Demo ERP HTTP bind address'));
            return;
          }
          resolve(addr.port);
        });
      });

      this.boundAddress = {
        host: ERP_LOOPBACK_HOST,
        port,
        baseUrl: `http://${ERP_LOOPBACK_HOST}:${port}`,
      };
      return this.boundAddress;
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  async close(): Promise<void> {
    const server = this.httpServer;
    this.httpServer = null;
    this.boundAddress = null;

    for (const timer of this.pendingTimers) {
      clearTimeout(timer);
    }
    this.pendingTimers.clear();

    if (server && typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
    for (const socket of this.activeSockets) {
      socket.destroy();
    }
    this.activeSockets.clear();

    if (server && server.listening) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  }

  getAddress(): LoopbackDemoErpAddress {
    if (!this.boundAddress) {
      throw new TestErpError('SERVER_NOT_STARTED', 'LoopbackDemoErpServer has not been started.');
    }
    return this.boundAddress;
  }

  setFaultRule(rule: ErpFaultRule | null): void {
    this.faultRule = rule ? { ...rule } : null;
  }

  clearFaultRule(): void {
    this.faultRule = null;
  }

  getFaultRule(): ErpFaultRule | null {
    return this.faultRule ? { ...this.faultRule } : null;
  }

  getVisit(businessId: string): ErpVisitRecord | undefined {
    const record = this.visitsByBusinessId.get(businessId);
    return record ? cloneRecord(record) : undefined;
  }

  listVisits(): ErpVisitRecord[] {
    return Array.from(this.visitsByBusinessId.values()).map(cloneRecord);
  }

  getStats(): ErpServerStats {
    return {
      totalWriteAttempts: this.totalWriteAttempts,
      committedCount: this.committedCount,
      idempotentHitCount: this.idempotentHitCount,
      faultInjectedCount: this.faultInjectedCount,
      conflictCount: this.conflictCount,
      uniqueBusinessCount: this.visitsByBusinessId.size,
    };
  }

  reset(): void {
    this.faultRule = null;
    this.visitsByBusinessId.clear();
    this.idempotencyEntries.clear();
    this.attemptsByBusinessId.clear();
    this.totalWriteAttempts = 0;
    this.committedCount = 0;
    this.idempotentHitCount = 0;
    this.faultInjectedCount = 0;
    this.conflictCount = 0;
  }

  private matchFaultRule(businessId: string, businessAttempt: number, globalAttempt: number): ErpFaultRule | null {
    const rule = this.faultRule;
    if (!rule) {
      return null;
    }
    if (rule.businessId !== undefined && rule.businessId !== businessId) {
      return null;
    }
    if (rule.matchAttempt !== undefined) {
      const targetAttempt = rule.businessId !== undefined ? businessAttempt : globalAttempt;
      if (targetAttempt !== rule.matchAttempt) {
        return null;
      }
    }
    return rule;
  }

  private scheduleAbortableDelay(req: http.IncomingMessage, delayMs: number): Promise<boolean> {
    const socket = req.socket;
    if (delayMs <= 0) {
      return Promise.resolve(!socket.destroyed);
    }
    if (socket.destroyed) {
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (completed: boolean) => {
        if (settled) return;
        settled = true;
        this.pendingTimers.delete(timer);
        socket.removeListener('close', onClose);
        resolve(completed);
      };
      const onClose = () => {
        clearTimeout(timer);
        done(false);
      };
      const timer = setTimeout(() => done(true), delayMs);
      this.pendingTimers.add(timer);
      socket.once('close', onClose);
    });
  }

  private async handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    const url = new URL(req.url ?? '/', `http://${ERP_LOOPBACK_HOST}`);
    const pathname = url.pathname;

    const sendJson = (
      statusCode: number,
      payload: unknown,
      extraHeaders?: Record<string, string>,
    ) => {
      if (res.headersSent || res.destroyed) {
        return;
      }
      const body = Buffer.from(JSON.stringify(payload), 'utf8');
      res.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': String(body.length),
        ...extraHeaders,
      });
      res.end(body);
    };

    try {
      if (method === 'GET' && pathname === '/health') {
        const addr = this.getAddress();
        sendJson(200, { ok: true, host: addr.host, port: addr.port });
        return;
      }

      if (method === 'GET' && pathname === '/api/stats') {
        sendJson(200, this.getStats());
        return;
      }

      if (method === 'GET' && pathname === '/api/visits') {
        const visits = this.listVisits();
        sendJson(200, {
          count: visits.length,
          committedCount: this.committedCount,
          totalWriteAttempts: this.totalWriteAttempts,
          idempotentHitCount: this.idempotentHitCount,
          visits,
        });
        return;
      }

      const visitByIdMatch = /^\/api\/visits\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && visitByIdMatch) {
        const businessId = decodeURIComponent(visitByIdMatch[1]!);
        const record = this.visitsByBusinessId.get(businessId);
        if (!record) {
          sendJson(404, { error: 'Visit record not found', code: 'NOT_FOUND', businessId });
          return;
        }
        const cloned = cloneRecord(record);
        sendJson(200, {
          ...cloned,
          record: cloned,
          stats: {
            businessWriteAttempts: this.attemptsByBusinessId.get(businessId) ?? 0,
            committedCount: this.committedCount,
            totalWriteAttempts: this.totalWriteAttempts,
            idempotentHitCount: this.idempotentHitCount,
          },
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/visits') {
        const rawKeyHeader = req.headers['idempotency-key'];
        const idempotencyKey =
          typeof rawKeyHeader === 'string'
            ? rawKeyHeader.trim()
            : Array.isArray(rawKeyHeader) && rawKeyHeader.length === 1
              ? (rawKeyHeader[0] ?? '').trim()
              : '';
        if (idempotencyKey.length === 0) {
          sendJson(400, {
            error: 'Missing required header: Idempotency-Key',
            code: 'MISSING_IDEMPOTENCY_KEY',
          });
          return;
        }

        const rawBody = await readErpBody(req, this.maxBodyBytes);
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawBody.toString('utf8'));
        } catch {
          sendJson(400, { error: 'Invalid JSON request body', code: 'INVALID_JSON' });
          return;
        }

        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          sendJson(400, { error: 'Request body must be a JSON object', code: 'INVALID_BODY' });
          return;
        }

        const bodyObj = parsed as Record<string, unknown>;
        const businessId = typeof bodyObj['businessId'] === 'string' ? bodyObj['businessId'].trim() : '';
        const companyId = typeof bodyObj['companyId'] === 'string' ? bodyObj['companyId'].trim() : '';
        const fields = bodyObj['fields'];

        if (businessId.length === 0) {
          sendJson(400, { error: 'Missing required field: businessId', code: 'MISSING_BUSINESS_ID' });
          return;
        }
        if (companyId.length === 0) {
          sendJson(400, { error: 'Missing required field: companyId', code: 'MISSING_COMPANY_ID' });
          return;
        }
        if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
          sendJson(400, { error: 'Missing or invalid required field: fields', code: 'MISSING_FIELDS' });
          return;
        }

        const fieldsRecord = structuredClone(fields as Record<string, unknown>);
        const payloadSha256 = computeCanonicalPayloadSha256({
          businessId,
          companyId,
          fields: fieldsRecord,
        });

        this.totalWriteAttempts += 1;
        const businessAttempt = (this.attemptsByBusinessId.get(businessId) ?? 0) + 1;
        this.attemptsByBusinessId.set(businessId, businessAttempt);

        // True idempotency check BEFORE any new write or fault injection
        const existingIdem = this.idempotencyEntries.get(idempotencyKey);
        if (existingIdem) {
          if (existingIdem.payloadSha256 !== payloadSha256) {
            this.conflictCount += 1;
            sendJson(409, {
              error: 'Idempotency-Key reused with different payload',
              code: 'IDEMPOTENCY_CONFLICT',
              idempotencyKey,
              businessId: existingIdem.businessId,
            });
            return;
          }
          this.idempotentHitCount += 1;
          const existingRecord =
            this.visitsByBusinessId.get(existingIdem.businessId) ?? existingIdem.recordSnapshot;
          sendJson(
            200,
            {
              replayed: true,
              record: cloneRecord(existingRecord),
              committedCount: this.committedCount,
            },
            { 'X-Idempotency-Replayed': 'true' },
          );
          return;
        }

        const matchedRule = this.matchFaultRule(
          businessId,
          businessAttempt,
          this.totalWriteAttempts,
        );

        // Pre-commit fault injection: reject cleanly with 500 and ZERO storage mutation
        if (matchedRule && matchedRule.mode === 'reject_before_commit') {
          this.faultInjectedCount += 1;
          if (matchedRule.once) {
            this.faultRule = null;
          }
          if (matchedRule.delayMs && matchedRule.delayMs > 0) {
            const completed = await this.scheduleAbortableDelay(req, matchedRule.delayMs);
            if (!completed) {
              return;
            }
          }
          sendJson(500, {
            error: 'Injected fault: reject_before_commit',
            code: 'FAULT_REJECT_BEFORE_COMMIT',
            businessId,
          });
          return;
        }

        // Genuine ERP commit
        const now = Date.now();
        const prior = this.visitsByBusinessId.get(businessId);
        const committedRecord: ErpVisitRecord = {
          businessId,
          companyId,
          fields: fieldsRecord,
          version: prior ? prior.version + 1 : 1,
          idempotencyKey,
          payloadSha256,
          commitCount: prior ? prior.commitCount + 1 : 1,
          createdAt: prior ? prior.createdAt : now,
          updatedAt: now,
        };
        this.visitsByBusinessId.set(businessId, committedRecord);
        this.idempotencyEntries.set(idempotencyKey, {
          idempotencyKey,
          payloadSha256,
          businessId,
          recordSnapshot: cloneRecord(committedRecord),
        });
        this.committedCount += 1;

        // Post-commit fault injection: record IS committed, then drop/hang socket without responding
        if (matchedRule && matchedRule.mode === 'commit_then_timeout') {
          this.faultInjectedCount += 1;
          if (matchedRule.once) {
            this.faultRule = null;
          }
          if (matchedRule.delayMs && matchedRule.delayMs > 0) {
            await this.scheduleAbortableDelay(req, matchedRule.delayMs);
          }
          if (!req.socket.destroyed) {
            req.socket.destroy();
          }
          return;
        }

        sendJson(201, {
          replayed: false,
          record: cloneRecord(committedRecord),
          committedCount: this.committedCount,
        });
        return;
      }

      sendJson(404, { error: 'Not found', method, pathname });
    } catch (err) {
      if (!res.headersSent && !res.destroyed) {
        sendJson(500, { error: err instanceof Error ? err.message : 'Internal server error' });
      }
    }
  }
}

function readErpBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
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
