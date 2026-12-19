#!/usr/bin/env node
/**
 * BatonPass Single-Shot Official MCP CLI Caller (`npm run mcp:call -w @batonpass/app -- <toolName> ['<jsonArgs>']`).
 *
 * Reads connection metadata from `os.tmpdir()/batonpass-live.json` (written by `serve:quote`),
 * connects over stdio to the official `@batonpass/core/mcp-stdio-bridge` (passing `BATONPASS_IPC_TOKEN`
 * strictly via env), executes the requested M1 MCP tool, and prints formatted JSON output.
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  DEFAULT_USER_LIVE_STATE_PATH,
  readVerifiedLiveState,
  type LiveHostState,
} from '@batonpass/core';

const require = createRequire(import.meta.url);
const FALLBACK_TMP_LIVE_STATE_PATH = path.join(os.tmpdir(), 'batonpass-live.json');

function printUsage(): void {
  console.error(
    [
      'Usage:',
      '  npm run mcp:call -w @batonpass/app -- --info',
      '  npm run mcp:call -w @batonpass/app -- --list',
      "  npm run mcp:call -w @batonpass/app -- <toolName> ['<jsonArgs>']",
      'Options:',
      `  --state <path>   Override live state JSON (default: ${DEFAULT_USER_LIVE_STATE_PATH} -> ${FALLBACK_TMP_LIVE_STATE_PATH})`,
    ].join('\n'),
  );
}

function parseCli(argv: string[]): {
  statePath: string | null;
  mode: 'info' | 'list' | 'call';
  toolName?: string;
  argsJson?: string;
} {
  let statePath: string | null = process.env.BATONPASS_LIVE_STATE?.trim()
    ? path.resolve(process.env.BATONPASS_LIVE_STATE.trim())
    : null;
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--state' && argv[i + 1]) {
      statePath = path.resolve(argv[++i]!);
    } else if (a.startsWith('--state=')) {
      statePath = path.resolve(a.slice('--state='.length));
    } else if (a === '--list' || a === 'tools.list') {
      return { statePath, mode: 'list' };
    } else if (a === '--info') {
      return { statePath, mode: 'info' };
    } else if (a === '--help' || a === '-h') {
      printUsage();
      process.exit(0);
    } else {
      positional.push(a);
    }
  }

  if (positional.length === 0) {
    printUsage();
    process.exit(2);
  }
  return {
    statePath,
    mode: 'call',
    toolName: positional[0]!,
    argsJson: positional[1],
  };
}

const MAX_LIVE_STATE_BYTES = 64 * 1024;

function readUnverifiedTmpStateSafe(filePath: string): LiveHostState {
  const noFollow = fs.constants.O_NOFOLLOW ?? 0;
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | noFollow);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`Refusing non-regular live state file: "${filePath}"`);
    }
    if (st.size > MAX_LIVE_STATE_BYTES) {
      throw new Error(`Live state file "${filePath}" exceeds maximum size (${MAX_LIVE_STATE_BYTES} bytes)`);
    }
    const uid = typeof process.getuid === 'function' ? process.getuid() : null;
    if (uid !== null && st.uid !== uid) {
      throw new Error(`Refusing live state file owned by another user: "${filePath}"`);
    }
    if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
      throw new Error(`Refusing live state file with overly broad permissions: "${filePath}"`);
    }
    const parsed = JSON.parse(fs.readFileSync(fd, 'utf8')) as LiveHostState;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.socketPath !== 'string' ||
      !path.isAbsolute(parsed.socketPath) ||
      typeof parsed.token !== 'string' ||
      parsed.token.trim().length === 0
    ) {
      throw new Error(`Invalid live state file at "${filePath}" (missing valid socketPath or token)`);
    }
    const sockSt = fs.lstatSync(parsed.socketPath);
    if (sockSt.isSymbolicLink()) {
      throw new Error(`Refusing symlink IPC socket: "${parsed.socketPath}"`);
    }
    if (!sockSt.isSocket()) {
      throw new Error(`BatonPass IPC path is not a Unix domain socket: "${parsed.socketPath}"`);
    }
    if (uid !== null && sockSt.uid !== uid) {
      throw new Error(`Refusing IPC socket owned by another user: "${parsed.socketPath}"`);
    }
    if (process.platform !== 'win32' && (sockSt.mode & 0o077) !== 0) {
      throw new Error(`Refusing IPC socket with overly broad permissions: "${parsed.socketPath}"`);
    }
    return parsed;
  } finally {
    fs.closeSync(fd);
  }
}

function isSecurityViolationError(err: Error): boolean {
  return /Refusing|not owned by current user|overly broad permissions|exceeds maximum size/i.test(
    err.message,
  );
}

function resolveLiveState(explicitPath: string | null): { statePath: string; state: LiveHostState } {
  if (explicitPath) {
    if (!fs.existsSync(explicitPath)) {
      throw new Error(
        `Live state file not found at "${explicitPath}". Launch /Applications/BatonPass.app (or run "npm run serve:web -w @batonpass/app").`,
      );
    }
    if (path.resolve(explicitPath) === path.resolve(DEFAULT_USER_LIVE_STATE_PATH)) {
      return { statePath: explicitPath, state: readVerifiedLiveState(explicitPath) };
    }
    return { statePath: explicitPath, state: readUnverifiedTmpStateSafe(explicitPath) };
  }

  // Prefer ~/.batonpass/live.json (BatonPass.app), fall back cleanly to os.tmpdir()/batonpass-live.json
  // ONLY if ~/.batonpass/live.json is absent or stale (NEVER ignore security violations!)
  let userStateErr: Error | null = null;
  let userStatePresent = false;
  try {
    fs.lstatSync(DEFAULT_USER_LIVE_STATE_PATH);
    userStatePresent = true;
  } catch {}
  if (userStatePresent) {
    try {
      return {
        statePath: DEFAULT_USER_LIVE_STATE_PATH,
        state: readVerifiedLiveState(DEFAULT_USER_LIVE_STATE_PATH),
      };
    } catch (err) {
      userStateErr = err instanceof Error ? err : new Error(String(err));
      if (isSecurityViolationError(userStateErr)) {
        throw userStateErr;
      }
    }
  }

  if (fs.existsSync(FALLBACK_TMP_LIVE_STATE_PATH)) {
    return {
      statePath: FALLBACK_TMP_LIVE_STATE_PATH,
      state: readUnverifiedTmpStateSafe(FALLBACK_TMP_LIVE_STATE_PATH),
    };
  }

  if (userStateErr) {
    throw userStateErr;
  }
  throw new Error(
    `BatonPass is not running (checked "${DEFAULT_USER_LIVE_STATE_PATH}" and "${FALLBACK_TMP_LIVE_STATE_PATH}"). ` +
      'Launch /Applications/BatonPass.app (open -a BatonPass) or run "npm run serve:web -w @batonpass/app".',
  );
}

async function main(): Promise<void> {
  const cli = parseCli(process.argv.slice(2));
  const { statePath, state } = resolveLiveState(cli.statePath);

  if (cli.mode === 'info') {
    // Non-secret live host metadata (never prints bearer token)
    console.log(
      JSON.stringify(
        {
          pid: state.pid,
          electron: state.electron,
          chrome: state.chrome,
          mode: state.mode ?? 'quote',
          ...(state.policyMode ? { policyMode: state.policyMode } : {}),
          ...(state.appBundle !== undefined ? { appBundle: state.appBundle } : {}),
          ...(state.sites ? { sites: state.sites } : {}),
          ...(state.upstreamProxy ? { upstreamProxy: state.upstreamProxy } : {}),
          l4Port: state.l4Port,
          policyVersion: state.policyVersion,
          quoteOrigin: state.quoteOrigin ?? null,
          quoteUrl: state.quoteUrl ?? null,
          statePath,
        },
        null,
        2,
      ),
    );
    return;
  }

  // Always execute the verified local package bridge — NEVER trust executable paths from state JSON (#96 #2)
  const bridgeEntry = require.resolve('@batonpass/core/mcp-stdio-bridge');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bridgeEntry, '--socket', state.socketPath],
    env: {
      ...process.env,
      BATONPASS_IPC_SOCKET: state.socketPath,
      BATONPASS_IPC_TOKEN: state.token,
    },
    stderr: 'pipe',
  });

  let bridgeStderr = '';
  transport.stderr?.on('data', (d: Buffer) => {
    bridgeStderr += d.toString('utf8');
  });

  const mcp = new Client({ name: 'batonpass-mcp-cli', version: '0.1.0' });
  let exitCode = 0;

  try {
    await mcp.connect(transport);

    if (cli.mode === 'list') {
      const listed = await mcp.listTools();
      console.log(
        JSON.stringify(
          {
            tools: listed.tools.map((t) => ({
              name: t.name,
              description: t.description ?? '',
            })),
          },
          null,
          2,
        ),
      );
      return;
    }

    let parsedArgs: Record<string, unknown> = {};
    if (cli.argsJson !== undefined && cli.argsJson.trim() !== '') {
      const parsed = JSON.parse(cli.argsJson) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Tool arguments must be a JSON object');
      }
      parsedArgs = parsed as Record<string, unknown>;
    }

    const res = await mcp.callTool({ name: cli.toolName!, arguments: parsedArgs });
    const content = Array.isArray(res.content) ? res.content : [];
    const textItem = content.find((c): c is { type: 'text'; text: string } => c.type === 'text');
    const rawText = textItem?.text ?? '';

    if (res.isError) {
      exitCode = 1;
      try {
        console.log(JSON.stringify({ isError: true, error: JSON.parse(rawText) }, null, 2));
      } catch {
        console.log(JSON.stringify({ isError: true, error: rawText }, null, 2));
      }
      return;
    }

    try {
      console.log(JSON.stringify(JSON.parse(rawText), null, 2));
    } catch {
      console.log(rawText);
    }
  } catch (err) {
    if (bridgeStderr.trim()) {
      console.error(`[mcp:call] bridge stderr:\n${bridgeStderr.trim()}`);
    }
    throw err;
  } finally {
    try {
      await mcp.close();
    } catch {}
  }

  if (exitCode !== 0) {
    process.exit(exitCode);
  }
}

main().catch((err) => {
  console.error('[mcp:call] error:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
