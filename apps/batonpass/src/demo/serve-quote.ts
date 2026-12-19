#!/usr/bin/env node
/**
 * BatonPass Live Host Daemon for External Real LLM Agents (`npm run serve:quote -w @batonpass/app`).
 *
 * Starts the real Electron 45.x BatonPass glass host + controlled quote form server,
 * writes authenticated connection metadata (`0o600`) to `os.tmpdir()/batonpass-live.json`,
 * and stays alive so ANY external MCP client (Claude Code, Codex, Antigravity via `mcp:call`)
 * can drive the glass seat step-by-step via the official `@batonpass/core/mcp-stdio-bridge`.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appMainEntry = path.resolve(__dirname, '../main/index.js');

export const DEFAULT_LIVE_STATE_PATH = path.join(os.tmpdir(), 'batonpass-live.json');

interface ReadyBanner {
  event: 'batonpass_ready';
  pid: number;
  electron: string;
  chrome: string;
  socketPath: string;
  token: string;
  principalId: string;
  l4Host: string;
  l4Port: number;
  l4Pid: number;
  policyVersion: string;
  quoteOrigin: string | null;
  quoteUrl: string | null;
}

function resolveElectronBinary(): string {
  if (process.env.ELECTRON_BIN) return process.env.ELECTRON_BIN;
  const bin = require('electron') as unknown as string;
  if (typeof bin !== 'string' || !bin) {
    throw new Error('Could not resolve Electron binary from package "electron"');
  }
  return bin;
}

function parseStatePath(argv: string[]): string {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--state' && argv[i + 1]) return path.resolve(argv[i + 1]!);
    if (a?.startsWith('--state=')) return path.resolve(a.slice('--state='.length));
  }
  return process.env.BATONPASS_LIVE_STATE?.trim()
    ? path.resolve(process.env.BATONPASS_LIVE_STATE.trim())
    : DEFAULT_LIVE_STATE_PATH;
}

async function main(): Promise<void> {
  const statePath = parseStatePath(process.argv.slice(2));
  const electronBin = resolveElectronBinary();
  const bridgeEntry = require.resolve('@batonpass/core/mcp-stdio-bridge');

  const electronProc: ChildProcess = spawn(
    electronBin,
    [appMainEntry, '--start-quote-demo', '--temp-userdata'],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );

  let stderrBuf = '';
  electronProc.stderr?.on('data', (d: Buffer) => {
    const text = d.toString('utf8');
    stderrBuf += text;
    if (stderrBuf.length > 16_384) stderrBuf = stderrBuf.slice(-16_384);
    process.stderr.write(text);
  });

  const ready = await new Promise<ReadyBanner>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Electron host failed to emit batonpass_ready within 20s.\n${stderrBuf}`));
    }, 20_000);
    timer.unref?.();

    let stdoutBuf = '';
    electronProc.stdout?.on('data', (d: Buffer) => {
      stdoutBuf += d.toString('utf8');
      const lines = stdoutBuf.split('\n');
      stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        try {
          const parsed = JSON.parse(trimmed) as ReadyBanner;
          if (parsed.event === 'batonpass_ready') {
            clearTimeout(timer);
            resolve(parsed);
            return;
          }
        } catch {}
      }
    });

    electronProc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Electron host exited early (code=${code}).\n${stderrBuf}`));
    });
  });

  const statePayload = {
    pid: ready.pid,
    electron: ready.electron,
    chrome: ready.chrome,
    socketPath: ready.socketPath,
    token: ready.token,
    principalId: ready.principalId,
    l4Host: ready.l4Host,
    l4Port: ready.l4Port,
    l4Pid: ready.l4Pid,
    policyVersion: ready.policyVersion,
    quoteOrigin: ready.quoteOrigin,
    quoteUrl: ready.quoteUrl,
    bridgeEntry,
    startedAt: Date.now(),
  };

  fs.writeFileSync(statePath, JSON.stringify(statePayload, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  });
  try {
    fs.chmodSync(statePath, 0o600);
  } catch {}

  let shuttingDown = false;
  const cleanup = async (exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      fs.unlinkSync(statePath);
    } catch {}
    if (!electronProc.killed) {
      electronProc.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 400));
      if (!electronProc.killed) electronProc.kill('SIGKILL');
    }
    process.exit(exitCode);
  };

  process.once('SIGINT', () => void cleanup(0));
  process.once('SIGTERM', () => void cleanup(0));
  electronProc.once('exit', (code) => {
    try {
      fs.unlinkSync(statePath);
    } catch {}
    if (!shuttingDown) {
      console.error(`[serve:quote] Electron host exited (code=${code ?? 0})`);
      process.exit(code ?? 0);
    }
  });

  console.log('\n======================================================================');
  console.log('  ⬡  BatonPass Live Host 已启动（等待外部真实 MCP Agent 接入）');
  console.log('======================================================================');
  console.log(`  Electron ${ready.electron} · Chromium ${ready.chrome} · L4 Proxy :${ready.l4Port}`);
  console.log(`  Quote URL:  ${ready.quoteUrl}`);
  console.log(`  State File: ${statePath} (mode 0600)`);
  console.log('----------------------------------------------------------------------');
  console.log('  快速单步调用（官方 MCP stdio 桥接）:');
  console.log(`    npm run mcp:call -w @batonpass/app -- --list`);
  console.log(
    `    npm run mcp:call -w @batonpass/app -- seat.open '${JSON.stringify({ url: ready.quoteUrl, title: 'Live Quote Seat' })}'`,
  );
  console.log('======================================================================\n');
  // Emit machine-readable non-secret readiness summary line for orchestrators
  console.log(
    JSON.stringify({
      event: 'batonpass_live_ready',
      pid: ready.pid,
      electron: ready.electron,
      chrome: ready.chrome,
      quoteOrigin: ready.quoteOrigin,
      quoteUrl: ready.quoteUrl,
      statePath,
    }),
  );
}

main().catch((err) => {
  console.error('[serve:quote] fatal:', err instanceof Error ? err.stack ?? err.message : err);
  process.exit(1);
});
