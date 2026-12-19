import { execFileSync } from 'node:child_process';
import os from 'node:os';

export interface DetectedUpstreamProxy {
  mode: 'direct' | 'http' | 'socks5h';
  host?: string;
  port?: number;
  allowClashTunResolvedFakeIp?: boolean;
  source: string;
}

function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port > 0 && port <= 65535;
}

/**
 * Parses `BATONPASS_UPSTREAM_PROXY` env value:
 * - `direct`
 * - `direct+clash-tun` / `clash-tun`
 * - `http://127.0.0.1:7890`
 * - `socks5://127.0.0.1:7890` / `socks5h://127.0.0.1:7890`
 */
export function parseUpstreamProxyEnv(raw: string): DetectedUpstreamProxy | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const low = trimmed.toLowerCase();
  if (low === 'direct' || low === 'none') {
    return { mode: 'direct', allowClashTunResolvedFakeIp: false, source: 'env:BATONPASS_UPSTREAM_PROXY' };
  }
  if (low === 'direct+clash-tun' || low === 'clash-tun') {
    return { mode: 'direct', allowClashTunResolvedFakeIp: true, source: 'env:BATONPASS_UPSTREAM_PROXY' };
  }
  try {
    const u = new URL(trimmed);
    const host = u.hostname;
    const port = u.port ? Number(u.port) : u.protocol === 'http:' ? 80 : 1080;
    if (!host || !isValidPort(port)) return null;
    if (u.protocol === 'http:') {
      return { mode: 'http', host, port, source: 'env:BATONPASS_UPSTREAM_PROXY' };
    }
    if (u.protocol === 'socks5:' || u.protocol === 'socks5h:') {
      return { mode: 'socks5h', host, port, source: 'env:BATONPASS_UPSTREAM_PROXY' };
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Parses macOS `scutil --proxy` text output into an upstream proxy config if HTTP/HTTPS/SOCKS is enabled.
 */
export function parseScutilProxyOutput(output: string): DetectedUpstreamProxy | null {
  const kv = new Map<string, string>();
  for (const line of output.split('\n')) {
    const m = /^\s*([A-Za-z0-9_]+)\s*:\s*(.+?)\s*$/.exec(line);
    if (m && m[1] && m[2] !== undefined) {
      kv.set(m[1], m[2]);
    }
  }

  // Prefer HTTP/HTTPS proxy if explicitly enabled in macOS System Settings
  if (kv.get('HTTPEnable') === '1') {
    const host = kv.get('HTTPProxy');
    const port = Number(kv.get('HTTPPort'));
    if (host && isValidPort(port)) {
      return { mode: 'http', host, port, source: 'scutil:HTTPProxy' };
    }
  }
  if (kv.get('HTTPSEnable') === '1') {
    const host = kv.get('HTTPSProxy');
    const port = Number(kv.get('HTTPSPort'));
    if (host && isValidPort(port)) {
      return { mode: 'http', host, port, source: 'scutil:HTTPSProxy' };
    }
  }
  if (kv.get('SOCKSEnable') === '1') {
    const host = kv.get('SOCKSProxy');
    const port = Number(kv.get('SOCKSPort'));
    if (host && isValidPort(port)) {
      return { mode: 'socks5h', host, port, source: 'scutil:SOCKSProxy' };
    }
  }
  return null;
}

/**
 * Checks whether any active `utun*` interface holds an IPv4 address in Clash fake-IP range `198.18.0.0/15`.
 */
export function hasActiveClashTunInterface(
  ifaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
): boolean {
  for (const [name, entries] of Object.entries(ifaces)) {
    if (!entries || !/^utun\d+$/i.test(name)) continue;
    for (const info of entries) {
      if (info.family === 'IPv4' && /^198\.(18|19)\.\d+\.\d+$/.test(info.address)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Auto-detects the host's upstream proxy configuration for `l4-gate-worker`:
 *  1. `BATONPASS_UPSTREAM_PROXY` env override (explicit user choice)
 *  2. macOS `scutil --proxy` (HTTPProxy / HTTPSProxy / SOCKSProxy)
 *  3. Active macOS Clash TUN `utun*` interface (`198.18.0.0/15`) -> `direct` + `allowClashTunResolvedFakeIp: true`
 *  4. Default `direct`
 */
export function detectUpstreamProxy(): DetectedUpstreamProxy {
  const envRaw = process.env.BATONPASS_UPSTREAM_PROXY;
  if (envRaw) {
    const fromEnv = parseUpstreamProxyEnv(envRaw);
    if (fromEnv) return fromEnv;
  }

  if (process.platform === 'darwin') {
    try {
      const scutilOut = execFileSync('scutil', ['--proxy'], { encoding: 'utf8', timeout: 2500 });
      const fromScutil = parseScutilProxyOutput(scutilOut);
      if (fromScutil) return fromScutil;
    } catch {
      // Ignore scutil failure and check TUN interfaces
    }

    if (hasActiveClashTunInterface()) {
      return {
        mode: 'direct',
        allowClashTunResolvedFakeIp: true,
        source: 'darwin:clash-tun-utun',
      };
    }
  }

  return {
    mode: 'direct',
    allowClashTunResolvedFakeIp: false,
    source: 'default:direct',
  };
}
