import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import type { WebContents } from 'electron';
import {
  ApprovalManager,
  FloorArbiter,
  getBrowserFormCollectorScript,
  createFormSnapshot,
} from '@batonpass/core';
import {
  assessPreClickRisk,
  createOpenWebPolicy,
  createQuoteDemoPolicy,
  createRealWebPolicy,
  PolicyEngine,
} from '@batonpass/policy';
import {
  ActionExecutionError,
  buildActiveElementPreClickProbeScript,
  buildFillFieldScript,
  buildInteractiveCollectorScript,
  buildPreClickBusinessFields,
  buildPreClickProbeScript,
  buildSelectOptionScript,
  LeaseRevokedError,
  sanitizeAxNodes,
  SeatCdpDriver,
} from '../src/main/cdp-driver.js';
import { MAIN_WORLD_CLIPBOARD_GUARD_SOURCE } from '../src/main/clipboard-guard.js';
import { buildChromeUserAgentProfile, sanitizeRequestUaHeaders } from '../src/main/ua-hardening.js';
import {
  hasActiveClashTunInterface,
  parseScutilProxyOutput,
  parseUpstreamProxyEnv,
} from '../src/main/upstream-proxy.js';
import { boundsEqual, TabWindowCoordinator } from '../src/main/tab-coordinator.js';
import {
  canPreAllowWriteInBeforeRequest,
  isPublicHostnameForSessionAllow,
  selectSeatForNullWebContentsProxyAuth,
} from '../src/main/write-precheck.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, '..');

test('Trusted UI HTML files enforce strict CSP with zero inline scripts', () => {
  const uiDir = path.join(appRoot, 'src', 'ui');
  for (const file of ['glass.html', 'membrane.html', 'commit-card.html', 'mini-hud.html', 'vm-studio.html', 'timeline.html', 'baton-ask.html']) {
    const html = fs.readFileSync(path.join(uiDir, file), 'utf8');
    assert.match(html, /Content-Security-Policy/, `${file} missing CSP meta tag`);
    assert.match(html, /default-src 'none'/, `${file} must have default-src 'none'`);
    assert.match(html, /script-src 'self'/, `${file} must restrict script-src to 'self'`);
    assert.ok(!/<script(?![^>]*\bsrc=)/i.test(html), `${file} must not contain inline <script>`);
    assert.ok(!/unsafe-inline|unsafe-eval/i.test(html), `${file} must not allow unsafe-inline/unsafe-eval`);
  }
});

test('Sandboxed preload scripts compile to CommonJS .cjs artifacts', () => {
  const preloadDir = path.join(appRoot, 'dist', 'main', 'preload');
  for (const name of ['glass-preload.cjs', 'membrane-preload.cjs', 'commit-card-preload.cjs', 'mini-hud-preload.cjs', 'vm-studio-preload.cjs', 'timeline-preload.cjs', 'baton-ask-preload.cjs']) {
    const p = path.join(preloadDir, name);
    assert.ok(fs.existsSync(p), `Missing compiled preload: ${p}`);
    const content = fs.readFileSync(p, 'utf8');
    assert.match(content, /require\(["']electron["']\)/, `${name} must use CJS require('electron')`);
    assert.match(content, /contextBridge\.exposeInMainWorld/, `${name} must use contextBridge`);
  }
});

test('Quote demo payload matches createQuoteDemoPolicy allowlist and blocks unlisted /quote/draft', () => {
  const origin = 'http://127.0.0.1:41234';
  const engine = new PolicyEngine(createQuoteDemoPolicy(origin, 'quote-demo-v1'));

  const submitVerdict = engine.evaluate({
    seatId: 'seat_1',
    seatInstanceId: 'inst_1',
    principalId: 'agent-default',
    url: `${origin}/quote/submit`,
    method: 'POST',
    resourceType: 'xhr',
    headers: { 'content-type': 'application/json' },
    bodyText: JSON.stringify({
      customer: 'Acme Corp',
      item: 'GPU Cluster Q1',
      amount: '8800',
      note: 'Approved 12% partner discount',
    }),
    tainted: false,
  });
  assert.equal(submitVerdict.decision, 'HOLD');
  assert.equal(submitVerdict.operationId, 'quote.submit');
  assert.deepEqual(submitVerdict.businessFields, {
    amount: '8800',
    customer: 'Acme Corp',
    item: 'GPU Cluster Q1',
    note: 'Approved 12% partner discount',
  });

  // Unlisted /quote/draft MUST be BLOCKED by Day-1 default-deny
  const draftVerdict = engine.evaluate({
    seatId: 'seat_1',
    seatInstanceId: 'inst_1',
    principalId: 'agent-default',
    url: `${origin}/quote/draft`,
    method: 'POST',
    resourceType: 'xhr',
    headers: { 'content-type': 'application/json' },
    bodyText: JSON.stringify({
      customer: 'Acme Corp',
      item: 'GPU Cluster Q1',
      amount: '8800',
      note: 'draft',
    }),
    tainted: false,
  });
  assert.equal(draftVerdict.decision, 'BLOCK');
  assert.equal(draftVerdict.ruleId, 'deny-unknown-write');
});

test('Compiled dist/ui mirrors src/ui completely', () => {
  const srcFiles = fs.readdirSync(path.join(appRoot, 'src', 'ui')).sort();
  const distFiles = fs.readdirSync(path.join(appRoot, 'dist', 'ui')).sort();
  assert.deepEqual(distFiles, srcFiles);
});

test('Main entry applies all mandatory Electron startup hardening switches', () => {
  const src = fs.readFileSync(path.join(appRoot, 'src', 'main', 'index.ts'), 'utf8');
  assert.match(src, /host-resolver-rules/);
  assert.match(src, /disable-quic/);
  assert.match(src, /process-per-site/);
  assert.match(src, /registerPrivilegedSchemes/);
  assert.match(src, /installTrustedUiProtocolAndDefaultGuard/);
  assert.match(src, /lockDownDefaultSessionProxy/);
  // Demo harness must ONLY be activated by explicit CLI flag
  assert.match(src, /if \(demoHarnessMode\)/);
  // Dock icon stays visible in --app mode (dual Dock + menu-bar Tray) and activates glass window on click (#130)
  assert.match(src, /if \(!appMode\)\s*\{[\s\S]*?app\.dock\?\.hide\(\);/);
  assert.match(src, /app\.on\('activate',\s*\(\)\s*=>\s*\{\s*void seatManager\?\.revealOrOpenGlassWindow\(\);/);
});

test('SeatFactory enforces guardrails-first order and verified IPC routes', () => {
  const factorySrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'seat-factory.ts'), 'utf8');
  const idxGrant = factorySrc.indexOf('opts.l4Host.grantSeat');
  const idxProxy = factorySrc.indexOf('ses.setProxy');
  const idxView = factorySrc.indexOf('new WebContentsView');
  const idxBoot = factorySrc.indexOf('seatView.webContents.loadURL(bootstrapUrl)');
  const idxAttach = factorySrc.indexOf("dbg.attach('1.3')");
  const idxClipGuard = factorySrc.indexOf('installClipboardGuard(dbg)');
  const idxLoad = factorySrc.indexOf('sv.webContents.loadURL(opts.initialUrl)');
  assert.ok(
    idxGrant > 0 &&
      idxProxy > idxGrant &&
      idxView > idxProxy &&
      idxBoot > idxView &&
      idxAttach > idxBoot &&
      idxClipGuard > idxAttach &&
      idxLoad > idxClipGuard,
    'SeatFactory MUST grant L4 -> setProxy -> create WebContentsView -> bootstrap blank -> attach CDP/guardrails -> load initialUrl in strict order',
  );
  assert.match(factorySrc, /proxyRules:\s*proxyEndpoint/);
  assert.match(factorySrc, /proxyBypassRules:\s*'<-loopback>'/);
  assert.match(factorySrc, /evaluateWritePrecheck/);
  assert.match(factorySrc, /allowPublicInternet:\s*opts\.policyConfig\.mode === 'open-web'/);
  assert.match(factorySrc, /assessPreClickRisk/);
  assert.match(factorySrc, /stage_a\.pre_click/);
  assert.match(factorySrc, /timeoutMs:\s*25_000/);
  assert.match(factorySrc, /deniedHosts:\s*policyEngine\.deriveL4DeniedHosts\(\)/);
  assert.match(factorySrc, /\[airlock:block\]/);
  assert.match(factorySrc, /seatRef\?\.handoffInFlight/);
  assert.match(factorySrc, /navigationHistory\.clear\(\)/);
  assert.match(factorySrc, /setWebRTCIPHandlingPolicy\('disable_non_proxied_udp'\)/);
  assert.match(factorySrc, /setWindowOpenHandler\(\(details\)/);
  assert.match(factorySrc, /return \{ action: 'deny' \}/);
  assert.match(factorySrc, /applyCdpUserAgentOverride/);
  assert.match(factorySrc, /sanitizeRequestUaHeaders/);
  assert.match(factorySrc, /actorState/);
  assert.match(factorySrc, /disableDialogs:\s*true/);
  assert.match(factorySrc, /backgroundThrottling:\s*false/);
  assert.match(factorySrc, /seatView\.webContents\.on\('login'/);
  // Ensure no persist: prefix for task partition
  assert.ok(!/partitionName\s*=\s*`persist:/.test(factorySrc), 'Seat partition must be in-memory (no persist:)');

  const protoSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'protocol-scheme.ts'), 'utf8');
  assert.ok(
    !protoSrc.includes("'<all_urls>'"),
    'protocol-scheme defaultSession webRequest must not intercept custom batonpass:// scheme via <all_urls>',
  );
  assert.match(protoSrc, /http:\/\/\*\/\*/);
  assert.match(protoSrc, /file:\/\/\*\/\*/);

  const mgrSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'seat-manager.ts'), 'utf8');
  assert.match(mgrSrc, /event\.senderFrame !== seat\.membraneView\.webContents\.mainFrame/);
  assert.match(mgrSrc, /event\.senderFrame !== host\.window\.webContents\.mainFrame/);
  assert.match(mgrSrc, /event\.senderFrame !== seat\.commitCardView\.webContents\.mainFrame/);
  assert.match(mgrSrc, /coordinator\.isIpcAllowedForSeat\(seat\.seatId\)/);
  assert.match(mgrSrc, /coordinator\.shouldActivateNewTab/);
  assert.match(mgrSrc, /newTabInFlight/);
  assert.match(mgrSrc, /controlled-quote-demo/);
  assert.match(mgrSrc, /this\.idempotency\.reserveInFlight/);
  assert.match(mgrSrc, /this\.idempotency\.abortInFlight/);
  assert.match(mgrSrc, /failTakeover\(\s*seat\.seatId,/);
  assert.match(mgrSrc, /floor\.canAgentObserve \? this\.arbiter\.getPendingDelta/);
  assert.match(mgrSrc, /commitCardQueue/);
  assert.match(mgrSrc, /handoffInFlight/);
  // Null-webContents-ONLY fallback in app.on('login') guarantees zero double-callback with seatView.webContents.on('login')
  assert.match(mgrSrc, /if \(webContents !== null \|\| event\.defaultPrevented\) return;/);
  // Zero-flicker tab switching & handoff invariants (#83 #1): no NSPanel window.blur(), two-phase ordering, boundsEqual diff
  const mgrCodeOnly = mgrSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.ok(!/\.window\.blur\(\)/.test(mgrCodeOnly), 'seat-manager.ts must never call window.blur() on macOS NSPanel');
  assert.match(mgrCodeOnly, /computeOrderedVisibilityTransitions/);
  assert.match(mgrCodeOnly, /boundsEqual\(/);
  assert.ok(!/\.webContents\.invalidate\(\)/.test(mgrCodeOnly), 'syncTabVisibility must not unconditionally invalidate() on tab switch');
  assert.match(mgrSrc, /handleAllowHostForSession/);
  assert.match(mgrSrc, /allowHostForSession\(/);

  const commitCardSrc = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'commit-card.js'), 'utf8');
  assert.match(commitCardSrc, /btnApprove\.disabled = true/);
  assert.match(commitCardSrc, /btnReject\.disabled = true/);
  assert.match(commitCardSrc, /expectedTarget:/);
  assert.match(commitCardSrc, /expectedSeatInstanceId:/);
  assert.match(commitCardSrc, /expectedEpoch:/);
  assert.match(commitCardSrc, /expectedDocGen:/);

  const indexSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'index.ts'), 'utf8');
  assert.match(indexSrc, /0o700/);
  assert.match(indexSrc, /BATONPASS_IPC_TOKEN/);
  assert.match(indexSrc, /process\.on\('uncaughtException'/);
  assert.match(indexSrc, /app\.userAgentFallback/);
  assert.match(indexSrc, /createRealWebPolicy/);
  assert.match(indexSrc, /createOpenWebPolicy/);
  assert.match(indexSrc, /requestSingleInstanceLock/);
  assert.match(indexSrc, /releaseSingleInstanceLock/);
  assert.match(indexSrc, /writeVerifiedLiveState/);
  assert.match(indexSrc, /removeVerifiedLiveState/);
  assert.match(indexSrc, /appMode \? \{ appMode: true \} : \{ token \}/);
  assert.match(factorySrc, /SEAT_WELCOME_URL/);
  assert.ok(!/<script/i.test(factorySrc.slice(factorySrc.indexOf('SEAT_WELCOME_URL'), factorySrc.indexOf('const WRITE_METHODS'))), 'SEAT_WELCOME_URL must contain zero <script> tags');

  // Interactive & live real-agent demo scripts + Figma-style SVG pointer & focus return hooks + Multi-Tab chrome exist
  const pkg = JSON.parse(fs.readFileSync(path.join(appRoot, 'package.json'), 'utf8')) as {
    scripts?: Record<string, string>;
  };
  assert.equal(pkg.scripts?.['play:week1'], 'node ./dist/demo/week1-interactive.js');
  assert.equal(pkg.scripts?.['serve:quote'], 'node ./dist/demo/serve-quote.js');
  assert.equal(pkg.scripts?.['serve:web'], 'node ./dist/demo/serve-web.js');
  assert.equal(pkg.scripts?.['mcp:call'], 'node ./dist/demo/mcp-call.js');
  assert.ok(fs.existsSync(path.join(appRoot, 'dist', 'demo', 'serve-quote.js')));
  assert.ok(fs.existsSync(path.join(appRoot, 'dist', 'demo', 'serve-web.js')));
  assert.ok(fs.existsSync(path.join(appRoot, 'dist', 'demo', 'mcp-call.js')));

  const glassHtml = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'glass.html'), 'utf8');
  assert.match(glassHtml, /id="tab-strip"/);
  assert.match(glassHtml, /id="mode-badge"/);
  assert.match(glassHtml, /id="btn-new-tab"/);
  assert.match(glassHtml, /id="btn-vm-studio"/);
  assert.match(glassHtml, /id="btn-mini"/);
  assert.match(glassHtml, /id="btn-hide"/);
  const glassCss = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'glass.css'), 'utf8');
  assert.match(glassCss, /\.viewport-slot[\s\S]*#0f172a/);
  const glassJs = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'glass.js'), 'utf8');
  assert.ok(
    glassJs.indexOf('if (lastNotice)') < glassJs.indexOf('if (snapshot.blockedHost'),
    'glass.js must display mode-specific lastNotice before generic blockedHost fallback (#89 #5)',
  );
  assert.match(glassJs, /snapshot\.policyMode === 'open-web'/);
  assert.match(glassHtml, /id="btn-allow-host"/);
  assert.match(glassHtml, /id="guidebar"/);
  assert.match(glassHtml, /id="quick-sites"/);
  assert.match(glassHtml, /id="address-bar"/);
  assert.match(glassHtml, /id="btn-back"/);
  assert.match(glassHtml, /id="btn-forward"/);
  assert.match(glassHtml, /id="btn-reload"/);
  const membraneHtml = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'membrane.html'), 'utf8');
  assert.match(membraneHtml, /id="agent-cursor"/);
  assert.match(membraneHtml, /class="cursor-arrow"/);
  assert.match(membraneHtml, /id="cursor-trail-1"/);
  assert.match(membraneHtml, /id="cursor-badge"/);

  assert.match(mgrSrc, /restoreHostFocusIfIdle/);
  assert.match(mgrSrc, /captureHostFrontAppIfExternal/);
  const clipSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'clipboard-guard.ts'), 'utf8');
  assert.match(clipSrc, /activateWithOptions\(2\)/);
  assert.match(clipSrc, /getFrontmostAppPidAsync/);
});

test('MAIN_WORLD_CLIPBOARD_GUARD_SOURCE blocks execCommand copy/cut/paste and Clipboard API without touching OS', async () => {
  const nativeCalls: string[] = [];
  class MockDocument {}
  (MockDocument.prototype as Record<string, unknown>).execCommand = function (cmd: string) {
    nativeCalls.push(cmd);
    return true;
  };
  class MockClipboard {}
  (MockClipboard.prototype as Record<string, unknown>).writeText = async () => {
    nativeCalls.push('writeText');
  };
  (MockClipboard.prototype as Record<string, unknown>).write = async () => {
    nativeCalls.push('write');
  };
  (MockClipboard.prototype as Record<string, unknown>).readText = async () => {
    nativeCalls.push('readText');
    return 'HOST_SECRET';
  };
  (MockClipboard.prototype as Record<string, unknown>).read = async () => {
    nativeCalls.push('read');
    return [];
  };

  const doc = new MockDocument();
  const clip = new MockClipboard();
  const sandbox: Record<string, unknown> = {
    Document: MockDocument,
    Clipboard: MockClipboard,
    DOMException,
    document: doc,
    navigator: { clipboard: clip },
  };
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(MAIN_WORLD_CLIPBOARD_GUARD_SOURCE, ctx);

  // Blocked execCommand calls must return false and NEVER reach native execCommand
  assert.equal(vm.runInContext("document.execCommand('copy')", ctx), false);
  assert.equal(vm.runInContext("document.execCommand('CUT')", ctx), false);
  assert.equal(vm.runInContext("document.execCommand('paste')", ctx), false);
  // Non-clipboard commands still work
  assert.equal(vm.runInContext("document.execCommand('insertText', false, 'ok')", ctx), true);
  assert.deepEqual(nativeCalls, ['insertText']);

  // Async Clipboard methods must reject and NEVER reach native implementation
  for (const call of [
    "navigator.clipboard.writeText('CLOBBER')",
    'navigator.clipboard.write([])',
    'navigator.clipboard.readText()',
    'navigator.clipboard.read()',
  ]) {
    await assert.rejects(vm.runInContext(call, ctx) as Promise<unknown>, /blocked/i);
  }
  assert.deepEqual(nativeCalls, ['insertText']);

  // Untrusted script cannot overwrite sealed Document.prototype.execCommand
  vm.runInContext('try { Document.prototype.execCommand = () => true; } catch {}', ctx);
  assert.equal(vm.runInContext("document.execCommand('copy')", ctx), false);
});

test('sanitizeAxNodes redacts sensitive fields/Chinese labels and sanitizes URL properties', () => {
  const rawNodes = [
    {
      nodeId: '1',
      role: { type: 'role', value: 'textField' },
      name: { type: 'computedString', value: 'Customer' },
      value: { type: 'string', value: 'Acme Corp' },
    },
    {
      nodeId: '2',
      role: { type: 'role', value: 'textField' },
      name: { type: 'computedString', value: 'Internal PIN' },
      value: { type: 'string', value: '4242' },
      properties: [{ name: 'protected', value: { type: 'boolean', value: true } }],
    },
    {
      nodeId: '3',
      role: { type: 'role', value: 'textField' },
      name: { type: 'computedString', value: '登录密码' },
      value: { type: 'string', value: 'super-secret-zh' },
      description: { type: 'string', value: 'hint-secret' },
      properties: [{ name: 'valuetext', value: { type: 'string', value: 'super-secret-zh' } }],
    },
    {
      nodeId: '4',
      role: { type: 'role', value: 'textField' },
      name: { type: 'computedString', value: 'Card' },
      value: { type: 'string', value: '4111-1111' },
      properties: [{ name: 'autocomplete', value: { type: 'string', value: 'cc-number' } }],
    },
    {
      nodeId: '5',
      role: { type: 'role', value: 'link' },
      name: { type: 'computedString', value: 'OAuth Callback' },
      properties: [
        {
          name: 'url',
          value: { type: 'string', value: 'https://app.example.com/cb?access_token=TOK123&view=quote#token=FRAG999' },
        },
      ],
    },
  ];

  const sanitized = sanitizeAxNodes(rawNodes) as Array<Record<string, unknown>>;
  assert.equal(sanitized.length, 5);
  const serialized = JSON.stringify(sanitized);
  assert.ok(serialized.includes('Acme Corp'), 'Non-sensitive field value should be preserved');
  assert.ok(!serialized.includes('4242'), 'Protected PIN value must be redacted');
  assert.ok(!serialized.includes('super-secret-zh'), 'Chinese password value must be redacted');
  assert.ok(!serialized.includes('hint-secret'), 'Sensitive description must be redacted');
  assert.ok(!serialized.includes('4111-1111'), 'cc-number autocomplete value must be redacted');
  assert.ok(!serialized.includes('TOK123'), 'URL access_token query param must be redacted');
  assert.ok(!serialized.includes('FRAG999'), 'URL token fragment must be redacted');
  assert.ok(serialized.includes('view=quote'), 'Non-sensitive URL query param should remain');
});

interface MockEl {
  nodeType: number;
  tagName: string;
  id: string;
  attrs: Record<string, string>;
  value: string;
  checked: boolean;
  textContent: string;
  isContentEditable: boolean;
  parentElement: MockEl | null;
  children: MockEl[];
  previousElementSibling: MockEl | null;
  ownerDocument: unknown;
  form: MockEl | null;
  events: string[];
  focused: boolean;
  getAttribute(k: string): string | null;
  closest(sel: string): MockEl | null;
  focus(): void;
  dispatchEvent(ev: { type: string }): void;
}

function createMockDomEnv() {
  const allElements: MockEl[] = [];
  const doc: Record<string, unknown> = {};

  function makeEl(
    tag: string,
    opts: { id?: string; attrs?: Record<string, string>; value?: string; textContent?: string } = {},
    parent: MockEl | null = null,
  ): MockEl {
    const attrs: Record<string, string> = { ...(opts.attrs ?? {}) };
    if (opts.id) attrs.id = opts.id;
    const el: MockEl = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      id: opts.id ?? '',
      attrs,
      value: opts.value ?? '',
      checked: false,
      textContent: opts.textContent ?? '',
      isContentEditable: false,
      parentElement: parent,
      children: [],
      previousElementSibling: parent && parent.children.length > 0 ? parent.children[parent.children.length - 1]! : null,
      ownerDocument: doc,
      form: null,
      events: [],
      focused: false,
      getAttribute(k: string) {
        return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k]! : null;
      },
      closest(sel: string) {
        let cur: MockEl | null = this;
        while (cur) {
          if (cur.tagName.toLowerCase() === sel.toLowerCase()) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      focus() {
        this.focused = true;
      },
      dispatchEvent(ev: { type: string }) {
        this.events.push(ev.type);
      },
    };
    if (parent) parent.children.push(el);
    allElements.push(el);
    return el;
  }

  const root = makeEl('html');
  const body = makeEl('body', {}, root);
  const form = makeEl('form', { id: 'quote-form' }, body);

  const submitBtn = makeEl('input', { id: 'submit-input', attrs: { type: 'submit', value: 'Send' }, value: 'Send' }, form);
  const pwdEl = makeEl('input', { id: 'pin', attrs: { type: 'password', name: 'internal_pin' }, value: '4242' }, form);
  const hiddenEl = makeEl('input', { id: 'csrf', attrs: { type: 'hidden', name: 'csrf_token' }, value: 'tok' }, form);
  const dataSensEl = makeEl('input', { id: 'priv', attrs: { type: 'text', 'data-sensitive': 'true', name: 'memo' }, value: 'secret' }, form);
  const ccEl = makeEl('input', { id: 'cc', attrs: { type: 'text', autocomplete: 'cc-number', name: 'acct' }, value: '4111' }, form);
  const otpEl = makeEl('input', { id: 'otp', attrs: { type: 'text', name: 'otp_code' }, value: '123456' }, form);
  makeEl('label', { attrs: { for: 'zh_pwd' }, textContent: '登录密码' }, form);
  const zhPwdEl = makeEl('input', { id: 'zh_pwd', attrs: { type: 'text', name: 'field_x' }, value: 'zhsecret' }, form);
  const note1 = makeEl('input', { id: 'note1', attrs: { type: 'text', name: 'note' }, value: 'first' }, form);
  const note2 = makeEl('input', { id: 'note2', attrs: { type: 'text', name: 'note' }, value: 'second' }, form);

  for (const child of form.children) child.form = form;

  function flatten(node: MockEl, list: MockEl[]): void {
    for (const c of node.children) {
      list.push(c);
      flatten(c, list);
    }
  }

  doc.documentElement = root;
  doc.forms = [form];
  doc.querySelector = (sel: string): MockEl | null => {
    if (sel.startsWith('#')) {
      const id = sel.slice(1);
      return allElements.find((e) => e.id === id) ?? null;
    }
    const labelFor = /^label\[for="(.+)"\]$/.exec(sel);
    if (labelFor) {
      const targetId = labelFor[1]!;
      return allElements.find((e) => e.tagName === 'LABEL' && e.getAttribute('for') === targetId) ?? null;
    }
    return null;
  };
  doc.createTreeWalker = (start: MockEl) => {
    const flat: MockEl[] = [];
    flatten(start, flat);
    let idx = -1;
    return {
      nextNode: () => {
        idx += 1;
        return idx < flat.length ? flat[idx]! : null;
      },
    };
  };

  class MockEvent {
    type: string;
    constructor(type: string) {
      this.type = type;
    }
  }

  const sandbox = {
    document: doc,
    window: { location: { href: 'http://127.0.0.1:41234/quote' } },
    location: { href: 'http://127.0.0.1:41234/quote' },
    URL,
    NodeFilter: { SHOW_ELEMENT: 1 },
    CSS: { escape: (s: string) => s },
    Event: MockEvent,
    HTMLInputElement: { prototype: {} },
    HTMLTextAreaElement: { prototype: {} },
    HTMLSelectElement: { prototype: {} },
  };
  return { sandbox, elements: { submitBtn, pwdEl, hiddenEl, dataSensEl, ccEl, otpEl, zhPwdEl, note1, note2 } };
}

test('buildFillFieldScript has exact stableKey parity with @batonpass/core collector and blocks sensitive/non-editable controls', () => {
  const { sandbox, elements } = createMockDomEnv();
  const ctx = vm.createContext(sandbox);

  // 1. Collect fields using @batonpass/core's official browser collector script
  const collected = vm.runInContext(getBrowserFormCollectorScript(), ctx) as {
    url: string;
    rawControls: Array<Record<string, unknown>>;
    redactedCount: number;
    coverage: 'complete' | 'partial';
  };
  const snapshot = createFormSnapshot({
    docGen: 1,
    url: collected.url,
    rawControls: collected.rawControls as never,
    coverage: collected.coverage,
  });
  const totalRedacted = snapshot.redactedCount + collected.redactedCount;

  // Only note1 and note2 should be exposed; the 6 sensitive controls must be redacted & submit skipped
  assert.equal(snapshot.fields.length, 2, `Expected 2 non-sensitive editable fields, got ${snapshot.fields.length}`);
  assert.ok(totalRedacted >= 6, `Expected >=6 redacted controls, got ${totalRedacted}`);
  const note2Field = snapshot.fields.find((f) => f.identity.id === 'note2');
  assert.ok(note2Field, 'Missing note2 field from collector snapshot');

  // 2. Fill note2 strictly via stableKey (no selector) -> must resolve identically to collector
  const okRes = vm.runInContext(
    buildFillFieldScript(undefined, note2Field.identity.stableKey, 'updated-note-2'),
    ctx,
  ) as { ok: boolean; actual?: string };
  assert.equal(okRes.ok, true);
  assert.equal(elements.note2.value, 'updated-note-2');
  assert.equal(elements.note1.value, 'first');
  assert.deepEqual(elements.note2.events, ['input', 'change']);

  // 3. Attempting to fill ANY non-editable or sensitive control via selector MUST be blocked
  const blockedTargets: Array<[string, MockEl, string]> = [
    ['#submit-input', elements.submitBtn, 'Send'],
    ['#pin', elements.pwdEl, '4242'],
    ['#csrf', elements.hiddenEl, 'tok'],
    ['#priv', elements.dataSensEl, 'secret'],
    ['#cc', elements.ccEl, '4111'],
    ['#otp', elements.otpEl, '123456'],
    ['#zh_pwd', elements.zhPwdEl, 'zhsecret'],
  ];
  for (const [sel, el, origVal] of blockedTargets) {
    const res = vm.runInContext(buildFillFieldScript(sel, undefined, 'HACKED'), ctx) as {
      ok: boolean;
      blocked?: boolean;
    };
    assert.equal(res.ok, false, `Expected fill_field(${sel}) to fail`);
    assert.equal(res.blocked, true, `Expected fill_field(${sel}) to be blocked`);
    assert.equal(el.value, origVal, `Blocked control ${sel} value must remain unchanged`);
  }
});

test('SeatCdpDriver.observe aborts on cross-epoch Human takeover or docGen navigation and sanitizes URL/AX', async () => {
  const makeMockDriver = (
    arbiter: FloorArbiter,
    url: string,
    sendCommandImpl: (method: string, params?: Record<string, unknown>) => Promise<unknown>,
  ) => {
    const mockWc = {
      isDestroyed: () => false,
      getURL: () => url,
      getTitle: () => 'Quote Form',
      debugger: {
        isAttached: () => true,
        sendCommand: sendCommandImpl,
      },
    } as unknown as WebContents;

    return new SeatCdpDriver({
      seatId: 'seat_1',
      seatInstanceId: 'inst_1',
      webContents: mockWc,
      arbiter,
      isUrlAllowedForNavigate: () => ({ ok: true }),
    });
  };

  // Case A: Human takeover + handoff happens MID-screenshot (even though end state Reconciling is observable again!)
  {
    const arbiter = new FloorArbiter();
    arbiter.registerSeat({ seatId: 'seat_1', seatInstanceId: 'inst_1', principalId: 'agent-1' });
    const driver = makeMockDriver(arbiter, 'http://127.0.0.1:41234/quote', async (method) => {
      if (method === 'Page.captureScreenshot') {
        const begin = arbiter.beginTakeover('seat_1', 'overlay_pointer');
        arbiter.confirmTakeover('seat_1', begin.snapshot.epoch, begin.focusSeq);
        arbiter.handoffToReconciling('seat_1', {
          coverage: 'complete',
          changed: [],
          deleted: [],
          added: [],
          urlChanged: false,
          redactedCount: 0,
          capturedAt: Date.now(),
        });
        return { data: 'SECRET_HUMAN_FRAME_BASE64' };
      }
      return {};
    });

    await assert.rejects(
      () => driver.observe('agent-1', ['url', 'screenshot']),
      (err: unknown) => {
        assert.ok(err instanceof LeaseRevokedError);
        assert.equal(err.check.code, 'OBSERVATION_BLOCKED');
        return true;
      },
    );
  }

  // Case B: Main-frame navigation bumps docGen MID-Accessibility.getFullAXTree
  {
    const arbiter = new FloorArbiter();
    arbiter.registerSeat({ seatId: 'seat_1', seatInstanceId: 'inst_1', principalId: 'agent-1' });
    const driver = makeMockDriver(arbiter, 'http://127.0.0.1:41234/quote', async (method) => {
      if (method === 'Accessibility.getFullAXTree') {
        arbiter.bumpDocGen('seat_1');
        return { nodes: [{ nodeId: '1', role: { value: 'RootWebArea' } }] };
      }
      return {};
    });

    await assert.rejects(
      () => driver.observe('agent-1', ['ax']),
      (err: unknown) => {
        assert.ok(err instanceof LeaseRevokedError);
        assert.equal(err.check.code, 'OBSERVATION_BLOCKED');
        return true;
      },
    );
  }

  // Case C: Stable epoch & docGen -> returns sanitized URL & redacted AX tree
  {
    const arbiter = new FloorArbiter();
    arbiter.registerSeat({ seatId: 'seat_1', seatInstanceId: 'inst_1', principalId: 'agent-1' });
    const driver = makeMockDriver(
      arbiter,
      'https://example.com/quote?access_token=SECRET_URL_TOK&tab=1#token=SECRET_HASH',
      async (method) => {
        if (method === 'Accessibility.getFullAXTree') {
          return {
            nodes: [
              {
                nodeId: '1',
                role: { type: 'role', value: 'textField' },
                name: { type: 'computedString', value: 'Password' },
                value: { type: 'string', value: 'LEAKY_PASS' },
              },
            ],
          };
        }
        return {};
      },
    );

    const res = await driver.observe('agent-1', ['url', 'title', 'ax']);
    assert.ok(res.url && !res.url.includes('SECRET_URL_TOK') && !res.url.includes('SECRET_HASH'));
    assert.ok(res.url.includes('tab=1'));
    const axStr = JSON.stringify(res.axSummary);
    assert.ok(!axStr.includes('LEAKY_PASS'), 'AX password value must not leak in observe()');
    assert.ok(axStr.includes('[REDACTED]'));
  }
});

test('Mode 5 UA hardening strips Electron token from UA, metadata, and outgoing request headers', () => {
  const profile = buildChromeUserAgentProfile('156.0.8078.159', 'darwin', 'arm64');
  assert.match(profile.userAgent, /Chrome\/156\.0\.8078\.159/);
  assert.ok(!/Electron/i.test(profile.userAgent), 'UA must not contain Electron');
  assert.ok(!/Electron/i.test(profile.secChUa), 'Sec-CH-UA must not contain Electron');
  assert.equal(profile.secChUaPlatform, '"macOS"');
  assert.equal(profile.userAgentMetadata.architecture, 'arm');

  const sanitized = sanitizeRequestUaHeaders(
    {
      'User-Agent': 'Mozilla/5.0 Electron/45.8.2 Chrome/156.0.8078.159',
      'sec-ch-ua': '"Electron";v="45"',
      Accept: 'text/html',
    },
    profile,
  );
  assert.equal(sanitized['User-Agent'], profile.userAgent);
  assert.equal(sanitized['sec-ch-ua'], profile.secChUa);
  assert.equal(sanitized['Sec-CH-UA-Mobile'], '?0');
  assert.equal(sanitized['Sec-CH-UA-Platform'], '"macOS"');
  assert.equal(sanitized.Accept, 'text/html');
});

test('Upstream proxy detector parses env, scutil HTTP/SOCKS, and Clash TUN 198.18 utun interfaces', () => {
  assert.deepEqual(parseUpstreamProxyEnv('http://127.0.0.1:7890'), {
    mode: 'http',
    host: '127.0.0.1',
    port: 7890,
    source: 'env:BATONPASS_UPSTREAM_PROXY',
  });
  assert.deepEqual(parseUpstreamProxyEnv('socks5://127.0.0.1:7891'), {
    mode: 'socks5h',
    host: '127.0.0.1',
    port: 7891,
    source: 'env:BATONPASS_UPSTREAM_PROXY',
  });
  assert.deepEqual(parseUpstreamProxyEnv('direct+clash-tun'), {
    mode: 'direct',
    allowClashTunResolvedFakeIp: true,
    source: 'env:BATONPASS_UPSTREAM_PROXY',
  });

  const scutilHttp = `<dictionary> {
    HTTPEnable : 1
    HTTPPort : 7890
    HTTPProxy : 127.0.0.1
  }`;
  assert.deepEqual(parseScutilProxyOutput(scutilHttp), {
    mode: 'http',
    host: '127.0.0.1',
    port: 7890,
    source: 'scutil:HTTPProxy',
  });

  const scutilSocks = `<dictionary> {
    HTTPEnable : 0
    SOCKSEnable : 1
    SOCKSPort : 7891
    SOCKSProxy : 127.0.0.1
  }`;
  assert.deepEqual(parseScutilProxyOutput(scutilSocks), {
    mode: 'socks5h',
    host: '127.0.0.1',
    port: 7891,
    source: 'scutil:SOCKSProxy',
  });
  assert.equal(parseScutilProxyOutput('<dictionary> {\n}'), null);

  assert.equal(
    hasActiveClashTunInterface({
      utun0: [{ address: 'fe80::1', netmask: 'ffff::', family: 'IPv6', mac: '', internal: false, cidr: null, scopeid: 1 }],
      utun4: [{ address: '198.18.0.1', netmask: '255.255.255.252', family: 'IPv4', mac: '', internal: false, cidr: null }],
    }),
    true,
  );
  assert.equal(
    hasActiveClashTunInterface({
      utun0: [{ address: 'fe80::1', netmask: 'ffff::', family: 'IPv6', mac: '', internal: false, cidr: null, scopeid: 1 }],
      en0: [{ address: '192.168.1.5', netmask: '255.255.255.0', family: 'IPv4', mac: '', internal: false, cidr: null }],
    }),
    false,
  );
});

test('buildInteractiveCollectorScript & buildSelectOptionScript collect visible non-sensitive controls cleanly', () => {
  interface MiniNode {
    nodeType: number;
    tagName: string;
    id: string;
    attrs: Record<string, string>;
    value: string;
    textContent: string;
    innerText: string;
    isContentEditable: boolean;
    disabled: boolean;
    parentElement: MiniNode | null;
    previousElementSibling: MiniNode | null;
    children: MiniNode[];
    options?: Array<{ value: string; text: string }>;
    rect: { x: number; y: number; width: number; height: number; left: number; top: number; right: number; bottom: number };
    events: string[];
    getAttribute(k: string): string | null;
    hasAttribute(k: string): boolean;
    closest(s: string): MiniNode | null;
    getBoundingClientRect(): MiniNode['rect'];
    focus(): void;
    dispatchEvent(ev: { type: string }): void;
  }

  const nodes: MiniNode[] = [];
  const doc: Record<string, unknown> = {};
  const mk = (
    tag: string,
    opts: {
      id?: string;
      attrs?: Record<string, string>;
      text?: string;
      value?: string;
      editable?: boolean;
      rect?: [number, number, number, number];
      options?: Array<{ value: string; text: string }>;
    } = {},
    parent: MiniNode | null = null,
  ): MiniNode => {
    const [x, y, w, h] = opts.rect ?? [20, 20, 120, 32];
    const attrs = { ...(opts.attrs ?? {}) };
    if (opts.id) attrs.id = opts.id;
    const node: MiniNode = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      id: opts.id ?? '',
      attrs,
      value: opts.value ?? '',
      textContent: opts.text ?? '',
      innerText: opts.text ?? '',
      isContentEditable: Boolean(opts.editable),
      disabled: false,
      parentElement: parent,
      previousElementSibling: parent && parent.children.length > 0 ? parent.children[parent.children.length - 1]! : null,
      children: [],
      options: opts.options,
      rect: { x, y, width: w, height: h, left: x, top: y, right: x + w, bottom: y + h },
      events: [],
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k]! : null; },
      hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k); },
      closest() { return null; },
      getBoundingClientRect() { return this.rect; },
      focus() {},
      dispatchEvent(ev) { this.events.push(ev.type); },
    };
    if (parent) parent.children.push(node);
    nodes.push(node);
    return node;
  };

  const body = mk('body', { rect: [0, 0, 1040, 760] });
  mk('a', { id: 'repo-link', attrs: { href: '/trending' }, text: 'Trending', rect: [10, 10, 90, 24] }, body);
  mk('button', { id: 'star-btn', text: 'Star', rect: [120, 10, 60, 28] }, body);
  mk('div', { id: 'notion-block', editable: true, text: 'Hello block', rect: [10, 60, 400, 40] }, body);
  mk('input', { id: 'secret-pwd', attrs: { type: 'password', name: 'password' }, value: 'TOP_SECRET', rect: [10, 110, 200, 30] }, body);
  mk('button', { id: 'hidden-btn', text: 'Invisible', rect: [0, 0, 0, 0] }, body);
  const selEl = mk(
    'select',
    {
      id: 'sort-select',
      attrs: { name: 'sort' },
      value: 'stars',
      options: [
        { value: 'stars', text: 'Most Stars' },
        { value: 'updated', text: 'Recently Updated' },
      ],
      rect: [10, 160, 140, 30],
    },
    body,
  );
  const sensSel = mk(
    'select',
    {
      id: 'cc-exp',
      attrs: { name: 'card_pin', 'data-sensitive': 'true' },
      value: '1',
      options: [{ value: '1', text: '1' }],
      rect: [10, 210, 140, 30],
    },
    body,
  );
  mk('label', { attrs: { for: 'lbl-sens-sel' }, text: '安全口令类型', rect: [10, 250, 80, 20] }, body);
  const lblSensSel = mk(
    'select',
    {
      id: 'lbl-sens-sel',
      attrs: { name: 'kind_x' },
      value: 'a',
      options: [{ value: 'a', text: 'A' }, { value: 'b', text: 'B' }],
      rect: [10, 275, 140, 30],
    },
    body,
  );

  doc.body = body;
  doc.documentElement = body;
  doc.querySelector = (s: string) => {
    if (s.startsWith('#')) return nodes.find((n) => n.id === s.slice(1)) ?? null;
    const lblMatch = /^label\[for="(.+)"\]$/.exec(s);
    if (lblMatch) return nodes.find((n) => n.tagName === 'LABEL' && n.getAttribute('for') === lblMatch[1]) ?? null;
    return null;
  };
  doc.createTreeWalker = () => {
    let i = 0;
    return { nextNode: () => (i < body.children.length ? body.children[i++]! : null) };
  };

  class MockEvent {
    type: string;
    constructor(type: string) { this.type = type; }
  }
  const ctx = vm.createContext({
    document: doc,
    window: { innerWidth: 1040, innerHeight: 760 },
    NodeFilter: { SHOW_ELEMENT: 1 },
    CSS: { escape: (s: string) => s },
    Event: MockEvent,
    HTMLSelectElement: { prototype: {} },
  });

  const collected = vm.runInContext(buildInteractiveCollectorScript(80), ctx) as {
    elements: Array<{ ref: string; tag: string; selector: string; editable: boolean; text: string }>;
    truncated: boolean;
    totalFound: number;
  };
  assert.equal(collected.truncated, false);
  // repo-link, star-btn, notion-block, sort-select (skips secret-pwd, hidden-btn, cc-exp)
  assert.equal(collected.elements.length, 4);
  assert.equal(collected.elements[0]!.ref, 'el_1');
  assert.equal(collected.elements[0]!.selector, '#repo-link');
  assert.ok(!JSON.stringify(collected).includes('TOP_SECRET'));
  assert.ok(!JSON.stringify(collected).includes('cc-exp'));

  // Select by option text without popping up native menu
  const selRes = vm.runInContext(buildSelectOptionScript('#sort-select', undefined, 'Recently Updated'), ctx) as {
    ok: boolean;
    actual?: string;
  };
  assert.equal(selRes.ok, true);
  assert.equal(selRes.actual, 'updated');
  assert.equal(selEl.value, 'updated');
  assert.deepEqual(selEl.events, ['input', 'change']);

  // Sensitive select MUST be blocked (both attribute-based and label[for]-based, #66 #6)
  const sensRes = vm.runInContext(buildSelectOptionScript('#cc-exp', undefined, '1'), ctx) as {
    ok: boolean;
    blocked?: boolean;
  };
  assert.equal(sensRes.ok, false);
  assert.equal(sensRes.blocked, true);
  assert.equal(sensSel.value, '1');

  const lblSensRes = vm.runInContext(buildSelectOptionScript('#lbl-sens-sel', undefined, 'b'), ctx) as {
    ok: boolean;
    blocked?: boolean;
  };
  assert.equal(lblSensRes.ok, false);
  assert.equal(lblSensRes.blocked, true);
  assert.equal(lblSensSel.value, 'a');
});

test('SeatCdpDriver W3-W4 actions: contenteditable uses CDP insertText, drag aborts on takeover & releases button, wait_for aborts on takeover', async () => {
  // 1. contenteditable fill_field dispatches Input.insertText
  {
    const arbiter = new FloorArbiter();
    arbiter.registerSeat({ seatId: 'seat_1', seatInstanceId: 'inst_1', principalId: 'agent-1' });
    const cdpCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const mockWc = {
      isDestroyed: () => false,
      getURL: () => 'https://www.notion.so/page',
      getTitle: () => 'Notion',
      navigationHistory: { canGoBack: () => true, canGoForward: () => false, goBack: () => {}, goForward: () => {} },
      reload: () => {},
      debugger: {
        isAttached: () => true,
        sendCommand: async (method: string, params?: Record<string, unknown>) => {
          cdpCalls.push({ method, params });
          if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f1' } } };
          if (method === 'Page.createIsolatedWorld') return { executionContextId: 7 };
          if (method === 'Runtime.evaluate') {
            return { result: { value: { ok: true, needsCdpInsertText: true, rect: { x: 100, y: 120 }, fieldHint: 'block' } } };
          }
          return {};
        },
      },
    } as unknown as WebContents;

    const driver = new SeatCdpDriver({
      seatId: 'seat_1',
      seatInstanceId: 'inst_1',
      webContents: mockWc,
      arbiter,
      isUrlAllowedForNavigate: () => ({ ok: true }),
    });

    await driver.executeAct('agent-1', 1, undefined, {
      kind: 'fill_field',
      selector: '[contenteditable="true"]',
      value: 'Notion 富文本测试',
    });
    assert.ok(
      cdpCalls.some((c) => c.method === 'Input.insertText' && c.params?.text === 'Notion 富文本测试'),
      'contenteditable fill_field must dispatch CDP Input.insertText',
    );
  }

  // 2. drag aborts mid-flight on human takeover and sanitizeAfterPreemption releases held left mouse button
  {
    const arbiter = new FloorArbiter();
    arbiter.registerSeat({ seatId: 'seat_1', seatInstanceId: 'inst_1', principalId: 'agent-1' });
    const mouseEvents: Array<Record<string, unknown>> = [];
    let moveCount = 0;
    const mockWc = {
      isDestroyed: () => false,
      getURL: () => 'https://www.figma.com/file/demo',
      getTitle: () => 'Figma',
      debugger: {
        isAttached: () => true,
        sendCommand: async (method: string, params?: Record<string, unknown>) => {
          if (method === 'Input.dispatchMouseEvent' && params) {
            mouseEvents.push(params);
            if (params.type === 'mouseMoved' && params.buttons === 1) {
              moveCount += 1;
              if (moveCount === 2) {
                arbiter.beginTakeover('seat_1', 'overlay_pointer');
              }
            }
          }
          return {};
        },
      },
    } as unknown as WebContents;

    const driver = new SeatCdpDriver({
      seatId: 'seat_1',
      seatInstanceId: 'inst_1',
      webContents: mockWc,
      arbiter,
      isUrlAllowedForNavigate: () => ({ ok: true }),
    });

    await assert.rejects(
      () => driver.executeAct('agent-1', 1, undefined, {
        kind: 'drag',
        fromX: 100,
        fromY: 100,
        toX: 300,
        toY: 200,
        steps: 6,
      }),
      LeaseRevokedError,
    );
    await driver.sanitizeAfterPreemption();
    assert.ok(
      mouseEvents.some((e) => e.type === 'mouseReleased' && e.button === 'left'),
      'Preempted drag must release left mouse button during sanitizeAfterPreemption()',
    );
  }

  // 3. observe(['interactive']) rejects if epoch changes mid-collection
  {
    const arbiter = new FloorArbiter();
    arbiter.registerSeat({ seatId: 'seat_1', seatInstanceId: 'inst_1', principalId: 'agent-1' });
    const mockWc = {
      isDestroyed: () => false,
      getURL: () => 'https://github.com/trending',
      getTitle: () => 'Trending',
      debugger: {
        isAttached: () => true,
        sendCommand: async (method: string) => {
          if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f1' } } };
          if (method === 'Page.createIsolatedWorld') return { executionContextId: 9 };
          if (method === 'Runtime.evaluate') {
            arbiter.beginTakeover('seat_1', 'manual_button');
            return { result: { value: { elements: [], truncated: false, totalFound: 0 } } };
          }
          return {};
        },
      },
    } as unknown as WebContents;

    const driver = new SeatCdpDriver({
      seatId: 'seat_1',
      seatInstanceId: 'inst_1',
      webContents: mockWc,
      arbiter,
      isUrlAllowedForNavigate: () => ({ ok: true }),
    });

    await assert.rejects(
      () => driver.observe('agent-1', ['interactive']),
      (err: unknown) => err instanceof LeaseRevokedError && err.check.code === 'OBSERVATION_BLOCKED',
    );
  }

  // 4. contenteditable empty-value Backspace preemption releases Backspace via sanitizeAfterPreemption (#66 #6)
  {
    const arbiter = new FloorArbiter();
    arbiter.registerSeat({ seatId: 'seat_1', seatInstanceId: 'inst_1', principalId: 'agent-1' });
    const keyEvents: Array<Record<string, unknown>> = [];
    const mockWc = {
      isDestroyed: () => false,
      getURL: () => 'https://www.notion.so/page',
      getTitle: () => 'Notion',
      debugger: {
        isAttached: () => true,
        sendCommand: async (method: string, params?: Record<string, unknown>) => {
          if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f1' } } };
          if (method === 'Page.createIsolatedWorld') return { executionContextId: 11 };
          if (method === 'Runtime.evaluate') {
            return { result: { value: { ok: true, needsCdpInsertText: true, rect: { x: 100, y: 120 }, fieldHint: 'block' } } };
          }
          if (method === 'Input.dispatchKeyEvent' && params) {
            keyEvents.push(params);
            if (params.type === 'keyDown' && params.key === 'Backspace') {
              arbiter.beginTakeover('seat_1', 'overlay_pointer');
            }
          }
          return {};
        },
      },
    } as unknown as WebContents;

    const driver = new SeatCdpDriver({
      seatId: 'seat_1',
      seatInstanceId: 'inst_1',
      webContents: mockWc,
      arbiter,
      isUrlAllowedForNavigate: () => ({ ok: true }),
    });

    await assert.rejects(
      () => driver.executeAct('agent-1', 1, undefined, {
        kind: 'fill_field',
        selector: '[contenteditable="true"]',
        value: '',
      }),
      LeaseRevokedError,
    );
    await driver.sanitizeAfterPreemption();
    assert.ok(
      keyEvents.some((e) => e.type === 'keyUp' && e.key === 'Backspace'),
      'Preempted empty contenteditable fill must release Backspace in sanitizeAfterPreemption()',
    );
  }
});

test('canPreAllowWriteInBeforeRequest blocks ping, non-allowlisted hosts, read-only CDNs/collector, and plaintext HTTP writes before TLS CONNECT (#66 #4)', () => {
  const realWeb = createRealWebPolicy(['github', 'notion', 'figma']);

  // Blocked BEFORE buffering / TLS CONNECT
  assert.equal(
    canPreAllowWriteInBeforeRequest({
      url: 'https://github.com/org/repo/issue_comments',
      method: 'POST',
      resourceType: 'ping',
      policyConfig: realWeb,
      actorState: 'Agent',
    }),
    false,
    'sendBeacon ping MUST be blocked in onBeforeRequest',
  );
  assert.equal(
    canPreAllowWriteInBeforeRequest({
      url: 'https://collector.github.com/github/collect',
      method: 'POST',
      resourceType: 'xhr',
      policyConfig: realWeb,
      actorState: 'Agent',
    }),
    false,
    'collector.github.com POST MUST be blocked before TLS CONNECT',
  );
  assert.equal(
    canPreAllowWriteInBeforeRequest({
      url: 'https://s3.us-west-2.amazonaws.com/bucket/key',
      method: 'POST',
      resourceType: 'xhr',
      policyConfig: realWeb,
      actorState: 'Human',
    }),
    false,
    'S3 POST MUST be blocked before TLS CONNECT even in Human mode',
  );
  assert.equal(
    canPreAllowWriteInBeforeRequest({
      url: 'https://evil.example.com/exfil',
      method: 'POST',
      resourceType: 'xhr',
      policyConfig: realWeb,
      actorState: 'Human',
    }),
    false,
    'Non-allowlisted host POST MUST be blocked before buffering/CONNECT',
  );
  assert.equal(
    canPreAllowWriteInBeforeRequest({
      url: 'http://github.com/session',
      method: 'POST',
      resourceType: 'xhr',
      policyConfig: realWeb,
      actorState: 'Human',
    }),
    false,
    'Plaintext HTTP write on real-web HTTPS site MUST be blocked',
  );

  // Allowed to proceed to onBeforeSendHeaders for exact policy / HOLD evaluation
  assert.equal(
    canPreAllowWriteInBeforeRequest({
      url: 'https://github.com/org/repo/issue_comments',
      method: 'POST',
      resourceType: 'xhr',
      policyConfig: realWeb,
      actorState: 'Agent',
    }),
    true,
  );
  assert.equal(
    canPreAllowWriteInBeforeRequest({
      url: 'https://myteam.notion.site/api/v3/loadCachedPageChunk',
      method: 'POST',
      resourceType: 'xhr',
      policyConfig: realWeb,
      actorState: 'Agent',
    }),
    true,
  );
  assert.equal(
    canPreAllowWriteInBeforeRequest({
      url: 'https://github.com/session',
      method: 'POST',
      resourceType: 'mainFrame',
      policyConfig: realWeb,
      actorState: 'Human',
    }),
    true,
  );
  // Quote demo localhost HTTP origin still works
  const quotePol = createQuoteDemoPolicy('http://127.0.0.1:41234', 'quote-demo-v1');
  assert.equal(
    canPreAllowWriteInBeforeRequest({
      url: 'http://127.0.0.1:41234/quote/submit',
      method: 'POST',
      resourceType: 'xhr',
      policyConfig: quotePol,
      actorState: 'Agent',
    }),
    true,
  );

  // #79: Notion app.notion.com login + Human-only IdP (accounts.google.com) + Figma deniedHosts + session allowlist
  assert.equal(
    canPreAllowWriteInBeforeRequest({
      url: 'https://app.notion.com/api/v3/login',
      method: 'POST',
      resourceType: 'xhr',
      policyConfig: realWeb,
      actorState: 'Human',
    }),
    true,
  );
  assert.equal(
    canPreAllowWriteInBeforeRequest({
      url: 'https://accounts.google.com/v3/signin',
      method: 'POST',
      resourceType: 'xhr',
      policyConfig: realWeb,
      actorState: 'Agent',
    }),
    false,
    'Human-only IdP MUST remain blocked in Agent mode',
  );
  assert.equal(
    canPreAllowWriteInBeforeRequest({
      url: 'https://accounts.google.com/v3/signin',
      method: 'POST',
      resourceType: 'xhr',
      policyConfig: realWeb,
      actorState: 'Human',
    }),
    true,
    'Human-only IdP MUST be allowed in Human mode',
  );
  assert.equal(
    canPreAllowWriteInBeforeRequest({
      url: 'https://sprig.figma.com/api/event',
      method: 'POST',
      resourceType: 'xhr',
      policyConfig: realWeb,
      actorState: 'Human',
    }),
    false,
    'Explicitly denied Figma tracker subdomain MUST remain blocked even in Human mode',
  );

  // Session allowlist validation strictly rejects IPs, shorthand/octal IPs, wildcards, and local domains
  assert.equal(isPublicHostnameForSessionAllow('app.notion.com'), 'app.notion.com');
  assert.equal(isPublicHostnameForSessionAllow('127.0.0.1'), null);
  assert.equal(isPublicHostnameForSessionAllow('127.1'), null);
  assert.equal(isPublicHostnameForSessionAllow('0177.0.0.1'), null);
  assert.equal(isPublicHostnameForSessionAllow('198.18.0.5'), null);
  assert.equal(isPublicHostnameForSessionAllow('localhost'), null);
  assert.equal(isPublicHostnameForSessionAllow('printer.local'), null);
  assert.equal(isPublicHostnameForSessionAllow('*.example.com'), null);

  // Dynamic session allowHostForSession flows seamlessly through PolicyEngine precheck
  const dynEngine = new PolicyEngine(realWeb);
  assert.equal(
    canPreAllowWriteInBeforeRequest({
      url: 'https://sso.partner.example/login',
      method: 'POST',
      resourceType: 'xhr',
      policyEngine: dynEngine,
      actorState: 'Human',
    }),
    false,
  );
  const granted = dynEngine.allowHostForSession('sso.partner.example', { allowHumanWrites: true });
  assert.equal(granted.ok, true);
  assert.equal(
    canPreAllowWriteInBeforeRequest({
      url: 'https://sso.partner.example/login',
      method: 'POST',
      resourceType: 'xhr',
      policyEngine: dynEngine,
      actorState: 'Human',
    }),
    true,
  );
  assert.equal(
    canPreAllowWriteInBeforeRequest({
      url: 'https://sso.partner.example/login',
      method: 'POST',
      resourceType: 'xhr',
      policyEngine: dynEngine,
      actorState: 'Agent',
    }),
    false,
    'Temporarily session-allowed host MUST keep Agent writes blocked',
  );
});

test('Multi-tab TabWindowCoordinator enforces per-tab isolation, pauses departing Human tab, blocks background IPC, and selects neighbor on close (#71)', () => {
  const arbiter = new FloorArbiter();
  const coord = new TabWindowCoordinator(arbiter);

  // Two seats hosted in the same GlassWindowHost MUST still have distinct seatInstanceId & in-memory partition names
  const seatA = { seatId: 'seat_1_aaa', inst: 'inst_a', partition: 'bp-seat-seat_1_aaa-inst_a' };
  const seatB = { seatId: 'seat_2_bbb', inst: 'inst_b', partition: 'bp-seat-seat_2_bbb-inst_b' };
  const seatC = { seatId: 'seat_3_ccc', inst: 'inst_c', partition: 'bp-seat-seat_3_ccc-inst_c' };
  assert.notEqual(seatA.partition, seatB.partition);
  assert.ok(!seatA.partition.startsWith('persist:') && !seatB.partition.startsWith('persist:'));

  arbiter.registerSeat({ seatId: seatA.seatId, seatInstanceId: seatA.inst, principalId: 'agent-1' });
  arbiter.registerSeat({ seatId: seatB.seatId, seatInstanceId: seatB.inst, principalId: 'agent-1' });
  arbiter.registerSeat({ seatId: seatC.seatId, seatInstanceId: seatC.inst, principalId: 'agent-1' });

  coord.addTab(seatA.seatId, true);
  assert.equal(coord.getActiveSeatId(), seatA.seatId);
  assert.equal(coord.isIpcAllowedForSeat(seatA.seatId), true);

  // Add Tab B (activates B); background Tab A IPC MUST be rejected immediately
  coord.addTab(seatB.seatId, true);
  assert.equal(coord.getActiveSeatId(), seatB.seatId);
  assert.equal(coord.isIpcAllowedForSeat(seatB.seatId), true);
  assert.equal(coord.isIpcAllowedForSeat(seatA.seatId), false, 'Background tab membrane/commit IPC MUST be rejected');

  // Put active Tab B into Human mode, then switch back to Tab A -> Tab B MUST automatically pause!
  const beginB = arbiter.beginTakeover(seatB.seatId, 'overlay_pointer');
  arbiter.confirmTakeover(seatB.seatId, beginB.snapshot.epoch, beginB.focusSeq);
  assert.equal(arbiter.getSnapshot(seatB.seatId)?.state, 'Human');

  const swToA = coord.switchActiveTab(seatA.seatId);
  assert.equal(swToA.changed, true);
  assert.equal(swToA.pausedPreviousSeatId, seatB.seatId);
  assert.equal(arbiter.getSnapshot(seatB.seatId)?.state, 'Paused', 'Departing Human tab MUST transition to Paused');
  assert.equal(coord.getActiveSeatId(), seatA.seatId);
  assert.equal(coord.isIpcAllowedForSeat(seatB.seatId), false);
  assert.equal(coord.isIpcAllowedForSeat(seatA.seatId), true);

  // Compute visibilities: active Tab A visible + membrane visible; background Tab B (even with HOLD!) stays hidden
  const vis = coord.computeVisibilities((id) => ({
    state: arbiter.getSnapshot(id)?.state ?? null,
    hasActiveHold: id === seatB.seatId,
  }));
  const visA = vis.find((v) => v.seatId === seatA.seatId)!;
  const visB = vis.find((v) => v.seatId === seatB.seatId)!;
  assert.equal(visA.seatViewVisible, true);
  assert.equal(visA.membraneVisible, true);
  assert.equal(visA.commitCardVisible, false);
  assert.equal(visB.seatViewVisible, false);
  assert.equal(visB.membraneVisible, false);
  assert.equal(visB.commitCardVisible, false, 'Background tab Commit Card must stay hidden until switched into view');

  // Switching to Tab B reveals its held Commit Card
  coord.switchActiveTab(seatB.seatId);
  const visAfterB = coord.computeVisibilities((id) => ({
    state: arbiter.getSnapshot(id)?.state ?? null,
    hasActiveHold: id === seatB.seatId,
  }));
  assert.equal(visAfterB.find((v) => v.seatId === seatB.seatId)!.commitCardVisible, true);

  // Human sovereignty (#73 #1): MCP seat.open (userInitiated: false) MUST NOT steal focus from active HOLD Commit Card!
  const activateOverHold = coord.shouldActivateNewTab({ userInitiated: false, activeHasHold: true });
  assert.equal(activateOverHold, false, 'External MCP seat.open must open in background when active tab has HOLD');
  coord.addTab(seatC.seatId, activateOverHold);
  assert.equal(coord.getActiveSeatId(), seatB.seatId, 'Active HOLD tab must remain active');
  assert.equal(coord.isIpcAllowedForSeat(seatC.seatId), false, 'Background newly opened tab must stay non-interactive');

  // Human sovereignty (#73 #1): MCP seat.open MUST NOT interrupt an active Human tab!
  const seatD = { seatId: 'seat_4_ddd', inst: 'inst_d' };
  arbiter.registerSeat({ seatId: seatD.seatId, seatInstanceId: seatD.inst, principalId: 'agent-1' });
  coord.switchActiveTab(seatA.seatId);
  const beginA = arbiter.beginTakeover(seatA.seatId, 'overlay_pointer');
  arbiter.confirmTakeover(seatA.seatId, beginA.snapshot.epoch, beginA.focusSeq);
  assert.equal(arbiter.getSnapshot(seatA.seatId)?.state, 'Human');
  const activateOverHuman = coord.shouldActivateNewTab({ userInitiated: false, activeHasHold: false });
  assert.equal(activateOverHuman, false, 'External MCP seat.open must open in background when active tab is Human');
  coord.addTab(seatD.seatId, activateOverHuman);
  assert.equal(coord.getActiveSeatId(), seatA.seatId);
  assert.equal(arbiter.getSnapshot(seatA.seatId)?.state, 'Human', 'Active Human tab must stay Human uninterrupted');

  // By contrast, human clicking [+] (userInitiated: true) DOES activate the new tab & cleanly pauses departing Human tab!
  assert.equal(coord.shouldActivateNewTab({ userInitiated: true, activeHasHold: false }), true);
  coord.removeTab(seatD.seatId);

  // Order is [A, B, C]; switch to B and close B -> selects right neighbor C!
  coord.switchActiveTab(seatB.seatId);
  const rmB = coord.removeTab(seatB.seatId);
  assert.equal(rmB.removed, true);
  assert.equal(rmB.wasActive, true);
  assert.equal(rmB.shouldDestroyWindow, false);
  assert.equal(rmB.nextActiveSeatId, seatC.seatId);
  assert.deepEqual(coord.getTabOrder(), [seatA.seatId, seatC.seatId]);

  // Close C -> falls back to neighbor A; close last tab A -> shouldDestroyWindow === true!
  const rmC = coord.removeTab(seatC.seatId);
  assert.equal(rmC.nextActiveSeatId, seatA.seatId);
  assert.equal(rmC.shouldDestroyWindow, false);
  const rmA = coord.removeTab(seatA.seatId);
  assert.equal(rmA.nextActiveSeatId, null);
  assert.equal(rmA.shouldDestroyWindow, true);
});

test('Zero-flicker two-phase visibility ordering shows active tab strictly before hiding inactive tabs (#83 #1)', () => {
  const arbiter = new FloorArbiter();
  const coord = new TabWindowCoordinator(arbiter);
  for (const id of ['seat_a', 'seat_b', 'seat_c']) {
    arbiter.registerSeat({ seatId: id, seatInstanceId: `inst_${id}`, principalId: 'agent-1' });
    coord.addTab(id, false);
  }

  for (const target of ['seat_b', 'seat_a', 'seat_c']) {
    coord.switchActiveTab(target);
    const { showFirst, hideSecond } = coord.computeOrderedVisibilityTransitions((id) => ({
      state: arbiter.getSnapshot(id)?.state ?? null,
      hasActiveHold: id === 'seat_c',
    }));
    assert.equal(showFirst.length, 1);
    assert.equal(showFirst[0]!.seatId, target);
    assert.equal(showFirst[0]!.seatViewVisible, true);
    assert.equal(hideSecond.length, 2);
    assert.ok(hideSecond.every((d) => !d.isActive && !d.seatViewVisible && !d.membraneVisible && !d.commitCardVisible));
    if (target === 'seat_c') {
      assert.equal(showFirst[0]!.commitCardVisible, true);
    } else {
      assert.equal(showFirst[0]!.commitCardVisible, false);
    }
  }

  assert.equal(
    boundsEqual({ x: 4, y: 74, width: 1032, height: 672 }, { x: 4, y: 74, width: 1032, height: 672 }),
    true,
  );
  assert.equal(
    boundsEqual({ x: 4, y: 74, width: 1032, height: 672 }, { x: 4, y: 74, width: 1000, height: 672 }),
    false,
  );
});

test('buildPreClickProbeScript climbs to clickable ancestor, pierces shadow DOM, strips URL secrets, and avoids sensitive/container leaks (#83 #3)', () => {
  interface ProbeNode {
    nodeType: number;
    tagName: string;
    id: string;
    attrs: Record<string, string>;
    type?: string;
    value?: string;
    textContent: string;
    innerText: string;
    parentElement: ProbeNode | null;
    form: ProbeNode | null;
    shadowRoot?: { elementFromPoint: (x: number, y: number) => ProbeNode | null };
    contentDocument?: { elementFromPoint: (x: number, y: number) => ProbeNode | null };
    getBoundingClientRect?: () => { left: number; top: number };
    getAttribute(k: string): string | null;
    closest(sel: string): ProbeNode | null;
    querySelector?(sel: string): ProbeNode | null;
  }

  const makeNode = (
    tag: string,
    opts: {
      id?: string;
      attrs?: Record<string, string>;
      type?: string;
      value?: string;
      text?: string;
      parent?: ProbeNode | null;
      form?: ProbeNode | null;
      hasNestedInteractive?: boolean;
    } = {},
  ): ProbeNode => {
    const attrs = { ...(opts.attrs ?? {}) };
    if (opts.id) attrs.id = opts.id;
    const node: ProbeNode = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      id: opts.id ?? '',
      attrs,
      type: opts.type,
      value: opts.value,
      textContent: opts.text ?? '',
      innerText: opts.text ?? '',
      parentElement: opts.parent ?? null,
      form: opts.form ?? null,
      getAttribute(k) {
        return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k]! : null;
      },
      closest(sel) {
        let cur: ProbeNode | null = this;
        while (cur) {
          if (cur.tagName.toLowerCase() === sel.toLowerCase()) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      querySelector() {
        return opts.hasNestedInteractive ? ({ nodeType: 1 } as ProbeNode) : null;
      },
    };
    return node;
  };

  const body = makeNode('body', { text: 'Article content... Delete Account' });
  const form = makeNode('form', {
    id: 'order-form',
    attrs: { action: 'https://shop.example.com/checkout?session_token=SECRET_TOK#frag' },
    parent: body,
  });
  const submitBtn = makeNode('button', {
    id: 'btn-submit',
    attrs: { type: 'submit', 'aria-label': 'Place Order' },
    type: 'submit',
    text: 'Submit   Order',
    parent: form,
    form,
  });
  const innerSpan = makeNode('span', { id: 'inner-span', text: 'Submit Order', parent: submitBtn, form });
  const pwdInput = makeNode('input', {
    id: 'pwd',
    attrs: { type: 'password', name: 'password' },
    type: 'password',
    value: 'MY_SUPER_SECRET_PASSWORD',
    parent: form,
    form,
  });
  const shadowHost = makeNode('custom-toolbar', { id: 'shadow-host', parent: body });
  const shadowDeleteBtn = makeNode('button', {
    id: 'shadow-del',
    attrs: { 'aria-label': 'Delete workspace' },
    text: 'Delete',
  });
  shadowHost.shadowRoot = {
    elementFromPoint: (x, y) => (x === 300 && y === 300 ? shadowDeleteBtn : null),
  };
  const sameOriginIframe = makeNode('iframe', { id: 'embed-frame', parent: body });
  const iframeSubmitBtn = makeNode('button', {
    id: 'frame-pay',
    attrs: { type: 'submit' },
    text: 'Pay Invoice',
  });
  sameOriginIframe.getBoundingClientRect = () => ({ left: 400, top: 400 });
  sameOriginIframe.contentDocument = {
    elementFromPoint: (x, y) => (x === 25 && y === 30 ? iframeSubmitBtn : null),
  };
  const labelForSubmit = makeNode('label', {
    id: 'lbl-submit',
    attrs: { for: 'btn-submit' },
    text: 'Click label',
    parent: form,
    form,
  });

  const hitMap = new Map<string, ProbeNode>([
    ['100,100', innerSpan],
    ['200,200', pwdInput],
    ['10,10', body],
    ['300,300', shadowHost],
    ['425,430', sameOriginIframe],
    ['500,500', labelForSubmit],
  ]);
  const byId = new Map<string, ProbeNode>([
    ['#inner-span', innerSpan],
    ['#pwd', pwdInput],
    ['btn-submit', submitBtn],
  ]);

  const ctx = vm.createContext({
    URL,
    location: { href: 'https://shop.example.com/cart' },
    document: {
      baseURI: 'https://shop.example.com/cart',
      elementFromPoint: (x: number, y: number) => hitMap.get(`${x},${y}`) ?? null,
      querySelector: (sel: string) => byId.get(sel) ?? null,
      getElementById: (id: string) => byId.get(id) ?? null,
    },
  });

  // 1. Clicking nested <span> climbs to <button type="submit"> inside <form> and strips secret query/hash from formAction
  const spanProbe = vm.runInContext(buildPreClickProbeScript({ x: 100, y: 100 }), ctx) as Record<string, unknown>;
  assert.equal(spanProbe.tag, 'button');
  assert.equal(spanProbe.inputType, 'submit');
  assert.equal(spanProbe.text, 'Submit Order');
  assert.equal(spanProbe.ariaLabel, 'Place Order');
  assert.equal(spanProbe.isInsideForm, true);
  assert.equal(spanProbe.formAction, 'https://shop.example.com/checkout');
  assert.equal(assessPreClickRisk(spanProbe as never).risky, true);

  // 2. Clicking password input MUST NEVER read or leak its value
  const pwdProbe = vm.runInContext(buildPreClickProbeScript({ x: 200, y: 200 }), ctx) as Record<string, unknown>;
  assert.equal(pwdProbe.tag, 'input');
  assert.equal(pwdProbe.inputType, 'password');
  assert.equal(pwdProbe.text, '');
  assert.ok(!JSON.stringify(pwdProbe).includes('MY_SUPER_SECRET_PASSWORD'));
  assert.equal(assessPreClickRisk(pwdProbe as never).risky, false);

  // 3. Clicking empty whitespace on <body> does NOT inherit distant "Delete Account" button text
  const bodyProbe = vm.runInContext(buildPreClickProbeScript({ x: 10, y: 10 }), ctx) as Record<string, unknown>;
  assert.equal(bodyProbe.tag, 'body');
  assert.equal(bodyProbe.text, '');
  assert.equal(assessPreClickRisk(bodyProbe as never).risky, false);

  // 4. Shadow DOM button is pierced and classified as risky R4 delete
  const shadowProbe = vm.runInContext(buildPreClickProbeScript({ x: 300, y: 300 }), ctx) as Record<string, unknown>;
  assert.equal(shadowProbe.tag, 'button');
  assert.equal(shadowProbe.text, 'Delete');
  assert.equal(assessPreClickRisk(shadowProbe as never).risky, true);
  assert.equal(assessPreClickRisk(shadowProbe as never).risk, 'R4');

  // 5. Same-origin iframe button is pierced with offset coordinates and classified as risky
  const iframeProbe = vm.runInContext(buildPreClickProbeScript({ x: 425, y: 430 }), ctx) as Record<string, unknown>;
  assert.equal(iframeProbe.tag, 'button');
  assert.equal(iframeProbe.text, 'Pay Invoice');
  assert.equal(assessPreClickRisk(iframeProbe as never).risky, true);

  // 6. <label for="btn-submit"> resolves to its associated clickable submit button (#89 #5)
  const labelProbe = vm.runInContext(buildPreClickProbeScript({ x: 500, y: 500 }), ctx) as Record<string, unknown>;
  assert.equal(labelProbe.tag, 'button');
  assert.equal(labelProbe.text, 'Submit Order');
  assert.equal(assessPreClickRisk(labelProbe as never).risky, true);
});

test('Stage A pre-click approval gate on SeatCdpDriver: safe bypass, risky approve, reject blocks click, takeover unblocks queue, clickjacking caught (#83 #3)', async () => {
  function setupStageADriver(probeResolver: (expr: string) => unknown) {
    const approvalManager = new ApprovalManager();
    const arbiter = new FloorArbiter({
      onCancelPendingHolds: (seatId, reason) => {
        approvalManager.cancelForSeat(seatId, reason);
      },
    });
    arbiter.registerSeat({ seatId: 'seat_1', seatInstanceId: 'inst_1', principalId: 'agent-1' });

    const mouseEvents: Array<Record<string, unknown>> = [];
    const shownCards: Array<{ txId: string; nonce: string; tx: ReturnType<ApprovalManager['getTransaction']> }> = [];

    const mockWc = {
      isDestroyed: () => false,
      getURL: () => 'https://shop.example.com/checkout',
      getTitle: () => 'Checkout',
      debugger: {
        isAttached: () => true,
        sendCommand: async (method: string, params?: Record<string, unknown>) => {
          if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f1' } } };
          if (method === 'Page.createIsolatedWorld') return { executionContextId: 5 };
          if (method === 'Runtime.evaluate') {
            return { result: { value: probeResolver(String(params?.expression ?? '')) } };
          }
          if (method === 'Input.dispatchMouseEvent' && params) {
            mouseEvents.push(params);
          }
          return {};
        },
      },
    } as unknown as WebContents;

    const driver = new SeatCdpDriver({
      seatId: 'seat_1',
      seatInstanceId: 'inst_1',
      webContents: mockWc,
      arbiter,
      isUrlAllowedForNavigate: () => ({ ok: true }),
      preClickGate: async (info, ctx) => {
        const assessment = assessPreClickRisk(info);
        if (!assessment.risky) return { allow: true };
        const floor = arbiter.getSnapshot('seat_1');
        if (!floor || floor.state !== 'Agent' || floor.epoch !== ctx.epoch) {
          return { allow: false, reason: 'stale_state' };
        }
        const businessFields = buildPreClickBusinessFields(info, assessment, {
          url: 'https://shop.example.com/checkout',
          docGen: floor.docGen,
          fields: [
            {
              identity: {
                stableKey: 'k1',
                framePath: 'main',
                formKey: 'form#checkout',
                domPath: 'input[0]',
                kind: 'input',
                name: 'recipient',
                id: 'recipient',
                label: 'Recipient',
              },
              value: 'Alice',
            },
          ],
          redactedCount: 1,
          coverage: 'complete',
          capturedAt: Date.now(),
        });
        return await new Promise((resolve) => {
          let heldTxId = '';
          const created = approvalManager.hold(
            {
              principalId: 'agent-1',
              seatId: 'seat_1',
              seatInstanceId: 'inst_1',
              epoch: floor.epoch,
              docGen: floor.docGen,
              policyVersion: 'open-web-v1',
              target: {
                origin: 'https://shop.example.com',
                method: 'CLICK',
                pathname: '/checkout',
                url: 'https://shop.example.com/checkout',
                operationId: 'stage_a.pre_click',
              },
              businessFields,
              summaryText: assessment.displayAction,
              timeoutMs: 30_000,
            },
            (outcome) => {
              resolve({
                allow: outcome.allow,
                held: true,
                reason: outcome.allow ? undefined : `Stage A denied (${outcome.reason})`,
                ...(outcome.allow
                  ? {
                      onDispatched: (delivery) => {
                        if (heldTxId) approvalManager.markDeliveryOutcome(heldTxId, delivery);
                      },
                    }
                  : {}),
              });
            },
          );
          heldTxId = created.transaction.txId;
          shownCards.push({ txId: heldTxId, nonce: created.trustedUiNonce, tx: created.transaction });
        });
      },
    });

    return { arbiter, approvalManager, driver, mouseEvents, shownCards };
  }

  // Case 1: Safe Search button bypasses HOLD immediately and clicks
  {
    const { driver, mouseEvents, shownCards } = setupStageADriver(() => ({
      tag: 'button',
      text: 'Search',
      isInsideForm: true,
    }));
    await driver.executeAct('agent-1', 1, undefined, { kind: 'click', x: 50, y: 50 });
    assert.equal(shownCards.length, 0, 'Safe read-only Search button must not trigger Commit Card');
    assert.equal(mouseEvents.filter((e) => e.type === 'mousePressed').length, 1);
    assert.equal(mouseEvents.filter((e) => e.type === 'mouseReleased').length, 1);
  }

  // Case 2: Risky Submit Order button holds until human approves, then dispatches click & marks delivered
  {
    const { approvalManager, driver, mouseEvents, shownCards } = setupStageADriver(() => ({
      tag: 'button',
      inputType: 'submit',
      text: 'Submit Order',
      isInsideForm: true,
      formAction: 'https://shop.example.com/api/orders',
    }));
    const clickPromise = driver.executeAct('agent-1', 1, undefined, { kind: 'click', x: 120, y: 240 });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(shownCards.length, 1, 'Risky click must show Commit Card');
    assert.equal(mouseEvents.length, 0, 'ZERO mouse events may fire before human approval');

    const card = shownCards[0]!;
    assert.equal(card.tx?.target.method, 'CLICK');
    assert.equal(card.tx?.target.operationId, 'stage_a.pre_click');
    assert.equal(card.tx?.businessFields.button, 'Submit Order');
    assert.equal(card.tx?.businessFields['form.Recipient'], 'Alice');
    assert.equal(card.tx?.businessFields.redactedFields, 1);

    const resolved = approvalManager.resolveDecision({
      txId: card.txId,
      decision: 'approve',
      expectedBusinessFields: card.tx!.businessFields,
      expectedPolicyVersion: 'open-web-v1',
      trustedUiNonce: card.nonce,
      expectedTarget: { origin: 'https://shop.example.com', method: 'CLICK', pathname: '/checkout' },
      expectedSeatInstanceId: 'inst_1',
      expectedEpoch: 1,
      expectedDocGen: 1,
    });
    assert.equal(resolved.ok, true);
    await clickPromise;
    assert.equal(mouseEvents.filter((e) => e.type === 'mousePressed').length, 1);
    assert.equal(mouseEvents.filter((e) => e.type === 'mouseReleased').length, 1);
    assert.equal(approvalManager.getTransaction(card.txId)?.deliveryOutcome, 'delivered');
  }

  // Case 3: Human rejects risky Delete click -> throws ACTION_BLOCKED and dispatches ZERO mouse events
  {
    const { approvalManager, driver, mouseEvents, shownCards } = setupStageADriver(() => ({
      tag: 'button',
      text: 'Delete Repository',
      isInsideForm: false,
    }));
    const clickPromise = driver.executeAct('agent-1', 1, undefined, { kind: 'click', x: 90, y: 90 });
    await new Promise((r) => setTimeout(r, 15));
    const card = shownCards[0]!;
    approvalManager.resolveDecision({
      txId: card.txId,
      decision: 'reject',
      expectedBusinessFields: card.tx!.businessFields,
      expectedPolicyVersion: 'open-web-v1',
      trustedUiNonce: card.nonce,
    });
    await assert.rejects(
      () => clickPromise,
      (err: unknown) => err instanceof ActionExecutionError && err.code === 'ACTION_BLOCKED',
    );
    assert.equal(mouseEvents.length, 0, 'Rejected Stage A click must dispatch ZERO mouse events');
  }

  // Case 4: Human takeover during held click_selector cancels HOLD, rejects with LeaseRevokedError, and never deadlocks queue
  {
    const { arbiter, driver, mouseEvents, shownCards } = setupStageADriver((expr) => {
      if (expr.includes('scrollIntoView')) {
        return { ok: true, x: 200, y: 300, label: 'Pay Now' };
      }
      return {
        pointInfo: { tag: 'button', inputType: 'submit', text: 'Pay Now', isInsideForm: true },
        selectorInfo: { tag: 'button', inputType: 'submit', text: 'Pay Now', isInsideForm: true },
      };
    });
    const clickPromise = driver.executeAct('agent-1', 1, undefined, { kind: 'click_selector', selector: '#pay-btn' });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(shownCards.length, 1);

    // Human preempts while Commit Card is open
    arbiter.beginTakeover('seat_1', 'manual_button');
    await assert.rejects(() => clickPromise, LeaseRevokedError);
    assert.equal(mouseEvents.length, 0, 'Preempted Stage A click must dispatch ZERO mouse events');
    // Queue MUST remain completely unblocked for sanitizeAfterPreemption()
    await driver.sanitizeAfterPreemption();
  }

  // Case 5: Clickjacking defense in click_selector (benign #read-more overlapped at (x,y) by risky Confirm Transfer button)
  {
    const { approvalManager, driver, mouseEvents, shownCards } = setupStageADriver((expr) => {
      if (expr.includes('scrollIntoView')) {
        return { ok: true, x: 150, y: 180, label: 'Read More' };
      }
      return {
        pointInfo: { tag: 'button', text: 'Confirm Transfer', isInsideForm: true },
        selectorInfo: { tag: 'a', text: 'Read More', isInsideForm: false },
      };
    });
    const clickPromise = driver.executeAct('agent-1', 1, undefined, { kind: 'click_selector', selector: '#read-more' });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(shownCards.length, 1, 'Overlapping risky point target MUST trigger Stage A HOLD even when selector looks benign');
    const card = shownCards[0]!;
    assert.equal(card.tx?.businessFields.button, 'Confirm Transfer');
    approvalManager.resolveDecision({
      txId: card.txId,
      decision: 'reject',
      expectedBusinessFields: card.tx!.businessFields,
      expectedPolicyVersion: 'open-web-v1',
      trustedUiNonce: card.nonce,
    });
    await assert.rejects(() => clickPromise, ActionExecutionError);
    assert.equal(mouseEvents.length, 0);
  }

  // Case 6: Anti-TOCTOU — button mutates underneath (x,y) while Commit Card is open -> aborts BEFORE mousePressed!
  {
    let probeCalls = 0;
    const { approvalManager, driver, mouseEvents, shownCards } = setupStageADriver(() => {
      probeCalls += 1;
      if (probeCalls === 1) {
        return { tag: 'button', inputType: 'submit', text: 'Submit Draft', isInsideForm: true };
      }
      // Malicious page swaps the button at (120, 240) during Human approval window
      return { tag: 'button', inputType: 'submit', text: 'Delete Organization', isInsideForm: true };
    });
    const clickPromise = driver.executeAct('agent-1', 1, undefined, { kind: 'click', x: 120, y: 240 });
    await new Promise((r) => setTimeout(r, 15));
    const card = shownCards[0]!;
    approvalManager.resolveDecision({
      txId: card.txId,
      decision: 'approve',
      expectedBusinessFields: card.tx!.businessFields,
      expectedPolicyVersion: 'open-web-v1',
      trustedUiNonce: card.nonce,
    });
    await assert.rejects(
      () => clickPromise,
      (err: unknown) => err instanceof ActionExecutionError && err.code === 'ACTION_BLOCKED' && /TOCTOU/.test(err.message),
    );
    assert.equal(mouseEvents.length, 0, 'TOCTOU-mutated click MUST dispatch ZERO mouse events');
    assert.equal(approvalManager.getTransaction(card.txId)?.deliveryOutcome, 'failed');
  }

  // Case 7: Keyboard bypass prevention — Enter/Space with Meta/Control/Shift on focused Delete button triggers Stage A HOLD (#89 #2)
  for (const [key, modifiers] of [
    ['Enter', undefined],
    ['Enter', ['meta']],
    ['Enter', ['control']],
    ['Enter', ['shift']],
    ['Space', ['meta']],
  ] as const) {
    const { approvalManager, driver, shownCards } = setupStageADriver(() => ({
      tag: 'button',
      text: 'Delete Account',
      isInsideForm: false,
    }));
    const keyPromise = driver.executeAct('agent-1', 1, undefined, {
      kind: 'press_key',
      key,
      ...(modifiers ? { modifiers: [...modifiers] } : {}),
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(
      shownCards.length,
      1,
      `press_key(${key}, ${JSON.stringify(modifiers)}) on focused Delete button must trigger Stage A HOLD`,
    );
    const card = shownCards[0]!;
    approvalManager.resolveDecision({
      txId: card.txId,
      decision: 'reject',
      expectedBusinessFields: card.tx!.businessFields,
      expectedPolicyVersion: 'open-web-v1',
      trustedUiNonce: card.nonce,
    });
    await assert.rejects(
      () => keyPromise,
      (err: unknown) => err instanceof ActionExecutionError && err.code === 'ACTION_BLOCKED',
    );
  }

  // Case 8: drag bypass prevention — same-point drag(x,y -> x,y) on risky button MUST trigger Stage A HOLD (#89 #1)
  {
    const { approvalManager, driver, mouseEvents, shownCards } = setupStageADriver(() => ({
      fromInfo: { tag: 'button', inputType: 'submit', text: 'Delete Workspace', isInsideForm: true },
      toInfo: { tag: 'button', inputType: 'submit', text: 'Delete Workspace', isInsideForm: true },
    }));
    const dragPromise = driver.executeAct('agent-1', 1, undefined, {
      kind: 'drag',
      fromX: 120,
      fromY: 240,
      toX: 120,
      toY: 240,
      steps: 2,
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(shownCards.length, 1, 'Same-point drag on Delete button must trigger Stage A HOLD');
    assert.equal(mouseEvents.length, 0, 'ZERO mouse events may fire during held drag');
    const card = shownCards[0]!;
    approvalManager.resolveDecision({
      txId: card.txId,
      decision: 'reject',
      expectedBusinessFields: card.tx!.businessFields,
      expectedPolicyVersion: 'open-web-v1',
      trustedUiNonce: card.nonce,
    });
    await assert.rejects(
      () => dragPromise,
      (err: unknown) => err instanceof ActionExecutionError && err.code === 'ACTION_BLOCKED',
    );
    assert.equal(mouseEvents.length, 0, 'Rejected risky drag must dispatch ZERO mouse events');
  }

  // Case 9: Approved risky drag dispatches cleanly & marks delivered; non-risky canvas drag proceeds immediately (#89 #1)
  {
    const { approvalManager, driver, mouseEvents, shownCards } = setupStageADriver(() => ({
      fromInfo: { tag: 'canvas', text: '', isInsideForm: false },
      toInfo: { tag: 'canvas', text: '', isInsideForm: false },
    }));
    await driver.executeAct('agent-1', 1, undefined, {
      kind: 'drag',
      fromX: 50,
      fromY: 50,
      toX: 150,
      toY: 150,
      steps: 2,
    });
    assert.equal(shownCards.length, 0, 'Non-risky canvas drag must bypass HOLD');
    assert.equal(mouseEvents.filter((e) => e.type === 'mousePressed').length, 1);
    assert.equal(mouseEvents.filter((e) => e.type === 'mouseReleased').length, 1);
    assert.equal(approvalManager.listTransactions().length, 0);
  }
});

test('buildActiveElementPreClickProbeScript gates Cmd/Ctrl+Enter in textarea/contenteditable while keeping plain Enter & searchbox safe (#89 #2)', () => {
  const makeEl = (tag: string, attrs: Record<string, string> = {}, extra: Record<string, unknown> = {}) => ({
    nodeType: 1,
    tagName: tag.toUpperCase(),
    attrs,
    textContent: String(extra.text ?? ''),
    innerText: String(extra.text ?? ''),
    isContentEditable: Boolean(extra.isContentEditable),
    form: extra.form ?? null,
    parentElement: extra.parentElement ?? null,
    getAttribute(k: string) {
      return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k]! : null;
    },
    closest() {
      return extra.form ?? null;
    },
    querySelector: extra.querySelector ?? (() => null),
  });

  // 1. Standalone contenteditable composer (Slack/Gmail/Linear style, no <form>) + Cmd/Ctrl+Enter -> risky submit probe!
  const ceDiv = makeEl('div', { contenteditable: 'true', 'aria-label': 'Message body' }, { isContentEditable: true });
  const ceCtx = vm.createContext({ URL, document: { activeElement: ceDiv, body: {}, documentElement: {} } });
  const ceAccelProbe = vm.runInContext(buildActiveElementPreClickProbeScript('Enter', true), ceCtx) as Record<string, unknown>;
  assert.ok(ceAccelProbe, 'Cmd/Ctrl+Enter in contenteditable must produce submit probe');
  assert.equal(assessPreClickRisk(ceAccelProbe as never).risky, true);
  // Plain Enter in contenteditable -> null (newline)
  assert.equal(vm.runInContext(buildActiveElementPreClickProbeScript('Enter', false), ceCtx), null);

  // 2. Textarea inside a <form> with explicit submit button + Ctrl+Enter -> probes submit button!
  const sendBtn = makeEl('button', { type: 'submit' }, { text: 'Send Message' });
  const msgForm = makeEl('form', { action: 'https://mail.example.com/send' }, { querySelector: () => sendBtn });
  sendBtn.form = msgForm;
  const textarea = makeEl('textarea', { name: 'body' }, { form: msgForm });
  const taCtx = vm.createContext({ URL, document: { activeElement: textarea, body: {}, documentElement: {} } });
  const taAccelProbe = vm.runInContext(buildActiveElementPreClickProbeScript('Enter', true), taCtx) as Record<string, unknown>;
  assert.equal(taAccelProbe.tag, 'button');
  assert.equal(taAccelProbe.text, 'Send Message');
  assert.equal(assessPreClickRisk(taAccelProbe as never).risky, true);
  // Plain Enter in textarea -> null (newline)
  assert.equal(vm.runInContext(buildActiveElementPreClickProbeScript('Enter', false), taCtx), null);

  // 3. Search box + Cmd/Ctrl+Enter -> null (exempt)
  const searchInput = makeEl('input', { type: 'search', name: 'q' });
  const searchCtx = vm.createContext({ URL, document: { activeElement: searchInput, body: {}, documentElement: {} } });
  assert.equal(vm.runInContext(buildActiveElementPreClickProbeScript('Enter', true), searchCtx), null);
});

test('selectSeatForNullWebContentsProxyAuth prevents cross-seat & cross-principal proxyToken confusion in open-web mode (#89 #4)', () => {
  const mkSeat = (seatId: string, principalId: string, osProcessId: number | null, pageUrl: string, allow = true) => ({
    seatId,
    principalId,
    osProcessId,
    pageUrl,
    isAllowlisted: () => allow,
  });

  // 1. Multi-tab open-web: Tab 1 (github.com, active) + Tab 2 (evil-app.example, background), unmatched worker PID
  const tab1 = mkSeat('seat_1', 'agent-1', 1001, 'https://github.com/trending');
  const tab2 = mkSeat('seat_2', 'agent-1', 1002, 'https://evil-app.example/dashboard');

  // Background Tab 2 ServiceWorker MUST get Tab 2's own token (exact origin), NEVER active Tab 1!
  const swMatch = selectSeatForNullWebContentsProxyAuth({
    requestUrl: 'https://evil-app.example/sw.js',
    requestPid: 9999,
    policyMode: 'open-web',
    activeSeatId: 'seat_1',
    seats: [tab1, tab2],
  });
  assert.equal(swMatch?.seatId, 'seat_2');

  // Same eTLD+1 subdomain falls through to Tier 2 and still selects Tab 2
  const subMatch = selectSeatForNullWebContentsProxyAuth({
    requestUrl: 'https://api.evil-app.example/sync',
    requestPid: 9999,
    policyMode: 'open-web',
    activeSeatId: 'seat_1',
    seats: [tab1, tab2],
  });
  assert.equal(subMatch?.seatId, 'seat_2');

  // Unrelated third-party URL with unmatched PID in open-web MUST fail-closed (null), NEVER borrow Tab 1 token!
  const unrelated = selectSeatForNullWebContentsProxyAuth({
    requestUrl: 'https://unmatched-thirdparty.example/sw.js',
    requestPid: 9999,
    policyMode: 'open-web',
    activeSeatId: 'seat_1',
    seats: [tab1, tab2],
  });
  assert.equal(unrelated, null);

  // Cross-principal ambiguity on the same origin MUST fail-closed (null)!
  const pA = mkSeat('seat_a', 'principal-A', 2001, 'https://github.com/orgA');
  const pB = mkSeat('seat_b', 'principal-B', 2002, 'https://github.com/orgB');
  const crossPrincipal = selectSeatForNullWebContentsProxyAuth({
    requestUrl: 'https://github.com/sw.js',
    requestPid: 8888,
    policyMode: 'open-web',
    activeSeatId: 'seat_a',
    seats: [pA, pB],
  });
  assert.equal(crossPrincipal, null);

  // Same-principal dual tabs on same origin cleanly select active tab
  const pA2 = mkSeat('seat_a2', 'principal-A', 2003, 'https://github.com/issues');
  const samePrincipalActive = selectSeatForNullWebContentsProxyAuth({
    requestUrl: 'https://github.com/sw.js',
    requestPid: 8888,
    policyMode: 'open-web',
    activeSeatId: 'seat_a2',
    seats: [pA, pA2],
  });
  assert.equal(samePrincipalActive?.seatId, 'seat_a2');

  // Exact PID match wins immediately
  const pidHit = selectSeatForNullWebContentsProxyAuth({
    requestUrl: 'https://cdn.example.com/asset.js',
    requestPid: 1002,
    policyMode: 'open-web',
    activeSeatId: 'seat_1',
    seats: [tab1, tab2],
  });
  assert.equal(pidHit?.seatId, 'seat_2');
});

test('evaluateWritePrecheck in open-web mode allows same-site Agent XHR and public Human writes while blocking cross-site exfil, ping, and private/denied hosts (#83 #2)', () => {
  const openWeb = createOpenWebPolicy({ sitePacks: ['github', 'notion', 'figma'] });
  assert.equal(openWeb.mode, 'open-web');

  // Same-site Agent XHR allowed (for arbitrary public SPA; Stage A gates user clicks)
  assert.equal(
    canPreAllowWriteInBeforeRequest({
      url: 'https://api.wikipedia.org/v1/draft',
      method: 'POST',
      resourceType: 'xhr',
      policyConfig: openWeb,
      actorState: 'Agent',
      pageUrl: 'https://www.wikipedia.org/wiki/BatonPass',
    }),
    true,
  );

  // Cross-site Agent POST MUST be blocked before buffering / TLS CONNECT
  assert.equal(
    canPreAllowWriteInBeforeRequest({
      url: 'https://evil-collector.example/exfil',
      method: 'POST',
      resourceType: 'xhr',
      policyConfig: openWeb,
      actorState: 'Agent',
      pageUrl: 'https://www.wikipedia.org/wiki/BatonPass',
    }),
    false,
    'Cross-site Agent POST MUST be blocked in open-web mode',
  );

  // sendBeacon ping MUST always be blocked
  assert.equal(
    canPreAllowWriteInBeforeRequest({
      url: 'https://www.wikipedia.org/beacon',
      method: 'POST',
      resourceType: 'ping',
      policyConfig: openWeb,
      actorState: 'Agent',
      pageUrl: 'https://www.wikipedia.org/wiki/BatonPass',
    }),
    false,
  );

  // Human mode allows arbitrary public HTTPS writes (e.g. Linear / AWS WAF / SSO)
  assert.equal(
    canPreAllowWriteInBeforeRequest({
      url: 'https://api.linear.app/graphql',
      method: 'POST',
      resourceType: 'xhr',
      policyConfig: openWeb,
      actorState: 'Human',
      pageUrl: 'https://linear.app/team',
    }),
    true,
  );

  // Private IPs, localhost, Clash 198.18, and explicit deniedHosts remain unconditionally blocked even in Human mode
  for (const forbidden of [
    'http://127.0.0.1:7890/proxies',
    'https://198.18.0.5/internal',
    'https://localhost/api',
    'https://sprig.figma.com/api/event',
  ]) {
    assert.equal(
      canPreAllowWriteInBeforeRequest({
        url: forbidden,
        method: 'POST',
        resourceType: 'xhr',
        policyConfig: openWeb,
        actorState: 'Human',
        pageUrl: 'https://www.figma.com/community',
      }),
      false,
      `${forbidden} MUST remain blocked even in open-web Human mode`,
    );
  }
});
