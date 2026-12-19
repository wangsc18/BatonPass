import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Duplex, PassThrough } from 'node:stream';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { BatonPassBackend, BatonPassIpcRequest } from '@batonpass/protocol';
import {
  DEFAULT_USER_LIVE_STATE_PATH,
  DEFAULT_USER_STATE_DIR,
  ensurePrivateUserDir,
  readVerifiedLiveState,
  removeVerifiedLiveState,
  writeVerifiedLiveState,
  type LiveHostState,
} from '../src/live-state.js';
import {
  BatonPassIpcClient,
  BatonPassIpcErrorResponse,
  BatonPassIpcServer,
  M1_MCP_TOOLS,
  createBatonPassMcpServer,
} from '../src/mcp-server.js';
import { parseBridgeArgs } from '../src/mcp-stdio-bridge.js';

function makeBaseState(socketPath: string, overrides: Partial<LiveHostState> = {}): LiveHostState {
  return {
    pid: process.pid,
    electron: '45.8.2',
    chrome: '156.0.8078.159',
    mode: 'real-web',
    policyMode: 'open-web',
    sites: ['github', 'notion', 'figma'],
    socketPath,
    token: 'tok_super_secret_do_not_leak_987654',
    principalId: 'agent-local',
    l4Host: '127.0.0.1',
    l4Port: 45100,
    policyVersion: 'open-web-github+notion+figma-v1',
    startedAt: Date.now(),
    ...overrides,
  };
}

async function createTempUnixSocket(
  dir: string,
  name: string,
  mode = 0o600,
): Promise<{ sockPath: string; close: () => Promise<void> }> {
  const sockPath = path.join(dir, name);
  const srv = net.createServer();
  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(sockPath, () => {
      srv.off('error', reject);
      fs.chmodSync(sockPath, mode);
      resolve();
    });
  });
  return {
    sockPath,
    close: () =>
      new Promise<void>((resolve) => {
        srv.close(() => {
          try {
            fs.unlinkSync(sockPath);
          } catch {
            // ignore
          }
          resolve();
        });
      }),
  };
}

function createInMemoryRpcStream(server: BatonPassIpcServer): Duplex {
  const incoming = new PassThrough();
  const outgoing = new PassThrough();
  let buf = '';
  incoming.setEncoding('utf8');
  incoming.on('data', (chunk: string) => {
    buf += chunk;
    const nl = buf.indexOf('\n');
    if (nl === -1) return;
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    void (async () => {
      try {
        const req = JSON.parse(line) as BatonPassIpcRequest;
        const resp = await server.processRequest(req);
        outgoing.write(JSON.stringify(resp) + '\n');
      } catch {
        outgoing.write(
          JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) +
            '\n',
        );
      }
    })();
  });

  const clientSide = new Duplex({
    read() {
      const chunk = outgoing.read();
      if (chunk !== null) {
        this.push(chunk);
      } else {
        outgoing.once('readable', () => {
          const c = outgoing.read();
          if (c !== null) this.push(c);
        });
      }
    },
    write(chunk, enc, cb) {
      incoming.write(chunk, enc, cb);
    },
    final(cb) {
      incoming.end(cb);
    },
  });
  outgoing.on('end', () => clientSide.push(null));
  return clientSide;
}

function makeMockBackend(hostLabel: string): BatonPassBackend {
  return {
    async seatList(principalId) {
      return {
        seats: [
          {
            seatId: `seat-${hostLabel}`,
            seatInstanceId: `inst-${hostLabel}`,
            principalId,
            title: hostLabel,
            url: 'https://github.com/',
            policyVersion: 'open-web-v1',
            floor: {
              seatId: `seat-${hostLabel}`,
              seatInstanceId: `inst-${hostLabel}`,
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
        ],
      };
    },
    async seatOpen() { throw new Error('unused'); },
    async seatClose() { throw new Error('unused'); },
    async observe() { throw new Error('unused'); },
    async act() { throw new Error('unused'); },
    async floorStatus() { throw new Error('unused'); },
    async floorWait() { throw new Error('unused'); },
    async floorAckDelta() { throw new Error('unused'); },
    async outboxList() { return { transactions: [] }; },
    async outboxGet() { return { transaction: null }; },
  };
}

describe('live-state security & verification (0700 dir, 0600 file, symlink & broad-perm rejection, PID guard)', () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-ls-'));
  const closers: Array<() => Promise<void>> = [];

  after(async () => {
    for (const c of closers.reverse()) await c();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  it('exports expected default ~/.batonpass paths', () => {
    assert.equal(DEFAULT_USER_STATE_DIR, path.join(os.homedir(), '.batonpass'));
    assert.equal(DEFAULT_USER_LIVE_STATE_PATH, path.join(os.homedir(), '.batonpass', 'live.json'));
  });

  it('creates 0700 private dir and rejects symlinks, non-directories, and overly broad 0755 dirs', () => {
    const privDir = path.join(rootDir, 'private-dir');
    assert.equal(ensurePrivateUserDir(privDir), privDir);
    assert.equal(fs.lstatSync(privDir).mode & 0o777, 0o700);
    // Idempotent on existing 0700 dir
    assert.equal(ensurePrivateUserDir(privDir), privDir);

    // Reject symlink dir
    const symDir = path.join(rootDir, 'sym-dir');
    fs.symlinkSync(privDir, symDir);
    assert.throws(() => ensurePrivateUserDir(symDir), /symlink/i);

    // Reject regular file
    const filePath = path.join(rootDir, 'not-a-dir');
    fs.writeFileSync(filePath, 'x', { mode: 0o600 });
    assert.throws(() => ensurePrivateUserDir(filePath), /not a directory/i);

    // Reject 0755 overly broad dir
    const broadDir = path.join(rootDir, 'broad-dir');
    fs.mkdirSync(broadDir, { mode: 0o755 });
    fs.chmodSync(broadDir, 0o755);
    assert.throws(() => ensurePrivateUserDir(broadDir), /overly broad permissions/i);
  });

  it('atomically writes 0600 live.json, verifies real UDS socket, and rejects symlink / 0644 / bad socket / missing host', async () => {
    const stateDir = ensurePrivateUserDir(path.join(rootDir, 'state-ok'));
    const statePath = path.join(stateDir, 'live.json');
    const sock = await createTempUnixSocket(stateDir, 'host.sock', 0o600);
    closers.push(sock.close);

    // Missing live.json -> clear actionable launch hint
    assert.throws(
      () => readVerifiedLiveState(statePath),
      /BatonPass is not running.*BatonPass\.app/,
    );

    const state = makeBaseState(sock.sockPath);
    writeVerifiedLiveState(state, statePath);
    assert.equal(fs.lstatSync(statePath).mode & 0o777, 0o600);

    const readBack = readVerifiedLiveState(statePath);
    assert.equal(readBack.pid, state.pid);
    assert.equal(readBack.socketPath, sock.sockPath);
    assert.equal(readBack.token, state.token);

    // Overly broad 0644 file -> rejected without leaking token
    fs.chmodSync(statePath, 0o644);
    assert.throws(
      () => readVerifiedLiveState(statePath),
      (err: unknown) =>
        err instanceof Error &&
        /overly broad permissions/i.test(err.message) &&
        !err.message.includes(state.token),
    );
    fs.chmodSync(statePath, 0o600);

    // Symlink live.json -> rejected on BOTH read and write and remove!
    const symStatePath = path.join(stateDir, 'sym-live.json');
    fs.symlinkSync(statePath, symStatePath);
    assert.throws(() => readVerifiedLiveState(symStatePath), /symlink/i);
    assert.throws(() => writeVerifiedLiveState(state, symStatePath), /symlink/i);
    assert.throws(() => removeVerifiedLiveState(state.pid, symStatePath), /symlink/i);
    fs.unlinkSync(symStatePath);

    // Non-socket regular file referenced as socketPath -> rejected
    const fakeSockFile = path.join(stateDir, 'fake.sock');
    fs.writeFileSync(fakeSockFile, 'not a socket', { mode: 0o600 });
    const badSockStatePath = path.join(stateDir, 'bad-sock.json');
    writeVerifiedLiveState(makeBaseState(fakeSockFile), badSockStatePath);
    assert.throws(() => readVerifiedLiveState(badSockStatePath), /not a Unix domain socket/i);

    // Symlink socketPath -> rejected
    const symSock = path.join(stateDir, 'sym.sock');
    fs.symlinkSync(sock.sockPath, symSock);
    writeVerifiedLiveState(makeBaseState(symSock), badSockStatePath);
    assert.throws(() => readVerifiedLiveState(badSockStatePath), /symlink IPC socket/i);

    // Broad-permission 0644 socket -> rejected
    const broadSock = await createTempUnixSocket(stateDir, 'broad.sock', 0o644);
    closers.push(broadSock.close);
    writeVerifiedLiveState(makeBaseState(broadSock.sockPath), badSockStatePath);
    assert.throws(() => readVerifiedLiveState(badSockStatePath), /overly broad permissions/i);

    // Relative socketPath -> rejected
    assert.throws(
      () => writeVerifiedLiveState(makeBaseState('./relative.sock'), badSockStatePath),
      /Invalid "socketPath"/,
    );

    // PID-protected removal: mismatched PID must NOT delete live.json; matching PID deletes it
    assert.equal(removeVerifiedLiveState(state.pid + 9999, statePath), false);
    assert.equal(fs.existsSync(statePath), true);
    assert.equal(removeVerifiedLiveState(state.pid, statePath), true);
    assert.equal(fs.existsSync(statePath), false);
    assert.equal(removeVerifiedLiveState(state.pid, statePath), false);
  });

  it('parses mcp-stdio-bridge CLI/env arguments cleanly (default discover, --discover, --state, legacy --socket)', () => {
    assert.deepEqual(parseBridgeArgs([], {}), {
      mode: 'discover',
      statePath: DEFAULT_USER_LIVE_STATE_PATH,
    });
    assert.deepEqual(parseBridgeArgs(['--discover'], { BATONPASS_IPC_SOCKET: '/tmp/old.sock' }), {
      mode: 'discover',
      statePath: DEFAULT_USER_LIVE_STATE_PATH,
    });
    assert.deepEqual(parseBridgeArgs(['--state', '/tmp/custom-live.json'], {}), {
      mode: 'discover',
      statePath: '/tmp/custom-live.json',
    });
    assert.deepEqual(parseBridgeArgs([], { BATONPASS_LIVE_STATE: '/tmp/env-live.json' }), {
      mode: 'discover',
      statePath: '/tmp/env-live.json',
    });
    assert.deepEqual(
      parseBridgeArgs(['--socket', '/tmp/s.sock'], { BATONPASS_IPC_TOKEN: 'tok-123' }),
      { mode: 'static', socketPath: '/tmp/s.sock', token: 'tok-123' },
    );
    assert.throws(() => parseBridgeArgs(['--socket', '/tmp/s.sock'], {}), /Missing BatonPass IPC bearer token/);
  });

  it('supports MCP initialize + tools/list before host launches and auto-reconnects across host restarts via resolveEndpoint', async () => {
    const stateDir = ensurePrivateUserDir(path.join(rootDir, 'state-mcp'));
    const statePath = path.join(stateDir, 'live.json');

    const sock1 = await createTempUnixSocket(stateDir, 'h1.sock', 0o600);
    const sock2 = await createTempUnixSocket(stateDir, 'h2.sock', 0o600);
    closers.push(sock1.close, sock2.close);

    const srv1 = new BatonPassIpcServer({ socketPath: sock1.sockPath, backend: makeMockBackend('host-v1') });
    const tok1 = srv1.issuePrincipalToken('agent-local');
    const srv2 = new BatonPassIpcServer({ socketPath: sock2.sockPath, backend: makeMockBackend('host-v2') });
    const tok2 = srv2.issuePrincipalToken('agent-local');

    const serversBySocket = new Map<string, BatonPassIpcServer>([
      [sock1.sockPath, srv1],
      [sock2.sockPath, srv2],
    ]);

    const ipcClient = new BatonPassIpcClient({
      resolveEndpoint: () => {
        const s = readVerifiedLiveState(statePath);
        return { socketPath: s.socketPath, token: s.token };
      },
      createConnection: (socketPath) => {
        const srv = serversBySocket.get(socketPath);
        if (!srv) throw new Error(`No mock server for ${socketPath}`);
        return createInMemoryRpcStream(srv);
      },
    });

    const mcpServer = createBatonPassMcpServer(ipcClient);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const mcpClient = new Client({ name: 'test-mcp-client', version: '1.0.0' });

    await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)]);

    try {
      // 1. Even before BatonPass.app starts (live.json absent), initialize & tools/list succeed!
      const listed = await mcpClient.listTools();
      const names = listed.tools.map((t) => t.name).sort();
      assert.deepEqual(names, [...M1_MCP_TOOLS].sort());
      assert.equal(names.includes('approve'), false);

      // 2. Direct IPC call before host launches fails with HOST_UNAVAILABLE + actionable message
      await assert.rejects(
        () => ipcClient.call('seat.list'),
        (err: unknown) =>
          err instanceof BatonPassIpcErrorResponse &&
          err.errorCode === 'HOST_UNAVAILABLE' &&
          /BatonPass\.app/.test(err.message),
      );

      // 3. Host v1 starts & writes live.json -> MCP tool call succeeds immediately
      writeVerifiedLiveState(makeBaseState(sock1.sockPath, { pid: 10001, token: tok1 }), statePath);
      const res1 = await mcpClient.callTool({ name: 'seat.list', arguments: {} });
      const text1 = (res1.content as Array<{ text: string }>)[0]?.text ?? '';
      assert.match(text1, /seat-host-v1/);

      // 4. Host restarts as v2 (overwrites live.json with new pid/socket/token); old host v1 cleanup does NOT delete v2 state!
      writeVerifiedLiveState(makeBaseState(sock2.sockPath, { pid: 10002, token: tok2 }), statePath);
      assert.equal(removeVerifiedLiveState(10001, statePath), false);

      // 5. Same connected MCP client automatically talks to host v2 without reconnecting!
      const res2 = await mcpClient.callTool({ name: 'seat.list', arguments: {} });
      const text2 = (res2.content as Array<{ text: string }>)[0]?.text ?? '';
      assert.match(text2, /seat-host-v2/);
    } finally {
      await mcpClient.close();
      await mcpServer.close();
    }
  });
});
