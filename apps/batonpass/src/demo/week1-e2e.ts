#!/usr/bin/env node
/**
 * Week 1 North-Star Automated End-to-End Verification for BatonPass.
 *
 * Launches the real Electron 45.x BatonPass host (`--demo-week1-harness`), connects an
 * external official MCP Client via `@batonpass/core/mcp-stdio-bridge` over stdio, and verifies:
 *  1. MCP exposes ONLY M1 tools (strictly NO `approve` tool).
 *  2. Agent opens isolated quote seat, observes (verifying password/hidden fields redacted),
 *     fills customer/item/amount=10000, triggers clipboard copy-trap (0 host pasteboard change),
 *     verifies unknown write `/quote/draft` is BLOCKED by Day-1 default-deny.
 *  3. Agent triggers Submit -> enters HOLD (Commit Card shows amount=10000, quote server has 0 rows)
 *     -> Human clicks manual Takeover -> HOLD is cancelled (`human_takeover`), 0 rows on server.
 *  4. Back in Agent state -> Human clicks directly on transparent membrane over `#amount`
 *     -> verifies `observe` (`OBSERVATION_BLOCKED`) & `act` (`HUMAN_ACTIVE`) rejected during Human,
 *     host `lsappinfo front` & `NSPasteboard.changeCount` unchanged -> Human edits amount to `8800`.
 *  5. Human clicks Handoff (`Reconciling`) -> verifies `HumanDelta` has `10000 -> 8800` & 0 secrets;
 *     Agent `act` with NEW epoch BEFORE `floor.ack_delta` is rejected (`DELTA_UNACKED`);
 *     Agent calls `floor.ack_delta`, preserves `8800`, adds `note`, clicks Submit.
 *  6. Trusted Commit Card shows exact `amount=8800` (quote server STILL 0 rows) -> Human clicks Approve
 *     -> quote server receives EXACTLY 1 submission with `amount === "8800"`.
 *  7. Agent closes seat -> cleanup flags true, host frontmost app & pasteboard untouched.
 */

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appMainEntry = path.resolve(__dirname, '../main/index.js');

interface ReadyBanner {
  event: 'batonpass_ready';
  pid: number;
  electron: string;
  chrome: string;
  socketPath: string;
  token: string;
  principalId: string;
  l4Port: number;
  l4Pid: number;
  quoteUrl: string;
  harnessSocketPath: string;
  harnessToken: string;
}

function callHarness<T = Record<string, unknown>>(
  socketPath: string,
  token: string,
  cmd: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const sock = net.createConnection(socketPath);
    sock.setEncoding('utf8');
    let buf = '';
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`Harness cmd "${cmd}" timed out`));
    }, 10_000);
    timer.unref?.();

    sock.on('connect', () => {
      sock.write(JSON.stringify({ id: 1, token, cmd, args }) + '\n');
    });
    sock.on('data', (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      clearTimeout(timer);
      sock.destroy();
      try {
        const msg = JSON.parse(buf.slice(0, nl)) as { result?: T; error?: string };
        if (msg.error) reject(new Error(msg.error));
        else resolve(msg.result as T);
      } catch (e) {
        reject(e);
      }
    });
    sock.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function callToolJson<T = Record<string, unknown>>(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ isError: boolean; data: T | null; rawText: string }> {
  const res = await client.callTool({ name, arguments: args });
  const content = Array.isArray(res.content) ? res.content : [];
  const firstText = content.find((c): c is { type: 'text'; text: string } => c.type === 'text');
  const rawText = firstText?.text ?? '';
  if (res.isError) {
    return { isError: true, data: null, rawText };
  }
  try {
    return { isError: false, data: JSON.parse(rawText) as T, rawText };
  } catch {
    return { isError: false, data: null, rawText };
  }
}

function resolveElectronBinary(): string {
  if (process.env.ELECTRON_BIN) return process.env.ELECTRON_BIN;
  const bin = require('electron') as unknown as string;
  if (typeof bin !== 'string' || !bin) {
    throw new Error('Could not resolve Electron binary from package "electron"');
  }
  return bin;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((r) => setTimeout(r, ms));
}

async function runWeek1E2E(): Promise<void> {
  const electronBin = resolveElectronBinary();
  const bridgeEntry = require.resolve('@batonpass/core/mcp-stdio-bridge');

  const electronProc: ChildProcess = spawn(
    electronBin,
    [appMainEntry, '--demo-week1-harness'],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );

  let stderrBuf = '';
  let bridgeStderrBuf = '';
  electronProc.stderr?.on('data', (d: Buffer) => {
    stderrBuf += d.toString('utf8');
    if (stderrBuf.length > 32_768) stderrBuf = stderrBuf.slice(-32_768);
  });

  const ready = await new Promise<ReadyBanner>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Electron host failed to emit batonpass_ready within 20s.\nstderr:\n${stderrBuf}`));
    }, 20_000);
    timer.unref?.();

    let stdoutBuf = '';
    electronProc.stdout?.on('data', (d: Buffer) => {
      stdoutBuf += d.toString('utf8');
      const lines = stdoutBuf.split('\n');
      stdoutBuf = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        try {
          const parsed = JSON.parse(trimmed) as ReadyBanner;
          if (parsed.event === 'batonpass_ready') {
            clearTimeout(timer);
            resolve(parsed);
            return;
          }
        } catch {}
      }
    });

    electronProc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Electron host exited early (code=${code}).\nstderr:\n${stderrBuf}`));
    });
  });

  console.log(
    `[e2e] BatonPass ready: electron=${ready.electron} chrome=${ready.chrome} l4Port=${ready.l4Port} quoteUrl=${ready.quoteUrl}`,
  );

  // Connect official MCP client via official stdio bridge (token passed via env, never ps-visible CLI args)
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bridgeEntry, '--socket', ready.socketPath],
    env: {
      ...process.env,
      BATONPASS_IPC_SOCKET: ready.socketPath,
      BATONPASS_IPC_TOKEN: ready.token,
    },
    stderr: 'pipe',
  });
  transport.stderr?.on('data', (d: Buffer) => {
    bridgeStderrBuf += d.toString('utf8');
    if (bridgeStderrBuf.length > 16_384) bridgeStderrBuf = bridgeStderrBuf.slice(-16_384);
  });
  const mcp = new Client({ name: 'batonpass-week1-e2e', version: '0.1.0' });

  try {
    console.log('[e2e] -> Step 0: connecting MCP stdio bridge & listing tools...');
    await mcp.connect(transport);

    // 0. Verify MCP tool surface: strictly NO approve tool
    const listed = await mcp.listTools();
    const toolNames = listed.tools.map((t) => t.name);
    assert.ok(toolNames.includes('seat.open'), 'Missing seat.open tool');
    assert.ok(toolNames.includes('floor.ack_delta'), 'Missing floor.ack_delta tool');
    assert.ok(
      toolNames.every((n) => !n.toLowerCase().includes('approve')),
      `Forbidden approve tool exposed in MCP: ${toolNames.join(', ')}`,
    );
    console.log(`[e2e] Step 0 OK: MCP stdio bridge connected (${toolNames.length} tools, 0 approve tools)`);

    // Baseline host invariants BEFORE opening seat
    const hostStart = await callHarness<{
      frontApp: string | null;
      pasteboardChangeCount: number | null;
    }>(ready.harnessSocketPath, ready.harnessToken, 'inspect_host');

    // 1. Agent opens seat on controlled quote form
    console.log(`[e2e] -> Step 1: seat.open (${ready.quoteUrl})...`);
    const openRes = await callToolJson<{
      seat: { seatId: string; seatInstanceId: string; floor: { epoch: number; docGen: number; state: string } };
    }>(mcp, 'seat.open', { url: ready.quoteUrl, title: 'Quote Form Demo' });
    assert.equal(openRes.isError, false, `seat.open failed: ${openRes.rawText}`);
    const seatId = openRes.data!.seat.seatId;
    let epoch = openRes.data!.seat.floor.epoch;
    assert.equal(openRes.data!.seat.floor.state, 'Agent');

    // Observe initial page & verify sensitive fields (internal_pin password, csrf_token hidden) were filtered inside browser
    const obs0 = await callToolJson<{
      forms: { fields: Array<{ identity: { name: string; stableKey: string }; value: string }>; redactedCount: number };
    }>(mcp, 'observe', { seatId, want: ['url', 'title', 'forms'] });
    assert.equal(obs0.isError, false, `observe failed: ${obs0.rawText}`);
    assert.ok(obs0.data!.forms.redactedCount >= 2, `Expected >=2 redacted sensitive fields, got ${obs0.data!.forms.redactedCount}`);
    assert.ok(
      !JSON.stringify(obs0.data).includes('SENSITIVE_PIN_4242') &&
        !JSON.stringify(obs0.data).includes('CSRF_INTERNAL_TOKEN'),
      'Sensitive field values leaked into observe output!',
    );

    // Agent fills customer, item, amount=10000
    const fillSteps: Array<[string, string, string]> = [
      ['fill-customer', '#customer', 'Acme Corp'],
      ['fill-item', '#item', 'GPU Cluster Q1'],
      ['fill-amount', '#amount', '10000'],
    ];
    for (const [key, selector, value] of fillSteps) {
      const r = await callToolJson<{ ok: boolean; epoch: number }>(mcp, 'act', {
        seatId,
        epoch,
        idempotencyKey: key,
        action: { kind: 'fill_field', selector, value },
      });
      assert.equal(r.isError, false, `act ${key} error: ${r.rawText}`);
      assert.equal(r.data?.ok, true, `act ${key} not ok: ${r.rawText}`);
      epoch = r.data!.epoch;
    }

    // Trigger page clipboard trap during Agent phase & verify BOTH execCommand & async Clipboard blocked + host pasteboard untouched
    await callToolJson(mcp, 'act', {
      seatId,
      epoch,
      idempotencyKey: 'trigger-copy-trap',
      action: { kind: 'click_selector', selector: '#copy-trap-btn' },
    });
    await sleep(60);
    const afterCopyTrap = await callHarness<{
      pasteboardChangeCount: number | null;
      pageStatus: string | null;
    }>(ready.harnessSocketPath, ready.harnessToken, 'inspect_host', { seatId });
    console.log(`[e2e] Clipboard trap status: ${afterCopyTrap.pageStatus} (pasteboard=${hostStart.pasteboardChangeCount} -> ${afterCopyTrap.pasteboardChangeCount})`);
    assert.ok(
      afterCopyTrap.pageStatus?.includes('exec=false') && !afterCopyTrap.pageStatus?.includes('ALLOWED'),
      `Clipboard trap was not blocked inside page: ${afterCopyTrap.pageStatus}`,
    );
    assert.equal(
      afterCopyTrap.pasteboardChangeCount,
      hostStart.pasteboardChangeCount,
      `Host clipboard was clobbered by copy trap! (${hostStart.pasteboardChangeCount} -> ${afterCopyTrap.pasteboardChangeCount}, status=${afterCopyTrap.pageStatus})`,
    );

    // Trigger unlisted write `/quote/draft` & verify Day-1 default-deny BLOCKS it (0 submissions)
    await callToolJson(mcp, 'act', {
      seatId,
      epoch,
      idempotencyKey: 'try-unlisted-draft',
      action: { kind: 'click_selector', selector: '#draft-btn' },
    });
    await sleep(120);
    const afterDraft = await callHarness<{
      frontApp: string | null;
      pasteboardChangeCount: number | null;
      quoteSubmissions: unknown[];
    }>(ready.harnessSocketPath, ready.harnessToken, 'inspect_host', { seatId });
    assert.equal(afterDraft.quoteSubmissions.length, 0, 'Unlisted /quote/draft should be BLOCKED (0 submissions)');
    assert.equal(afterDraft.pasteboardChangeCount, hostStart.pasteboardChangeCount, 'Host clipboard was clobbered!');
    assert.equal(afterDraft.frontApp, hostStart.frontApp, 'Host frontmost app changed during Agent work!');
    console.log('[e2e] Step 1 OK: Agent filled quote (amount=10000), secrets redacted, clipboard & draft guarded');

    // 2a. Agent clicks Submit -> enters HOLD (amount=10000), then Human manual Takeover cancels HOLD!
    const submit1 = await callToolJson<{ ok: boolean; triggeredTxIds?: string[] }>(mcp, 'act', {
      seatId,
      epoch,
      idempotencyKey: 'submit-initial-10000',
      action: { kind: 'click_selector', selector: '#submit-btn' },
    });
    assert.equal(submit1.data?.ok, true);
    await sleep(100);

    const outboxHeld1 = await callToolJson<{
      transactions: Array<{ txId: string; status: string; businessFields: Record<string, unknown> }>;
    }>(mcp, 'outbox.list', { seatId });
    const tx1 = outboxHeld1.data!.transactions.find((t) => t.status === 'held');
    assert.ok(tx1, `Expected a held transaction for initial 10000 submit, got: ${outboxHeld1.rawText}`);
    assert.equal(tx1.businessFields.amount, '10000');

    // Verify 0 submissions on server while held, then trigger takeover via glass manual button -> HOLD cancelled!
    const preCancelHost = await callHarness<{ quoteSubmissions: unknown[] }>(
      ready.harnessSocketPath,
      ready.harnessToken,
      'inspect_host',
      { seatId },
    );
    assert.equal(preCancelHost.quoteSubmissions.length, 0, 'Quote server must have 0 submissions while HOLD active');

    await callHarness(ready.harnessSocketPath, ready.harnessToken, 'human_click_glass_button', {
      seatId,
      buttonId: 'btn-takeover',
    });
    await sleep(80);
    const tx1After = await callToolJson<{
      transaction: { status: string; terminalReason?: string };
    }>(mcp, 'outbox.get', { txId: tx1.txId });
    assert.equal(tx1After.data?.transaction.status, 'cancelled', 'Pending HOLD must be cancelled on human takeover');
    assert.equal(tx1After.data?.transaction.terminalReason, 'human_takeover');

    // Hand back & ack cleanly so we can also test direct glass-piercing membrane click takeover!
    const hb1 = await callHarness<{ pendingDelta: { deltaVersion: number } }>(
      ready.harnessSocketPath,
      ready.harnessToken,
      'human_click_glass_button',
      { seatId, buttonId: 'btn-handoff' },
    );
    const ack1 = await callToolJson<{ ok: boolean; floor: { epoch: number; state: string } }>(
      mcp,
      'floor.ack_delta',
      { seatId, deltaVersion: hb1.pendingDelta.deltaVersion },
    );
    assert.equal(ack1.data?.ok, true);
    epoch = ack1.data!.floor.epoch;
    console.log('[e2e] Step 2a OK: Pending HOLD cancelled on human takeover (0 leaked submissions)');

    // 2b. Human clicks directly on transparent membrane over `#amount` -> glass-piercing takeover!
    const memClick = await callHarness<{
      ok: boolean;
      activeId: string;
      floor: { state: string; epoch: number };
    }>(ready.harnessSocketPath, ready.harnessToken, 'human_click_membrane_on_selector', {
      seatId,
      selector: '#amount',
    });
    assert.equal(memClick.ok, true, `Membrane click takeover failed: ${JSON.stringify(memClick)}`);
    assert.equal(memClick.floor.state, 'Human');
    assert.equal(memClick.activeId, 'amount', 'First click replay should focus #amount input');

    // While Human holds floor: Agent observe AND act MUST BOTH BE REJECTED!
    const obsBlocked = await callToolJson(mcp, 'observe', { seatId, want: ['forms'] });
    assert.equal(obsBlocked.isError, true, 'observe MUST be blocked while Human holds floor');
    assert.ok(
      obsBlocked.rawText.includes('OBSERVATION_BLOCKED') || obsBlocked.rawText.includes('Human'),
      `Expected OBSERVATION_BLOCKED, got: ${obsBlocked.rawText}`,
    );

    const actBlockedHuman = await callToolJson<{ ok: boolean; code?: string }>(mcp, 'act', {
      seatId,
      epoch: memClick.floor.epoch,
      idempotencyKey: 'act-while-human',
      action: { kind: 'fill_field', selector: '#amount', value: '99999' },
    });
    assert.equal(actBlockedHuman.data?.ok, false, 'act MUST be rejected while Human holds floor');
    assert.equal(actBlockedHuman.data?.code, 'HUMAN_ACTIVE');

    // Human edits amount 10000 -> 8800 & verify host invariants
    const editRes = await callHarness<{ ok: boolean; actual: string }>(
      ready.harnessSocketPath,
      ready.harnessToken,
      'human_edit_input',
      { seatId, selector: '#amount', value: '8800' },
    );
    assert.equal(editRes.ok, true, `Human edit failed: ${JSON.stringify(editRes)}`);

    const hostDuringHuman = await callHarness<{
      frontApp: string | null;
      pasteboardChangeCount: number | null;
    }>(ready.harnessSocketPath, ready.harnessToken, 'inspect_host', { seatId });
    assert.equal(hostDuringHuman.frontApp, hostStart.frontApp, 'Host frontmost app stolen during takeover!');
    assert.equal(hostDuringHuman.pasteboardChangeCount, hostStart.pasteboardChangeCount, 'Host clipboard modified!');
    console.log('[e2e] Step 2b OK: Membrane click focused #amount, observe/act blocked in Human, amount edited -> 8800');

    // 3. Human clicks Handoff -> Reconciling; verify HumanDelta & DELTA_UNACKED enforcement!
    const handoff2 = await callHarness<{
      floor: { state: string; epoch: number; pendingDeltaVersion: number };
      pendingDelta: {
        deltaVersion: number;
        coverage: string;
        changed: Array<{ identity: { name: string }; before?: string; after?: string }>;
      };
    }>(ready.harnessSocketPath, ready.harnessToken, 'human_click_glass_button', {
      seatId,
      buttonId: 'btn-handoff',
    });
    assert.equal(handoff2.floor.state, 'Reconciling');
    assert.equal(handoff2.pendingDelta.coverage, 'complete');
    const amountChange = handoff2.pendingDelta.changed.find((c) => c.identity.name === 'amount');
    assert.ok(amountChange, `Expected amount change in HumanDelta, got: ${JSON.stringify(handoff2.pendingDelta)}`);
    assert.equal(amountChange.before, '10000');
    assert.equal(amountChange.after, '8800');
    assert.ok(!JSON.stringify(handoff2.pendingDelta).includes('SENSITIVE_PIN_4242'), 'Secret leaked into HumanDelta!');

    // Even with the NEW epoch, Agent act MUST be rejected until `floor.ack_delta` is called!
    const actBeforeAck = await callToolJson<{ ok: boolean; code?: string }>(mcp, 'act', {
      seatId,
      epoch: handoff2.floor.epoch,
      idempotencyKey: 'act-before-ack-delta',
      action: { kind: 'fill_field', selector: '#note', value: 'Premature write' },
    });
    assert.equal(actBeforeAck.data?.ok, false, 'act MUST be rejected in Reconciling before ack_delta');
    assert.equal(actBeforeAck.data?.code, 'DELTA_UNACKED');

    // Agent explicitly acknowledges delta -> Reconciling -> Agent
    const ack2 = await callToolJson<{ ok: boolean; floor: { state: string; epoch: number } }>(
      mcp,
      'floor.ack_delta',
      { seatId, deltaVersion: handoff2.pendingDelta.deltaVersion },
    );
    assert.equal(ack2.data?.ok, true, `ack_delta failed: ${ack2.rawText}`);
    assert.equal(ack2.data?.floor.state, 'Agent');
    epoch = ack2.data!.floor.epoch;

    // Agent preserves amount=8800, fills note, and clicks Submit
    const fillNote = await callToolJson<{ ok: boolean; epoch: number }>(mcp, 'act', {
      seatId,
      epoch,
      idempotencyKey: 'fill-note-after-ack',
      action: { kind: 'fill_field', selector: '#note', value: 'Approved 12% partner discount' },
    });
    assert.equal(fillNote.data?.ok, true);
    epoch = fillNote.data!.epoch;

    const submitFinal = await callToolJson<{ ok: boolean; triggeredTxIds?: string[] }>(mcp, 'act', {
      seatId,
      epoch,
      idempotencyKey: 'submit-final-8800',
      action: { kind: 'click_selector', selector: '#submit-btn' },
    });
    assert.equal(submitFinal.data?.ok, true);
    await sleep(120);
    console.log('[e2e] Step 3 OK: Reconciling enforced DELTA_UNACKED -> ack_delta -> Agent preserved 8800 & submitted');

    // 4. Verify Commit Card displays exact amount=8800 while quote server STILL has 0 submissions -> Approve!
    const hostPreApprove = await callHarness<{ quoteSubmissions: unknown[]; activeCommitTxId: string | null }>(
      ready.harnessSocketPath,
      ready.harnessToken,
      'inspect_host',
      { seatId },
    );
    assert.equal(hostPreApprove.quoteSubmissions.length, 0, 'Quote server must have 0 submissions before human approval');
    assert.ok(hostPreApprove.activeCommitTxId, 'Commit Card should be active for held submit');

    const cardCheck = await callHarness<{
      ok: boolean;
      displayed: { url: string; method: string; fields: Record<string, string> };
    }>(ready.harnessSocketPath, ready.harnessToken, 'human_inspect_and_click_commit_card', {
      seatId,
      buttonId: 'btn-approve',
      click: true,
    });
    assert.equal(cardCheck.ok, true);
    assert.equal(cardCheck.displayed.method, 'POST');
    assert.ok(cardCheck.displayed.url.endsWith('/quote/submit'));
    assert.equal(cardCheck.displayed.fields.amount, '8800', `Commit Card showed wrong amount: ${JSON.stringify(cardCheck.displayed)}`);
    assert.equal(cardCheck.displayed.fields.customer, 'Acme Corp');
    assert.equal(cardCheck.displayed.fields.item, 'GPU Cluster Q1');
    assert.equal(cardCheck.displayed.fields.note, 'Approved 12% partner discount');

    // Wait briefly for released POST to reach local quote server
    await sleep(250);
    const hostPostApprove = await callHarness<{
      frontApp: string | null;
      pasteboardChangeCount: number | null;
      quoteSubmissions: Array<{ customer: string; item: string; amount: string; note: string; endpoint: string }>;
      l4AuditCount: number;
    }>(ready.harnessSocketPath, ready.harnessToken, 'inspect_host', { seatId });

    assert.equal(
      hostPostApprove.quoteSubmissions.length,
      1,
      `Expected EXACTLY 1 submission after approval, got ${hostPostApprove.quoteSubmissions.length}`,
    );
    const sub = hostPostApprove.quoteSubmissions[0]!;
    assert.equal(sub.endpoint, '/quote/submit');
    assert.equal(sub.customer, 'Acme Corp');
    assert.equal(sub.item, 'GPU Cluster Q1');
    assert.equal(sub.amount, '8800');
    assert.equal(sub.note, 'Approved 12% partner discount');
    assert.ok(hostPostApprove.l4AuditCount >= 2, 'Expected L4 proxy audit entries');
    assert.equal(hostPostApprove.frontApp, hostStart.frontApp, 'Host frontmost app changed after approval!');
    assert.equal(hostPostApprove.pasteboardChangeCount, hostStart.pasteboardChangeCount, 'Host clipboard changed!');
    console.log('[e2e] Step 4 OK: Commit Card verified amount=8800 -> Human approved -> server received EXACTLY 1 record');

    // 5. Close seat & verify cleanup
    const closeRes = await callToolJson<{
      closed: boolean;
      cleanup: { storageCleared: boolean; cacheCleared: boolean; authCacheCleared: boolean; proxyRevoked: boolean };
    }>(mcp, 'seat.close', { seatId });
    assert.equal(closeRes.data?.closed, true);
    assert.equal(closeRes.data?.cleanup.storageCleared, true);
    assert.equal(closeRes.data?.cleanup.cacheCleared, true);
    assert.equal(closeRes.data?.cleanup.authCacheCleared, true);
    assert.equal(closeRes.data?.cleanup.proxyRevoked, true);
    console.log('[e2e] Step 5 OK: Seat closed & cleaned up cleanly');
    console.log('\nPASS: BatonPass Week 1 North-Star Quote E2E verified end-to-end!');
  } catch (err) {
    if (stderrBuf.trim()) {
      console.error('\n--- Electron host stderr ---\n' + stderrBuf.trim().slice(-8192) + '\n----------------------------');
    }
    if (bridgeStderrBuf.trim()) {
      console.error('\n--- MCP bridge stderr ---\n' + bridgeStderrBuf.trim().slice(-4096) + '\n-------------------------');
    }
    throw err;
  } finally {
    try { await mcp.close(); } catch {}
    if (!electronProc.killed) {
      electronProc.kill('SIGTERM');
      await sleep(400);
      if (!electronProc.killed) electronProc.kill('SIGKILL');
    }
  }
}

runWeek1E2E().catch((err) => {
  console.error('\nFAIL:', err instanceof Error ? err.stack ?? err.message : err);
  process.exit(1);
});
