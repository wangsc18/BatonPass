import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { protocol, session, type Session } from 'electron';

export const BATONPASS_SCHEME = 'batonpass';
export const BATONPASS_UI_ORIGIN = `${BATONPASS_SCHEME}://ui`;

const ALLOWED_FILES: Record<string, string> = {
  '/glass.html': 'text/html; charset=utf-8',
  '/glass.css': 'text/css; charset=utf-8',
  '/glass.js': 'text/javascript; charset=utf-8',
  '/membrane.html': 'text/html; charset=utf-8',
  '/membrane.css': 'text/css; charset=utf-8',
  '/membrane.js': 'text/javascript; charset=utf-8',
  '/commit-card.html': 'text/html; charset=utf-8',
  '/commit-card.css': 'text/css; charset=utf-8',
  '/commit-card.js': 'text/javascript; charset=utf-8',
  '/mini-hud.html': 'text/html; charset=utf-8',
  '/mini-hud.css': 'text/css; charset=utf-8',
  '/mini-hud.js': 'text/javascript; charset=utf-8',
  '/vm-studio.html': 'text/html; charset=utf-8',
  '/vm-studio.css': 'text/css; charset=utf-8',
  '/vm-studio.js': 'text/javascript; charset=utf-8',
  '/timeline.html': 'text/html; charset=utf-8',
  '/timeline.css': 'text/css; charset=utf-8',
  '/timeline.js': 'text/javascript; charset=utf-8',
  '/baton-ask.html': 'text/html; charset=utf-8',
  '/baton-ask.css': 'text/css; charset=utf-8',
  '/baton-ask.js': 'text/javascript; charset=utf-8',
  '/collab-desk.html': 'text/html; charset=utf-8',
  '/collab-desk.css': 'text/css; charset=utf-8',
  '/collab-desk.js': 'text/javascript; charset=utf-8',
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function resolveUiDir(): string {
  // When compiled, __dirname is dist/main -> dist/ui; fallback to src/ui during tsx runs.
  const distUi = path.resolve(__dirname, '../ui');
  if (fs.existsSync(path.join(distUi, 'glass.html'))) return distUi;
  return path.resolve(__dirname, '../../src/ui');
}

/**
 * Must be called BEFORE app.whenReady().
 */
export function registerPrivilegedSchemes(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: BATONPASS_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: false,
        corsEnabled: false,
        bypassCSP: false,
      },
    },
  ]);
}

/**
 * Registers the `batonpass://ui/*` handler on defaultSession (trusted shell UI only)
 * and installs fail-closed webRequest + permission handlers on defaultSession so
 * no non-seat UI or stray default-session request can reach any network or file:// URL.
 */
export function installTrustedUiProtocolAndDefaultGuard(
  targetSession: Session = session.defaultSession,
): void {
  const uiDir = resolveUiDir();

  targetSession.protocol.handle(BATONPASS_SCHEME, (request) => {
    let parsed: URL;
    try {
      parsed = new URL(request.url);
    } catch {
      return new Response('Bad Request', { status: 400 });
    }
    if (parsed.protocol !== `${BATONPASS_SCHEME}:` || parsed.hostname !== 'ui') {
      return new Response('Forbidden', { status: 403 });
    }
    const contentType = ALLOWED_FILES[parsed.pathname];
    if (!contentType) {
      return new Response('Not Found', { status: 404 });
    }
    const filePath = path.join(uiDir, path.basename(parsed.pathname));
    try {
      const data = fs.readFileSync(filePath);
      return new Response(data, {
        status: 200,
        headers: {
          'content-type': contentType,
          'cache-control': 'no-store',
        },
      });
    } catch {
      return new Response('Internal Error', { status: 500 });
    }
  });

  // Default-deny ALL permissions & downloads on defaultSession
  targetSession.setPermissionCheckHandler(() => false);
  targetSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  targetSession.on('will-download', (_ev, item) => item.cancel());

  // Fail-closed webRequest on defaultSession: block ALL external/network/file/ws schemes
  // without colliding with `protocol.handle('batonpass', ...)` custom scheme handling.
  targetSession.webRequest.onBeforeRequest(
    { urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*', 'file://*/*', 'ftp://*/*'] },
    (_details, callback) => {
      callback({ cancel: true });
    },
  );
}

export async function lockDownDefaultSessionProxy(): Promise<void> {
  // Explicit direct mode combined with fail-closed webRequest above prevents inheriting host proxy (e.g. Clash)
  await session.defaultSession.setProxy({ mode: 'direct' });
}
