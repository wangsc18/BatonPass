#!/usr/bin/env node
/**
 * BatonPass Real-Web Live Host Daemon (`npm run serve:web -w @batonpass/app`).
 *
 * Launches the real Electron 45.x BatonPass glass host in Open-Web mode by default
 * (`createOpenWebPolicy({ sitePacks: ['github', 'notion', 'figma'] })`, or `--mode=strict` for strict allowlist),
 * with auto-detected upstream proxy / Clash TUN, writes authenticated connection metadata (`0o600`)
 * to `os.tmpdir()/batonpass-live.json`, and stays alive for external MCP Agents or `mcp:call`.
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
  mode?: string;
  policyMode?: 'open-web' | 'strict';
  sites?: string[];
  upstreamProxy?: {
    mode: string;
    host?: string;
    port?: number;
    allowClashTunResolvedFakeIp?: boolean;
    source?: string;
  } | null;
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

function parseCli(argv: string[]): {
  statePath: string;
  sites: string;
  policyMode: 'open-web' | 'strict';
} {
  let statePath = process.env.BATONPASS_LIVE_STATE?.trim()
    ? path.resolve(process.env.BATONPASS_LIVE_STATE.trim())
    : DEFAULT_LIVE_STATE_PATH;
  let sites = 'github,notion,figma';
  let policyMode: 'open-web' | 'strict' = 'open-web';

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--state' && argv[i + 1]) statePath = path.resolve(argv[++i]!);
    else if (a.startsWith('--state=')) statePath = path.resolve(a.slice('--state='.length));
    else if (a === '--sites' && argv[i + 1]) sites = argv[++i]!;
    else if (a.startsWith('--sites=')) sites = a.slice('--sites='.length);
    else if (a === '--strict') policyMode = 'strict';
    else if ((a === '--mode' || a === '--policy-mode') && argv[i + 1]) {
      const v = argv[++i]!.trim().toLowerCase();
      policyMode = v === 'strict' ? 'strict' : 'open-web';
    } else if (a.startsWith('--mode=')) {
      const v = a.slice('--mode='.length).trim().toLowerCase();
      policyMode = v === 'strict' ? 'strict' : 'open-web';
    } else if (a.startsWith('--policy-mode=')) {
      const v = a.slice('--policy-mode='.length).trim().toLowerCase();
      policyMode = v === 'strict' ? 'strict' : 'open-web';
    }
  }
  return { statePath, sites, policyMode };
}

async function main(): Promise<void> {
  const { statePath, sites, policyMode } = parseCli(process.argv.slice(2));
  const electronBin = resolveElectronBinary();
  const bridgeEntry = require.resolve('@batonpass/core/mcp-stdio-bridge');

  const electronProc: ChildProcess = spawn(
    electronBin,
    [
      appMainEntry,
      '--mode=real-web',
      `--policy-mode=${policyMode}`,
      `--sites=${sites}`,
      '--temp-userdata',
    ],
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

  const effectivePolicyMode = ready.policyMode ?? policyMode;
  const statePayload = {
    pid: ready.pid,
    electron: ready.electron,
    chrome: ready.chrome,
    mode: ready.mode ?? 'real-web',
    policyMode: effectivePolicyMode,
    sites: ready.sites ?? sites.split(','),
    upstreamProxy: ready.upstreamProxy ?? null,
    socketPath: ready.socketPath,
    token: ready.token,
    principalId: ready.principalId,
    l4Host: ready.l4Host,
    l4Port: ready.l4Port,
    l4Pid: ready.l4Pid,
    policyVersion: ready.policyVersion,
    quoteOrigin: null,
    quoteUrl: null,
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
      console.error(`[serve:web] Electron host exited (code=${code ?? 0})`);
      process.exit(code ?? 0);
    }
  });

  const up = ready.upstreamProxy;
  const upLabel = up
    ? `${up.mode}${up.host ? `://${up.host}:${up.port}` : ''}${up.allowClashTunResolvedFakeIp ? ' (+clash-tun)' : ''} [${up.source ?? ''}]`
    : 'direct';

  const modeTitle =
    effectivePolicyMode === 'open-web'
      ? '🌐 Open-Web 默认模式（任意公网网站可用 + Stage A 点击前审批）'
      : '🔒 Strict Airlock 严格白名单模式（GitHub + Notion + Figma）';

  console.log('\n======================================================================');
  console.log(`  ⬡  BatonPass Real-Web Live Host 已启动 — ${modeTitle}`);
  console.log('======================================================================');
  console.log(`  Electron ${ready.electron} · Chromium ${ready.chrome} · L4 Proxy :${ready.l4Port}`);
  console.log(`  Policy:     ${ready.policyVersion} (mode=${effectivePolicyMode})`);
  console.log(`  Upstream:   ${upLabel}`);
  console.log(`  State File: ${statePath} (mode 0600)`);
  console.log('----------------------------------------------------------------------');
  console.log('  快速单步调用（官方 MCP stdio 桥接）:');
  console.log(`    npm run mcp:call -w @batonpass/app -- --list`);
  console.log(`    npm run mcp:call -w @batonpass/app -- seat.open '{"url":"https://github.com/trending","title":"GitHub"}'`);
  console.log(`    npm run mcp:call -w @batonpass/app -- seat.open '{"url":"https://www.figma.com/community","title":"Figma"}'`);
  console.log('======================================================================\n');
  console.log(
    JSON.stringify({
      event: 'batonpass_live_ready',
      mode: 'real-web',
      policyMode: effectivePolicyMode,
      pid: ready.pid,
      electron: ready.electron,
      chrome: ready.chrome,
      sites: statePayload.sites,
      upstreamProxy: statePayload.upstreamProxy,
      statePath,
    }),
  );
}

main().catch((err) => {
  console.error('[serve:web] fatal:', err instanceof Error ? err.stack ?? err.message : err);
  process.exit(1);
});
