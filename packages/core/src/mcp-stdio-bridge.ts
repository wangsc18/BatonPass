#!/usr/bin/env node
/**
 * BatonPass official MCP stdio bridge.
 * Spawned by external MCP clients; speaks MCP over stdio and forwards tool calls
 * over an authenticated local Unix Domain Socket to the running BatonPass Electron host.
 *
 * Modes:
 * - Auto-discovery (default when `--socket` / `BATONPASS_IPC_SOCKET` are omitted, or when `--discover` / `--state` is passed):
 *   Connects `StdioServerTransport` immediately so MCP `initialize` and `tools/list` succeed even
 *   before `BatonPass.app` is launched; dynamically resolves `~/.batonpass/live.json` (or `--state` /
 *   `BATONPASS_LIVE_STATE`) on every tool call so host restarts reconnect seamlessly.
 * - Explicit static mode (`--socket` or `BATONPASS_IPC_SOCKET` + `BATONPASS_IPC_TOKEN`):
 *   100% backward compatible with M1 test harnesses and scripts.
 *
 * Never writes non-protocol bytes to stdout (all diagnostics go to stderr).
 */

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  DEFAULT_USER_LIVE_STATE_PATH,
  readVerifiedLiveState,
} from './live-state.js';
import { BatonPassIpcClient, createBatonPassMcpServer } from './mcp-server.js';

export type ParsedBridgeConfig =
  | { mode: 'static'; socketPath: string; token: string }
  | { mode: 'discover'; statePath: string };

export function parseBridgeArgs(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): ParsedBridgeConfig {
  let socketPath = env.BATONPASS_IPC_SOCKET ?? '';
  // Prefer BATONPASS_IPC_TOKEN env var so bearer token is not exposed in `ps` argv
  let token = env.BATONPASS_IPC_TOKEN ?? '';
  let forceDiscover = false;
  let statePath = env.BATONPASS_LIVE_STATE ?? '';

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--discover') {
      forceDiscover = true;
    } else if (a === '--state' && argv[i + 1]) {
      statePath = argv[++i]!;
      forceDiscover = true;
    } else if (a?.startsWith('--state=')) {
      statePath = a.slice('--state='.length);
      forceDiscover = true;
    } else if (a === '--socket' && argv[i + 1]) {
      socketPath = argv[++i]!;
    } else if (a?.startsWith('--socket=')) {
      socketPath = a.slice('--socket='.length);
    } else if (a === '--token' && argv[i + 1]) {
      const cliToken = argv[++i]!;
      if (!token) {
        token = cliToken;
        console.error(
          '[batonpass-mcp-bridge] warning: prefer BATONPASS_IPC_TOKEN env var over --token CLI flag',
        );
      }
    }
  }

  if (forceDiscover || !socketPath) {
    return {
      mode: 'discover',
      statePath: statePath || DEFAULT_USER_LIVE_STATE_PATH,
    };
  }

  if (!token) {
    throw new Error('Missing BatonPass IPC bearer token (set BATONPASS_IPC_TOKEN)');
  }
  return { mode: 'static', socketPath, token };
}

export async function startMcpStdioBridge(argv: string[] = process.argv.slice(2)): Promise<void> {
  const cfg = parseBridgeArgs(argv);
  const client =
    cfg.mode === 'discover'
      ? new BatonPassIpcClient({
          resolveEndpoint: () => {
            const state = readVerifiedLiveState(cfg.statePath);
            return { socketPath: state.socketPath, token: state.token };
          },
        })
      : new BatonPassIpcClient({
          socketPath: cfg.socketPath,
          token: cfg.token,
        });

  // Connect stdio immediately so MCP initialize + tools/list work even if BatonPass.app is not yet open
  const mcpServer = createBatonPassMcpServer(client);
  const transport = new StdioServerTransport();
  await mcpServer.connect(transport);
}

const isMainModule =
  typeof process.argv[1] === 'string' &&
  (process.argv[1].endsWith('mcp-stdio-bridge.js') ||
    process.argv[1].endsWith('mcp-stdio-bridge.ts') ||
    process.argv[1].endsWith('batonpass-mcp-bridge'));

if (isMainModule) {
  startMcpStdioBridge().catch((err) => {
    console.error('[batonpass-mcp-bridge] fatal:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
