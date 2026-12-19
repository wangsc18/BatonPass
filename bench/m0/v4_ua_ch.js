'use strict';
/**
 * M0 Experiment V4: User-Agent & Client Hints (HTTP Sec-CH-UA* & JS navigator.userAgentData)
 * Compares:
 *  Mode 0: Baseline (default Electron 40.10.3)
 *  Mode 1: session.setUserAgent(chromeUA) only
 *  Mode 2: session.setUserAgent(chromeUA) + webRequest.onBeforeSendHeaders Sec-CH-UA rewrite
 *  Mode 3: CDP Emulation.setUserAgentOverride({ userAgent, platform, userAgentMetadata })
 *  Mode 4: Combined (session.setUserAgent + CDP Emulation.setUserAgentOverride) + navigation persistence + iframe + Worker
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const http = require('http');
const { execFileSync } = require('child_process');
const { app, BrowserWindow, session } = require('electron');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-m0-v4-'));
const USER_DATA_DIR = path.join(TMP_DIR, 'userdata');
fs.mkdirSync(USER_DATA_DIR, { recursive: true });

app.setPath('userData', USER_DATA_DIR);
app.commandLine.appendSwitch('ignore-certificate-errors');
app.commandLine.appendSwitch(
  'host-resolver-rules',
  'MAP ua-test.example.com 127.0.0.1, MAP cross-origin.example.org 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'
);
app.on('window-all-closed', () => {});

const HARD_TIMEOUT = setTimeout(() => {
  console.error('FATAL: V4 hard timeout (60s)');
  cleanupAndExit(1);
}, 60000);
HARD_TIMEOUT.unref();

const servers = [];
function cleanupAndExit(code) {
  for (const s of servers) { try { s.close(); } catch {} }
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch {}
  app.exit(code);
}
process.on('uncaughtException', (err) => { console.error('UNCAUGHT:', err); cleanupAndExit(1); });
process.on('unhandledRejection', (err) => { console.error('UNHANDLED:', err); cleanupAndExit(1); });

function generateCert() {
  const keyPath = path.join(TMP_DIR, 'k.pem');
  const crtPath = path.join(TMP_DIR, 'c.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyPath, '-out', crtPath, '-days', '1',
    '-subj', '/CN=ua-test.example.com',
    '-addext', 'subjectAltName=DNS:ua-test.example.com,DNS:cross-origin.example.org,IP:127.0.0.1',
  ], { stdio: 'ignore' });
  return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(crtPath) };
}

function pickUaHeaders(hdrs) {
  const out = {};
  for (const [k, v] of Object.entries(hdrs)) {
    const lk = k.toLowerCase();
    if (lk === 'user-agent' || lk.startsWith('sec-ch-ua')) {
      out[lk] = v;
    }
  }
  return out;
}

function startHttpsServer(tlsCreds) {
  const requestHeaders = {};
  return new Promise((resolve) => {
    const srv = https.createServer(tlsCreds, (req, res) => {
      const u = new URL(req.url, 'https://ua-test.example.com');
      const tag = u.searchParams.get('tag') || u.pathname;
      requestHeaders[tag] = pickUaHeaders(req.headers);

      const chHeaders = {
        'Accept-CH': 'Sec-CH-UA, Sec-CH-UA-Full-Version-List, Sec-CH-UA-Platform, Sec-CH-UA-Platform-Version, Sec-CH-UA-Arch, Sec-CH-UA-Model, Sec-CH-UA-Bitness, Sec-CH-UA-Mobile, Sec-CH-UA-WoW64',
        'Critical-CH': 'Sec-CH-UA-Full-Version-List, Sec-CH-UA-Platform-Version, Sec-CH-UA-Arch, Sec-CH-UA-Bitness',
        'Cache-Control': 'no-store',
      };

      if (u.pathname === '/worker.js') {
        res.writeHead(200, { ...chHeaders, 'Content-Type': 'application/javascript' });
        res.end(`
          self.onmessage = async () => {
            const uad = self.navigator.userAgentData;
            const hi = uad ? await uad.getHighEntropyValues(['brands', 'fullVersionList', 'uaFullVersion', 'platform', 'platformVersion', 'architecture', 'bitness', 'model']) : null;
            self.postMessage({
              userAgent: self.navigator.userAgent,
              brands: uad ? uad.brands : null,
              highEntropy: hi,
            });
          };
        `);
        return;
      }

      if (u.pathname === '/iframe') {
        res.writeHead(200, { ...chHeaders, 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><script>
          (async () => {
            const uad = navigator.userAgentData;
            const hi = uad ? await uad.getHighEntropyValues(['brands', 'fullVersionList', 'platform', 'architecture']) : null;
            window.parent.postMessage({
              userAgent: navigator.userAgent,
              brands: uad ? uad.brands : null,
              fullVersionList: hi ? hi.fullVersionList : null,
            }, '*');
          })();
        </script>`);
        return;
      }

      if (u.pathname === '/probe') {
        res.writeHead(200, { ...chHeaders, 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ headers: pickUaHeaders(req.headers) }));
        return;
      }

      res.writeHead(200, { ...chHeaders, 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body>ok</body></html>`);
    });

    srv.listen(0, '127.0.0.1', () => {
      servers.push(srv);
      resolve({ server: srv, port: srv.address().port, requestHeaders });
    });
  });
}

function startSwHttpServer() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/sw.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript', 'Service-Worker-Allowed': '/', 'Cache-Control': 'no-store' });
        res.end(`
          self.addEventListener('install', () => self.skipWaiting());
          self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
          self.addEventListener('message', async (ev) => {
            const port = ev.ports && ev.ports[0];
            const uad = self.navigator.userAgentData;
            const hi = uad ? await uad.getHighEntropyValues(['brands', 'fullVersionList', 'platform']) : null;
            const probe = await fetch('/sw-probe').then(r => r.json()).catch(e => ({ error: String(e) }));
            port && port.postMessage({
              userAgent: self.navigator.userAgent,
              brands: uad ? uad.brands : null,
              fullVersionList: hi ? hi.fullVersionList : null,
              swFetchHeaders: probe.headers || probe,
            });
          });
        `);
        return;
      }
      if (u.pathname === '/sw-probe') {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ headers: pickUaHeaders(req.headers) }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('<!doctype html><html><body>sw-host</body></html>');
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

async function collectJsSignals(win, baseUrl, crossOriginBase, modeTag) {
  return await win.webContents.executeJavaScript(`
    (async () => {
      const fetchRes = await fetch('${baseUrl}/probe?tag=${modeTag}_fetch').then(r => r.json());
      const uad = navigator.userAgentData;
      const hi = uad ? await uad.getHighEntropyValues([
        'brands', 'fullVersionList', 'uaFullVersion', 'platform',
        'platformVersion', 'architecture', 'bitness', 'model', 'wow64'
      ]) : null;

      const iframeData = await new Promise((resolve) => {
        window.addEventListener('message', (e) => resolve(e.data), { once: true });
        const f = document.createElement('iframe');
        f.src = '${baseUrl}/iframe?tag=${modeTag}_iframe';
        document.body.appendChild(f);
        setTimeout(() => resolve({ error: 'iframe-timeout' }), 4000);
      });

      const oopifData = await new Promise((resolve) => {
        window.addEventListener('message', (e) => resolve(e.data), { once: true });
        const f = document.createElement('iframe');
        f.src = '${crossOriginBase}/iframe?tag=${modeTag}_oopif';
        document.body.appendChild(f);
        setTimeout(() => resolve({ error: 'oopif-timeout' }), 4000);
      });

      const workerData = await new Promise((resolve) => {
        try {
          const w = new Worker('${baseUrl}/worker.js?tag=${modeTag}_worker');
          w.onmessage = (e) => { w.terminate(); resolve(e.data); };
          w.onerror = (e) => { w.terminate(); resolve({ error: e.message }); };
          w.postMessage('go');
          setTimeout(() => { w.terminate(); resolve({ error: 'worker-timeout' }); }, 4000);
        } catch (err) {
          resolve({ error: String(err) });
        }
      });

      return {
        userAgent: navigator.userAgent,
        appVersion: navigator.appVersion,
        platform: navigator.platform,
        webdriver: navigator.webdriver,
        brands: uad ? uad.brands : null,
        mobile: uad ? uad.mobile : null,
        uadPlatform: uad ? uad.platform : null,
        highEntropy: hi,
        fetchEchoHeaders: fetchRes.headers,
        iframeData,
        oopifData,
        workerData,
      };
    })()
  `);
}

function hasElectronLeak(obj) {
  const s = JSON.stringify(obj);
  return /electron/i.test(s);
}

async function runTests() {
  const tlsCreds = generateCert();
  const { port, requestHeaders } = await startHttpsServer(tlsCreds);
  const { port: swPort } = await startSwHttpServer();
  const BASE = `https://ua-test.example.com:${port}`;
  const CROSS = `https://cross-origin.example.org:${port}`;
  const SW_BASE = `http://127.0.0.1:${swPort}`;
  const fullChrome = process.versions.chrome;
  const major = fullChrome.split('.')[0];

  const CHROME_UA = `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
  const BRANDS = [
    { brand: 'Not(A:Brand', version: '8' },
    { brand: 'Chromium', version: major },
    { brand: 'Google Chrome', version: major },
  ];
  const FULL_BRANDS = [
    { brand: 'Not(A:Brand', version: '8.0.0.0' },
    { brand: 'Chromium', version: fullChrome },
    { brand: 'Google Chrome', version: fullChrome },
  ];
  const SEC_CH_UA_STR = `"Not(A:Brand";v="8", "Chromium";v="${major}", "Google Chrome";v="${major}"`;
  const SEC_CH_UA_FULL_STR = `"Not(A:Brand";v="8.0.0.0", "Chromium";v="${fullChrome}", "Google Chrome";v="${fullChrome}"`;

  const results = {
    electronVersion: process.versions.electron,
    chromeVersion: fullChrome,
    targetChromeUA: CHROME_UA,
    modes: {},
  };

  async function runMode(tag, { beforeWin, afterAttach } = {}) {
    const ses = session.fromPartition(`pg-v4-${tag}`);
    await ses.setProxy({ mode: 'direct' });
    if (beforeWin) await beforeWin({ ses });
    const win = makeWin(ses);
    await win.loadURL('about:blank');
    const dbg = win.webContents.debugger;
    dbg.attach('1.3');
    if (afterAttach) await afterAttach({ ses, win, dbg });

    await win.loadURL(`${BASE}/page1?tag=${tag}_doc1`);
    const js1 = await collectJsSignals(win, BASE, CROSS, `${tag}_p1`);

    // Second navigation: CROSS-ORIGIN (forces renderer process swap)
    const nav2Done = new Promise((res) => win.webContents.once('did-finish-load', res));
    await win.webContents.executeJavaScript(`location.href = '${CROSS}/page2?tag=${tag}_doc2_xorigin';`);
    await nav2Done;
    const js2 = await collectJsSignals(win, CROSS, BASE, `${tag}_p2`);

    // Service Worker check on secure localhost origin
    await win.loadURL(`${SW_BASE}/`);
    const swData = await win.webContents.executeJavaScript(`
      (async () => {
        try {
          await navigator.serviceWorker.register('/sw.js', { scope: '/' });
          await Promise.race([
            navigator.serviceWorker.ready,
            new Promise((_, rej) => setTimeout(() => rej(new Error('sw-timeout')), 3000))
          ]);
          if (!navigator.serviceWorker.controller) {
            await new Promise((res) => {
              navigator.serviceWorker.addEventListener('controllerchange', res, { once: true });
              setTimeout(res, 1000);
            });
          }
          if (!navigator.serviceWorker.controller) return { error: 'no-controller' };
          return await new Promise((resolve) => {
            const mc = new MessageChannel();
            mc.port1.onmessage = (e) => resolve(e.data);
            setTimeout(() => resolve({ error: 'sw-msg-timeout' }), 3000);
            navigator.serviceWorker.controller.postMessage({ go: true }, [mc.port2]);
          });
        } catch (err) {
          return { error: String(err) };
        }
      })()
    `);

    win.destroy();

    const doc1Hdrs = requestHeaders[`${tag}_doc1`] || {};
    const doc2Hdrs = requestHeaders[`${tag}_doc2_xorigin`] || {};
    const iframeReqHdrs = requestHeaders[`${tag}_p1_iframe`] || {};
    const oopifReqHdrs = requestHeaders[`${tag}_p1_oopif`] || {};
    const workerReqHdrs = requestHeaders[`${tag}_p1_worker`] || {};

    return {
      doc1HttpHeaders: doc1Hdrs,
      doc2CrossOriginHttpHeaders: doc2Hdrs,
      iframeHttpHeaders: iframeReqHdrs,
      oopifHttpHeaders: oopifReqHdrs,
      fetch1HttpHeaders: js1.fetchEchoHeaders,
      fetch2CrossOriginHttpHeaders: js2.fetchEchoHeaders,
      workerScriptHttpHeaders: workerReqHdrs,
      jsPage1: {
        userAgent: js1.userAgent,
        platform: js1.platform,
        webdriver: js1.webdriver,
        brands: js1.brands,
        fullVersionList: js1.highEntropy && js1.highEntropy.fullVersionList,
        architecture: js1.highEntropy && js1.highEntropy.architecture,
        platformVersion: js1.highEntropy && js1.highEntropy.platformVersion,
        bitness: js1.highEntropy && js1.highEntropy.bitness,
      },
      jsPage2CrossOriginPersist: {
        userAgent: js2.userAgent,
        brands: js2.brands,
        fullVersionList: js2.highEntropy && js2.highEntropy.fullVersionList,
      },
      iframe: js1.iframeData,
      oopif: js1.oopifData,
      worker: js1.workerData,
      serviceWorker: swData,
      leakSummary: {
        httpDoc1LeaksElectron: hasElectronLeak(doc1Hdrs),
        httpDoc2CrossOriginLeaksElectron: hasElectronLeak(doc2Hdrs),
        httpIframeLeaksElectron: hasElectronLeak(iframeReqHdrs),
        httpOopifLeaksElectron: hasElectronLeak(oopifReqHdrs),
        httpFetchLeaksElectron: hasElectronLeak(js1.fetchEchoHeaders),
        httpWorkerReqLeaksElectron: hasElectronLeak(workerReqHdrs),
        jsPage1LeaksElectron: hasElectronLeak({ ua: js1.userAgent, brands: js1.brands, hi: js1.highEntropy }),
        jsPage2CrossOriginLeaksElectron: hasElectronLeak({ ua: js2.userAgent, brands: js2.brands, hi: js2.highEntropy }),
        iframeLeaksElectron: hasElectronLeak(js1.iframeData),
        oopifLeaksElectron: hasElectronLeak(js1.oopifData),
        workerJsLeaksElectron: hasElectronLeak(js1.workerData),
        swLeaksElectron: hasElectronLeak(swData),
        hasGoogleChromeBrandInJs: JSON.stringify(js1.brands || []).includes('Google Chrome'),
        hasGoogleChromeBrandInCrossOriginJs: JSON.stringify(js2.brands || []).includes('Google Chrome'),
        hasGoogleChromeBrandInOopifJs: JSON.stringify((js1.oopifData && js1.oopifData.brands) || []).includes('Google Chrome'),
        hasGoogleChromeBrandInSwJs: JSON.stringify((swData && swData.brands) || []).includes('Google Chrome'),
        hasGoogleChromeBrandInHttpDoc1: JSON.stringify(doc1Hdrs).includes('Google Chrome'),
        hasGoogleChromeBrandInHttpDoc2CrossOrigin: JSON.stringify(doc2Hdrs).includes('Google Chrome'),
        hasGoogleChromeBrandInHttpFetch: JSON.stringify(js1.fetchEchoHeaders || {}).includes('Google Chrome'),
      },
    };
  }

  // Mode 0: Baseline
  results.modes.mode0_baseline = await runMode('m0', {});

  // Mode 1a: session.setUserAgent BEFORE new BrowserWindow (proper usage)
  results.modes.mode1a_setUserAgentBeforeWin = await runMode('m1a', {
    beforeWin: async ({ ses }) => { ses.setUserAgent(CHROME_UA); },
  });

  // Mode 1b: session.setUserAgent AFTER new BrowserWindow (common trap)
  results.modes.mode1b_setUserAgentAfterWin = await runMode('m1b', {
    afterAttach: async ({ ses }) => { ses.setUserAgent(CHROME_UA); },
  });

  // Mode 2: session.setUserAgent (before win) + webRequest.onBeforeSendHeaders rewriting Sec-CH-UA*
  results.modes.mode2_setUA_plus_headerRewrite = await runMode('m2', {
    beforeWin: async ({ ses }) => {
      ses.setUserAgent(CHROME_UA);
      ses.webRequest.onBeforeSendHeaders({ urls: ['<all_urls>'] }, (details, cb) => {
        const h = details.requestHeaders;
        for (const k of Object.keys(h)) {
          if (k.toLowerCase() === 'sec-ch-ua') h[k] = SEC_CH_UA_STR;
          if (k.toLowerCase() === 'sec-ch-ua-full-version-list') h[k] = SEC_CH_UA_FULL_STR;
        }
        cb({ requestHeaders: h });
      });
    },
  });

  // Mode 3: CDP Emulation.setUserAgentOverride(userAgentMetadata) only
  results.modes.mode3_cdpOverrideOnly = await runMode('m3', {
    afterAttach: async ({ dbg }) => {
      await dbg.sendCommand('Emulation.setUserAgentOverride', {
        userAgent: CHROME_UA,
        acceptLanguage: 'en-US,en;q=0.9',
        platform: 'MacIntel',
        userAgentMetadata: {
          brands: BRANDS,
          fullVersionList: FULL_BRANDS,
          fullVersion: fullChrome,
          platform: 'macOS',
          platformVersion: '26.6.2',
          architecture: 'arm',
          model: '',
          mobile: false,
          bitness: '64',
          wow64: false,
        },
      });
    },
  });

  // Mode 4: Combined (session.setUserAgent before win + CDP Emulation.setUserAgentOverride)
  results.modes.mode4_combined = await runMode('m4', {
    beforeWin: async ({ ses }) => { ses.setUserAgent(CHROME_UA); },
    afterAttach: async ({ dbg }) => {
      await dbg.sendCommand('Emulation.setUserAgentOverride', {
        userAgent: CHROME_UA,
        acceptLanguage: 'en-US,en;q=0.9',
        platform: 'MacIntel',
        userAgentMetadata: {
          brands: BRANDS,
          fullVersionList: FULL_BRANDS,
          fullVersion: fullChrome,
          platform: 'macOS',
          platformVersion: '26.6.2',
          architecture: 'arm',
          model: '',
          mobile: false,
          bitness: '64',
          wow64: false,
        },
      });
    },
  });

  // Mode 4b: Mode 4 + backfill ONLY missing low-entropy Sec-CH-UA* on HTTPS/localhost requests (same values as override)
  results.modes.mode4b_combined_plus_navBackfill = await runMode('m4b', {
    beforeWin: async ({ ses }) => {
      ses.setUserAgent(CHROME_UA);
      ses.webRequest.onBeforeSendHeaders({ urls: ['https://*/*', 'http://127.0.0.1/*'] }, (details, cb) => {
        const h = details.requestHeaders;
        const lowerKeys = new Set(Object.keys(h).map((k) => k.toLowerCase()));
        if (!lowerKeys.has('sec-ch-ua')) h['Sec-CH-UA'] = SEC_CH_UA_STR;
        if (!lowerKeys.has('sec-ch-ua-mobile')) h['Sec-CH-UA-Mobile'] = '?0';
        if (!lowerKeys.has('sec-ch-ua-platform')) h['Sec-CH-UA-Platform'] = '"macOS"';
        cb({ requestHeaders: h });
      });
    },
    afterAttach: async ({ dbg }) => {
      await dbg.sendCommand('Emulation.setUserAgentOverride', {
        userAgent: CHROME_UA,
        acceptLanguage: 'en-US,en;q=0.9',
        platform: 'MacIntel',
        userAgentMetadata: {
          brands: BRANDS,
          fullVersionList: FULL_BRANDS,
          fullVersion: fullChrome,
          platform: 'macOS',
          platformVersion: '26.6.2',
          architecture: 'arm',
          model: '',
          mobile: false,
          bitness: '64',
          wow64: false,
        },
      });
    },
  });

  // Mode 5: app.userAgentFallback = CHROME_UA + Mode 4b (tests whether OOPIF & SW stop leaking Electron/40.10.3)
  app.userAgentFallback = CHROME_UA;
  results.modes.mode5_appFallback_plus_4b = await runMode('m5', {
    beforeWin: async ({ ses }) => {
      ses.setUserAgent(CHROME_UA);
      ses.webRequest.onBeforeSendHeaders({ urls: ['https://*/*', 'http://127.0.0.1/*'] }, (details, cb) => {
        const h = details.requestHeaders;
        const lowerKeys = new Set(Object.keys(h).map((k) => k.toLowerCase()));
        if (!lowerKeys.has('sec-ch-ua')) h['Sec-CH-UA'] = SEC_CH_UA_STR;
        if (!lowerKeys.has('sec-ch-ua-mobile')) h['Sec-CH-UA-Mobile'] = '?0';
        if (!lowerKeys.has('sec-ch-ua-platform')) h['Sec-CH-UA-Platform'] = '"macOS"';
        cb({ requestHeaders: h });
      });
    },
    afterAttach: async ({ dbg }) => {
      await dbg.sendCommand('Emulation.setUserAgentOverride', {
        userAgent: CHROME_UA,
        acceptLanguage: 'en-US,en;q=0.9',
        platform: 'MacIntel',
        userAgentMetadata: {
          brands: BRANDS,
          fullVersionList: FULL_BRANDS,
          fullVersion: fullChrome,
          platform: 'macOS',
          platformVersion: '26.6.2',
          architecture: 'arm',
          model: '',
          mobile: false,
          bitness: '64',
          wow64: false,
        },
      });
    },
  });

  const resDir = path.join(__dirname, 'results');
  fs.mkdirSync(resDir, { recursive: true });
  fs.writeFileSync(path.join(resDir, 'v4.json'), JSON.stringify(results, null, 2));
  console.log('===V4_JSON_BEGIN===');
  console.log(JSON.stringify(results, null, 2));
  console.log('===V4_JSON_END===');
  cleanupAndExit(0);
}

app.whenReady().then(runTests);
