import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { BatonPassBackend } from '@batonpass/protocol';
import { L4GateServer } from '../src/l4-gate-worker.js';
import {
  BatonPassIpcClient,
  BatonPassIpcErrorResponse,
  BatonPassIpcServer,
  M1_MCP_TOOLS,
  createBatonPassMcpServer,
} from '../src/mcp-server.js';
import {
  ensurePrivateUserDir,
  readVerifiedLiveState,
  removeVerifiedLiveState,
  writeVerifiedLiveState,
} from '../src/live-state.js';

function httpViaProxy(
  proxyPort: number,
  targetUrl: string,
  authHeader?: string,
  overrideHostHeader?: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      // RFC 9110 §7.2: HTTP proxy request Host header MUST match the target origin authority
      Host: overrideHostHeader ?? new URL(targetUrl).host,
    };
    if (authHeader) headers['Proxy-Authorization'] = authHeader;
    const req = http.request(
      {
        host: '127.0.0.1',
        port: proxyPort,
        method: 'GET',
        path: targetUrl,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function connectViaProxy(
  proxyPort: number,
  authority: string,
  authHeader?: string,
): Promise<{ statusLine: string; socket: net.Socket }> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(proxyPort, '127.0.0.1', () => {
      const authLine = authHeader ? `Proxy-Authorization: ${authHeader}\r\n` : '';
      sock.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${authLine}\r\n`);
    });
    let buf = '';
    sock.setEncoding('utf8');
    const onData = (chunk: string) => {
      buf += chunk;
      if (buf.includes('\r\n\r\n')) {
        sock.off('data', onData);
        const statusLine = buf.split('\r\n', 1)[0] ?? '';
        resolve({ statusLine, socket: sock });
      }
    };
    sock.on('data', onData);
    sock.on('error', reject);
  });
}

describe('L4GateServer (per-seat token, default-deny, bypass blocking, socket revocation)', () => {
  const cleanups: Array<() => Promise<void>> = [];
  after(async () => {
    for (const fn of cleanups.reverse()) await fn();
  });

  it('enforces Proxy-Authorization, allowlist, self-loop / Clash 198.18 / private denial, and active socket kill', async () => {
    let quoteHits = 0;
    let mock7890Hits = 0;

    const quoteSrv = http.createServer((_req, res) => {
      quoteHits += 1;
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('QUOTE_OK');
    });
    await new Promise<void>((r) => quoteSrv.listen(0, '127.0.0.1', () => r()));
    const quotePort = (quoteSrv.address() as net.AddressInfo).port;
    cleanups.push(() => new Promise((r) => quoteSrv.close(() => r())));

    const mock7890Srv = http.createServer((_req, res) => {
      mock7890Hits += 1;
      res.writeHead(200);
      res.end('MOCK_7890_DIRECT');
    });
    await new Promise<void>((r) => mock7890Srv.listen(0, '127.0.0.1', () => r()));
    const mock7890Port = (mock7890Srv.address() as net.AddressInfo).port;
    cleanups.push(() => new Promise((r) => mock7890Srv.close(() => r())));

    // Simple TCP echo server for testing CONNECT tunnel revocation
    const tcpEcho = net.createServer((s) => s.pipe(s));
    await new Promise<void>((r) => tcpEcho.listen(0, '127.0.0.1', () => r()));
    const tcpPort = (tcpEcho.address() as net.AddressInfo).port;
    cleanups.push(() => new Promise((r) => tcpEcho.close(() => r())));

    const gate = new L4GateServer();
    const { port: gatePort } = await gate.start();
    cleanups.push(() => gate.stop());

    const token = 'seat1-secret-token';
    const basicAuth = 'Basic ' + Buffer.from(`seat-1:${token}`).toString('base64');
    const badAuth = 'Basic ' + Buffer.from('seat-1:wrong-token').toString('base64');

    gate.grantSeat({
      seatId: 'seat-1',
      seatInstanceId: 'inst-1',
      proxyToken: token,
      policyVersion: 'quote-demo-v1',
      allowedTargets: [
        { host: '127.0.0.1', port: quotePort, protocols: ['http'] },
        { host: '127.0.0.1', port: tcpPort, protocols: ['connect'] },
      ],
    });

    // 1. Missing or invalid auth => 407
    assert.equal((await httpViaProxy(gatePort, `http://127.0.0.1:${quotePort}/quote`)).status, 407);
    assert.equal((await httpViaProxy(gatePort, `http://127.0.0.1:${quotePort}/quote`, badAuth)).status, 407);

    // 2. Allowlisted controlled quote origin => 200
    const okRes = await httpViaProxy(gatePort, `http://127.0.0.1:${quotePort}/quote`, basicAuth);
    assert.equal(okRes.status, 200);
    assert.equal(okRes.body, 'QUOTE_OK');
    assert.equal(quoteHits, 1);

    // 2b. Mismatched Host header (RFC 9110 Host smuggling / proxy-host mismatch) => 400
    const badHostRes = await httpViaProxy(
      gatePort,
      `http://127.0.0.1:${quotePort}/quote`,
      basicAuth,
      `127.0.0.1:${gatePort}`,
    );
    assert.equal(badHostRes.status, 400);
    assert.equal(quoteHits, 1);

    // 3. Unlisted loopback / Clash 7890 / self-loop / Clash 198.18 / external host => 403
    for (const badUrl of [
      `http://127.0.0.1:${mock7890Port}/secret`,
      'http://127.0.0.1:7890/api',
      `http://127.0.0.1:${gatePort}/self-loop`,
      'http://198.18.0.2/clash-fake-ip',
      'http://198.19.1.5/clash-fake-ip',
      'http://example.com/exfil',
      'http://10.0.0.1/lan',
    ]) {
      const r = await httpViaProxy(gatePort, badUrl, basicAuth);
      assert.equal(r.status, 403, `Expected 403 for ${badUrl}, got ${r.status}`);
    }
    assert.equal(mock7890Hits, 0);

    // 4. CONNECT to unlisted [::1] => 403
    const cBad = await connectViaProxy(gatePort, `[::1]:${mock7890Port}`, basicAuth);
    assert.match(cBad.statusLine, /403/);
    cBad.socket.destroy();

    // 5. CONNECT to allowlisted tcpPort opens, then revokeSeat destroys active tunnel socket
    const cOk = await connectViaProxy(gatePort, `127.0.0.1:${tcpPort}`, basicAuth);
    assert.match(cOk.statusLine, /200/);
    const closedPromise = new Promise<boolean>((resolve) => {
      cOk.socket.once('close', () => resolve(true));
    });
    const destroyed = gate.revokeSeat('seat-1');
    assert.ok(destroyed >= 1, `Expected active sockets destroyed, got ${destroyed}`);
    assert.equal(await closedPromise, true);

    // 6. After revocation, previously valid token returns 407
    assert.equal((await httpViaProxy(gatePort, `http://127.0.0.1:${quotePort}/quote`, basicAuth)).status, 407);
  });
});

describe('BatonPassIpcServer & createBatonPassMcpServer (authenticated UDS + M1 tool surface)', () => {
  it('enforces bearer auth, strips unauthorized args, blocks approve, and exposes only M1 tools', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-ipc-test-'));
    const sockPath = path.join(tmpDir, 'batonpass.sock');
    const openCalls: Array<{ principalId: string; params: unknown }> = [];

    const mockBackend: BatonPassBackend = {
      async seatList(principalId) {
        return { seats: [], principalId } as unknown as { seats: [] };
      },
      async seatOpen(principalId, params) {
        openCalls.push({ principalId, params });
        return {
          seat: {
            seatId: 'seat-1',
            seatInstanceId: 'inst-1',
            principalId,
            title: params.title ?? 'Quote',
            url: params.url ?? 'about:blank',
            policyVersion: 'quote-demo-v1',
            floor: {
              seatId: 'seat-1',
              seatInstanceId: 'inst-1',
              epoch: 1,
              globalFocusSeq: 0,
              docGen: 1,
              owner: 'AGENT',
              state: 'Agent',
              pendingDeltaVersion: null,
              ackedDeltaVersion: 0,
              canAgentObserve: true,
              canAgentAct: true,
              updatedAt: Date.now(),
            },
          },
        };
      },
      async seatClose(_p, params) {
        return {
          closed: true,
          seatId: params.seatId,
          cleanup: {
            storageCleared: true,
            cacheCleared: true,
            authCacheCleared: true,
            proxyRevoked: true,
            holdsCancelled: 0,
          },
        };
      },
      async observe() {
        throw new Error('not used');
      },
      async act() {
        throw new Error('not used');
      },
      async floorStatus() {
        throw new Error('not used');
      },
      async floorWait() {
        throw new Error('not used');
      },
      async floorAckDelta() {
        throw new Error('not used');
      },
      async outboxList() {
        return { transactions: [] };
      },
      async outboxGet() {
        return { transaction: null };
      },
    };

    const server = new BatonPassIpcServer({ socketPath: sockPath, backend: mockBackend });
    const token = server.issuePrincipalToken('agent-alpha');
    await server.start();

    try {
      // Unauthorized token rejected
      const badClient = new BatonPassIpcClient({ socketPath: sockPath, token: 'wrong-token' });
      await assert.rejects(
        () => badClient.call('seat.list'),
        (err: unknown) => err instanceof BatonPassIpcErrorResponse && err.errorCode === 'UNAUTHORIZED',
      );

      // Disallowed `approve` method rejected even with valid token
      const okClient = new BatonPassIpcClient({ socketPath: sockPath, token });
      await assert.rejects(
        () => okClient.call('approve', { txId: 'tx_1' }),
        (err: unknown) => err instanceof BatonPassIpcErrorResponse && err.errorCode === 'METHOD_NOT_ALLOWED',
      );

      // Valid `seat.open` strips any attempted policy_pack parameter
      const opened = await okClient.call<{ seat: { seatId: string } }>('seat.open', {
        url: 'http://127.0.0.1:4100/quote',
        policy_pack: 'allow-all-evil',
      });
      assert.equal(opened.seat.seatId, 'seat-1');
      assert.equal(openCalls.length, 1);
      assert.equal(openCalls[0]?.principalId, 'agent-alpha');
      assert.deepEqual(openCalls[0]?.params, { url: 'http://127.0.0.1:4100/quote' });

      // MCP server builds cleanly and M1+VM tool list excludes `approve`
      const mcp = createBatonPassMcpServer(okClient);
      assert.ok(mcp);
      assert.equal(M1_MCP_TOOLS.includes('approve' as never), false);
      assert.equal(M1_MCP_TOOLS.length, 15);
    } finally {
      await server.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('auto-reconnects BatonPassIpcClient across live UDS host restarts via readVerifiedLiveState', async () => {
    const tmpDir = ensurePrivateUserDir(fs.mkdtempSync(path.join(os.tmpdir(), 'bp-reconn-')));
    const statePath = path.join(tmpDir, 'live.json');
    const sock1 = path.join(tmpDir, 'host-1.sock');
    const sock2 = path.join(tmpDir, 'host-2.sock');

    const mkBackend = (tag: string): BatonPassBackend => ({
      async seatList() { return { seats: [{ seatId: tag } as never] }; },
      async seatOpen() { throw new Error('unused'); },
      async seatClose() { throw new Error('unused'); },
      async observe() { throw new Error('unused'); },
      async act() { throw new Error('unused'); },
      async floorStatus() { throw new Error('unused'); },
      async floorWait() { throw new Error('unused'); },
      async floorAckDelta() { throw new Error('unused'); },
      async outboxList() { return { transactions: [] }; },
      async outboxGet() { return { transaction: null }; },
    });

    const srv1 = new BatonPassIpcServer({ socketPath: sock1, backend: mkBackend('gen-1') });
    const tok1 = srv1.issuePrincipalToken('agent-local');
    const srv2 = new BatonPassIpcServer({ socketPath: sock2, backend: mkBackend('gen-2') });
    const tok2 = srv2.issuePrincipalToken('agent-local');

    const client = new BatonPassIpcClient({
      resolveEndpoint: () => {
        const s = readVerifiedLiveState(statePath);
        return { socketPath: s.socketPath, token: s.token };
      },
    });

    try {
      await srv1.start();
      writeVerifiedLiveState(
        {
          pid: 11111,
          electron: '45.8.2',
          chrome: '156.0.8078.159',
          mode: 'real-web',
          socketPath: sock1,
          token: tok1,
          principalId: 'agent-local',
          l4Port: 45101,
          policyVersion: 'open-web-v1',
          startedAt: Date.now(),
        },
        statePath,
      );
      const r1 = await client.call<{ seats: Array<{ seatId: string }> }>('seat.list');
      assert.equal(r1.seats[0]?.seatId, 'gen-1');

      // Start gen-2 host and swap live.json atomically; stop gen-1 with PID-guarded removal
      await srv2.start();
      writeVerifiedLiveState(
        {
          pid: 22222,
          electron: '45.8.2',
          chrome: '156.0.8078.159',
          mode: 'real-web',
          socketPath: sock2,
          token: tok2,
          principalId: 'agent-local',
          l4Port: 45102,
          policyVersion: 'open-web-v1',
          startedAt: Date.now(),
        },
        statePath,
      );
      await srv1.stop();
      assert.equal(removeVerifiedLiveState(11111, statePath), false);

      const r2 = await client.call<{ seats: Array<{ seatId: string }> }>('seat.list');
      assert.equal(r2.seats[0]?.seatId, 'gen-2');
    } finally {
      await srv1.stop();
      await srv2.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
