import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { app } from 'electron';
import type { L4UpstreamProxyConfig, RealWebSiteId, SeatPolicyMode } from '@batonpass/protocol';
import {
  createDefaultDenyPolicy,
  createOpenWebPolicy,
  createQuoteDemoPolicy,
  createRealWebPolicy,
} from '@batonpass/policy';
import {
  BatonPassIpcServer,
  removeVerifiedLiveState,
  writeVerifiedLiveState,
} from '@batonpass/core';
import { startQuoteServer, type QuoteServerHandle } from '../demo/quote-server.js';
import {
  buildMcpClientConfigJson,
  buildRelaunchArgs,
  ensureSecureAppUserDataDir,
  extractElectronCliArgs,
  readAppConfig,
  writeAppConfig,
} from './app-config.js';
import { startDemoHarnessServer, type DemoHarnessServer } from './demo-harness.js';
import { L4GateHost } from './l4-host.js';
import {
  installTrustedUiProtocolAndDefaultGuard,
  lockDownDefaultSessionProxy,
  registerPrivilegedSchemes,
} from './protocol-scheme.js';
import {
  DEFAULT_GLASS_HEIGHT,
  DEFAULT_GLASS_WIDTH,
  REAL_WEB_GLASS_HEIGHT,
  REAL_WEB_GLASS_WIDTH,
} from './seat-factory.js';
import { SeatManager } from './seat-manager.js';
import { BatonPassTrayHost } from './tray-host.js';
import { buildChromeUserAgentProfile } from './ua-hardening.js';
import { detectUpstreamProxy } from './upstream-proxy.js';
import { VmManager } from './vm-manager.js';

const require = createRequire(import.meta.url);

// In packaged BatonPass.app (`!process.defaultApp`), user flags start at process.argv[1] (#96 #1)
const argv = extractElectronCliArgs(process.argv);
const hasFlag = (flag: string): boolean => argv.includes(flag);
const getArg = (prefix: string): string | undefined => {
  const found = argv.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : undefined;
};

const demoHarnessMode = hasFlag('--demo-week1-harness');
const appMode = hasFlag('--app') || process.env.BATONPASS_APP_BUNDLE === '1';
const noInitialWindow = hasFlag('--no-initial-window');
const modeArg = getArg('--mode=') ?? (demoHarnessMode || hasFlag('--start-quote-demo') ? 'quote' : 'default');
const realWebMode = appMode || modeArg === 'real-web';
const policyModeArg = getArg('--policy-mode=');
const explicitPolicyFlag =
  hasFlag('--strict') || hasFlag('--open-web') || policyModeArg !== undefined;
const explicitSitesArg = getArg('--sites=');
const VALID_REAL_WEB_SITES = new Set<RealWebSiteId>(['github', 'notion', 'figma']);

let tmpUserDataDir: string | null = null;
let privateSocketDir: string | null = null;
let singleInstanceAcquired = true;

if (appMode) {
  // Fixed private ~/.batonpass/app-userdata (0700) so app.requestSingleInstanceLock() works reliably (#93 #1)
  const fixedUserDataDir = ensureSecureAppUserDataDir();
  app.setPath('userData', fixedUserDataDir);
  singleInstanceAcquired = app.requestSingleInstanceLock();
  if (!singleInstanceAcquired) {
    // Another BatonPass.app instance is already running; exit immediately without touching live.json
    app.exit(0);
  }
}

const persistedAppConfig = appMode && singleInstanceAcquired ? readAppConfig() : null;
const realWebPolicyMode: SeatPolicyMode = explicitPolicyFlag
  ? hasFlag('--strict') || policyModeArg === 'strict'
    ? 'strict'
    : 'open-web'
  : (persistedAppConfig?.policyMode ?? 'open-web');

const sitesSource = explicitSitesArg ?? (persistedAppConfig ? persistedAppConfig.sites.join(',') : 'github,notion,figma');
const realWebSites: RealWebSiteId[] = sitesSource
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter((s): s is RealWebSiteId => VALID_REAL_WEB_SITES.has(s as RealWebSiteId));
if (realWebMode && realWebSites.length === 0) {
  realWebSites.push('github', 'notion', 'figma');
}
const startQuoteDemo = !realWebMode && (hasFlag('--start-quote-demo') || demoHarnessMode);
const useTempUserData = !appMode && (hasFlag('--temp-userdata') || demoHarnessMode || realWebMode);
const explicitQuoteOrigin = getArg('--quote-origin=');
const explicitSocket = getArg('--socket=');
const envToken = process.env.BATONPASS_IPC_TOKEN?.trim() || undefined;
const cliToken = getArg('--token=');
if (!envToken && cliToken) {
  console.error(
    '[batonpass] WARNING: --token= CLI flag exposes secret in process list; prefer BATONPASS_IPC_TOKEN env',
  );
}
const explicitToken = envToken ?? cliToken;
const principalId = getArg('--principal=') ?? 'agent-default';

if (useTempUserData) {
  tmpUserDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-userdata-'));
  fs.chmodSync(tmpUserDataDir, 0o700);
  app.setPath('userData', tmpUserDataDir);
}

function ensurePrivateSocketDir(): string {
  if (!privateSocketDir) {
    privateSocketDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bp-run-'));
    fs.chmodSync(privateSocketDir, 0o700);
  }
  return privateSocketDir;
}

// Prevent Electron from popping up blocking native modal dialogs on unexpected errors
process.on('uncaughtException', (err) => {
  console.error('[batonpass] uncaughtException:', err instanceof Error ? err.stack ?? err.message : err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[batonpass] unhandledRejection:', reason instanceof Error ? reason.stack ?? reason.message : reason);
});

// Mode 5 UA sanitization BEFORE app.whenReady() (strips Electron token globally)
const uaProfile = buildChromeUserAgentProfile();
app.userAgentFallback = uaProfile.userAgent;

// Mandatory startup security & process-sharing flags BEFORE app.whenReady()
app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1');
app.commandLine.appendSwitch('disable-quic');
app.commandLine.appendSwitch('process-per-site');
registerPrivilegedSchemes();
if (!appMode) {
  // Non-app CLI / demo / test runs stay off the Dock; --app keeps both Dock icon and menu-bar Tray (#130)
  app.dock?.hide();
}
app.on('window-all-closed', () => {
  // Keep BatonPass background host alive when seats close
});

async function main(): Promise<void> {
  await app.whenReady();

  // Day-1 default-deny on defaultSession + register trusted `batonpass://ui/*` scheme
  installTrustedUiProtocolAndDefaultGuard();
  await lockDownDefaultSessionProxy();

  let quoteServer: QuoteServerHandle | null = null;
  if (startQuoteDemo) {
    quoteServer = await startQuoteServer(0);
  }

  const quoteOrigin = quoteServer?.origin ?? explicitQuoteOrigin;
  const policyConfig = realWebMode
    ? realWebPolicyMode === 'strict'
      ? createRealWebPolicy(realWebSites)
      : createOpenWebPolicy({ sitePacks: realWebSites })
    : quoteOrigin
      ? createQuoteDemoPolicy(quoteOrigin, 'quote-demo-v1')
      : createDefaultDenyPolicy('deny-all-v1');

  let upstreamProxyInfo: (L4UpstreamProxyConfig & { source: string }) | null = null;
  let upstreamProxyConfig: L4UpstreamProxyConfig | undefined;
  if (realWebMode) {
    upstreamProxyInfo = detectUpstreamProxy();
    upstreamProxyConfig = {
      mode: upstreamProxyInfo.mode,
      ...(upstreamProxyInfo.host ? { host: upstreamProxyInfo.host } : {}),
      ...(upstreamProxyInfo.port ? { port: upstreamProxyInfo.port } : {}),
      ...(upstreamProxyInfo.allowClashTunResolvedFakeIp !== undefined
        ? { allowClashTunResolvedFakeIp: upstreamProxyInfo.allowClashTunResolvedFakeIp }
        : {}),
    };
    console.error(
      `[batonpass] real-web mode: policyMode=${policyConfig.mode ?? 'strict'} sites=${realWebSites.join(',')} upstream=${upstreamProxyInfo.mode}${
        upstreamProxyInfo.host ? `://${upstreamProxyInfo.host}:${upstreamProxyInfo.port}` : ''
      }${upstreamProxyInfo.allowClashTunResolvedFakeIp ? '+clash-tun' : ''} (source=${upstreamProxyInfo.source})`,
    );
  }

  let seatManager: SeatManager | null = null;
  let trayHost: BatonPassTrayHost | null = null;
  let vmManager: VmManager | null = null;
  const pushMergedTraySummary = () => {
    const vmSummary = vmManager?.getSummaryForTray();
    if (seatManager && vmSummary) {
      seatManager.setVmFolderChangeBadge(vmSummary.folderChangedCount);
    }
    if (!trayHost || !seatManager) return;
    const seatSummary = seatManager.getTraySummary();
    trayHost.update({
      ...seatSummary,
      ...(vmSummary
        ? {
            vmState: vmSummary.state,
            vmWindowMode: vmSummary.windowMode,
            vmFolderChangedCount: vmSummary.folderChangedCount,
          }
        : {}),
    });
  };
  if (realWebMode) {
    vmManager = new VmManager({
      workspaceRoot: process.env.BATONPASS_WORKSPACE_ROOT,
      principalId,
      onSummaryChange: () => pushMergedTraySummary(),
      onDisplaySnapshotChange: (snapshot) => {
        seatManager?.updateVmDisplaySnapshot(snapshot);
      },
      onRequestActivateMacosSurface: () => {
        void seatManager?.activateMacosSurface({ revealWindow: true });
      },
      onRequestRestoreHostFocus: () => {
        void seatManager?.restoreHostFocusIfIdle();
      },
      isTrustedGlassSender: (senderId, senderFrame) =>
        Boolean(seatManager?.isTrustedGlassMainFrame(senderId, senderFrame)),
    });
    vmManager.installIpcHandlers();
  }
  const l4Host = new L4GateHost({
    onUnexpectedExit: (code) => {
      console.error(`[batonpass] L4 gate worker exited unexpectedly (code=${code}); pausing all seats fail-closed`);
      seatManager?.handleL4WorkerDied(code);
    },
  });
  const l4Ready = await l4Host.start('127.0.0.1', 0, upstreamProxyConfig);

  seatManager = new SeatManager({
    l4Host,
    policyConfig,
    maxConcurrentSeats: 8,
    windowSize: realWebMode
      ? { width: REAL_WEB_GLASS_WIDTH, height: REAL_WEB_GLASS_HEIGHT }
      : { width: DEFAULT_GLASS_WIDTH, height: DEFAULT_GLASS_HEIGHT },
    uaProfile,
    ...(vmManager
      ? {
          vmBridge: vmManager.getAgentBridge(),
          onOpenVmStudio: () => void vmManager?.openStudioWindow(),
          onVmUiAction: (action) => void vmManager?.handleGlassVmAction(action),
          onOpenVmMoreMenu: (win, anchor) => vmManager?.popupVmMoreMenu(win, anchor),
          onDockViewportChange: (ev) => vmManager?.syncDockFrameFromHost(ev),
        }
      : {}),
    ...(appMode
      ? {
          onTraySummaryChange: () => pushMergedTraySummary(),
        }
      : {}),
  });
  seatManager.installHostHandlers();
  if (vmManager) {
    seatManager.updateVmDisplaySnapshot(vmManager.getGlassVmDisplaySnapshot());
  }

  const socketPath = explicitSocket ?? path.join(ensurePrivateSocketDir(), 'ipc.sock');
  const ipcServer = new BatonPassIpcServer({
    socketPath,
    backend: seatManager,
  });
  const token = ipcServer.issuePrincipalToken(principalId, explicitToken);
  await ipcServer.start();

  let bridgeEntry: string | undefined;
  try {
    bridgeEntry = require.resolve('@batonpass/core/mcp-stdio-bridge');
  } catch {
    if (process.env.BATONPASS_WORKSPACE_ROOT) {
      bridgeEntry = path.join(
        process.env.BATONPASS_WORKSPACE_ROOT,
        'packages',
        'core',
        'dist',
        'mcp-stdio-bridge.js',
      );
    }
  }

  let harnessServer: DemoHarnessServer | null = null;
  if (demoHarnessMode) {
    const harnessSock = path.join(ensurePrivateSocketDir(), 'harness.sock');
    harnessServer = await startDemoHarnessServer({
      socketPath: harnessSock,
      seatManager,
      l4Host,
      quoteServer,
    });
  }

  let shuttingDown = false;
  const cleanupHostResources = async () => {
    try { trayHost?.destroy(); } catch {}
    trayHost = null;
    if (appMode) {
      try { removeVerifiedLiveState(process.pid); } catch {}
    }
    try { await harnessServer?.stop(); } catch {}
    try { await ipcServer.stop(); } catch {}
    try { await vmManager?.shutdown(); } catch {}
    try { await seatManager?.closeAllSeats(); } catch {}
    try { await l4Host.shutdown(); } catch {}
    try { await quoteServer?.close(); } catch {}
    if (privateSocketDir) {
      try { fs.rmSync(privateSocketDir, { recursive: true, force: true }); } catch {}
    }
    if (tmpUserDataDir) {
      try { fs.rmSync(tmpUserDataDir, { recursive: true, force: true }); } catch {}
    }
  };

  const shutdown = async (exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    await cleanupHostResources();
    app.exit(exitCode);
  };

  const restartApp = async (nextPolicyMode?: SeatPolicyMode) => {
    if (shuttingDown) return;
    shuttingDown = true;
    const targetPolicyMode = nextPolicyMode ?? (policyConfig.mode ?? 'open-web');
    if (nextPolicyMode) {
      try {
        writeAppConfig({ policyMode: targetPolicyMode, sites: realWebSites });
      } catch (err) {
        console.error('[batonpass] failed to persist config.json:', err instanceof Error ? err.message : err);
      }
    }
    await cleanupHostResources();
    try {
      app.releaseSingleInstanceLock();
    } catch {}
    app.relaunch({
      args: buildRelaunchArgs(process.argv, targetPolicyMode, {
        isAppBundle: process.env.BATONPASS_APP_BUNDLE === '1',
      }),
    });
    app.exit(0);
  };

  process.once('SIGINT', () => void shutdown(0));
  process.once('SIGTERM', () => void shutdown(0));
  if (appMode) {
    app.on('before-quit', (ev) => {
      if (!shuttingDown) {
        ev.preventDefault();
        void shutdown(0);
      }
    });
  }

  if (appMode) {
    writeVerifiedLiveState({
      pid: process.pid,
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      mode: 'real-web',
      policyMode: policyConfig.mode ?? 'open-web',
      sites: realWebSites,
      upstreamProxy: upstreamProxyInfo ? { ...upstreamProxyInfo } : null,
      socketPath,
      token,
      principalId,
      l4Host: l4Ready.host,
      l4Port: l4Ready.port,
      l4Pid: l4Ready.pid,
      policyVersion: policyConfig.policyVersion,
      quoteOrigin: null,
      quoteUrl: null,
      ...(bridgeEntry ? { bridgeEntry } : {}),
      appBundle: process.env.BATONPASS_APP_BUNDLE === '1',
      startedAt: Date.now(),
    });
    seatManager.setMcpReady(true);

    const mcpConfigJson = buildMcpClientConfigJson({
      bridgeEntryPath: bridgeEntry ?? '@batonpass/core/mcp-stdio-bridge',
    });

    const initVm = vmManager?.getSummaryForTray();
    if (initVm) {
      seatManager.setVmFolderChangeBadge(initVm.folderChangedCount);
    }
    trayHost = new BatonPassTrayHost({
      initialSummary: {
        ...seatManager.getTraySummary(),
        ...(initVm
          ? {
              vmState: initVm.state,
              vmWindowMode: initVm.windowMode,
              vmFolderChangedCount: initVm.folderChangedCount,
            }
          : {}),
      },
      mcpConfigJson,
      onSetDisplayMode: (mode) => {
        if (!seatManager) return;
        if (mode === 'full') {
          void seatManager.revealOrOpenGlassWindow();
        } else {
          void seatManager.setDisplayMode(mode);
        }
      },
      onToggleGlassPinned: (pinned) => {
        seatManager?.setGlassAlwaysOnTop(pinned);
      },
      onNewTab: (url) => {
        void seatManager?.openQuickTab(url);
      },
      onShowMacosTab: () => {
        void seatManager?.activateMacosSurface({ revealWindow: true });
      },
      onOpenVmStudio: () => {
        void vmManager?.openStudioWindow();
      },
      onVmQuickAction: (action) => {
        void vmManager?.handleTrayQuickAction(action);
      },
      onSwitchPolicyMode: (nextMode) => {
        void restartApp(nextMode);
      },
      onRestart: () => {
        void restartApp();
      },
      onQuit: () => {
        void shutdown(0);
      },
    });

    app.on('second-instance', () => {
      void seatManager?.revealOrOpenGlassWindow();
    });
    app.on('activate', () => {
      void seatManager?.revealOrOpenGlassWindow();
    });

    if (!noInitialWindow) {
      void seatManager.openQuickTab().catch((err) => {
        console.error(
          '[batonpass] failed to open initial glass seat:',
          err instanceof Error ? err.message : err,
        );
      });
    }
  }

  // Emit single structured readiness JSON line on stdout for external MCP / E2E orchestrators.
  // In --app mode, NEVER print bearer token to stdout (clients discover it strictly via 0600 ~/.batonpass/live.json).
  process.stdout.write(
    JSON.stringify({
      event: 'batonpass_ready',
      pid: process.pid,
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      socketPath,
      ...(appMode ? { appMode: true } : { token }),
      principalId,
      l4Host: l4Ready.host,
      l4Port: l4Ready.port,
      l4Pid: l4Ready.pid,
      mode: realWebMode ? 'real-web' : startQuoteDemo ? 'quote' : 'default',
      policyMode: policyConfig.mode ?? 'strict',
      ...(realWebMode ? { sites: realWebSites, upstreamProxy: upstreamProxyInfo } : {}),
      policyVersion: policyConfig.policyVersion,
      quoteOrigin: quoteOrigin ?? null,
      quoteUrl: quoteServer?.quoteUrl ?? null,
      ...(harnessServer ? { harnessSocketPath: harnessServer.socketPath, harnessToken: harnessServer.token } : {}),
    }) + '\n',
  );
}

if (singleInstanceAcquired) {
  main().catch((err) => {
    console.error('[batonpass] fatal startup error:', err instanceof Error ? err.stack ?? err.message : err);
    if (appMode) {
      try { removeVerifiedLiveState(process.pid); } catch {}
    }
    if (privateSocketDir) {
      try { fs.rmSync(privateSocketDir, { recursive: true, force: true }); } catch {}
    }
    if (tmpUserDataDir) {
      try { fs.rmSync(tmpUserDataDir, { recursive: true, force: true }); } catch {}
    }
    app.exit(1);
  });
}
