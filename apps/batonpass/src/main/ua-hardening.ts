import type { Debugger } from 'electron';

export interface ChromeUserAgentProfile {
  chromeVersion: string;
  majorVersion: string;
  userAgent: string;
  secChUa: string;
  secChUaMobile: string;
  secChUaPlatform: string;
  userAgentMetadata: {
    brands: Array<{ brand: string; version: string }>;
    fullVersionList: Array<{ brand: string; version: string }>;
    fullVersion: string;
    platform: string;
    platformVersion: string;
    architecture: string;
    model: string;
    mobile: boolean;
    bitness: string;
    wow64: boolean;
  };
}

/**
 * Builds a Mode-5 sanitized Chrome-on-macOS User-Agent & Client Hints profile
 * with ZERO `Electron/` or app-name leakage so real sites (GitHub, Notion, Figma)
 * never reject the seat as an unsupported browser.
 */
export function buildChromeUserAgentProfile(
  rawChromeVersion: string = process.versions.chrome || '156.0.0.0',
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): ChromeUserAgentProfile {
  const chromeVersion = /^\d+\.\d+\.\d+\.\d+$/.test(rawChromeVersion) ? rawChromeVersion : '156.0.0.0';
  const majorVersion = chromeVersion.split('.')[0] ?? '156';

  const isMac = platform === 'darwin';
  const isWin = platform === 'win32';
  const osToken = isMac
    ? 'Macintosh; Intel Mac OS X 10_15_7'
    : isWin
      ? 'Windows NT 10.0; Win64; x64'
      : 'X11; Linux x86_64';
  const chPlatform = isMac ? 'macOS' : isWin ? 'Windows' : 'Linux';
  const chArch = arch === 'arm64' ? 'arm' : 'x86';

  const userAgent = `Mozilla/5.0 (${osToken}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVersion} Safari/537.36`;
  const secChUa = `"Chromium";v="${majorVersion}", "Not/A)Brand";v="24", "Google Chrome";v="${majorVersion}"`;

  return {
    chromeVersion,
    majorVersion,
    userAgent,
    secChUa,
    secChUaMobile: '?0',
    secChUaPlatform: `"${chPlatform}"`,
    userAgentMetadata: {
      brands: [
        { brand: 'Chromium', version: majorVersion },
        { brand: 'Not/A)Brand', version: '24' },
        { brand: 'Google Chrome', version: majorVersion },
      ],
      fullVersionList: [
        { brand: 'Chromium', version: chromeVersion },
        { brand: 'Not/A)Brand', version: '24.0.0.0' },
        { brand: 'Google Chrome', version: chromeVersion },
      ],
      fullVersion: chromeVersion,
      platform: chPlatform,
      platformVersion: isMac ? '15.0.0' : isWin ? '15.0.0' : '6.0.0',
      architecture: chArch,
      model: '',
      mobile: false,
      bitness: '64',
      wow64: false,
    },
  };
}

/**
 * Applies Mode-5 sanitized User-Agent & low-entropy Sec-CH-UA headers via CDP
 * BEFORE the first external navigation.
 */
export async function applyCdpUserAgentOverride(
  dbg: Debugger,
  profile: ChromeUserAgentProfile,
): Promise<void> {
  await dbg.sendCommand('Emulation.setUserAgentOverride', {
    userAgent: profile.userAgent,
    acceptLanguage: 'en-US,en;q=0.9,zh-CN;q=0.8,zh;q=0.7',
    platform: process.platform === 'darwin' ? 'MacIntel' : process.platform === 'win32' ? 'Win32' : 'Linux x86_64',
    userAgentMetadata: profile.userAgentMetadata,
  });
}

/**
 * Ensures outgoing request headers carry sanitized Chrome User-Agent & low-entropy
 * Sec-CH-UA headers (removing any residual `Electron` token if present).
 */
export function sanitizeRequestUaHeaders(
  headers: Record<string, string>,
  profile: ChromeUserAgentProfile,
): Record<string, string> {
  const out: Record<string, string> = { ...headers };
  let hasUa = false;
  let hasSecChUa = false;
  let hasSecChUaMobile = false;
  let hasSecChUaPlatform = false;

  for (const key of Object.keys(out)) {
    const low = key.toLowerCase();
    if (low === 'user-agent') {
      out[key] = profile.userAgent;
      hasUa = true;
    } else if (low === 'sec-ch-ua') {
      out[key] = profile.secChUa;
      hasSecChUa = true;
    } else if (low === 'sec-ch-ua-mobile') {
      out[key] = profile.secChUaMobile;
      hasSecChUaMobile = true;
    } else if (low === 'sec-ch-ua-platform') {
      out[key] = profile.secChUaPlatform;
      hasSecChUaPlatform = true;
    } else if (low === 'sec-ch-ua-full-version-list') {
      out[key] = `"Chromium";v="${profile.chromeVersion}", "Not/A)Brand";v="24.0.0.0", "Google Chrome";v="${profile.chromeVersion}"`;
    }
  }

  if (!hasUa) out['User-Agent'] = profile.userAgent;
  if (!hasSecChUa) out['Sec-CH-UA'] = profile.secChUa;
  if (!hasSecChUaMobile) out['Sec-CH-UA-Mobile'] = profile.secChUaMobile;
  if (!hasSecChUaPlatform) out['Sec-CH-UA-Platform'] = profile.secChUaPlatform;
  return out;
}
