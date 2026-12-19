import { createRequire } from 'node:module';
import { utilityProcess, type UtilityProcess } from 'electron';
import type {
  L4SeatGrant,
  L4UpstreamProxyConfig,
  L4WorkerControlMessage,
  L4WorkerEventMessage,
} from '@batonpass/protocol';

const require = createRequire(import.meta.url);

export interface L4AuditEntry {
  ts: number;
  seatId: string | null;
  protocol: 'http' | 'connect';
  targetHost: string;
  targetPort: number;
  decision: 'ALLOW' | 'DENY';
  reason: string;
}

export interface L4GateHostOptions {
  /** Invoked if the L4 utilityProcess dies unexpectedly; host MUST fail-closed (never fall back to direct). */
  onUnexpectedExit?: (code: number | null) => void;
}

/**
 * Supervises `@batonpass/core/l4-gate-worker` inside an isolated Electron `utilityProcess`.
 * - Waits for `ready` before seats can attach.
 * - Waits for `grant_acked` before creating any seat WebContentsView.
 * - Fail-closed: if the worker exits unexpectedly, marks itself unhealthy and notifies host to pause all seats.
 */
export class L4GateHost {
  private child: UtilityProcess | null = null;
  private listenHost = '127.0.0.1';
  private listenPort = 0;
  private upstreamProxy: L4UpstreamProxyConfig | undefined = undefined;
  private alive = false;
  private shuttingDown = false;
  private readonly audits: L4AuditEntry[] = [];
  private readonly onUnexpectedExit?: (code: number | null) => void;
  private readonly pendingGrantAcks = new Map<string, { resolve: () => void; reject: (e: Error) => void }>();
  private readonly pendingRevokeAcks = new Map<string, { resolve: (n: number) => void; reject: (e: Error) => void }>();

  constructor(opts: L4GateHostOptions = {}) {
    this.onUnexpectedExit = opts.onUnexpectedExit;
  }

  isHealthy(): boolean {
    return this.alive && this.listenPort > 0 && !this.shuttingDown;
  }

  getAddress(): { host: string; port: number } {
    if (!this.isHealthy()) {
      throw new Error('L4 gate worker is not running');
    }
    return { host: this.listenHost, port: this.listenPort };
  }

  getAuditLog(): L4AuditEntry[] {
    return this.audits.slice();
  }

  getUpstreamProxy(): L4UpstreamProxyConfig | undefined {
    return this.upstreamProxy ? { ...this.upstreamProxy } : undefined;
  }

  setUpstreamProxy(upstreamProxy: L4UpstreamProxyConfig): void {
    this.upstreamProxy = { ...upstreamProxy };
    if (this.child && this.alive) {
      const msg: L4WorkerControlMessage = {
        type: 'set_upstream_proxy',
        upstreamProxy: this.upstreamProxy,
      };
      this.child.postMessage(msg);
    }
  }

  async start(
    listenHost = '127.0.0.1',
    listenPort = 0,
    upstreamProxy?: L4UpstreamProxyConfig,
  ): Promise<{ host: string; port: number; pid: number }> {
    if (this.child) {
      throw new Error('L4GateHost already started');
    }
    this.upstreamProxy = upstreamProxy ? { ...upstreamProxy } : undefined;

    const workerEntry = require.resolve('@batonpass/core/l4-gate-worker');
    this.shuttingDown = false;

    const child = utilityProcess.fork(workerEntry, [], {
      serviceName: 'batonpass-l4-gate',
      stdio: 'pipe',
    });
    this.child = child;
    child.stderr?.on('data', (chunk: Buffer) => {
      process.stderr.write(`[batonpass:l4-worker] ${chunk.toString('utf8')}`);
    });

    const readyPromise = new Promise<{ host: string; port: number; pid: number }>((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error('Timed out waiting for L4 gate worker ready event'));
      }, 10_000);
      timeout.unref?.();

      const handleMsg = (msg: L4WorkerEventMessage) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'ready') {
          clearTimeout(timeout);
          this.listenHost = msg.host;
          this.listenPort = msg.port;
          this.alive = true;
          resolve({ host: msg.host, port: msg.port, pid: msg.pid });
          return;
        }
        if (msg.type === 'grant_acked') {
          const p = this.pendingGrantAcks.get(msg.seatId);
          if (p) {
            this.pendingGrantAcks.delete(msg.seatId);
            p.resolve();
          }
          return;
        }
        if (msg.type === 'revoke_acked') {
          const p = this.pendingRevokeAcks.get(msg.seatId);
          if (p) {
            this.pendingRevokeAcks.delete(msg.seatId);
            p.resolve(msg.destroyedSockets);
          }
          return;
        }
        if (msg.type === 'audit') {
          this.audits.push({
            ts: msg.ts,
            seatId: msg.seatId,
            protocol: msg.protocol,
            targetHost: msg.targetHost,
            targetPort: msg.targetPort,
            decision: msg.decision,
            reason: msg.reason,
          });
          if (this.audits.length > 500) this.audits.shift();
          return;
        }
        if (msg.type === 'error') {
          if (!this.alive) {
            clearTimeout(timeout);
            reject(new Error(`L4 worker error: ${msg.message}`));
          }
        }
      };

      child.on('message', handleMsg);
      child.once('exit', (code) => {
        clearTimeout(timeout);
        const wasAlive = this.alive;
        this.alive = false;
        this.listenPort = 0;
        this.child = null;

        const err = new Error(`L4 gate worker exited (code=${code})`);
        for (const p of this.pendingGrantAcks.values()) p.reject(err);
        this.pendingGrantAcks.clear();
        for (const p of this.pendingRevokeAcks.values()) p.reject(err);
        this.pendingRevokeAcks.clear();

        if (!wasAlive && !this.shuttingDown) {
          reject(err);
        } else if (!this.shuttingDown) {
          this.onUnexpectedExit?.(code);
        }
      });
    });

    const startMsg: L4WorkerControlMessage = {
      type: 'start',
      listenHost,
      listenPort,
      ...(this.upstreamProxy ? { upstreamProxy: this.upstreamProxy } : {}),
    };
    child.postMessage(startMsg);
    return readyPromise;
  }

  async grantSeat(grant: L4SeatGrant): Promise<void> {
    if (!this.child || !this.isHealthy()) {
      throw new Error('Cannot grant seat: L4 gate worker is unavailable (fail-closed)');
    }
    const ack = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingGrantAcks.delete(grant.seatId);
        reject(new Error(`Timed out waiting for L4 grant_acked for seat "${grant.seatId}"`));
      }, 5000);
      timer.unref?.();
      this.pendingGrantAcks.set(grant.seatId, {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
    });
    const msg: L4WorkerControlMessage = { type: 'grant_seat', grant };
    this.child.postMessage(msg);
    await ack;
  }

  async revokeSeat(seatId: string, seatInstanceId?: string): Promise<number> {
    if (!this.child || !this.alive) return 0;
    const ack = new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRevokeAcks.delete(seatId);
        resolve(0);
      }, 3000);
      timer.unref?.();
      this.pendingRevokeAcks.set(seatId, {
        resolve: (n) => {
          clearTimeout(timer);
          resolve(n);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
    });
    const msg: L4WorkerControlMessage = { type: 'revoke_seat', seatId, seatInstanceId };
    this.child.postMessage(msg);
    return ack;
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    const child = this.child;
    if (!child) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        resolve();
      }, 3000);
      timer.unref?.();
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        const msg: L4WorkerControlMessage = { type: 'shutdown' };
        child.postMessage(msg);
      } catch {
        clearTimeout(timer);
        try { child.kill(); } catch {}
        resolve();
      }
    });
    this.alive = false;
    this.listenPort = 0;
    this.child = null;
  }
}
