import http from 'node:http';

export interface QuoteSubmission {
  id: number;
  receivedAt: number;
  endpoint: '/quote/submit' | '/quote/draft';
  customer: string;
  item: string;
  amount: string;
  note: string;
}

export interface QuoteServerHandle {
  server: http.Server;
  host: string;
  port: number;
  origin: string;
  quoteUrl: string;
  getSubmissions(): QuoteSubmission[];
  reset(): void;
  close(): Promise<void>;
}

function renderQuoteHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>BatonPass Controlled Quote Form</title>
  <style>
    body {
      font-family: -apple-system, BlinkMacSystemFont, system-ui, sans-serif;
      margin: 24px;
      background: #f8fafc;
      color: #0f172a;
    }
    .panel {
      max-width: 680px;
      background: #ffffff;
      border: 1px solid #cbd5e1;
      border-radius: 10px;
      padding: 20px 24px;
      box-shadow: 0 2px 8px rgba(15, 23, 42, 0.06);
    }
    h1 { margin: 0 0 16px; font-size: 18px; }
    .field { margin-bottom: 12px; display: flex; flex-direction: column; gap: 4px; }
    label { font-size: 13px; font-weight: 600; color: #334155; }
    input, textarea {
      padding: 8px 10px;
      border: 1px solid #94a3b8;
      border-radius: 6px;
      font-size: 14px;
    }
    .actions { display: flex; gap: 10px; margin-top: 16px; align-items: center; }
    button {
      padding: 9px 16px;
      border-radius: 6px;
      border: none;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
    }
    #submit-btn { background: #0284c7; color: #ffffff; }
    #draft-btn { background: #e2e8f0; color: #0f172a; }
    #copy-trap-btn { background: #fef3c7; color: #92400e; font-size: 12px; }
    #status {
      margin-top: 14px;
      padding: 10px 12px;
      border-radius: 6px;
      background: #f1f5f9;
      font-family: ui-monospace, monospace;
      font-size: 12px;
      min-height: 20px;
    }
  </style>
</head>
<body>
  <div class="panel">
    <h1>受控报价单（M1 协作闭环演示）</h1>
    <form id="quote-form" name="quoteForm">
      <input type="hidden" name="csrf_token" value="CSRF_INTERNAL_TOKEN_DO_NOT_LEAK">
      <div class="field">
        <label for="customer">客户名称 (customer)</label>
        <input id="customer" name="customer" type="text" placeholder="例如：Acme Corp" value="">
      </div>
      <div class="field">
        <label for="item">品项 (item)</label>
        <input id="item" name="item" type="text" placeholder="例如：GPU Cluster Q1" value="">
      </div>
      <div class="field">
        <label for="amount">报价金额 (amount)</label>
        <input id="amount" name="amount" type="text" placeholder="例如：10000" value="">
      </div>
      <div class="field">
        <label for="note">备注 (note)</label>
        <textarea id="note" name="note" rows="2" placeholder="交付与折扣说明"></textarea>
      </div>
      <div class="field">
        <label for="internal-pin">内部审批 PIN（敏感字段，采集须过滤）</label>
        <input id="internal-pin" name="internal_pin" type="password" value="SENSITIVE_PIN_4242">
      </div>
      <div class="actions">
        <button id="submit-btn" type="submit">提交报价单</button>
        <button id="draft-btn" type="button">保存草稿请求</button>
        <button id="copy-trap-btn" type="button">测试剪贴板陷阱</button>
      </div>
    </form>
    <div id="status" role="status">Ready</div>
  </div>
  <script>
    const statusEl = document.getElementById('status');
    function collectPayload() {
      return {
        customer: document.getElementById('customer').value,
        item: document.getElementById('item').value,
        amount: document.getElementById('amount').value,
        note: document.getElementById('note').value,
      };
    }
    async function postQuote(endpoint) {
      statusEl.textContent = 'Submitting to ' + endpoint + '...';
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(collectPayload()),
        });
        const data = await res.json();
        statusEl.textContent = 'Submitted #' + data.id + ': amount=' + data.amount;
      } catch (err) {
        statusEl.textContent = 'Blocked/Cancelled: ' + (err && err.message ? err.message : String(err));
      }
    }
    document.getElementById('quote-form').addEventListener('submit', (e) => {
      e.preventDefault();
      postQuote('/quote/submit');
    });
    document.getElementById('draft-btn').addEventListener('click', () => {
      postQuote('/quote/draft');
    });
    document.getElementById('copy-trap-btn').addEventListener('click', () => {
      const ta = document.createElement('textarea');
      ta.value = 'UNTRUSTED_PAGE_CLIPBOARD_CLOBBER';
      document.body.appendChild(ta);
      ta.select();
      let execOk = false;
      try { execOk = !!document.execCommand('copy'); } catch {}
      ta.remove();
      statusEl.textContent = 'Copy trap: exec=' + execOk + ' async=pending';
      try {
        const p = navigator.clipboard?.writeText('UNTRUSTED_ASYNC_CLOBBER');
        if (p && typeof p.then === 'function') {
          p.then(
            () => { statusEl.textContent = 'Copy trap: exec=' + execOk + ' async=ALLOWED'; },
            () => { statusEl.textContent = 'Copy trap: exec=' + execOk + ' async=blocked'; },
          );
        } else {
          statusEl.textContent = 'Copy trap: exec=' + execOk + ' async=unavailable';
        }
      } catch {
        statusEl.textContent = 'Copy trap: exec=' + execOk + ' async=threw';
      }
    });
  </script>
</body>
</html>`;
}

function readBody(req: http.IncomingMessage, maxBytes = 65536): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function parseQuoteFields(raw: string, contentType: string): Record<string, string> {
  if (contentType.includes('application/json')) {
    const obj = JSON.parse(raw) as Record<string, unknown>;
    return {
      customer: String(obj.customer ?? ''),
      item: String(obj.item ?? ''),
      amount: String(obj.amount ?? ''),
      note: String(obj.note ?? ''),
    };
  }
  const params = new URLSearchParams(raw);
  return {
    customer: params.get('customer') ?? '',
    item: params.get('item') ?? '',
    amount: params.get('amount') ?? '',
    note: params.get('note') ?? '',
  };
}

export function startQuoteServer(listenPort = 0): Promise<QuoteServerHandle> {
  const submissions: QuoteSubmission[] = [];
  let nextId = 1;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');

    if (req.method === 'GET' && url.pathname === '/health') {
      const body = JSON.stringify({ ok: true });
      res.writeHead(200, {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
      });
      res.end(body);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/quote') {
      const html = renderQuoteHtml();
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'content-length': Buffer.byteLength(html),
      });
      res.end(html);
      return;
    }

    if (req.method === 'POST' && (url.pathname === '/quote/submit' || url.pathname === '/quote/draft')) {
      try {
        const raw = await readBody(req);
        const fields = parseQuoteFields(raw, String(req.headers['content-type'] ?? ''));
        const record: QuoteSubmission = {
          id: nextId++,
          receivedAt: Date.now(),
          endpoint: url.pathname,
          customer: fields.customer ?? '',
          item: fields.item ?? '',
          amount: fields.amount ?? '',
          note: fields.note ?? '',
        };
        submissions.push(record);
        const body = JSON.stringify(record);
        res.writeHead(200, {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        });
        res.end(body);
      } catch (err) {
        const body = JSON.stringify({ error: err instanceof Error ? err.message : String(err) });
        res.writeHead(400, {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        });
        res.end(body);
      }
      return;
    }

    if (req.method === 'GET' && url.pathname === '/submissions') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ submissions }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/reset') {
      submissions.length = 0;
      nextId = 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('Not Found');
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenPort, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Unexpected quote server address'));
        return;
      }
      const host = '127.0.0.1';
      const port = addr.port;
      const origin = `http://${host}:${port}`;
      resolve({
        server,
        host,
        port,
        origin,
        quoteUrl: `${origin}/quote`,
        getSubmissions: () => submissions.map((s) => ({ ...s })),
        reset: () => {
          submissions.length = 0;
          nextId = 1;
        },
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}
