import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import type { Debugger } from 'electron';

const execFileAsync = promisify(execFile);

export const CLIPBOARD_GUARD_WORLD = 'batonpass_clipboard_guard';

/**
 * Main-world script injected into top-level and ALL child frames (including iframe srcdoc)
 * BEFORE any page script executes via CDP `Page.addScriptToEvaluateOnNewDocument`.
 *
 * Why BOTH main-world API blocking AND isolated-world event blocking are required on Chromium:
 * 1. In Blink, calling `e.preventDefault()` on a `copy` event triggered by `document.execCommand('copy')`
 *    STILL causes Blink to flush `e.clipboardData` to `NSPasteboard` (`clearContents` -> bumps `changeCount`
 *    and wipes the host user's clipboard!). Intercepting `Document.prototype.execCommand` BEFORE Blink
 *    executes `Editor::Copy` prevents any OS pasteboard touch completely.
 * 2. In modern Chromium, `navigator.clipboard.writeText()` under transient user activation (e.g., inside
 *    a click handler) can bypass `setPermissionRequestHandler` depending on policy/gesture state.
 *    Sealing `Clipboard.prototype.{writeText,write,readText,read}` ensures deterministic rejection.
 */
export const MAIN_WORLD_CLIPBOARD_GUARD_SOURCE = `(() => {
  if (globalThis.__bpMainClipboardGuardInstalled) return;
  try {
    Object.defineProperty(globalThis, '__bpMainClipboardGuardInstalled', {
      value: true,
      writable: false,
      configurable: false,
    });
  } catch {
    globalThis.__bpMainClipboardGuardInstalled = true;
  }

  const BLOCKED_COMMANDS = new Set(['copy', 'cut', 'paste']);
  const docProto = typeof Document !== 'undefined' ? Document.prototype : null;
  if (docProto && typeof docProto.execCommand === 'function') {
    const origExecCommand = docProto.execCommand;
    const guardedExecCommand = function execCommand(commandId, showUI, value) {
      if (BLOCKED_COMMANDS.has(String(commandId ?? '').trim().toLowerCase())) {
        return false;
      }
      return origExecCommand.call(this, commandId, showUI, value);
    };
    try {
      Object.defineProperty(docProto, 'execCommand', {
        value: guardedExecCommand,
        writable: false,
        configurable: false,
      });
    } catch {
      try { docProto.execCommand = guardedExecCommand; } catch {}
    }
  }

  const denyClipboardAsync = () =>
    Promise.reject(
      typeof DOMException === 'function'
        ? new DOMException('Clipboard access blocked by BatonPass seat sandbox', 'NotAllowedError')
        : new Error('Clipboard access blocked by BatonPass seat sandbox'),
    );

  const clipProto =
    typeof Clipboard !== 'undefined'
      ? Clipboard.prototype
      : typeof navigator !== 'undefined' && navigator.clipboard
        ? Object.getPrototypeOf(navigator.clipboard)
        : null;

  if (clipProto) {
    for (const method of ['writeText', 'write', 'readText', 'read']) {
      if (typeof clipProto[method] === 'function' || method in clipProto) {
        try {
          Object.defineProperty(clipProto, method, {
            value: denyClipboardAsync,
            writable: false,
            configurable: false,
          });
        } catch {
          try { clipProto[method] = denyClipboardAsync; } catch {}
        }
      }
    }
  }
})();`;

/**
 * Isolated-world defense-in-depth script injected into top-level and ALL child frames
 * via CDP `Page.addScriptToEvaluateOnNewDocument({ worldName })`.
 */
const ISOLATED_WORLD_CLIPBOARD_GUARD_SOURCE = `(() => {
  if (globalThis.__bpClipboardGuardInstalled) return;
  globalThis.__bpClipboardGuardInstalled = true;
  globalThis.__bpAllowHostClipboard = false;

  const blockEvent = (e) => {
    if (globalThis.__bpAllowHostClipboard) return;
    try {
      if (e.clipboardData && typeof e.clipboardData.clearData === 'function') {
        e.clipboardData.clearData();
      }
    } catch {}
    e.preventDefault();
    e.stopImmediatePropagation();
  };

  for (const type of ['copy', 'cut', 'paste']) {
    document.addEventListener(type, blockEvent, true);
    window.addEventListener(type, blockEvent, true);
  }
})();`;

/**
 * Installs both the main-world API guard and isolated-world DOM event guard on a seat
 * WebContents debugger BEFORE the first external navigation.
 */
export async function installClipboardGuard(dbg: Debugger): Promise<string> {
  await dbg.sendCommand('Page.enable');
  await dbg.sendCommand('Page.addScriptToEvaluateOnNewDocument', {
    source: MAIN_WORLD_CLIPBOARD_GUARD_SOURCE,
  });
  const res = (await dbg.sendCommand('Page.addScriptToEvaluateOnNewDocument', {
    source: ISOLATED_WORLD_CLIPBOARD_GUARD_SOURCE,
    worldName: CLIPBOARD_GUARD_WORLD,
  })) as { identifier: string };
  return res.identifier;
}

/**
 * Read-only macOS NSPasteboard changeCount helper for E2E verification.
 * Never mutates or restores the user's clipboard.
 */
export function getHostPasteboardChangeCount(): number | null {
  if (process.platform !== 'darwin') return null;
  try {
    const out = execFileSync(
      'osascript',
      ['-l', 'JavaScript', '-e', 'ObjC.import("AppKit"); $.NSPasteboard.generalPasteboard.changeCount'],
      { encoding: 'utf8', timeout: 3000 },
    ).trim();
    const n = Number(out);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

/**
 * Read-only macOS frontmost app display name helper (`lsappinfo front`) for E2E verification.
 */
export function getFrontmostAppName(): string | null {
  if (process.platform !== 'darwin') return null;
  try {
    const asn = execFileSync('lsappinfo', ['front'], { encoding: 'utf8', timeout: 3000 }).trim();
    const info = execFileSync('lsappinfo', ['info', '-only', 'name', asn], {
      encoding: 'utf8',
      timeout: 3000,
    }).trim();
    const m = info.match(/"LSDisplayName"="([^"]*)"/);
    return m && m[1] !== undefined ? m[1] : info;
  } catch {
    return null;
  }
}

/**
 * Non-blocking macOS frontmost application PID lookup via `lsappinfo` (zero TCC permissions).
 */
export async function getFrontmostAppPidAsync(): Promise<number | null> {
  if (process.platform !== 'darwin') return null;
  try {
    const { stdout: asnRaw } = await execFileAsync('lsappinfo', ['front'], {
      encoding: 'utf8',
      timeout: 2000,
    });
    const asn = asnRaw.trim();
    if (!asn) return null;
    const { stdout: info } = await execFileAsync('lsappinfo', ['info', '-only', 'pid', asn], {
      encoding: 'utf8',
      timeout: 2000,
    });
    const m = info.match(/"pid"=(\d+)/);
    if (!m || !m[1]) return null;
    const pid = Number(m[1]);
    return Number.isInteger(pid) && pid > 1 ? pid : null;
  } catch {
    return null;
  }
}

/**
 * Returns focus to a previously frontmost macOS application by PID using AppKit JXA
 * (`NSRunningApplication.activateWithOptions(2)`), requiring zero Accessibility / Screen Recording TCC.
 */
export async function activateAppByPidAsync(pid: number): Promise<boolean> {
  if (process.platform !== 'darwin' || !Number.isInteger(pid) || pid <= 1) return false;
  try {
    const script =
      `ObjC.import("AppKit"); ` +
      `const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${pid}); ` +
      `app ? (app.activateWithOptions(2) ? "1" : "0") : "0";`;
    const { stdout } = await execFileAsync('osascript', ['-l', 'JavaScript', '-e', script], {
      encoding: 'utf8',
      timeout: 2500,
    });
    return stdout.trim() === '1';
  } catch {
    return false;
  }
}
