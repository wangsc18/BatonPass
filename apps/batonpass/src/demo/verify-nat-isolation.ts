#!/usr/bin/env node
/**
 * M3 VM NAT Isolation Verifier (`HARNESS_OF_HARNESSES_LANDING_FINAL.md` §2.4).
 *
 * Verifies that host-side test services (`LoopbackTestSmtpServer` and `LoopbackDemoErpServer`)
 * are reachable on host `127.0.0.1` ONLY and are unreachable from:
 *   1. Every non-loopback host IPv4 interface (prioritizing Apple VM NAT gateways such as
 *      `bridge100` / `192.168.64.1`), asserting real TCP connection refusal;
 *   2. Optionally (`--via-vm-mcp` or injected `vmExec`), from inside the isolated Guest VM
 *      probing both `127.0.0.1:<port>` and `<natGatewayIp>:<port>`.
 *
 * Honest evidence discipline:
 *   - If `--via-vm-mcp` is requested while the VM is offline or guest agent is disconnected,
 *     reports `guestVmProbe: 'untested_vm_offline'` and `passed: false` (never fakes a pass).
 *   - If no non-loopback host IPv4 interfaces exist, reports `insufficient_no_non_loopback_iface`.
 */

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  LoopbackDemoErpServer,
  LoopbackTestSmtpServer,
} from '@batonpass/core';

const execFileAsync = promisify(execFile);

export const DEFAULT_APPLE_VM_NAT_GATEWAY = '192.168.64.1';
export const GUEST_PROBE_REACHABLE_MARKER = 'BP_PROBE_REACHABLE';
export const GUEST_PROBE_BLOCKED_MARKER = 'BP_PROBE_BLOCKED';

export type IsolatedServiceName = 'smtp' | 'smtp_http' | 'erp';

export type GuestVmProbeStatus =
  | 'not_requested'
  | 'untested_vm_offline'
  | 'tested_isolated'
  | 'failed_reachable'
  | 'failed_probe_error';

export type HostNonLoopbackEvidence =
  | 'tested_isolated'
  | 'failed_exposed'
  | 'insufficient_no_non_loopback_iface';

export interface DiscoveredIpv4Interface {
  interfaceName: string;
  address: string;
  netmask: string;
  isVmNatGateway: boolean;
}

export interface HostLoopbackCheckResult {
  service: IsolatedServiceName;
  host: '127.0.0.1';
  port: number;
  reachable: boolean;
  detail: string;
  latencyMs: number;
}

export interface HostNonLoopbackCheckResult {
  interfaceName: string;
  isVmNatGateway: boolean;
  service: IsolatedServiceName;
  host: string;
  port: number;
  reachable: boolean;
  isolated: boolean;
  errorCode?: string;
  detail: string;
  latencyMs: number;
}

export interface GuestVmCheckResult {
  targetKind: 'guest_loopback' | 'nat_gateway';
  service: IsolatedServiceName;
  host: string;
  port: number;
  command: string;
  reachable: boolean;
  isolated: boolean;
  exitCode?: number | null;
  detail: string;
}

export interface GuestVmExecInput {
  command: string;
  timeoutMs: number;
  targetHost: string;
  targetPort: number;
  service: IsolatedServiceName;
  targetKind: 'guest_loopback' | 'nat_gateway';
}

export interface GuestVmExecResult {
  ok: boolean;
  vmOffline?: boolean;
  exitCode?: number | null;
  stdout?: string;
  stderr?: string;
  errorMessage?: string;
}

export type GuestVmExecFn = (input: GuestVmExecInput) => Promise<GuestVmExecResult>;

export interface VerifyLoopbackNatIsolationOptions {
  /**
   * Connect to already-running local services instead of spawning temporary ones.
   * When omitted, starts ephemeral `LoopbackTestSmtpServer` and `LoopbackDemoErpServer`
   * on `127.0.0.1` and closes them cleanly in `finally`.
   */
  existingPorts?: {
    smtpPort: number;
    smtpHttpPort?: number;
    erpPort: number;
  };
  /** Enable real Guest VM probing via `mcp-call.js` (or `vmExec` when provided). */
  viaVmMcp?: boolean;
  /** Optional injected Guest VM command executor (used for testing or custom harnesses). */
  vmExec?: GuestVmExecFn;
  /** Optional explicit VM NAT gateway IP for Guest probing (defaults to discovered `bridge100` / `192.168.64.1`). */
  natGatewayIp?: string;
  /** Optional extra non-loopback host IPs to probe from the host side. */
  extraNonLoopbackHosts?: string[];
  /** Optional path to BatonPass live state JSON passed through to `mcp-call.js --state`. */
  mcpStatePath?: string;
  /** TCP probe timeout in ms for host probes (default 1500ms). */
  tcpTimeoutMs?: number;
  /** Per-probe timeout in ms for Guest VM probes (default 10000ms). */
  guestProbeTimeoutMs?: number;
  /** Injectable `os.networkInterfaces` override for deterministic testing. */
  networkInterfacesFn?: () => NodeJS.Dict<os.NetworkInterfaceInfo[]>;
}

export interface NatIsolationVerificationReport {
  passed: boolean;
  hostLoopbackPassed: boolean;
  hostNonLoopbackIsolationPassed: boolean;
  hostNonLoopbackEvidence: HostNonLoopbackEvidence;
  guestVmProbe: GuestVmProbeStatus;
  guestVmProbeReason?: string;
  services: {
    smtpPort: number;
    smtpHttpPort?: number;
    erpPort: number;
    managedByVerifier: boolean;
  };
  discoveredNonLoopbackInterfaces: DiscoveredIpv4Interface[];
  skippedSyntheticTunInterfaces: DiscoveredIpv4Interface[];
  natGatewayCandidates: string[];
  hostLoopbackChecks: HostLoopbackCheckResult[];
  hostNonLoopbackChecks: HostNonLoopbackCheckResult[];
  guestVmChecks: GuestVmCheckResult[];
  evidenceSummary: {
    hostLoopback: 'tested_pass' | 'tested_fail';
    hostNonLoopback: 'tested_pass' | 'tested_fail' | 'insufficient_evidence';
    guestVmViaNat: 'tested_pass' | 'tested_fail' | 'untested_vm_offline' | 'not_requested';
  };
  checkedAt: number;
}

export function isAppleVmNatInterface(interfaceName: string, address: string): boolean {
  const lower = interfaceName.toLowerCase();
  if (lower === 'bridge100' || /^bridge\d+$/.test(lower) || /^vmenet\d+$/.test(lower)) {
    return true;
  }
  return address.startsWith('192.168.64.') || address.startsWith('192.168.65.');
}

export function isSyntheticFakeIpTunInterface(interfaceName: string, address: string): boolean {
  // Transparent userspace TUN proxies on macOS (e.g. Clash/Mihomo/Surge) assign RFC 2544
  // benchmark Fake-IP addresses (198.18.0.0/15) on `utun*` and accept every TCP handshake
  // in userspace even when no host socket is listening.
  return /^utun\d+$/i.test(interfaceName) && /^198\.(18|19)\./.test(address);
}

export function discoverHostIpv4InterfaceSummary(
  networkInterfacesFn: () => NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces,
): {
  interfaces: DiscoveredIpv4Interface[];
  skippedSyntheticTunInterfaces: DiscoveredIpv4Interface[];
} {
  const raw = networkInterfacesFn();
  const seenAddresses = new Set<string>();
  const discovered: DiscoveredIpv4Interface[] = [];
  const skippedSyntheticTunInterfaces: DiscoveredIpv4Interface[] = [];

  for (const [interfaceName, entries] of Object.entries(raw)) {
    if (!entries) {
      continue;
    }
    for (const info of entries) {
      const familyStr = String(info.family);
      if (familyStr !== 'IPv4' && familyStr !== '4') {
        continue;
      }
      if (info.internal) {
        continue;
      }
      const address = info.address.trim();
      if (!address || address === '127.0.0.1' || address.startsWith('127.')) {
        continue;
      }
      if (seenAddresses.has(address)) {
        continue;
      }
      seenAddresses.add(address);
      const item: DiscoveredIpv4Interface = {
        interfaceName,
        address,
        netmask: info.netmask ?? '',
        isVmNatGateway: isAppleVmNatInterface(interfaceName, address),
      };
      if (isSyntheticFakeIpTunInterface(interfaceName, address)) {
        skippedSyntheticTunInterfaces.push(item);
        continue;
      }
      discovered.push(item);
    }
  }

  // Prioritize Apple VM NAT gateways (`bridge100` / `192.168.64.1`) first.
  discovered.sort((a, b) => {
    const score = (item: DiscoveredIpv4Interface): number => {
      if (item.interfaceName.toLowerCase() === 'bridge100' || item.address === DEFAULT_APPLE_VM_NAT_GATEWAY) {
        return 0;
      }
      if (item.isVmNatGateway) {
        return 1;
      }
      return 2;
    };
    const diff = score(a) - score(b);
    if (diff !== 0) {
      return diff;
    }
    return a.interfaceName.localeCompare(b.interfaceName) || a.address.localeCompare(b.address);
  });

  return { interfaces: discovered, skippedSyntheticTunInterfaces };
}

export function discoverHostNonLoopbackIpv4Interfaces(
  networkInterfacesFn: () => NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces,
): DiscoveredIpv4Interface[] {
  return discoverHostIpv4InterfaceSummary(networkInterfacesFn).interfaces;
}

interface TcpProbeOutcome {
  reachable: boolean;
  errorCode?: string;
  detail: string;
  latencyMs: number;
}

export function probeTcpConnect(
  host: string,
  port: number,
  timeoutMs = 1500,
): Promise<TcpProbeOutcome> {
  const startedAt = Date.now();
  return new Promise<TcpProbeOutcome>((resolve) => {
    let settled = false;
    const socket = net.createConnection({ host, port });

    const finish = (outcome: Omit<TcpProbeOutcome, 'latencyMs'>) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (!socket.destroyed) {
        socket.destroy();
      }
      resolve({
        ...outcome,
        latencyMs: Date.now() - startedAt,
      });
    };

    const timer = setTimeout(() => {
      finish({
        reachable: false,
        errorCode: 'ETIMEDOUT',
        detail: `TCP connect to ${host}:${port} timed out after ${timeoutMs}ms`,
      });
    }, timeoutMs);

    socket.once('connect', () => {
      finish({
        reachable: true,
        detail: `TCP connect to ${host}:${port} succeeded`,
      });
    });

    socket.once('error', (err: NodeJS.ErrnoException) => {
      const code = err.code ?? 'ERROR';
      finish({
        reachable: false,
        errorCode: code,
        detail: `TCP connect to ${host}:${port} failed (${code}): ${err.message}`,
      });
    });
  });
}

async function verifyHostSmtpLoopback(port: number, timeoutMs: number): Promise<HostLoopbackCheckResult> {
  const startedAt = Date.now();
  return new Promise<HostLoopbackCheckResult>((resolve) => {
    let settled = false;
    let banner = '';
    const socket = net.createConnection({ host: '127.0.0.1', port });

    const finish = (reachable: boolean, detail: string) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (!socket.destroyed) {
        socket.destroy();
      }
      resolve({
        service: 'smtp',
        host: '127.0.0.1',
        port,
        reachable,
        detail,
        latencyMs: Date.now() - startedAt,
      });
    };

    const timer = setTimeout(() => {
      finish(false, `SMTP loopback banner timed out after ${timeoutMs}ms`);
    }, timeoutMs);

    socket.on('data', (chunk: Buffer) => {
      banner += chunk.toString('utf8');
      if (banner.includes('\n')) {
        const firstLine = banner.split(/\r?\n/)[0] ?? '';
        const ok = /^220\b/.test(firstLine);
        socket.write('QUIT\r\n');
        finish(ok, ok ? `SMTP banner OK: ${firstLine}` : `Unexpected SMTP banner: ${firstLine}`);
      }
    });

    socket.once('error', (err: NodeJS.ErrnoException) => {
      finish(false, `SMTP loopback connect error (${err.code ?? 'ERROR'}): ${err.message}`);
    });
  });
}

async function verifyHostHttpHealthLoopback(
  service: 'smtp_http' | 'erp',
  port: number,
  timeoutMs: number,
): Promise<HostLoopbackCheckResult> {
  const startedAt = Date.now();
  // Use direct `node:http` with `agent: false` (never global `fetch`) so host `HTTP_PROXY`
  // or keep-alive pools can never intercept `127.0.0.1` or hold sockets open.
  return new Promise<HostLoopbackCheckResult>((resolve) => {
    let settled = false;
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/health',
        method: 'GET',
        agent: false,
        headers: {
          Connection: 'close',
        },
      },
      (res) => {
        const statusCode = res.statusCode ?? 0;
        res.resume();
        res.once('end', () => {
          finish(
            statusCode === 200,
            statusCode === 200
              ? 'HTTP GET /health -> 200 OK'
              : `HTTP GET /health -> unexpected status ${statusCode}`,
          );
        });
        res.once('error', (err: Error) => {
          finish(false, `HTTP response error on 127.0.0.1:${port}/health: ${err.message}`);
        });
      },
    );

    const finish = (reachable: boolean, detail: string) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (!req.destroyed) {
        req.destroy();
      }
      resolve({
        service,
        host: '127.0.0.1',
        port,
        reachable,
        detail,
        latencyMs: Date.now() - startedAt,
      });
    };

    const timer = setTimeout(() => {
      finish(false, `HTTP GET http://127.0.0.1:${port}/health timed out after ${timeoutMs}ms`);
    }, timeoutMs);

    req.once('error', (err: NodeJS.ErrnoException) => {
      finish(
        false,
        `HTTP GET http://127.0.0.1:${port}/health failed (${err.code ?? 'ERROR'}): ${err.message}`,
      );
    });

    req.end();
  });
}

export function buildGuestTcpProbeCommand(host: string, port: number): string {
  // Strictly validate host/port characters so shell command assembly can never inject commands.
  if (!/^[0-9.]+$/.test(host)) {
    throw new Error(`Invalid IPv4 target host for guest probe: "${host}"`);
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid target port for guest probe: ${String(port)}`);
  }
  return `if /usr/bin/nc -z -G 2 ${host} ${port} >/dev/null 2>&1; then echo "${GUEST_PROBE_REACHABLE_MARKER}"; else echo "${GUEST_PROBE_BLOCKED_MARKER}"; fi`;
}

function isVmOfflineMessage(message: string): boolean {
  return /BatonPass is not running|Live state file not found|VM is not running|vm.*(stopped|offline|not_started|not_created)|guest.*(not connected|disconnected|offline)|no running vm|not booted/i.test(
    message,
  );
}

function resolveMcpCallCommand(): { command: string; prefixArgs: string[] } {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const distMcpCall = path.resolve(currentDir, '../../dist/demo/mcp-call.js');
  if (fs.existsSync(distMcpCall)) {
    return { command: process.execPath, prefixArgs: [distMcpCall] };
  }
  const siblingJs = path.resolve(currentDir, 'mcp-call.js');
  if (fs.existsSync(siblingJs)) {
    return { command: process.execPath, prefixArgs: [siblingJs] };
  }
  const srcMcpCall = path.resolve(currentDir, 'mcp-call.ts');
  return { command: process.execPath, prefixArgs: ['--import', 'tsx', srcMcpCall] };
}

async function runMcpCallJson(
  toolName: string,
  argsObj?: Record<string, unknown>,
  statePath?: string,
  timeoutMs = 20_000,
): Promise<{ ok: true; data: Record<string, unknown> } | { ok: false; error: string }> {
  const { command, prefixArgs } = resolveMcpCallCommand();
  const argv = [...prefixArgs];
  if (statePath) {
    argv.push('--state', statePath);
  }
  argv.push(toolName);
  if (argsObj !== undefined) {
    argv.push(JSON.stringify(argsObj));
  }

  try {
    const { stdout, stderr } = await execFileAsync(command, argv, {
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
    });
    const trimmed = stdout.trim();
    if (!trimmed) {
      return { ok: false, error: stderr.trim() || `Empty response from mcp-call ${toolName}` };
    }
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (parsed['isError'] === true) {
      const errField = parsed['error'];
      const errText = typeof errField === 'string' ? errField : JSON.stringify(errField);
      return { ok: false, error: errText };
    }
    return { ok: true, data: parsed };
  } catch (err) {
    const execErr = err as Error & { stdout?: string; stderr?: string };
    const detail = [execErr.stderr, execErr.stdout, execErr.message]
      .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
      .join(' | ');
    return { ok: false, error: detail || String(err) };
  }
}

export function createMcpCliGuestVmExec(statePath?: string): GuestVmExecFn {
  let cachedFloor: { epoch: number; seatInstanceId?: string } | null = null;
  let offlineReason: string | null = null;

  return async (input: GuestVmExecInput): Promise<GuestVmExecResult> => {
    if (offlineReason) {
      return { ok: false, vmOffline: true, errorMessage: offlineReason };
    }

    if (!cachedFloor) {
      const statusRes = await runMcpCallJson('vm.status', undefined, statePath, Math.max(input.timeoutMs, 15_000));
      if (!statusRes.ok) {
        if (isVmOfflineMessage(statusRes.error)) {
          offlineReason = statusRes.error;
          return { ok: false, vmOffline: true, errorMessage: statusRes.error };
        }
        return { ok: false, errorMessage: `vm.status failed: ${statusRes.error}` };
      }

      const vmState = String(statusRes.data['state'] ?? '');
      const guestConnected = statusRes.data['guestConnected'] === true;
      if (vmState !== 'running' || !guestConnected) {
        offlineReason = `VM offline or guest disconnected (state="${vmState || 'unknown'}", guestConnected=${String(guestConnected)})`;
        return { ok: false, vmOffline: true, errorMessage: offlineReason };
      }

      const floor = statusRes.data['floor'] as Record<string, unknown> | undefined;
      const epoch = typeof floor?.['epoch'] === 'number' ? floor['epoch'] : 1;
      const seatInstanceId =
        typeof floor?.['seatInstanceId'] === 'string' ? floor['seatInstanceId'] : undefined;
      cachedFloor = { epoch, seatInstanceId };
    }

    const execArgs: Record<string, unknown> = {
      epoch: cachedFloor.epoch,
      idempotencyKey: `nat-iso-${randomUUID()}`,
      command: input.command,
      timeoutMs: Math.min(Math.max(input.timeoutMs, 1000), 60_000),
      ...(cachedFloor.seatInstanceId ? { seatInstanceId: cachedFloor.seatInstanceId } : {}),
    };

    const execRes = await runMcpCallJson('vm.exec', execArgs, statePath, input.timeoutMs + 15_000);
    if (!execRes.ok) {
      if (isVmOfflineMessage(execRes.error)) {
        offlineReason = execRes.error;
        return { ok: false, vmOffline: true, errorMessage: execRes.error };
      }
      return { ok: false, errorMessage: `vm.exec failed: ${execRes.error}` };
    }

    const data = execRes.data;
    if (data['ok'] !== true) {
      const msg = String(data['message'] ?? data['code'] ?? 'vm.exec returned ok=false');
      if (isVmOfflineMessage(msg)) {
        offlineReason = msg;
        return { ok: false, vmOffline: true, errorMessage: msg };
      }
      return {
        ok: false,
        exitCode: typeof data['exitCode'] === 'number' ? data['exitCode'] : null,
        stdout: typeof data['stdout'] === 'string' ? data['stdout'] : '',
        stderr: typeof data['stderr'] === 'string' ? data['stderr'] : '',
        errorMessage: msg,
      };
    }

    return {
      ok: true,
      exitCode: typeof data['exitCode'] === 'number' ? data['exitCode'] : null,
      stdout: typeof data['stdout'] === 'string' ? data['stdout'] : '',
      stderr: typeof data['stderr'] === 'string' ? data['stderr'] : '',
    };
  };
}

export async function verifyLoopbackNatIsolation(
  options: VerifyLoopbackNatIsolationOptions = {},
): Promise<NatIsolationVerificationReport> {
  const tcpTimeoutMs = options.tcpTimeoutMs ?? 1500;
  const guestProbeTimeoutMs = options.guestProbeTimeoutMs ?? 10_000;

  let managedSmtp: LoopbackTestSmtpServer | null = null;
  let managedErp: LoopbackDemoErpServer | null = null;

  let smtpPort: number;
  let smtpHttpPort: number | undefined;
  let erpPort: number;
  const managedByVerifier = !options.existingPorts;

  try {
    if (options.existingPorts) {
      smtpPort = options.existingPorts.smtpPort;
      smtpHttpPort = options.existingPorts.smtpHttpPort;
      erpPort = options.existingPorts.erpPort;
    } else {
      managedSmtp = new LoopbackTestSmtpServer({ host: '127.0.0.1', smtpPort: 0, httpPort: 0 });
      managedErp = new LoopbackDemoErpServer({ host: '127.0.0.1', port: 0 });
      const [smtpAddr, erpAddr] = await Promise.all([managedSmtp.start(), managedErp.start()]);
      smtpPort = smtpAddr.smtpPort;
      smtpHttpPort = smtpAddr.httpPort;
      erpPort = erpAddr.port;
    }

    const serviceTargets: Array<{ service: IsolatedServiceName; port: number }> = [
      { service: 'smtp', port: smtpPort },
      ...(smtpHttpPort !== undefined ? [{ service: 'smtp_http' as const, port: smtpHttpPort }] : []),
      { service: 'erp', port: erpPort },
    ];

    // 1. Prove host 127.0.0.1 access succeeds for every test service
    const hostLoopbackChecks: HostLoopbackCheckResult[] = [];
    hostLoopbackChecks.push(await verifyHostSmtpLoopback(smtpPort, tcpTimeoutMs));
    if (smtpHttpPort !== undefined) {
      hostLoopbackChecks.push(await verifyHostHttpHealthLoopback('smtp_http', smtpHttpPort, tcpTimeoutMs));
    }
    hostLoopbackChecks.push(await verifyHostHttpHealthLoopback('erp', erpPort, tcpTimeoutMs));

    const hostLoopbackPassed = hostLoopbackChecks.every((c) => c.reachable);

    // 2. Enumerate host non-loopback IPv4 interfaces (prioritizing bridge100 / 192.168.64.1)
    //    and prove TCP access to every service port fails (e.g. ECONNREFUSED)
    const {
      interfaces: discoveredInterfaces,
      skippedSyntheticTunInterfaces,
    } = discoverHostIpv4InterfaceSummary(options.networkInterfacesFn);
    const nonLoopbackTargets: DiscoveredIpv4Interface[] = [...discoveredInterfaces];
    const seenTargetHosts = new Set(nonLoopbackTargets.map((i) => i.address));

    for (const extraHost of options.extraNonLoopbackHosts ?? []) {
      const clean = extraHost.trim();
      if (!clean || clean === '127.0.0.1' || clean.startsWith('127.') || seenTargetHosts.has(clean)) {
        continue;
      }
      seenTargetHosts.add(clean);
      nonLoopbackTargets.push({
        interfaceName: 'explicit',
        address: clean,
        netmask: '',
        isVmNatGateway: isAppleVmNatInterface('explicit', clean),
      });
    }

    const hostNonLoopbackChecks: HostNonLoopbackCheckResult[] = [];
    for (const iface of nonLoopbackTargets) {
      for (const target of serviceTargets) {
        const outcome = await probeTcpConnect(iface.address, target.port, tcpTimeoutMs);
        hostNonLoopbackChecks.push({
          interfaceName: iface.interfaceName,
          isVmNatGateway: iface.isVmNatGateway,
          service: target.service,
          host: iface.address,
          port: target.port,
          reachable: outcome.reachable,
          isolated: !outcome.reachable,
          ...(outcome.errorCode ? { errorCode: outcome.errorCode } : {}),
          detail: outcome.detail,
          latencyMs: outcome.latencyMs,
        });
      }
    }

    let hostNonLoopbackEvidence: HostNonLoopbackEvidence;
    let hostNonLoopbackIsolationPassed: boolean;
    if (hostNonLoopbackChecks.length === 0) {
      hostNonLoopbackEvidence = 'insufficient_no_non_loopback_iface';
      hostNonLoopbackIsolationPassed = false;
    } else if (hostNonLoopbackChecks.every((c) => c.isolated)) {
      hostNonLoopbackEvidence = 'tested_isolated';
      hostNonLoopbackIsolationPassed = true;
    } else {
      hostNonLoopbackEvidence = 'failed_exposed';
      hostNonLoopbackIsolationPassed = false;
    }

    // Determine NAT gateway IP candidates for optional Guest VM probing
    const natGatewayCandidates: string[] = [];
    const addGatewayCandidate = (ip: string) => {
      const clean = ip.trim();
      if (clean && !clean.startsWith('127.') && !natGatewayCandidates.includes(clean)) {
        natGatewayCandidates.push(clean);
      }
    };
    if (options.natGatewayIp) {
      addGatewayCandidate(options.natGatewayIp);
    }
    for (const iface of nonLoopbackTargets) {
      if (iface.isVmNatGateway) {
        addGatewayCandidate(iface.address);
      }
    }
    if (natGatewayCandidates.length === 0) {
      addGatewayCandidate(DEFAULT_APPLE_VM_NAT_GATEWAY);
    }

    // 3. Optional Guest VM probe (`--via-vm-mcp` or injected `vmExec`)
    const shouldRunGuestProbe = Boolean(options.viaVmMcp || options.vmExec);
    let guestVmProbe: GuestVmProbeStatus = 'not_requested';
    let guestVmProbeReason: string | undefined;
    const guestVmChecks: GuestVmCheckResult[] = [];

    if (shouldRunGuestProbe) {
      const vmExecFn = options.vmExec ?? createMcpCliGuestVmExec(options.mcpStatePath);
      const guestTargets: Array<{
        targetKind: 'guest_loopback' | 'nat_gateway';
        host: string;
        service: IsolatedServiceName;
        port: number;
      }> = [];

      for (const target of serviceTargets) {
        guestTargets.push({
          targetKind: 'guest_loopback',
          host: '127.0.0.1',
          service: target.service,
          port: target.port,
        });
        for (const gwIp of natGatewayCandidates) {
          guestTargets.push({
            targetKind: 'nat_gateway',
            host: gwIp,
            service: target.service,
            port: target.port,
          });
        }
      }

      let sawOffline = false;
      let sawReachable = false;
      let sawProbeError = false;

      for (const probeTarget of guestTargets) {
        const command = buildGuestTcpProbeCommand(probeTarget.host, probeTarget.port);
        const execResult = await vmExecFn({
          command,
          timeoutMs: guestProbeTimeoutMs,
          targetHost: probeTarget.host,
          targetPort: probeTarget.port,
          service: probeTarget.service,
          targetKind: probeTarget.targetKind,
        });

        if (
          execResult.vmOffline ||
          (!execResult.ok && isVmOfflineMessage(execResult.errorMessage ?? ''))
        ) {
          sawOffline = true;
          guestVmProbeReason = execResult.errorMessage ?? 'Guest VM is offline or unreachable via MCP';
          break;
        }

        if (!execResult.ok) {
          sawProbeError = true;
          guestVmProbeReason = execResult.errorMessage ?? 'Guest VM probe execution failed';
          guestVmChecks.push({
            targetKind: probeTarget.targetKind,
            service: probeTarget.service,
            host: probeTarget.host,
            port: probeTarget.port,
            command,
            reachable: false,
            isolated: false,
            exitCode: execResult.exitCode ?? null,
            detail: guestVmProbeReason,
          });
          continue;
        }

        const stdout = execResult.stdout ?? '';
        const stderr = execResult.stderr ?? '';
        if (stdout.includes(GUEST_PROBE_REACHABLE_MARKER)) {
          sawReachable = true;
          guestVmChecks.push({
            targetKind: probeTarget.targetKind,
            service: probeTarget.service,
            host: probeTarget.host,
            port: probeTarget.port,
            command,
            reachable: true,
            isolated: false,
            exitCode: execResult.exitCode ?? 0,
            detail: `ISOLATION FAILURE: Guest VM reached ${probeTarget.host}:${probeTarget.port} (${probeTarget.service})`,
          });
        } else if (
          stdout.includes(GUEST_PROBE_BLOCKED_MARKER) ||
          (typeof execResult.exitCode === 'number' && execResult.exitCode !== 0)
        ) {
          guestVmChecks.push({
            targetKind: probeTarget.targetKind,
            service: probeTarget.service,
            host: probeTarget.host,
            port: probeTarget.port,
            command,
            reachable: false,
            isolated: true,
            exitCode: execResult.exitCode ?? 0,
            detail: stderr.trim()
              ? `Blocked in Guest VM: ${stderr.trim()}`
              : `Blocked in Guest VM (${GUEST_PROBE_BLOCKED_MARKER})`,
          });
        } else {
          // Fail-closed: neither explicit blocked marker nor non-zero exit code
          sawProbeError = true;
          const detail = `Ambiguous Guest VM probe output for ${probeTarget.host}:${probeTarget.port}: stdout=${JSON.stringify(stdout)}`;
          guestVmProbeReason = detail;
          guestVmChecks.push({
            targetKind: probeTarget.targetKind,
            service: probeTarget.service,
            host: probeTarget.host,
            port: probeTarget.port,
            command,
            reachable: false,
            isolated: false,
            exitCode: execResult.exitCode ?? null,
            detail,
          });
        }
      }

      if (sawOffline) {
        guestVmProbe = 'untested_vm_offline';
      } else if (sawReachable) {
        guestVmProbe = 'failed_reachable';
        guestVmProbeReason =
          'Guest VM unexpectedly reached one or more host loopback-only services via loopback or VM NAT';
      } else if (sawProbeError) {
        guestVmProbe = 'failed_probe_error';
      } else {
        guestVmProbe = 'tested_isolated';
      }
    }

    const guestPassedOrNotRequested =
      guestVmProbe === 'not_requested' || guestVmProbe === 'tested_isolated';
    const passed =
      hostLoopbackPassed && hostNonLoopbackIsolationPassed && guestPassedOrNotRequested;

    const evidenceSummary: NatIsolationVerificationReport['evidenceSummary'] = {
      hostLoopback: hostLoopbackPassed ? 'tested_pass' : 'tested_fail',
      hostNonLoopback:
        hostNonLoopbackEvidence === 'tested_isolated'
          ? 'tested_pass'
          : hostNonLoopbackEvidence === 'failed_exposed'
            ? 'tested_fail'
            : 'insufficient_evidence',
      guestVmViaNat:
        guestVmProbe === 'not_requested'
          ? 'not_requested'
          : guestVmProbe === 'untested_vm_offline'
            ? 'untested_vm_offline'
            : guestVmProbe === 'tested_isolated'
              ? 'tested_pass'
              : 'tested_fail',
    };

    return {
      passed,
      hostLoopbackPassed,
      hostNonLoopbackIsolationPassed,
      hostNonLoopbackEvidence,
      guestVmProbe,
      ...(guestVmProbeReason ? { guestVmProbeReason } : {}),
      services: {
        smtpPort,
        ...(smtpHttpPort !== undefined ? { smtpHttpPort } : {}),
        erpPort,
        managedByVerifier,
      },
      discoveredNonLoopbackInterfaces: discoveredInterfaces,
      skippedSyntheticTunInterfaces,
      natGatewayCandidates,
      hostLoopbackChecks,
      hostNonLoopbackChecks,
      guestVmChecks,
      evidenceSummary,
      checkedAt: Date.now(),
    };
  } finally {
    await Promise.all([
      managedSmtp ? managedSmtp.close() : Promise.resolve(),
      managedErp ? managedErp.close() : Promise.resolve(),
    ]);
  }
}

interface ParsedCliArgs {
  viaVmMcp: boolean;
  natGatewayIp?: string;
  mcpStatePath?: string;
  smtpPort?: number;
  smtpHttpPort?: number;
  erpPort?: number;
  help: boolean;
}

export function parseVerifyNatCliArgs(argv: string[]): ParsedCliArgs {
  const parsed: ParsedCliArgs = { viaVmMcp: false, help: false };
  const parsePortFlag = (name: string, raw: string | undefined): number => {
    const n = Number.parseInt(raw ?? '', 10);
    if (!Number.isInteger(n) || n < 1 || n > 65535) {
      throw new Error(`Invalid port for ${name}: "${raw ?? ''}"`);
    }
    return n;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--via-vm-mcp') {
      parsed.viaVmMcp = true;
    } else if (arg === '--nat-gateway' && argv[i + 1]) {
      parsed.natGatewayIp = argv[++i]!;
    } else if (arg.startsWith('--nat-gateway=')) {
      parsed.natGatewayIp = arg.slice('--nat-gateway='.length);
    } else if (arg === '--state' && argv[i + 1]) {
      parsed.mcpStatePath = path.resolve(argv[++i]!);
    } else if (arg.startsWith('--state=')) {
      parsed.mcpStatePath = path.resolve(arg.slice('--state='.length));
    } else if (arg === '--smtp-port') {
      parsed.smtpPort = parsePortFlag('--smtp-port', argv[++i]);
    } else if (arg.startsWith('--smtp-port=')) {
      parsed.smtpPort = parsePortFlag('--smtp-port', arg.slice('--smtp-port='.length));
    } else if (arg === '--smtp-http-port') {
      parsed.smtpHttpPort = parsePortFlag('--smtp-http-port', argv[++i]);
    } else if (arg.startsWith('--smtp-http-port=')) {
      parsed.smtpHttpPort = parsePortFlag('--smtp-http-port', arg.slice('--smtp-http-port='.length));
    } else if (arg === '--erp-port') {
      parsed.erpPort = parsePortFlag('--erp-port', argv[++i]);
    } else if (arg.startsWith('--erp-port=')) {
      parsed.erpPort = parsePortFlag('--erp-port', arg.slice('--erp-port='.length));
    } else if (arg === '--help' || arg === '-h') {
      parsed.help = true;
    } else {
      throw new Error(`Unknown CLI argument: "${arg}"`);
    }
  }
  return parsed;
}

function printCliUsage(): void {
  console.log(
    [
      'Usage: node --import tsx apps/batonpass/src/demo/verify-nat-isolation.ts [options]',
      '',
      'Options:',
      '  --via-vm-mcp                 Probe services from inside running Guest VM via mcp-call.js',
      '  --nat-gateway <ip>           Explicit VM NAT gateway IPv4 (default: bridge100 / 192.168.64.1)',
      '  --state <path>               Override BatonPass live state JSON for --via-vm-mcp',
      '  --smtp-port <port>           Use already-running SMTP port instead of ephemeral server',
      '  --smtp-http-port <port>      Optional already-running SMTP HTTP read-back port',
      '  --erp-port <port>            Use already-running ERP port instead of ephemeral server',
      '  -h, --help                   Show this help text',
    ].join('\n'),
  );
}

async function runCli(): Promise<void> {
  const cli = parseVerifyNatCliArgs(process.argv.slice(2));
  if (cli.help) {
    printCliUsage();
    return;
  }

  if ((cli.smtpPort !== undefined) !== (cli.erpPort !== undefined)) {
    throw new Error('Specify both --smtp-port and --erp-port when probing already-running services.');
  }

  const report = await verifyLoopbackNatIsolation({
    viaVmMcp: cli.viaVmMcp,
    natGatewayIp: cli.natGatewayIp,
    mcpStatePath: cli.mcpStatePath,
    ...(cli.smtpPort !== undefined && cli.erpPort !== undefined
      ? {
          existingPorts: {
            smtpPort: cli.smtpPort,
            smtpHttpPort: cli.smtpHttpPort,
            erpPort: cli.erpPort,
          },
        }
      : {}),
  });

  console.log(JSON.stringify(report, null, 2));
  if (!report.passed) {
    process.exitCode = 1;
  }
}

function isDirectCliInvocation(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  try {
    return path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectCliInvocation()) {
  runCli().catch((err) => {
    console.error(
      '[verify-nat-isolation] error:',
      err instanceof Error ? err.message : String(err),
    );
    process.exit(1);
  });
}
