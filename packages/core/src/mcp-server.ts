import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type {
  ActParams,
  BatonPassBackend,
  BatonPassIpcRequest,
  BatonPassIpcResponse,
  FloorAckDeltaParams,
  FloorStatusParams,
  FloorWaitParams,
  M1McpToolName,
  ObserveParams,
  OutboxGetParams,
  OutboxListParams,
  SeatCloseParams,
  SeatOpenParams,
  VmActParams,
  VmExecParams,
  VmFloorAckDeltaParams,
  VmObserveParams,
} from '@batonpass/protocol';

export const M1_MCP_TOOLS: readonly M1McpToolName[] = [
  'seat.list',
  'seat.open',
  'seat.close',
  'observe',
  'act',
  'floor.status',
  'floor.wait',
  'floor.ack_delta',
  'outbox.list',
  'outbox.get',
  'vm.status',
  'vm.observe',
  'vm.act',
  'vm.exec',
  'vm.floor.ack_delta',
] as const;

const M1_TOOL_SET = new Set<string>(M1_MCP_TOOLS);

const MAX_IPC_LINE_BYTES = 4 * 1024 * 1024; // 4 MiB ceiling per JSON-RPC frame

// ---- Shared server-side & bridge-side Zod schemas (strictly NO `approve`, NO policy-relaxing args) ----

const HttpUrlSchema = z
  .string()
  .url()
  .refine(
    (u) => {
      try {
        const p = new URL(u).protocol;
        return p === 'http:' || p === 'https:';
      } catch {
        return false;
      }
    },
    { message: 'Only http: and https: URLs are allowed' },
  );

const ActActionSchema = z
  .discriminatedUnion('kind', [
    z.object({ kind: z.literal('navigate'), url: HttpUrlSchema }).strict(),
    z
      .object({
        kind: z.literal('click'),
        x: z.number().finite(),
        y: z.number().finite(),
        button: z.enum(['left', 'right', 'middle']).optional(),
        clickCount: z.number().int().min(1).max(3).optional(),
      })
      .strict(),
    z.object({ kind: z.literal('click_selector'), selector: z.string().min(1).max(512) }).strict(),
    z
      .object({
        kind: z.literal('fill_field'),
        stableKey: z.string().min(1).max(1024).optional(),
        selector: z.string().min(1).max(512).optional(),
        value: z.string().max(65536),
      })
      .strict(),
    z.object({ kind: z.literal('type'), text: z.string().max(65536) }).strict(),
    z
      .object({
        kind: z.literal('press_key'),
        key: z.string().min(1).max(64),
        modifiers: z.array(z.enum(['Alt', 'Control', 'Meta', 'Shift'])).max(4).optional(),
      })
      .strict(),
    z
      .object({
        kind: z.literal('scroll'),
        x: z.number().finite(),
        y: z.number().finite(),
        deltaX: z.number().finite(),
        deltaY: z.number().finite(),
      })
      .strict(),
    z
      .object({
        kind: z.literal('hover'),
        x: z.number().finite(),
        y: z.number().finite(),
      })
      .strict(),
    z
      .object({
        kind: z.literal('drag'),
        fromX: z.number().finite(),
        fromY: z.number().finite(),
        toX: z.number().finite(),
        toY: z.number().finite(),
        steps: z.number().int().min(1).max(60).optional(),
      })
      .strict(),
    z
      .object({
        kind: z.literal('select_option'),
        selector: z.string().min(1).max(512).optional(),
        stableKey: z.string().min(1).max(1024).optional(),
        value: z.string().max(4096),
      })
      .strict(),
    z
      .object({
        kind: z.literal('history'),
        direction: z.enum(['back', 'forward', 'reload']),
      })
      .strict(),
    z
      .object({
        kind: z.literal('wait_for'),
        selector: z.string().min(1).max(512).optional(),
        text: z.string().min(1).max(1024).optional(),
        timeoutMs: z.number().int().min(50).max(30_000).optional(),
      })
      .strict(),
  ])
  .refine(
    (a) =>
      (a.kind !== 'fill_field' || Boolean(a.stableKey || a.selector)) &&
      (a.kind !== 'select_option' || Boolean(a.stableKey || a.selector)) &&
      (a.kind !== 'wait_for' || Boolean(a.selector || a.text)),
    { message: 'Action requires target selector/stableKey (or text for wait_for)' },
  );

const SeatOpenParamsSchema = z.object({
  url: HttpUrlSchema.optional(),
  title: z.string().max(120).optional(),
}); // strips unknown keys like policy_pack cleanly

const SeatCloseParamsSchema = z.object({ seatId: z.string().min(1).max(128) }).strict();

const ObserveParamsSchema = z
  .object({
    seatId: z.string().min(1).max(128),
    want: z
      .array(z.enum(['url', 'title', 'forms', 'ax', 'screenshot', 'interactive']))
      .max(6)
      .optional(),
  })
  .strict();

const ActParamsSchema = z
  .object({
    seatId: z.string().min(1).max(128),
    seatInstanceId: z.string().min(1).max(128).optional(),
    epoch: z.number().int().min(1),
    docGen: z.number().int().min(1).optional(),
    idempotencyKey: z.string().min(1).max(128),
    action: ActActionSchema,
  })
  .strict();

const FloorStatusParamsSchema = z.object({ seatId: z.string().min(1).max(128) }).strict();

const FloorWaitParamsSchema = z
  .object({
    seatId: z.string().min(1).max(128),
    afterEpoch: z.number().int().min(0).optional(),
    afterDeltaVersion: z.number().int().min(0).optional(),
    timeoutMs: z.number().int().min(10).max(60_000).optional(),
  })
  .strict();

const FloorAckDeltaParamsSchema = z
  .object({
    seatId: z.string().min(1).max(128),
    seatInstanceId: z.string().min(1).max(128).optional(),
    deltaVersion: z.number().int().min(1),
  })
  .strict();

const OutboxListParamsSchema = z
  .object({ seatId: z.string().min(1).max(128).optional() })
  .strict();

const OutboxGetParamsSchema = z.object({ txId: z.string().min(1).max(128) }).strict();

const NoNulString = (minLen: number, maxLen: number) =>
  z
    .string()
    .min(minLen)
    .max(maxLen)
    .refine((s) => !s.includes('\0'), { message: 'NUL byte is not allowed' });

const VmStatusParamsSchema = z.object({}).strict();

const VmObserveChannelSchema = z.enum(['screenshot', 'windows', 'ax', 'apps', 'focused']);

const VmAckIdsSchema = z.array(NoNulString(1, 80)).max(16);

const VmObserveParamsSchema = z
  .object({
    want: z.array(VmObserveChannelSchema).min(0).max(5).optional(),
    maxWidth: z.number().int().min(320).max(1920).optional(),
    ackDirectiveIds: VmAckIdsSchema.optional(),
    ackDropIds: VmAckIdsSchema.optional(),
    ackCoEditIds: VmAckIdsSchema.optional(),
    ackRewindId: NoNulString(1, 80).optional(),
  })
  .strict();

const VmKeyModifierSchema = z.enum(['command', 'control', 'option', 'shift']);

const VmActActionSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('click'),
      x: z.number().finite(),
      y: z.number().finite(),
      button: z.enum(['left', 'right', 'middle']).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('double_click'),
      x: z.number().finite(),
      y: z.number().finite(),
      button: z.enum(['left', 'right']).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('move'),
      x: z.number().finite(),
      y: z.number().finite(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('drag'),
      fromX: z.number().finite(),
      fromY: z.number().finite(),
      toX: z.number().finite(),
      toY: z.number().finite(),
      durationMs: z.number().int().min(10).max(5_000).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('scroll'),
      x: z.number().finite(),
      y: z.number().finite(),
      deltaX: z.number().finite(),
      deltaY: z.number().finite(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('type'),
      text: z.string().min(1).max(4096),
    })
    .strict(),
  z
    .object({
      kind: z.literal('hotkey'),
      key: NoNulString(1, 64),
      modifiers: z.array(VmKeyModifierSchema).max(4).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('open_app'),
      app: NoNulString(1, 256),
    })
    .strict(),
  z
    .object({
      kind: z.literal('wait'),
      ms: z.number().int().min(10).max(10_000),
    })
    .strict(),
]);

const VmActParamsSchema = z
  .object({
    seatInstanceId: z.string().min(1).max(128).optional(),
    epoch: z.number().int().min(1),
    workspaceRevision: z.number().int().min(0).optional(),
    idempotencyKey: z.string().min(1).max(128),
    action: VmActActionSchema,
    ackDirectiveIds: VmAckIdsSchema.optional(),
    ackRewindId: NoNulString(1, 80).optional(),
  })
  .strict();

const VmExecParamsSchema = z
  .object({
    seatInstanceId: z.string().min(1).max(128).optional(),
    epoch: z.number().int().min(1),
    workspaceRevision: z.number().int().min(0).optional(),
    idempotencyKey: z.string().min(1).max(128),
    command: NoNulString(1, 8192),
    cwd: NoNulString(1, 1024).optional(),
    timeoutMs: z.number().int().min(1000).max(60_000).optional(),
    ackRewindId: NoNulString(1, 80).optional(),
  })
  .strict();

const VmFloorAckDeltaParamsSchema = z
  .object({
    deltaVersion: z.number().int().min(1),
    seatInstanceId: z.string().min(1).max(128).optional(),
  })
  .strict();

function parseParamsOrThrow<T>(schema: z.ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new BatonPassIpcErrorResponse(
      `Invalid params: ${parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`,
      -32602,
      'INVALID_PARAMS',
    );
  }
  return parsed.data;
}

function timingSafeStrEq(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export class BatonPassIpcErrorResponse extends Error {
  readonly code: number;
  readonly errorCode?: string;
  readonly data?: Record<string, unknown>;

  constructor(
    message: string,
    code = -32000,
    errorCode?: string,
    data?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'BatonPassIpcErrorResponse';
    this.code = code;
    this.errorCode = errorCode;
    this.data = data;
  }
}

export interface BatonPassIpcServerOptions {
  socketPath: string;
  backend: BatonPassBackend;
}

/**
 * Authenticated local Unix Domain Socket JSON-RPC 2.0 server running inside the BatonPass host.
 * External MCP clients spawn `mcp-stdio-bridge`, which connects here using a bearer token
 * mapped to a specific `principalId`. Every call enforces principal authentication & method allowlist.
 */
export class BatonPassIpcServer {
  private readonly socketPath: string;
  private readonly backend: BatonPassBackend;
  private readonly tokens = new Map<string, string>(); // principalId -> token
  private server: net.Server | null = null;
  private readonly activeSockets = new Set<net.Socket>();

  constructor(opts: BatonPassIpcServerOptions) {
    this.socketPath = opts.socketPath;
    this.backend = opts.backend;
  }

  issuePrincipalToken(principalId: string, explicitToken?: string): string {
    const token = explicitToken ?? crypto.randomBytes(24).toString('hex');
    this.tokens.set(principalId, token);
    return token;
  }

  revokePrincipal(principalId: string): boolean {
    return this.tokens.delete(principalId);
  }

  private authenticate(token: unknown): string | null {
    if (typeof token !== 'string' || !token) return null;
    for (const [principalId, expected] of this.tokens.entries()) {
      if (timingSafeStrEq(token, expected)) {
        return principalId;
      }
    }
    return null;
  }

  async start(): Promise<string> {
    if (this.server) return this.socketPath;
    try {
      fs.unlinkSync(this.socketPath);
    } catch {
      // ignore if absent
    }

    const srv = net.createServer((sock) => {
      this.activeSockets.add(sock);
      sock.once('close', () => this.activeSockets.delete(sock));

      let buffer = '';
      sock.setEncoding('utf8');
      sock.on('data', (chunk: string) => {
        buffer += chunk;
        if (Buffer.byteLength(buffer, 'utf8') > MAX_IPC_LINE_BYTES) {
          this.send(sock, {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: 'IPC frame exceeds maximum size' },
          });
          sock.destroy();
          return;
        }
        let nlIdx = buffer.indexOf('\n');
        while (nlIdx !== -1) {
          const line = buffer.slice(0, nlIdx).trim();
          buffer = buffer.slice(nlIdx + 1);
          if (line.length > 0) {
            void this.handleLine(sock, line);
          }
          nlIdx = buffer.indexOf('\n');
        }
      });
      sock.on('error', () => {
        sock.destroy();
      });
    });

    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(this.socketPath, () => {
        srv.off('error', reject);
        try {
          fs.chmodSync(this.socketPath, 0o600);
        } catch {
          // ignore on non-POSIX
        }
        resolve();
      });
    });

    this.server = srv;
    return this.socketPath;
  }

  async stop(): Promise<void> {
    for (const sock of [...this.activeSockets]) {
      try {
        sock.destroy();
      } catch {
        // ignore
      }
    }
    this.activeSockets.clear();
    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    try {
      fs.unlinkSync(this.socketPath);
    } catch {
      // ignore
    }
  }

  private send(sock: net.Socket, resp: BatonPassIpcResponse): void {
    if (sock.destroyed || !sock.writable) return;
    sock.write(JSON.stringify(resp) + '\n');
  }

  /**
   * Pure JSON-RPC request evaluator (auth + allowlist + dispatch) usable both by UDS sockets
   * and deterministic in-process unit tests.
   */
  async processRequest(req: BatonPassIpcRequest): Promise<BatonPassIpcResponse> {
    const id = req.id ?? null;
    if (req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32600, message: 'Invalid JSON-RPC request' },
      };
    }

    const principalId = this.authenticate(req.token);
    if (!principalId) {
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32001,
          message: 'Unauthorized IPC token',
          data: { errorCode: 'UNAUTHORIZED' },
        },
      };
    }

    if (!M1_TOOL_SET.has(req.method)) {
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32601,
          message: `Method "${req.method}" is not exposed in BatonPass M1`,
          data: { errorCode: 'METHOD_NOT_ALLOWED' },
        },
      };
    }

    try {
      const result = await this.dispatch(
        principalId,
        req.method as M1McpToolName,
        req.params ?? {},
      );
      return { jsonrpc: '2.0', id, result };
    } catch (err) {
      if (err instanceof BatonPassIpcErrorResponse) {
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: err.code,
            message: err.message,
            data: { errorCode: err.errorCode, ...(err.data ?? {}) },
          },
        };
      }
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32000,
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }
  }

  private async handleLine(sock: net.Socket, line: string): Promise<void> {
    let req: BatonPassIpcRequest;
    try {
      req = JSON.parse(line) as BatonPassIpcRequest;
    } catch {
      this.send(sock, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
      return;
    }
    const resp = await this.processRequest(req);
    this.send(sock, resp);
  }

  private async dispatch(
    principalId: string,
    method: M1McpToolName,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    switch (method) {
      case 'seat.list':
        return this.backend.seatList(principalId);
      case 'seat.open': {
        const clean: SeatOpenParams = parseParamsOrThrow(SeatOpenParamsSchema, params);
        return this.backend.seatOpen(principalId, clean);
      }
      case 'seat.close':
        return this.backend.seatClose(
          principalId,
          parseParamsOrThrow(SeatCloseParamsSchema, params) as SeatCloseParams,
        );
      case 'observe':
        return this.backend.observe(
          principalId,
          parseParamsOrThrow(ObserveParamsSchema, params) as ObserveParams,
        );
      case 'act':
        return this.backend.act(
          principalId,
          parseParamsOrThrow(ActParamsSchema, params) as ActParams,
        );
      case 'floor.status':
        return this.backend.floorStatus(
          principalId,
          parseParamsOrThrow(FloorStatusParamsSchema, params) as FloorStatusParams,
        );
      case 'floor.wait':
        return this.backend.floorWait(
          principalId,
          parseParamsOrThrow(FloorWaitParamsSchema, params) as FloorWaitParams,
        );
      case 'floor.ack_delta':
        return this.backend.floorAckDelta(
          principalId,
          parseParamsOrThrow(FloorAckDeltaParamsSchema, params) as FloorAckDeltaParams,
        );
      case 'outbox.list':
        return this.backend.outboxList(
          principalId,
          parseParamsOrThrow(OutboxListParamsSchema, params) as OutboxListParams,
        );
      case 'outbox.get':
        return this.backend.outboxGet(
          principalId,
          parseParamsOrThrow(OutboxGetParamsSchema, params) as OutboxGetParams,
        );
      case 'vm.status': {
        parseParamsOrThrow(VmStatusParamsSchema, params);
        if (!this.backend.vmStatus) {
          throw new BatonPassIpcErrorResponse(
            'Isolated macOS VM agent backend is not enabled on this host',
            -32004,
            'VM_UNAVAILABLE',
          );
        }
        return this.backend.vmStatus(principalId);
      }
      case 'vm.observe': {
        const clean = parseParamsOrThrow(VmObserveParamsSchema, params) as VmObserveParams;
        if (!this.backend.vmObserve) {
          throw new BatonPassIpcErrorResponse(
            'Isolated macOS VM agent backend is not enabled on this host',
            -32004,
            'VM_UNAVAILABLE',
          );
        }
        return this.backend.vmObserve(principalId, clean);
      }
      case 'vm.act': {
        const clean = parseParamsOrThrow(VmActParamsSchema, params) as VmActParams;
        if (!this.backend.vmAct) {
          throw new BatonPassIpcErrorResponse(
            'Isolated macOS VM agent backend is not enabled on this host',
            -32004,
            'VM_UNAVAILABLE',
          );
        }
        return this.backend.vmAct(principalId, clean);
      }
      case 'vm.exec': {
        const clean = parseParamsOrThrow(VmExecParamsSchema, params) as VmExecParams;
        if (!this.backend.vmExec) {
          throw new BatonPassIpcErrorResponse(
            'Isolated macOS VM agent backend is not enabled on this host',
            -32004,
            'VM_UNAVAILABLE',
          );
        }
        return this.backend.vmExec(principalId, clean);
      }
      case 'vm.floor.ack_delta': {
        const clean = parseParamsOrThrow(
          VmFloorAckDeltaParamsSchema,
          params,
        ) as VmFloorAckDeltaParams;
        if (!this.backend.vmFloorAckDelta) {
          throw new BatonPassIpcErrorResponse(
            'Isolated macOS VM agent backend is not enabled on this host',
            -32004,
            'VM_UNAVAILABLE',
          );
        }
        return this.backend.vmFloorAckDelta(principalId, clean);
      }
    }
  }
}

export interface BatonPassIpcEndpoint {
  socketPath: string;
  token: string;
}

export type BatonPassIpcClientOptions =
  | {
      socketPath: string;
      token: string;
      resolveEndpoint?: never;
      requestTimeoutMs?: number;
      /** Internal/test seam for injecting an in-memory Duplex stream instead of OS UDS `net.createConnection`. */
      createConnection?: (socketPath: string) => Duplex;
    }
  | {
      resolveEndpoint: () => BatonPassIpcEndpoint;
      socketPath?: never;
      token?: never;
      requestTimeoutMs?: number;
      /** Internal/test seam for injecting an in-memory Duplex stream instead of OS UDS `net.createConnection`. */
      createConnection?: (socketPath: string) => Duplex;
    };

/**
 * Authenticated local UDS client used by `mcp-stdio-bridge` and integration harnesses.
 * Supports either static `{ socketPath, token }` or dynamic `{ resolveEndpoint }` so
 * connected MCP clients automatically reconnect across BatonPass.app restarts.
 */
export class BatonPassIpcClient {
  private readonly resolveEndpointFn: () => BatonPassIpcEndpoint;
  private readonly requestTimeoutMs: number;
  private readonly createConnectionFn: (socketPath: string) => Duplex;
  private nextId = 1;

  constructor(opts: BatonPassIpcClientOptions) {
    if ('resolveEndpoint' in opts && typeof opts.resolveEndpoint === 'function') {
      this.resolveEndpointFn = opts.resolveEndpoint;
    } else if ('socketPath' in opts && typeof opts.socketPath === 'string' && typeof opts.token === 'string') {
      const staticEndpoint: BatonPassIpcEndpoint = {
        socketPath: opts.socketPath,
        token: opts.token,
      };
      this.resolveEndpointFn = () => staticEndpoint;
    } else {
      throw new Error('BatonPassIpcClient requires either { socketPath, token } or { resolveEndpoint }');
    }
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 30_000;
    this.createConnectionFn = opts.createConnection ?? ((p) => net.createConnection(p));
  }

  private sanitizeErrorMessage(msg: string, token?: string): string {
    if (!token) return msg;
    return msg.split(token).join('[REDACTED]');
  }

  call<T = unknown>(
    method: M1McpToolName | string,
    params?: Record<string, unknown>,
    opts?: { timeoutMs?: number },
  ): Promise<T> {
    let endpoint: BatonPassIpcEndpoint;
    try {
      endpoint = this.resolveEndpointFn();
      if (!endpoint || !endpoint.socketPath || !endpoint.token) {
        throw new Error(
          'BatonPass host endpoint is unavailable. Launch /Applications/BatonPass.app (or run "open -a BatonPass") and retry.',
        );
      }
    } catch (err) {
      if (err instanceof BatonPassIpcErrorResponse) {
        return Promise.reject(err);
      }
      const msg = err instanceof Error ? err.message : String(err);
      return Promise.reject(
        new BatonPassIpcErrorResponse(msg, -32000, 'HOST_UNAVAILABLE'),
      );
    }

    const id = this.nextId++;
    const payload: BatonPassIpcRequest = {
      jsonrpc: '2.0',
      id,
      token: endpoint.token,
      method: method as M1McpToolName,
      ...(params ? { params } : {}),
    };

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let sock: Duplex;
      try {
        sock = this.createConnectionFn(endpoint.socketPath);
      } catch (err) {
        const msg = this.sanitizeErrorMessage(
          err instanceof Error ? err.message : String(err),
          endpoint.token,
        );
        reject(new BatonPassIpcErrorResponse(msg, -32000, 'HOST_UNAVAILABLE'));
        return;
      }
      sock.setEncoding('utf8');

      const finish = (err: Error | null, val?: T) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        sock.destroy();
        if (err) reject(err);
        else resolve(val as T);
      };

      const effectiveTimeoutMs =
        typeof opts?.timeoutMs === 'number' && opts.timeoutMs > 0
          ? opts.timeoutMs
          : this.requestTimeoutMs;
      const timer = setTimeout(() => {
        finish(
          new BatonPassIpcErrorResponse(
            `BatonPass IPC request "${method}" timed out after ${effectiveTimeoutMs}ms`,
            -32000,
            'IPC_TIMEOUT',
          ),
        );
      }, effectiveTimeoutMs);
      timer.unref?.();

      let buf = '';
      let sent = false;
      const sendRequest = () => {
        if (sent || settled) return;
        sent = true;
        sock.write(JSON.stringify(payload) + '\n');
      };

      // Real net.Socket emits 'connect'; in-memory Duplex streams in unit tests are already writable
      if (sock instanceof net.Socket) {
        sock.on('connect', sendRequest);
      } else {
        queueMicrotask(sendRequest);
      }

      sock.on('data', (chunk: string | Buffer) => {
        buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        const nl = buf.indexOf('\n');
        if (nl === -1) return;
        const line = buf.slice(0, nl).trim();
        try {
          const resp = JSON.parse(line) as BatonPassIpcResponse;
          if (resp.error) {
            finish(
              new BatonPassIpcErrorResponse(
                this.sanitizeErrorMessage(resp.error.message, endpoint.token),
                resp.error.code,
                resp.error.data?.errorCode,
                resp.error.data as Record<string, unknown> | undefined,
              ),
            );
          } else {
            finish(null, resp.result as T);
          }
        } catch (err) {
          finish(err instanceof Error ? err : new Error(String(err)));
        }
      });
      sock.on('error', (err) => {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'ECONNREFUSED' || code === 'ENOENT') {
          finish(
            new BatonPassIpcErrorResponse(
              `BatonPass host is not reachable at ${endpoint.socketPath} (${code}). Launch /Applications/BatonPass.app (or run "open -a BatonPass") and retry.`,
              -32000,
              'HOST_UNAVAILABLE',
            ),
          );
          return;
        }
        const safeMsg = this.sanitizeErrorMessage(
          err instanceof Error ? err.message : String(err),
          endpoint.token,
        );
        finish(new BatonPassIpcErrorResponse(safeMsg, -32000, 'IPC_ERROR'));
      });
      sock.on('close', () => {
        if (!settled) {
          finish(
            new BatonPassIpcErrorResponse(
              'BatonPass IPC connection closed before response',
              -32000,
              'IPC_CLOSED',
            ),
          );
        }
      });
    });
  }
}

function asToolText(data: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data) }],
  };
}

/**
 * Creates an official MCP Server exposing ONLY the 15 BatonPass tools (10 Web-seat + 5 isolated macOS VM tools).
 * Backed by an authenticated `BatonPassIpcClient` talking to the running BatonPass app.
 * Strictly NEVER exposes `approve`, host clipboard, hostPath, folder grants, or VM install/expand/snapshot/delete.
 */
export function createBatonPassMcpServer(client: BatonPassIpcClient): McpServer {
  const server = new McpServer({
    name: 'batonpass',
    version: '0.1.0-alpha.0',
  });

  server.tool('seat.list', 'List BatonPass Web seats owned by this principal.', async () => {
    const res = await client.call('seat.list');
    return asToolText(res);
  });

  server.tool(
    'seat.open',
    'Open a new isolated memory-partition Web seat (host policy enforced; cannot relax policy).',
    {
      url: HttpUrlSchema.optional(),
      title: z.string().max(120).optional(),
    },
    async (args) => {
      const res = await client.call('seat.open', args);
      return asToolText(res);
    },
  );

  server.tool(
    'seat.close',
    'Close a Web seat and revoke its local partition storage, proxy grant, and holds.',
    { seatId: z.string().min(1) },
    async (args) => {
      const res = await client.call('seat.close', args);
      return asToolText(res);
    },
  );

  server.tool(
    'observe',
    'Observe a Web seat (blocked while human holds control or seat is paused).',
    {
      seatId: z.string().min(1),
      want: z
        .array(z.enum(['url', 'title', 'forms', 'ax', 'screenshot', 'interactive']))
        .optional(),
    },
    async (args) => {
      const res = await client.call('observe', args);
      return asToolText(res);
    },
  );

  server.tool(
    'act',
    'Perform an idempotent action on a Web seat (requires current epoch and acked human delta).',
    {
      seatId: z.string().min(1),
      seatInstanceId: z.string().min(1).optional(),
      epoch: z.number().int().min(1),
      docGen: z.number().int().min(1).optional(),
      idempotencyKey: z.string().min(1).max(128),
      action: ActActionSchema,
    },
    async (args) => {
      const res = await client.call('act', args);
      return asToolText(res);
    },
  );

  server.tool(
    'floor.status',
    'Get authoritative floor state, epoch, and any pending HumanDelta for a seat.',
    { seatId: z.string().min(1) },
    async (args) => {
      const res = await client.call('floor.status', args);
      return asToolText(res);
    },
  );

  server.tool(
    'floor.wait',
    'Wait for floor state, epoch, or human delta updates on a seat.',
    {
      seatId: z.string().min(1),
      afterEpoch: z.number().int().min(0).optional(),
      afterDeltaVersion: z.number().int().min(0).optional(),
      timeoutMs: z.number().int().min(10).max(60_000).optional(),
    },
    async (args) => {
      const res = await client.call('floor.wait', args);
      return asToolText(res);
    },
  );

  server.tool(
    'floor.ack_delta',
    'Explicitly acknowledge HumanDelta deltaVersion to transition Reconciling -> Agent.',
    {
      seatId: z.string().min(1),
      seatInstanceId: z.string().min(1).optional(),
      deltaVersion: z.number().int().min(1),
    },
    async (args) => {
      const res = await client.call('floor.ack_delta', args);
      return asToolText(res);
    },
  );

  server.tool(
    'outbox.list',
    'List held or resolved outbound approval transactions for owned seats (read-only; cannot approve).',
    { seatId: z.string().min(1).optional() },
    async (args) => {
      const res = await client.call('outbox.list', args);
      return asToolText(res);
    },
  );

  server.tool(
    'outbox.get',
    'Get details of a single outbound approval transaction (read-only; cannot approve).',
    { txId: z.string().min(1) },
    async (args) => {
      const res = await client.call('outbox.get', args);
      return asToolText(res);
    },
  );

  server.tool(
    'vm.status',
    'Get isolated macOS VM lifecycle state, guest agent connectivity, permissions, sanitized shared folder mounts (guestPath only), floor state, any pending VmHumanDelta (with 1-shot human demonstration), and read-only timeline summary (omitted while human holds control).',
    async () => {
      const res = await client.call('vm.status');
      return asToolText(res);
    },
  );

  server.tool(
    'vm.observe',
    'Observe the isolated macOS VM (screenshot, windows, apps, Accessibility tree, focused semantic text snapshot, read-only human spatial fences/directives, Permeable File Membrane state, and read-only timeline summary; privacy-blinded while human holds control; password fields redacted; supports ackRewindId to acknowledge a human timeline rewind).',
    {
      want: z.array(VmObserveChannelSchema).min(0).max(5).optional(),
      maxWidth: z.number().int().min(320).max(1920).optional(),
      ackDirectiveIds: VmAckIdsSchema.optional(),
      ackDropIds: VmAckIdsSchema.optional(),
      ackCoEditIds: VmAckIdsSchema.optional(),
      ackRewindId: NoNulString(1, 80).optional(),
    },
    async (args) => {
      const res = await client.call('vm.observe', args, { timeoutMs: 45_000 });
      return asToolText(res);
    },
  );

  server.tool(
    'vm.act',
    'Perform an idempotent GUI action inside the isolated macOS VM (requires active Agent lease, current epoch, acknowledged VmHumanDelta, and ackRewindId when a human timeline rewind is pending; enforces human-drawn visual geofences and pending spatial directives; high-risk clicks pause for Spotlight Commit Card approval).',
    {
      seatInstanceId: z.string().min(1).max(128).optional(),
      epoch: z.number().int().min(1),
      workspaceRevision: z.number().int().min(0).optional(),
      idempotencyKey: z.string().min(1).max(128),
      action: VmActActionSchema,
      ackDirectiveIds: VmAckIdsSchema.optional(),
      ackRewindId: NoNulString(1, 80).optional(),
    },
    async (args) => {
      const res = await client.call('vm.act', args, { timeoutMs: 180_000 });
      return asToolText(res);
    },
  );

  server.tool(
    'vm.exec',
    'Execute a shell command inside the isolated macOS VM (risk-classified as ALLOW/HOLD/DENY; requires ackRewindId when a human timeline rewind is pending; high-risk commands pause for human Commit Card approval; catastrophic commands are denied).',
    {
      seatInstanceId: z.string().min(1).max(128).optional(),
      epoch: z.number().int().min(1),
      workspaceRevision: z.number().int().min(0).optional(),
      idempotencyKey: z.string().min(1).max(128),
      command: NoNulString(1, 8192),
      cwd: NoNulString(1, 1024).optional(),
      timeoutMs: z.number().int().min(1000).max(60_000).optional(),
      ackRewindId: NoNulString(1, 80).optional(),
    },
    async (args) => {
      const ipcTimeoutMs = Math.max(300_000, (args.timeoutMs ?? 30_000) + 240_000);
      const res = await client.call('vm.exec', args, { timeoutMs: ipcTimeoutMs });
      return asToolText(res);
    },
  );

  server.tool(
    'vm.floor.ack_delta',
    'Explicitly acknowledge VmHumanDelta deltaVersion after human handback to transition the isolated macOS VM seat from Reconciling to Agent.',
    {
      deltaVersion: z.number().int().min(1),
      seatInstanceId: z.string().min(1).max(128).optional(),
    },
    async (args) => {
      const res = await client.call('vm.floor.ack_delta', args);
      return asToolText(res);
    },
  );

  return server;
}
