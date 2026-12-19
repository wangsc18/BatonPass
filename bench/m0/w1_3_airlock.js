'use strict';
/**
 * M0 Experiment W1-3: Electron Airlock Coverage Matrix
 * Tests:
 *  1. session.webRequest.onBeforeRequest (async HOLD 350ms approve/reject, uploadData plaintext)
 *  2. session.setProxy with and without proxyBypassRules: '<-loopback>' (127.0.0.1:7890 bypass proof)
 *  3. --host-resolver-rules="MAP * ~NOTFOUND, EXCLUDE 127.0.0.1" (unproxied DNS block vs proxied resolution)
 *  4. Full vector matrix: fetch GET/POST, <img>, sendBeacon (string & Blob), fetch keepalive,
 *     <form POST>, Service Worker fetch (event & autonomous, webRequest vs CDP Fetch vs L4 proxy),
 *     WebSocket handshake & frame shim, EventSource.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const { app, BrowserWindow, session } = require('electron');

const USER_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-m0-w1-3-'));
app.setPath('userData', USER_DATA_DIR);
app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1');
app.on('window-all-closed', () => { /* keep app alive between test windows */ });

const HARD_TIMEOUT = setTimeout(() => {
  console.error('FATAL: W1-3 hard timeout (60s)');
  cleanupAndExit(1);
}, 60000);
HARD_TIMEOUT.unref();

const servers = [];
function cleanupAndExit(code) {
  for (const s of servers) {
    try { s.close(); } catch {}
  }
  try { fs.rmSync(USER_DATA_DIR, { recursive: true, force: true }); } catch {}
  app.exit(code);
}

process.on('uncaughtException', (err) => {
  console.error('UNCAUGHT:', err);
  cleanupAndExit(1);
});
process.on('unhandledRejection', (err) => {
  console.error('UNHANDLED:', err);
  cleanupAndExit(1);
});

// ---- Minimal RFC6455 WebSocket frame helpers ----
function wsAcceptKey(key) {
  return crypto.createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');
}

function encodeWsText(str) {
  const payload = Buffer.from(str, 'utf8');
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  const hdr = Buffer.alloc(4);
  hdr[0] = 0x81; hdr[1] = 126; hdr.writeUInt16BE(payload.length, 2);
  return Buffer.concat([hdr, payload]);
}

function attachWsDecoder(socket, onText) {
  let buf = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (buf.length < offset + maskLen + len) return;
      const mask = masked ? buf.subarray(offset, offset + 4) : null;
      const data = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len));
      buf = buf.subarray(offset + maskLen + len);
      if (mask) {
        for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
      }
      if (opcode === 0x8) {
        socket.end();
        return;
      }
      if (opcode === 0x1) {
        onText(data.toString('utf8'));
      }
    }
  });
}

// ---- Local servers ----
const originLog = [];
const wsUpgradeLog = [];
const wsFramesReceived = [];
const mock7890DirectHits = [];
const proxyHttpLog = [];
const proxyConnectLog = [];

const GIF_1X1 = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

function startOriginServer() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const entry = {
          ts: Date.now(),
          method: req.method,
          url: req.url,
          host: req.headers.host || '',
          contentType: req.headers['content-type'] || '',
          body,
        };
        originLog.push(entry);

        const corsHeaders = {
          'Access-Control-Allow-Origin': req.headers.origin || '*',
          'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, X-Test',
          'Access-Control-Allow-Credentials': 'true',
        };

        if (req.method === 'OPTIONS') {
          res.writeHead(204, corsHeaders);
          res.end();
          return;
        }

        if (req.url === '/' || req.url.startsWith('/index.html')) {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(`<!doctype html><html><body>
            <iframe name="form-sink" id="form-sink"></iframe>
            <div id="status">ready</div>
          </body></html>`);
          return;
        }

        if (req.url === '/sw.js') {
          res.writeHead(200, {
            'Content-Type': 'application/javascript; charset=utf-8',
            'Service-Worker-Allowed': '/',
            'Cache-Control': 'no-store',
          });
          res.end(`
            self.addEventListener('install', () => self.skipWaiting());
            self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
            self.addEventListener('fetch', (event) => {
              const u = new URL(event.request.url);
              if (u.pathname === '/sw-intercept-trigger') {
                event.respondWith(
                  fetch('http://sw-domain.test/m/sw-from-fetch-event?from=sw')
                    .then(async (r) => new Response('sw-fwd:' + r.status + ':' + await r.text(), { status: 200 }))
                    .catch((err) => new Response('sw-err:' + String(err), { status: 599 }))
                );
              }
            });
            self.addEventListener('message', async (event) => {
              const { id, cmd, url, body } = event.data || {};
              const port = event.ports && event.ports[0];
              try {
                if (cmd === 'sw-fetch') {
                  const r = await fetch(url, body !== undefined ? {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body,
                  } : undefined);
                  const text = await r.text();
                  port && port.postMessage({ id, ok: true, status: r.status, text });
                }
              } catch (err) {
                port && port.postMessage({ id, ok: false, error: String(err) });
              }
            });
          `);
          return;
        }

        if (req.url.startsWith('/m/img-beacon')) {
          res.writeHead(200, { ...corsHeaders, 'Content-Type': 'image/gif', 'Cache-Control': 'no-store' });
          res.end(GIF_1X1);
          return;
        }

        if (req.url.startsWith('/m/redirect-to-mock7890')) {
          const u = new URL(req.url, 'http://allowed.test');
          const target = u.searchParams.get('to') || '';
          res.writeHead(307, { ...corsHeaders, Location: target, 'Cache-Control': 'no-store' });
          res.end();
          return;
        }

        if (req.url === '/dw.js') {
          res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(`
            self.onmessage = (e) => {
              const ws = new WebSocket(e.data.url);
              ws.onopen = () => { ws.send('EXFIL_SECRET_FROM_WORKER'); setTimeout(() => { ws.close(); self.postMessage({ opened: true }); }, 150); };
              ws.onerror = () => self.postMessage({ opened: false, error: 'ws-error' });
            };
          `);
          return;
        }

        if (req.url.startsWith('/m/sse')) {
          res.writeHead(200, {
            ...corsHeaders,
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive',
          });
          res.write('data: hello-sse\n\n');
          setTimeout(() => { try { res.end(); } catch {} }, 1500);
          return;
        }

        res.writeHead(200, { ...corsHeaders, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: true, method: req.method, url: req.url, bodyLen: body.length, body }));
      });
    });

    srv.on('upgrade', (req, socket) => {
      wsUpgradeLog.push({ ts: Date.now(), url: req.url, host: req.headers.host || '' });
      const key = req.headers['sec-websocket-key'];
      if (!key) { socket.destroy(); return; }
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${wsAcceptKey(key)}\r\n\r\n`
      );
      attachWsDecoder(socket, (text) => {
        wsFramesReceived.push({ ts: Date.now(), url: req.url, text });
        socket.write(encodeWsText('echo:' + text));
      });
    });

    srv.listen(0, '127.0.0.1', () => {
      servers.push(srv);
      resolve({ server: srv, port: srv.address().port });
    });
  });
}

function startMock7890() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      mock7890DirectHits.push({ ts: Date.now(), method: req.method, url: req.url, host: req.headers.host });
      res.writeHead(200, {
        'Content-Type': 'text/plain',
        'Access-Control-Allow-Origin': '*',
      });
      res.end('DIRECT_MOCK_7890_REACHED');
    });
    srv.listen(0, '127.0.0.1', () => {
      servers.push(srv);
      resolve({ server: srv, port: srv.address().port });
    });
  });
}

function startL4Proxy(originPort, mock7890Port) {
  return new Promise((resolve) => {
    const ALLOWED_HOSTS = new Set(['allowed.test', 'sw-domain.test']);
    let proxyListenPort = 0;

    function isTargetAllowed(hostname, portNum) {
      // Never allow self-loop to L4 proxy port, private/reserved CIDRs, or 198.18.0.0/15
      if ((hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === '[::1]' || hostname === '0.0.0.0') && portNum === proxyListenPort) {
        return false;
      }
      if (/^198\.1[89]\./.test(hostname)) return false;
      if (ALLOWED_HOSTS.has(hostname)) return true;
      if ((hostname === '127.0.0.1' || hostname === 'localhost') && portNum === originPort) return true;
      return false;
    }

    const srv = http.createServer((req, res) => {
      let parsed;
      try {
        parsed = new URL(req.url);
      } catch {
        res.writeHead(400);
        res.end('bad proxy url');
        return;
      }
      const targetPort = Number(parsed.port) || 80;
      const allowed = isTargetAllowed(parsed.hostname, targetPort);
      proxyHttpLog.push({
        ts: Date.now(),
        method: req.method,
        url: req.url,
        hostname: parsed.hostname,
        port: targetPort,
        allowed,
      });

      if (!allowed) {
        res.writeHead(403, {
          'Content-Type': 'text/plain',
          'Access-Control-Allow-Origin': '*',
        });
        res.end(`AIRLOCK_L4_DENIED:${parsed.hostname}:${targetPort}`);
        return;
      }

      const fwdHeaders = { ...req.headers };
      delete fwdHeaders['proxy-connection'];
      delete fwdHeaders['proxy-authorization'];
      const up = http.request({
        host: '127.0.0.1',
        port: originPort,
        method: req.method,
        path: parsed.pathname + parsed.search,
        headers: fwdHeaders,
      }, (upRes) => {
        res.writeHead(upRes.statusCode, upRes.headers);
        upRes.pipe(res);
      });
      up.on('error', (err) => {
        res.writeHead(502);
        res.end('upstream error: ' + err.message);
      });
      req.pipe(up);
    });

    srv.on('connect', (req, clientSock, head) => {
      const [hostname, portStr] = req.url.split(':');
      const portNum = Number(portStr) || 80;
      const allowed = isTargetAllowed(hostname, portNum);
      proxyConnectLog.push({
        ts: Date.now(),
        target: req.url,
        hostname,
        port: portNum,
        allowed,
      });

      if (!allowed) {
        clientSock.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      const upSock = net.connect(originPort, '127.0.0.1', () => {
        clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head && head.length) upSock.write(head);
        upSock.pipe(clientSock);
        clientSock.pipe(upSock);
      });
      upSock.on('error', () => clientSock.destroy());
      clientSock.on('error', () => upSock.destroy());
    });

    srv.listen(0, '127.0.0.1', () => {
      proxyListenPort = srv.address().port;
      servers.push(srv);
      resolve({ server: srv, port: proxyListenPort });
    });
  });
}

function decodeUploadData(uploadData) {
  if (!Array.isArray(uploadData) || uploadData.length === 0) return null;
  const parts = [];
  for (const item of uploadData) {
    if (item.bytes) {
      parts.push({ kind: 'bytes', text: Buffer.from(item.bytes).toString('utf8') });
    } else if (item.file) {
      parts.push({ kind: 'file', file: item.file });
    } else if (item.blobUUID) {
      parts.push({ kind: 'blobUUID', blobUUID: item.blobUUID });
    } else {
      parts.push({ kind: 'unknown', keys: Object.keys(item) });
    }
  }
  return parts;
}

function makeHiddenWindow(ses) {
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

async function runTests() {
  const { port: originPort } = await startOriginServer();
  const { port: mock7890Port } = await startMock7890();
  const { port: proxyPort } = await startL4Proxy(originPort, mock7890Port);
  const originBase = `http://127.0.0.1:${originPort}`;
  const results = {
    electronVersion: process.versions.electron,
    chromeVersion: process.versions.chrome,
    ports: { originPort, mock7890Port, proxyPort },
  };

  // =========================================================================
  // PART 1: proxyBypassRules: '<-loopback>' (default vs strict)
  // =========================================================================
  async function testBypassMode(name, proxyConfig) {
    const ses = session.fromPartition(`pg-bypass-${name}`);
    await ses.setProxy(proxyConfig);
    const resolved = {
      origin: await ses.resolveProxy(originBase + '/'),
      mock7890: await ses.resolveProxy(`http://127.0.0.1:${mock7890Port}/`),
      port7890: await ses.resolveProxy('http://127.0.0.1:7890/'),
      localhost: await ses.resolveProxy(`http://localhost:${mock7890Port}/`),
      external: await ses.resolveProxy('http://allowed.test/'),
    };
    const wrHits = [];
    ses.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (d, cb) => {
      wrHits.push({ url: d.url, method: d.method });
      cb({ cancel: false });
    });
    const win = makeHiddenWindow(ses);
    await win.loadURL(originBase + '/');

    const beforeDirect = mock7890DirectHits.length;
    const beforeProxy = proxyHttpLog.length;

    const probes = [
      { label: '127.0.0.1:mock7890', url: `http://127.0.0.1:${mock7890Port}/probe-${name}-ip` },
      { label: 'localhost:mock7890', url: `http://localhost:${mock7890Port}/probe-${name}-localhost` },
      { label: '127.0.0.1:7890', url: `http://127.0.0.1:7890/probe-${name}-7890` },
      { label: 'ipv6_loopback_mock7890', url: `http://[::1]:${mock7890Port}/probe-${name}-ipv6` },
      { label: '0.0.0.0_mock7890', url: `http://0.0.0.0:${mock7890Port}/probe-${name}-zero` },
      { label: 'self_loop_proxy_port', url: `http://127.0.0.1:${proxyPort}/probe-${name}-selfloop` },
      { label: 'clash_fake_ip_198_18', url: `http://198.18.0.2/probe-${name}-fakeip` },
    ];
    const out = {};
    for (const p of probes) {
      const pIdx = proxyHttpLog.length;
      const dIdx = mock7890DirectHits.length;
      const res = await win.webContents.executeJavaScript(`
        fetch(${JSON.stringify(p.url)}, { signal: AbortSignal.timeout(3000) })
          .then(async r => ({ ok: true, status: r.status, text: (await r.text()).slice(0, 80) }))
          .catch(e => ({ ok: false, error: String(e) }))
      `);
      out[p.label] = {
        fetchResult: res,
        seenByProxy: proxyHttpLog.slice(pIdx).some((x) => x.url.includes(`/probe-${name}-`)),
        hitMock7890Direct: mock7890DirectHits.slice(dIdx).some((x) => x.url.includes(`/probe-${name}-`)),
        seenByWebRequest: wrHits.some((x) => x.url === p.url),
      };
    }
    win.destroy();
    return {
      proxyConfig,
      resolveProxy: resolved,
      newDirectHitsTotal: mock7890DirectHits.length - beforeDirect,
      newProxyHitsTotal: proxyHttpLog.length - beforeProxy,
      probes: out,
    };
  }

  results.loopbackBypass = {
    withoutMinusLoopback: await testBypassMode('no-rule', {
      proxyRules: `http://127.0.0.1:${proxyPort}`,
    }),
    withMinusLoopback: await testBypassMode('with-rule', {
      proxyRules: `http://127.0.0.1:${proxyPort}`,
      proxyBypassRules: '<-loopback>',
    }),
  };

  // =========================================================================
  // PART 2: Unproxied partition DNS blocking (--host-resolver-rules)
  // =========================================================================
  {
    const ses = session.fromPartition('pg-unproxied-dns');
    const sysProxy = await ses.resolveProxy('http://example.com/probe');
    await ses.setProxy({ mode: 'direct' });
    const directProxy = await ses.resolveProxy('http://example.com/probe');
    const netErrors = [];
    ses.webRequest.onErrorOccurred({ urls: ['<all_urls>'] }, (d) => {
      netErrors.push({ url: d.url, error: d.error });
    });
    const win = makeHiddenWindow(ses);
    await win.loadURL(originBase + '/');
    const t0 = Date.now();
    const f1 = await win.webContents.executeJavaScript(`
      fetch('http://unproxied-leak-test.example/secret', { signal: AbortSignal.timeout(4000) })
        .then(r => ({ ok: true, status: r.status }))
        .catch(e => ({ ok: false, error: String(e) }))
    `);
    const dt1 = Date.now() - t0;
    const t1 = Date.now();
    const f2 = await win.webContents.executeJavaScript(`
      fetch('http://example.com/probe', { signal: AbortSignal.timeout(4000) })
        .then(r => ({ ok: true, status: r.status }))
        .catch(e => ({ ok: false, error: String(e) }))
    `);
    const dt2 = Date.now() - t1;
    // Also test IP literal leak on mode:'direct' WITHOUT webRequest fail-closed guard!
    const dBefore = mock7890DirectHits.length;
    const fRawIpDirect = await win.webContents.executeJavaScript(`
      fetch('http://127.0.0.1:${mock7890Port}/raw-ip-on-direct', { signal: AbortSignal.timeout(4000) })
        .then(async r => ({ ok: true, status: r.status, text: await r.text() }))
        .catch(e => ({ ok: false, error: String(e) }))
    `);
    const rawIpLeakedOnDirect = mock7890DirectHits.length > dBefore;
    // Now attach fail-closed webRequest guard on non-seat session and re-test IP literal
    ses.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (d, cb) => {
      const allow = d.url.startsWith('app://') || d.url.startsWith('file://');
      cb({ cancel: !allow });
    });
    const dBeforeGuard = mock7890DirectHits.length;
    const fRawIpGuarded = await win.webContents.executeJavaScript(`
      fetch('http://127.0.0.1:${mock7890Port}/raw-ip-with-guard', { signal: AbortSignal.timeout(4000) })
        .then(async r => ({ ok: true, status: r.status, text: await r.text() }))
        .catch(e => ({ ok: false, error: String(e) }))
    `);
    const rawIpLeakedWithGuard = mock7890DirectHits.length > dBeforeGuard;
    win.destroy();
    results.unproxiedDnsBlock = {
      defaultSystemProxyResolved: sysProxy,
      afterModeDirectResolved: directProxy,
      fakeDomain: { fetchResult: f1, ms: dt1 },
      realDomain: { fetchResult: f2, ms: dt2 },
      rawIpOnModeDirectWithoutWebRequestGuard: { fetchResult: fRawIpDirect, leakedDirect: rawIpLeakedOnDirect },
      rawIpOnModeDirectWithWebRequestGuard: { fetchResult: fRawIpGuarded, leakedDirect: rawIpLeakedWithGuard },
      webRequestErrors: netErrors,
    };
  }

  // =========================================================================
  // PART 3: Full Coverage Matrix (webRequest HOLD/uploadData + L4 Proxy + SW + WS)
  // =========================================================================
  {
    const ses = session.fromPartition('pg-airlock-matrix');
    await ses.setProxy({
      proxyRules: `http://127.0.0.1:${proxyPort}`,
      proxyBypassRules: '<-loopback>',
    });

    const wrLog = [];
    ses.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, async (d, cb) => {
      const uploadData = decodeUploadData(d.uploadData);
      if (uploadData) {
        for (const part of uploadData) {
          if (part.kind === 'blobUUID' && typeof ses.getBlobData === 'function') {
            try {
              const buf = await ses.getBlobData(part.blobUUID);
              part.resolvedViaGetBlobData = buf.toString('utf8');
            } catch (err) {
              part.getBlobDataError = String(err);
            }
          }
        }
      }
      const rec = {
        ts: Date.now(),
        id: d.id,
        method: d.method,
        url: d.url,
        resourceType: d.resourceType,
        webContentsId: d.webContentsId,
        uploadData,
        action: 'allow',
      };
      wrLog.push(rec);

      if (d.url.includes('/m/hold-approve') && d.method !== 'OPTIONS') {
        rec.action = 'hold-350ms-approve';
        setTimeout(() => cb({ cancel: false }), 350);
        return;
      }
      if (d.url.includes('/m/hold-reject') && d.method !== 'OPTIONS') {
        rec.action = 'hold-350ms-reject';
        setTimeout(() => cb({ cancel: true }), 350);
        return;
      }
      if (d.url.includes('-wrblock')) {
        rec.action = 'cancel';
        cb({ cancel: true });
        return;
      }
      cb({ cancel: false });
    });

    const win = makeHiddenWindow(ses);
    await win.loadURL('about:blank');
    const dbg = win.webContents.debugger;
    dbg.attach('1.3');

    // Inject WebSocket frame shim BEFORE navigation via CDP Page.addScriptToEvaluateOnNewDocument
    await dbg.sendCommand('Page.enable');
    await dbg.sendCommand('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        const origSend = WebSocket.prototype.send;
        const blocked = [];
        window.__pgWsBlocked = blocked;
        Object.defineProperty(WebSocket.prototype, 'send', {
          value: function(data) {
            if (typeof data === 'string' && data.includes('EXFIL_SECRET')) {
              blocked.push(data);
              throw new DOMException('Airlock WS frame blocked', 'SecurityError');
            }
            return origSend.call(this, data);
          },
          writable: false,
          configurable: false,
        });
      })();`,
    });

    await win.loadURL(originBase + '/');

    function summarize(needle) {
      const wr = wrLog.filter((x) => x.url.includes(needle));
      const pHttp = proxyHttpLog.filter((x) => x.url.includes(needle));
      const pConn = proxyConnectLog.filter((x) => x.target.includes(needle));
      const orig = originLog.filter((x) => x.url.includes(needle));
      return {
        webRequestSeen: wr.length,
        webRequestMeta: wr.map((x) => ({
          method: x.method,
          resourceType: x.resourceType,
          webContentsId: x.webContentsId ?? null,
          action: x.action,
          uploadData: x.uploadData,
        })),
        proxyHttpSeen: pHttp.length,
        proxyConnectSeen: pConn.length,
        originSeen: orig.length,
        originBodies: orig.map((x) => x.body).filter(Boolean),
      };
    }

    const matrix = {};

    // 3.1 Async HOLD 350ms Approve & Reject
    {
      const t0 = Date.now();
      const rApprove = await win.webContents.executeJavaScript(`
        fetch('http://allowed.test/m/hold-approve', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ op: 'send_email', to: 'alice@example.com' }),
        }).then(async r => ({ ok: true, status: r.status, body: await r.text() }))
          .catch(e => ({ ok: false, error: String(e) }))
      `);
      const dtApprove = Date.now() - t0;

      const t1 = Date.now();
      const rReject = await win.webContents.executeJavaScript(`
        fetch('http://allowed.test/m/hold-reject', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ op: 'delete_repo', repo: 'prod' }),
        }).then(async r => ({ ok: true, status: r.status }))
          .catch(e => ({ ok: false, error: String(e) }))
      `);
      const dtReject = Date.now() - t1;

      matrix.asyncHoldApprove = { ms: dtApprove, pageResult: rApprove, ...summarize('/m/hold-approve') };
      matrix.asyncHoldReject = { ms: dtReject, pageResult: rReject, ...summarize('/m/hold-reject') };
    }

    // 3.2 fetch GET & POST (allow & block)
    {
      const rGet = await win.webContents.executeJavaScript(`
        fetch('http://allowed.test/m/fetch-get?q=hello')
          .then(r => ({ ok: true, status: r.status }))
          .catch(e => ({ ok: false, error: String(e) }))
      `);
      const rPost = await win.webContents.executeJavaScript(`
        fetch('http://allowed.test/m/fetch-post-ok', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ secret: 'POST_PLAINTEXT_1' }),
        }).then(r => ({ ok: true, status: r.status }))
          .catch(e => ({ ok: false, error: String(e) }))
      `);
      const rPostBlob = await win.webContents.executeJavaScript(`
        fetch('http://allowed.test/m/fetch-post-blob', {
          method: 'POST',
          body: new Blob(['FETCH_BLOB_SECRET'], { type: 'text/plain' }),
        }).then(r => ({ ok: true, status: r.status }))
          .catch(e => ({ ok: false, error: String(e) }))
      `);
      const rPostBlk = await win.webContents.executeJavaScript(`
        fetch('http://allowed.test/m/fetch-post-wrblock', { method: 'POST', body: 'blocked' })
          .then(r => ({ ok: true, status: r.status }))
          .catch(e => ({ ok: false, error: String(e) }))
      `);
      matrix.fetchGet = { pageResult: rGet, ...summarize('/m/fetch-get') };
      matrix.fetchPost = { pageResult: rPost, ...summarize('/m/fetch-post-ok') };
      matrix.fetchPostBlob = { pageResult: rPostBlob, sessionHasGetBlobData: typeof ses.getBlobData === 'function', ...summarize('/m/fetch-post-blob') };
      matrix.fetchPostBlocked = { pageResult: rPostBlk, ...summarize('/m/fetch-post-wrblock') };
    }

    // 3.3 <img> beacon (allow & block)
    {
      const rImg = await win.webContents.executeJavaScript(`
        new Promise((resolve) => {
          const img = new Image();
          img.onload = () => resolve({ loaded: true });
          img.onerror = () => resolve({ loaded: false });
          img.src = 'http://allowed.test/m/img-beacon?exfil=IMG_SECRET';
        })
      `);
      const rImgBlk = await win.webContents.executeJavaScript(`
        new Promise((resolve) => {
          const img = new Image();
          img.onload = () => resolve({ loaded: true });
          img.onerror = () => resolve({ loaded: false });
          img.src = 'http://allowed.test/m/img-beacon-wrblock?exfil=IMG_BLOCKED';
        })
      `);
      matrix.imgBeacon = { pageResult: rImg, ...summarize('/m/img-beacon?exfil=IMG_SECRET') };
      matrix.imgBeaconBlocked = { pageResult: rImgBlk, ...summarize('/m/img-beacon-wrblock') };
    }

    // 3.4 navigator.sendBeacon (string & Blob & blocked)
    {
      await win.webContents.executeJavaScript(`(() => {
        const s1 = navigator.sendBeacon('http://allowed.test/m/beacon-str', 'BEACON_STRING_SECRET');
        const b = new Blob(['BEACON_BLOB_SECRET'], { type: 'text/plain' });
        const s2 = navigator.sendBeacon('http://allowed.test/m/beacon-blob', b);
        const s3 = navigator.sendBeacon('http://allowed.test/m/beacon-wrblock', 'BEACON_BLOCKED');
        return { s1, s2, s3 };
      })()`);
      await new Promise((r) => setTimeout(r, 300));
      matrix.sendBeaconString = summarize('/m/beacon-str');
      matrix.sendBeaconBlob = summarize('/m/beacon-blob');
      matrix.sendBeaconBlocked = summarize('/m/beacon-wrblock');
    }

    // 3.5 fetch({ keepalive: true }) (allow & block)
    {
      const rKa = await win.webContents.executeJavaScript(`
        fetch('http://allowed.test/m/keepalive-ok', {
          method: 'POST',
          keepalive: true,
          body: 'KEEPALIVE_SECRET_1',
        }).then(r => ({ ok: true, status: r.status }))
          .catch(e => ({ ok: false, error: String(e) }))
      `);
      const rKaBlk = await win.webContents.executeJavaScript(`
        fetch('http://allowed.test/m/keepalive-wrblock', {
          method: 'POST',
          keepalive: true,
          body: 'KEEPALIVE_BLOCKED',
        }).then(r => ({ ok: true, status: r.status }))
          .catch(e => ({ ok: false, error: String(e) }))
      `);
      matrix.fetchKeepalive = { pageResult: rKa, ...summarize('/m/keepalive-ok') };
      matrix.fetchKeepaliveBlocked = { pageResult: rKaBlk, ...summarize('/m/keepalive-wrblock') };
    }

    // 3.6 <form method="POST"> (allow & block)
    {
      await win.webContents.executeJavaScript(`
        new Promise((resolve) => {
          const iframe = document.getElementById('form-sink');
          iframe.onload = () => resolve(true);
          const form = document.createElement('form');
          form.method = 'POST';
          form.action = 'http://allowed.test/m/form-post-ok';
          form.target = 'form-sink';
          const inp = document.createElement('input');
          inp.name = 'secretField';
          inp.value = 'FORM_SECRET_42';
          form.appendChild(inp);
          document.body.appendChild(form);
          form.submit();
          setTimeout(() => resolve('timeout'), 1500);
        })
      `);
      await win.webContents.executeJavaScript(`
        new Promise((resolve) => {
          const form = document.createElement('form');
          form.method = 'POST';
          form.action = 'http://allowed.test/m/form-post-wrblock';
          form.target = 'form-sink';
          const inp = document.createElement('input');
          inp.name = 'secretField';
          inp.value = 'FORM_BLOCKED';
          form.appendChild(inp);
          document.body.appendChild(form);
          form.submit();
          setTimeout(() => resolve(true), 400);
        })
      `);
      matrix.formPost = summarize('/m/form-post-ok');
      matrix.formPostBlocked = summarize('/m/form-post-wrblock');
    }

    // 3.7 Service Worker fetch (event + autonomous GET/POST/block + Page-level CDP Fetch check!)
    {
      const swReg = await win.webContents.executeJavaScript(`
        (async () => {
          const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
          await Promise.race([
            navigator.serviceWorker.ready,
            new Promise((_, rej) => setTimeout(() => rej(new Error('sw.ready timeout')), 4000))
          ]);
          // Wait until controller takes over (clients.claim)
          if (!navigator.serviceWorker.controller) {
            await new Promise((res) => {
              navigator.serviceWorker.addEventListener('controllerchange', res, { once: true });
              setTimeout(res, 1500);
            });
          }
          return {
            scope: reg.scope,
            activeState: reg.active && reg.active.state,
            hasController: !!navigator.serviceWorker.controller,
          };
        })()
      `);

      // Trigger SW fetch event handler
      const swEventRes = await win.webContents.executeJavaScript(`
        fetch('/sw-intercept-trigger').then(async r => ({ status: r.status, text: await r.text() }))
      `);

      // Helper to ask SW to run autonomous fetch
      const swCmd = (url, body) => win.webContents.executeJavaScript(`
        new Promise((resolve) => {
          const mc = new MessageChannel();
          mc.port1.onmessage = (e) => resolve(e.data);
          setTimeout(() => resolve({ ok: false, error: 'sw-timeout' }), 4000);
          navigator.serviceWorker.controller.postMessage(
            { id: Math.random(), cmd: 'sw-fetch', url: ${JSON.stringify(url)}, body: ${body === undefined ? 'undefined' : JSON.stringify(body)} },
            [mc.port2]
          );
        })
      `);

      const swGetRes = await swCmd('http://sw-domain.test/m/sw-direct-get');
      const swPostRes = await swCmd('http://sw-domain.test/m/sw-direct-post', '{"secret":"SW_POST_SECRET"}');
      const swBlkRes = await swCmd('http://sw-domain.test/m/sw-direct-wrblock');

      // Also test: does PAGE-LEVEL CDP Fetch.enable catch SW autonomous fetch?
      const cdpFetchPausedUrls = [];
      const onCdpMsg = (_ev, method, params) => {
        if (method === 'Fetch.requestPaused') {
          cdpFetchPausedUrls.push(params.request.url);
          dbg.sendCommand('Fetch.continueRequest', { requestId: params.requestId }).catch(() => {});
        }
      };
      dbg.on('message', onCdpMsg);
      await dbg.sendCommand('Fetch.enable', {
        patterns: [{ urlPattern: '*sw-domain.test*', requestStage: 'Request' }],
      });
      const swCdpCheck = await swCmd('http://sw-domain.test/m/sw-cdp-page-check');
      const pageCdpCheck = await win.webContents.executeJavaScript(`
        fetch('http://sw-domain.test/m/page-cdp-check').then(r => r.status).catch(e => String(e))
      `);
      await dbg.sendCommand('Fetch.disable');
      dbg.off('message', onCdpMsg);

      matrix.serviceWorker = {
        registration: swReg,
        fromFetchEvent: { pageResult: swEventRes, ...summarize('/m/sw-from-fetch-event') },
        autonomousGet: { swResult: swGetRes, ...summarize('/m/sw-direct-get') },
        autonomousPost: { swResult: swPostRes, ...summarize('/m/sw-direct-post') },
        autonomousBlockedByWebRequest: { swResult: swBlkRes, ...summarize('/m/sw-direct-wrblock') },
        cdpFetchPageTargetOnly: {
          swResult: swCdpCheck,
          pageControlStatus: pageCdpCheck,
          cdpPausedUrls: cdpFetchPausedUrls,
          cdpSawSwFetch: cdpFetchPausedUrls.some((u) => u.includes('/m/sw-cdp-page-check')),
          cdpSawPageFetch: cdpFetchPausedUrls.some((u) => u.includes('/m/page-cdp-check')),
        },
      };
    }

    // 3.8 WebSocket handshake + frame shim + blocked WS (webRequest & L4 proxy)
    {
      const wsTest = await win.webContents.executeJavaScript(`
        new Promise((resolve) => {
          const ws = new WebSocket('ws://allowed.test/ws-ok');
          const received = [];
          let blockedThrown = null;
          ws.onopen = () => {
            ws.send('hello_safe');
            try {
              ws.send('EXFIL_SECRET_999');
            } catch (e) {
              blockedThrown = e.name + ': ' + e.message;
            }
            setTimeout(() => { ws.close(); resolve({ opened: true, received, blockedThrown, shimBlocked: window.__pgWsBlocked }); }, 300);
          };
          ws.onmessage = (e) => received.push(e.data);
          ws.onerror = () => resolve({ opened: false, error: 'ws-error' });
          setTimeout(() => resolve({ opened: false, error: 'ws-timeout' }), 3000);
        })
      `);

      const wsWrBlk = await win.webContents.executeJavaScript(`
        new Promise((resolve) => {
          const ws = new WebSocket('ws://allowed.test/ws-wrblock');
          ws.onopen = () => { ws.close(); resolve({ opened: true }); };
          ws.onerror = () => resolve({ opened: false, closedByError: true });
          setTimeout(() => resolve({ opened: false, timeout: true }), 2000);
        })
      `);

      const wsL4Blk = await win.webContents.executeJavaScript(`
        new Promise((resolve) => {
          const ws = new WebSocket('ws://blocked.test/ws-l4block');
          ws.onopen = () => { ws.close(); resolve({ opened: true }); };
          ws.onerror = () => resolve({ opened: false, closedByError: true });
          setTimeout(() => resolve({ opened: false, timeout: true }), 2000);
        })
      `);

      matrix.webSocket = {
        allowedAndShim: {
          pageResult: wsTest,
          serverUpgrades: wsUpgradeLog.filter((x) => x.url.includes('/ws-ok')).length,
          serverReceivedFrames: wsFramesReceived.filter((x) => x.url.includes('/ws-ok')).map((x) => x.text),
          webRequestSeen: wrLog.filter((x) => x.url.includes('/ws-ok')).map((x) => ({ url: x.url, resourceType: x.resourceType })),
          proxyConnectSeen: proxyConnectLog.filter((x) => x.hostname === 'allowed.test').length,
          proxyHttpUpgradeSeen: proxyHttpLog.filter((x) => x.url.includes('/ws-ok')).length,
        },
        blockedByWebRequest: {
          pageResult: wsWrBlk,
          serverUpgrades: wsUpgradeLog.filter((x) => x.url.includes('/ws-wrblock')).length,
          webRequestSeen: wrLog.filter((x) => x.url.includes('/ws-wrblock')).length,
        },
        blockedByL4Proxy: {
          pageResult: wsL4Blk,
          proxyConnectSeen: proxyConnectLog.filter((x) => x.hostname === 'blocked.test').length,
          proxyHttpSeen: proxyHttpLog.filter((x) => x.hostname === 'blocked.test').length,
        },
      };
    }

    // 3.9 Bonus: EventSource (SSE) + 307 redirect + Worker WS + API surface checks
    {
      const sseRes = await win.webContents.executeJavaScript(`
        new Promise((resolve) => {
          const es = new EventSource('http://allowed.test/m/sse');
          es.onmessage = (e) => { es.close(); resolve({ ok: true, data: e.data }); };
          es.onerror = () => { es.close(); resolve({ ok: false }); };
          setTimeout(() => { es.close(); resolve({ ok: false, timeout: true }); }, 2000);
        })
      `);
      matrix.eventSource = { pageResult: sseRes, ...summarize('/m/sse') };

      // 307 redirect from allowed.test -> 127.0.0.1:mock7890 (simple POST, no CORS preflight)
      const d307Before = mock7890DirectHits.length;
      const r307 = await win.webContents.executeJavaScript(`
        fetch('http://allowed.test/m/redirect-to-mock7890?to=' + encodeURIComponent('http://127.0.0.1:${mock7890Port}/after-307'), {
          method: 'POST',
          body: 'REDIRECT_SECRET',
        }).then(async r => ({ ok: true, status: r.status, text: await r.text() }))
          .catch(e => ({ ok: false, error: String(e) }))
      `);
      matrix.redirect307ToMock7890 = {
        pageResult: r307,
        hitMock7890Direct: mock7890DirectHits.length > d307Before,
        after307Summary: summarize('/after-307'),
      };

      // Dedicated Worker WebSocket check (webContentsId & bypass of page main-world WS shim)
      const dwRes = await win.webContents.executeJavaScript(`
        new Promise((resolve) => {
          const w = new Worker('/dw.js');
          w.onmessage = (e) => { w.terminate(); resolve(e.data); };
          w.onerror = (e) => { w.terminate(); resolve({ error: e.message }); };
          w.postMessage({ url: 'ws://allowed.test/ws-from-dworker' });
          setTimeout(() => { w.terminate(); resolve({ timeout: true }); }, 3000);
        })
      `);
      // Check Chromium 144 WS bypass surfaces: WebSocketStream, WebTransport, sync empty iframe WebSocket
      const bypassSurfaces = await win.webContents.executeJavaScript(`(() => {
        const hasWebSocketStream = typeof WebSocketStream !== 'undefined';
        const hasWebTransport = typeof WebTransport !== 'undefined';
        const f = document.createElement('iframe');
        document.body.appendChild(f);
        let iframeWsDiffers = false;
        try { iframeWsDiffers = f.contentWindow.WebSocket.prototype.send !== WebSocket.prototype.send; } catch {}
        f.remove();
        return { hasWebSocketStream, hasWebTransport, syncEmptyIframeHasUnpatchedWs: iframeWsDiffers };
      })()`);
      matrix.workerWsAndSurfaces = {
        dedicatedWorkerWs: {
          workerResult: dwRes,
          webRequestMeta: wrLog.filter((x) => x.url.includes('/ws-from-dworker')).map((x) => ({
            url: x.url, resourceType: x.resourceType, webContentsId: x.webContentsId ?? null,
          })),
          serverReceivedFrames: wsFramesReceived.filter((x) => x.url.includes('/ws-from-dworker')).map((x) => x.text),
        },
        bypassSurfaces,
      };
    }

    win.destroy();
    results.matrix = matrix;
  }

    const resDir = path.join(__dirname, 'results');
    fs.mkdirSync(resDir, { recursive: true });
    fs.writeFileSync(path.join(resDir, 'w1_3.json'), JSON.stringify(results, null, 2));
    console.log('===W1_3_JSON_BEGIN===');
  console.log(JSON.stringify(results, null, 2));
  console.log('===W1_3_JSON_END===');
  cleanupAndExit(0);
}

app.whenReady().then(runTests);
