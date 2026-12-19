'use strict';
/**
 * M0 Experiment W1-4: Cookie Injection (session.cookies.set vs CDP Network.setCookies),
 * CHIPS partitionKey cross-site iframe isolation, and Revocation / Zero-Disk Persistence.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const { execFileSync } = require('child_process');
const { app, BrowserWindow, session } = require('electron');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-m0-w1-4-'));
const USER_DATA_DIR = path.join(TMP_DIR, 'userdata');
fs.mkdirSync(USER_DATA_DIR, { recursive: true });

app.setPath('userData', USER_DATA_DIR);
app.commandLine.appendSwitch('ignore-certificate-errors');
app.commandLine.appendSwitch(
  'host-resolver-rules',
  'MAP site-a.example.com 127.0.0.1, MAP site-b.example.org 127.0.0.1, MAP embed.example.net 127.0.0.1, MAP sub.embed.example.net 127.0.0.1, MAP * ~NOTFOUND'
);
app.on('window-all-closed', () => {});

const HARD_TIMEOUT = setTimeout(() => {
  console.error('FATAL: W1-4 hard timeout (60s)');
  cleanupAndExit(1);
}, 60000);
HARD_TIMEOUT.unref();

const servers = [];
function cleanupAndExit(code) {
  for (const s of servers) {
    try { s.close(); } catch {}
  }
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch {}
  app.exit(code);
}

process.on('uncaughtException', (err) => { console.error('UNCAUGHT:', err); cleanupAndExit(1); });
process.on('unhandledRejection', (err) => { console.error('UNHANDLED:', err); cleanupAndExit(1); });

function generateSelfSignedCert() {
  const keyPath = path.join(TMP_DIR, 'server.key');
  const crtPath = path.join(TMP_DIR, 'server.crt');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyPath, '-out', crtPath,
    '-days', '1',
    '-subj', '/CN=site-a.example.com',
    '-addext', 'subjectAltName=DNS:site-a.example.com,DNS:site-b.example.org,DNS:embed.example.net,DNS:*.embed.example.net,IP:127.0.0.1',
  ], { stdio: 'ignore' });
  return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(crtPath) };
}

function startHttpsServer(tlsCreds) {
  return new Promise((resolve) => {
    const srv = https.createServer(tlsCreds, (req, res) => {
      const hostHeader = req.headers.host || '';
      const u = new URL(req.url, `https://${hostHeader}`);
      const cookieHdr = req.headers.cookie || '';

      if (u.pathname === '/set-server-chips') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Set-Cookie': '__Host-srv-chips=srv_chips_val; Secure; Path=/; HttpOnly; SameSite=None; Partitioned',
          'Cache-Control': 'no-store',
        });
        res.end(`<!doctype html><script>
          window.parent.postMessage({ kind: 'set-done', cookieHdr: ${JSON.stringify(cookieHdr)}, jsCookie: document.cookie }, '*');
        </script>`);
        return;
      }

      if (u.pathname === '/echo-cookies') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(`<!doctype html><script>
          const payload = {
            kind: 'echo',
            host: location.hostname,
            serverCookieHeader: ${JSON.stringify(cookieHdr)},
            jsDocumentCookie: document.cookie,
          };
          window.__echo = payload;
          if (window.parent && window.parent !== window) {
            window.parent.postMessage(payload, '*');
          }
        </script>`);
        return;
      }

      if (u.pathname === '/host-iframe') {
        const target = u.searchParams.get('src') || '';
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(`<!doctype html><html><body>
          <script>
            window.__iframePromise = new Promise((resolve) => {
              window.addEventListener('message', (ev) => resolve(ev.data), { once: true });
              setTimeout(() => resolve({ error: 'iframe-timeout' }), 5000);
            });
          </script>
          <iframe src="${target.replace(/"/g, '&quot;')}"></iframe>
        </body></html>`);
        return;
      }

      if (u.pathname === '/storage') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(`<!doctype html><html><body>storage</body></html>`);
        return;
      }

      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
    });

    srv.listen(0, '127.0.0.1', () => {
      servers.push(srv);
      resolve({ server: srv, port: srv.address().port });
    });
  });
}

function makeWin(ses) {
  return new BrowserWindow({
    width: 600,
    height: 400,
    show: false,
    webPreferences: {
      session: ses,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
}

async function probeTopLevel(win, url) {
  await win.loadURL(url);
  return await win.webContents.executeJavaScript('window.__echo');
}

async function probeIframe(win, hostOrigin, iframeUrl) {
  const hostUrl = `${hostOrigin}/host-iframe?src=${encodeURIComponent(iframeUrl)}`;
  await win.loadURL(hostUrl);
  return await win.webContents.executeJavaScript('window.__iframePromise');
}

function listFilesRecursive(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listFilesRecursive(full));
    } else {
      out.push(full);
    }
  }
  return out;
}

function scanDirForTokens(dir, tokens) {
  const files = listFilesRecursive(dir);
  const hits = [];
  for (const f of files) {
    try {
      const buf = fs.readFileSync(f);
      for (const tok of tokens) {
        if (buf.includes(Buffer.from(tok, 'utf8'))) {
          hits.push({ file: path.relative(dir, f), token: tok });
        }
      }
    } catch {}
  }
  return { totalFiles: files.length, relativeFiles: files.map((f) => path.relative(dir, f)), tokenHits: hits };
}

async function runTests() {
  const tlsCreds = generateSelfSignedCert();
  const { port } = await startHttpsServer(tlsCreds);
  const SITE_A = `https://site-a.example.com:${port}`;
  const SITE_B = `https://site-b.example.org:${port}`;
  const EMBED = `https://embed.example.net:${port}`;
  const SUB_EMBED = `https://sub.embed.example.net:${port}`;

  const results = {
    electronVersion: process.versions.electron,
    chromeVersion: process.versions.chrome,
    httpsPort: port,
  };

  // =========================================================================
  // PART 1: Server-set CHIPS observation (ground truth schema & isolation)
  // =========================================================================
  {
    const ses = session.fromPartition('pg-w14-srv-chips');
    await ses.setProxy({ mode: 'direct' });
    const win = makeWin(ses);
    await win.loadURL('about:blank');
    const dbg = win.webContents.debugger;
    dbg.attach('1.3');

    const setRes = await probeIframe(win, SITE_A, `${EMBED}/set-server-chips`);
    const electronGetAll = await ses.cookies.get({});
    const cdpStorage = await dbg.sendCommand('Storage.getCookies');
    const cdpNetworkAll = await dbg.sendCommand('Network.getAllCookies');

    const inSiteA = await probeIframe(win, SITE_A, `${EMBED}/echo-cookies`);
    const inSiteB = await probeIframe(win, SITE_B, `${EMBED}/echo-cookies`);
    const topEmbed = await probeTopLevel(win, `${EMBED}/echo-cookies`);

    results.part1ServerChipsBaseline = {
      setRes,
      electronCookiesGet: electronGetAll,
      cdpStorageGetCookies: cdpStorage.cookies,
      cdpNetworkGetAllCookies: cdpNetworkAll.cookies,
      isolation: {
        siteAIframe: inSiteA,
        siteBIframe: inSiteB,
        topLevelEmbed: topEmbed,
      },
    };
    win.destroy();
  }

  // =========================================================================
  // PART 2: Electron session.cookies.set matrix
  // =========================================================================
  {
    const ses = session.fromPartition('pg-w14-electron-api');
    await ses.setProxy({ mode: 'direct' });
    const win = makeWin(ses);
    await win.loadURL('about:blank');
    const dbg = win.webContents.debugger;
    dbg.attach('1.3');

    async function trySet(label, details) {
      try {
        await ses.cookies.set(details);
        return { label, ok: true };
      } catch (err) {
        return { label, ok: false, error: String(err) };
      }
    }

    const setAttempts = {};
    setAttempts.hostPrefixWithDomain = await trySet('__Host- with domain', {
      url: `${EMBED}/`,
      name: '__Host-e-bad',
      value: 'should_fail',
      domain: 'embed.example.net',
      secure: true,
      path: '/',
    });
    setAttempts.hostPrefixNoDomain = await trySet('__Host- without domain', {
      url: `${EMBED}/`,
      name: '__Host-e-ok',
      value: 'e_host_val',
      secure: true,
      httpOnly: true,
      path: '/',
    });
    setAttempts.httpOnly = await trySet('HttpOnly', {
      url: `${EMBED}/`,
      name: 'e_httponly',
      value: 'e_ho_val',
      secure: true,
      httpOnly: true,
      path: '/',
    });
    setAttempts.dotDomain = await trySet('.domain', {
      url: `${EMBED}/`,
      name: 'e_dotdom',
      value: 'e_dot_val',
      domain: '.embed.example.net',
      secure: true,
      path: '/',
    });
    setAttempts.hostOnly = await trySet('host-only', {
      url: `${EMBED}/`,
      name: 'e_hostonly',
      value: 'e_ho_only',
      secure: true,
      path: '/',
    });
    // Test whether Electron session.cookies.set supports partitionKey (object form)
    setAttempts.chipsObjPartitionKey = await trySet('CHIPS partitionKey object', {
      url: `${EMBED}/`,
      name: '__Host-e-chips-obj',
      value: 'e_chips_obj_val',
      secure: true,
      httpOnly: true,
      path: '/',
      sameSite: 'no_restriction',
      partitionKey: { topLevelSite: 'https://site-a.example.com', hasCrossSiteAncestor: true },
    });

    const storedElectron = await ses.cookies.get({});
    const storedNet = (await dbg.sendCommand('Network.getAllCookies')).cookies;
    const storedStorage = (await dbg.sendCommand('Storage.getCookies')).cookies;

    const topEmbed = await probeTopLevel(win, `${EMBED}/echo-cookies`);
    const topSubEmbed = await probeTopLevel(win, `${SUB_EMBED}/echo-cookies`);
    const siteAIframe = await probeIframe(win, SITE_A, `${EMBED}/echo-cookies`);
    const siteBIframe = await probeIframe(win, SITE_B, `${EMBED}/echo-cookies`);

    results.part2ElectronCookiesSet = {
      setAttempts,
      storedCountElectron: storedElectron.length,
      storedCountNetworkGetAll: storedNet.length,
      storedCountStorageGet: storedStorage.length,
      storedNetworkCookies: storedNet.map((c) => ({
        name: c.name,
        domain: c.domain,
        httpOnly: c.httpOnly,
        secure: c.secure,
        sameSite: c.sameSite,
        partitionKey: c.partitionKey || null,
      })),
      observations: { topEmbed, topSubEmbed, siteAIframe, siteBIframe },
    };
    win.destroy();
  }

  // =========================================================================
  // PART 3: CDP Network.setCookies matrix + CHIPS cross-site iframe check
  // =========================================================================
  {
    const ses = session.fromPartition('pg-w14-cdp-api');
    await ses.setProxy({ mode: 'direct' });
    const win = makeWin(ses);
    await win.loadURL('about:blank');
    const dbg = win.webContents.debugger;
    dbg.attach('1.3');

    async function tryCdpSet(label, cookieObj) {
      try {
        await dbg.sendCommand('Network.setCookies', { cookies: [cookieObj] });
        return { label, ok: true };
      } catch (err) {
        return { label, ok: false, error: String(err) };
      }
    }

    const setAttempts = {};
    setAttempts.hostPrefixWithDomainNoDot = await tryCdpSet('__Host- with non-dotted domain', {
      url: `${EMBED}/`,
      name: '__Host-cdp-nodot',
      value: 'nodot_val',
      domain: 'embed.example.net',
      secure: true,
      path: '/',
    });
    setAttempts.hostPrefixWithDotDomain = await tryCdpSet('__Host- with dotted .domain', {
      url: `${EMBED}/`,
      name: '__Host-cdp-dotbad',
      value: 'should_fail',
      domain: '.embed.example.net',
      secure: true,
      path: '/',
    });
    setAttempts.hostPrefixNoDomain = await tryCdpSet('__Host- without domain', {
      url: `${EMBED}/`,
      name: '__Host-cdp-ok',
      value: 'cdp_host_val',
      secure: true,
      httpOnly: true,
      path: '/',
    });
    setAttempts.httpOnly = await tryCdpSet('HttpOnly', {
      url: `${EMBED}/`,
      name: 'cdp_httponly',
      value: 'cdp_httponly_val',
      secure: true,
      httpOnly: true,
      path: '/',
    });
    setAttempts.dotDomain = await tryCdpSet('.domain', {
      url: `${EMBED}/`,
      name: 'cdp_dotdom',
      value: 'cdp_dot_val',
      domain: '.embed.example.net',
      secure: true,
      path: '/',
    });
    setAttempts.hostOnly = await tryCdpSet('host-only', {
      url: `${EMBED}/`,
      name: 'cdp_hostonly',
      value: 'cdp_ho_only',
      secure: true,
      path: '/',
    });
    setAttempts.chipsPartitioned = await tryCdpSet('CHIPS partitionKey', {
      url: `${EMBED}/`,
      name: '__Host-cdp-chips',
      value: 'chips_cdp_val',
      secure: true,
      httpOnly: true,
      path: '/',
      sameSite: 'None',
      partitionKey: { topLevelSite: 'https://site-a.example.com', hasCrossSiteAncestor: true },
    });

    const storedCdpBefore = (await dbg.sendCommand('Storage.getCookies')).cookies;
    const storedNetBefore = (await dbg.sendCommand('Network.getAllCookies')).cookies;
    const storedElectronBefore = await ses.cookies.get({});

    const topEmbed = await probeTopLevel(win, `${EMBED}/echo-cookies`);
    const topSubEmbed = await probeTopLevel(win, `${SUB_EMBED}/echo-cookies`);
    const siteAIframe = await probeIframe(win, SITE_A, `${EMBED}/echo-cookies`);
    const siteBIframe = await probeIframe(win, SITE_B, `${EMBED}/echo-cookies`);

    // =========================================================================
    // PART 4: Revocation (clearStorageData) & Zero-Disk Persistence
    // =========================================================================
    await win.loadURL(`${SITE_A}/storage`);
    const storageBefore = await win.webContents.executeJavaScript(`(() => {
      localStorage.setItem('pg_ls', 'PG_LS_SECRET');
      sessionStorage.setItem('pg_ss', 'PG_SS_SECRET');
      return { ls: localStorage.getItem('pg_ls'), ss: sessionStorage.getItem('pg_ss') };
    })()`);

    await ses.cookies.flushStore();
    await new Promise((r) => setTimeout(r, 200));

    const partitionsDirExistsBefore = fs.existsSync(path.join(USER_DATA_DIR, 'Partitions'));
    const diskScanBefore = scanDirForTokens(USER_DATA_DIR, [
      'chips_cdp_val', 'cdp_httponly_val', 'cdp_host_val', 'PG_LS_SECRET', 'PG_SS_SECRET',
    ]);

    await ses.clearStorageData();
    await ses.cookies.flushStore();

    const storedCdpAfter = (await dbg.sendCommand('Storage.getCookies')).cookies;
    const storedNetAfter = (await dbg.sendCommand('Network.getAllCookies')).cookies;
    const storedElectronAfter = await ses.cookies.get({});

    const siteAIframeAfter = await probeIframe(win, SITE_A, `${EMBED}/echo-cookies`);
    await win.loadURL(`${SITE_A}/storage`);
    const storageAfter = await win.webContents.executeJavaScript(`({
      ls: localStorage.getItem('pg_ls'),
      ss: sessionStorage.getItem('pg_ss'),
    })`);

    const partitionsDirExistsAfter = fs.existsSync(path.join(USER_DATA_DIR, 'Partitions'));
    const diskScanAfter = scanDirForTokens(USER_DATA_DIR, [
      'chips_cdp_val', 'cdp_httponly_val', 'cdp_host_val', 'PG_LS_SECRET', 'PG_SS_SECRET',
    ]);

    results.part3CdpNetworkSetCookies = {
      setAttempts,
      countsBefore: {
        storageGetCookies: storedCdpBefore.length,
        networkGetAllCookies: storedNetBefore.length,
        electronCookiesGet: storedElectronBefore.length,
      },
      storedNetworkCookies: storedNetBefore.map((c) => ({
        name: c.name,
        domain: c.domain,
        httpOnly: c.httpOnly,
        secure: c.secure,
        sameSite: c.sameSite,
        partitionKey: c.partitionKey || null,
      })),
      observations: { topEmbed, topSubEmbed, siteAIframe, siteBIframe },
    };

    results.part4RevocationAndZeroDisk = {
      storageBefore,
      storageAfter,
      countsAfterClearStorageData: {
        storageGetCookies: storedCdpAfter.length,
        networkGetAllCookies: storedNetAfter.length,
        electronCookiesGet: storedElectronAfter.length,
        remainingCookies: storedNetAfter.map((c) => ({ name: c.name, partitionKey: c.partitionKey || null })),
      },
      siteAIframeAfterClear: siteAIframeAfter,
      partitionsDirExistsBefore,
      partitionsDirExistsAfter,
      diskScanBefore: { totalFiles: diskScanBefore.totalFiles, tokenHits: diskScanBefore.tokenHits },
      diskScanAfter: { totalFiles: diskScanAfter.totalFiles, tokenHits: diskScanAfter.tokenHits },
    };
    win.destroy();
  }

  // =========================================================================
  // PART 5: Why did Storage.getCookies return []? Compare defaultSession vs partition
  // =========================================================================
  {
    const defSes = session.defaultSession;
    await defSes.setProxy({ mode: 'direct' });
    await defSes.cookies.set({ url: `${EMBED}/`, name: 'def_session_cookie', value: 'def_val', secure: true, path: '/' });

    const partSes = session.fromPartition('pg-w14-part5-check');
    await partSes.setProxy({ mode: 'direct' });
    await partSes.cookies.set({ url: `${EMBED}/`, name: 'part_session_cookie', value: 'part_val', secure: true, path: '/' });

    const winPart = makeWin(partSes);
    await winPart.loadURL('about:blank');
    const dbgPart = winPart.webContents.debugger;
    dbgPart.attach('1.3');
    const partStorageGet = (await dbgPart.sendCommand('Storage.getCookies')).cookies.map((c) => c.name);
    const partNetworkGet = (await dbgPart.sendCommand('Network.getAllCookies')).cookies.map((c) => c.name);
    let browserContextsRes;
    try {
      browserContextsRes = await dbgPart.sendCommand('Target.getBrowserContexts');
    } catch (err) {
      browserContextsRes = { error: String(err) };
    }
    let storageWithContextId = null;
    if (browserContextsRes && Array.isArray(browserContextsRes.browserContextIds) && browserContextsRes.browserContextIds.length > 0) {
      storageWithContextId = {};
      for (const bcId of browserContextsRes.browserContextIds) {
        try {
          const r = await dbgPart.sendCommand('Storage.getCookies', { browserContextId: bcId });
          storageWithContextId[bcId] = r.cookies.map((c) => c.name);
        } catch (err) {
          storageWithContextId[bcId] = { error: String(err) };
        }
      }
    }
    winPart.destroy();

    const winDef = makeWin(defSes);
    await winDef.loadURL('about:blank');
    const dbgDef = winDef.webContents.debugger;
    dbgDef.attach('1.3');
    const defStorageGet = (await dbgDef.sendCommand('Storage.getCookies')).cookies.map((c) => c.name);
    const defNetworkGet = (await dbgDef.sendCommand('Network.getAllCookies')).cookies.map((c) => c.name);
    winDef.destroy();

    results.part5StorageGetCookiesBugDiagnosis = {
      onNonDefaultPartition: {
        storageGetCookies: partStorageGet,
        networkGetAllCookies: partNetworkGet,
        targetGetBrowserContexts: browserContextsRes,
        storageGetCookiesByBrowserContextId: storageWithContextId,
      },
      onDefaultSession: { storageGetCookies: defStorageGet, networkGetAllCookies: defNetworkGet },
    };
  }

  const resDir = path.join(__dirname, 'results');
  fs.mkdirSync(resDir, { recursive: true });
  fs.writeFileSync(path.join(resDir, 'w1_4.json'), JSON.stringify(results, null, 2));
  console.log('===W1_4_JSON_BEGIN===');
  console.log(JSON.stringify(results, null, 2));
  console.log('===W1_4_JSON_END===');
  cleanupAndExit(0);
}

app.whenReady().then(runTests);
