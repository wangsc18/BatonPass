#!/usr/bin/env node
/**
 * BatonPass Week 1 Interactive Human-Playable Demo (`npm run play:week1 -w @batonpass/app`).
 *
 * Launches the real Electron 45.x BatonPass glass shell (`--start-quote-demo --temp-userdata`),
 * connects a slow-paced MCP Agent via the official `@batonpass/core/mcp-stdio-bridge` over stdio
 * (zero API keys required), and lets you physically experience:
 *  1. Non-activating glass panel on the right side (never steals OS focus or clipboard).
 *  2. Side-by-side cyan Agent diamond cursor gliding over form controls while you keep working.
 *  3. Direct physical mouse click on the glass to take over atomically -> warm amber `○ YOU` border,
 *     native keyboard & Apple Pinyin IME editing, Agent observe/act blocked during Human mode.
 *  4. Click 【交还】 -> Agent receives exact sanitized `HumanDelta`, calls `floor.ack_delta`,
 *     strictly preserves EVERY human-edited field, completes remaining fields, and clicks Submit.
 *  5. Signal-orange Outbound Airlock HOLD Commit Card -> inspect exact fields and click
 *     【批准提交】 or 【拒绝】 (or take over again to modify further!).
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { getFrontmostAppName, getHostPasteboardChangeCount } from '../main/clipboard-guard.js';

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
  policyVersion: string;
  quoteOrigin: string;
  quoteUrl: string;
}

interface FloorSnap {
  state: 'Agent' | 'TakingOver' | 'Human' | 'Reconciling' | 'Paused';
  epoch: number;
  docGen: number;
  pendingDeltaVersion: number;
  canAgentObserve: boolean;
  canAgentWrite: boolean;
}

interface HumanDeltaShape {
  deltaVersion: number;
  coverage: string;
  redactedCount: number;
  changed: Array<{ identity: { name: string; id: string }; before?: string; after?: string }>;
  added: Array<{ identity: { name: string; id: string }; after?: string }>;
  deleted: Array<{ identity: { name: string; id: string }; before?: string }>;
  urlChanged: boolean;
}

interface OutboxTx {
  txId: string;
  status: 'held' | 'approved' | 'rejected' | 'cancelled' | 'timeout' | 'unknown';
  terminalReason?: string;
  businessFields: Record<string, unknown>;
  target: { method: string; origin: string; pathname: string; url: string };
}

interface QuoteSubmissionRow {
  id: number;
  endpoint: string;
  customer: string;
  item: string;
  amount: string;
  note: string;
}

function resolveElectronBinary(): string {
  if (process.env.ELECTRON_BIN) return process.env.ELECTRON_BIN;
  const bin = require('electron') as unknown as string;
  if (typeof bin !== 'string' || !bin) {
    throw new Error('Could not resolve Electron binary from package "electron"');
  }
  return bin;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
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

async function fetchSubmissions(quoteOrigin: string): Promise<QuoteSubmissionRow[]> {
  try {
    const res = await fetch(`${quoteOrigin}/submissions`);
    const json = (await res.json()) as { submissions?: QuoteSubmissionRow[] };
    return Array.isArray(json.submissions) ? json.submissions : [];
  } catch {
    return [];
  }
}

function printBanner(ready: ReadyBanner, bridgeEntry: string): void {
  const mcpSnippet = JSON.stringify(
    {
      mcpServers: {
        batonpass: {
          command: process.execPath,
          args: [bridgeEntry, '--socket', ready.socketPath],
          env: {
            BATONPASS_IPC_SOCKET: ready.socketPath,
            BATONPASS_IPC_TOKEN: ready.token,
          },
        },
      },
    },
    null,
    2,
  );

  console.log('\n======================================================================');
  console.log('  ⬡  BatonPass Week-1 交互体验模式（真实 Electron + 官方 MCP 桥接）');
  console.log('======================================================================');
  console.log(`  Electron ${ready.electron} · Chromium ${ready.chrome} · L4 Proxy :${ready.l4Port}`);
  console.log(`  受控报价单: ${ready.quoteUrl}`);
  console.log('----------------------------------------------------------------------');
  console.log('  【玩法指引】');
  console.log('   1. 右侧玻璃窗将自动浮现且绝不抢走你当前焦点的输入；可先在别的软件打字测试。');
  console.log('   2. 观察青色菱形 Agent 准星慢慢填写报价单，随时用真实鼠标直接点玻璃里的【报价金额】接管！');
  console.log('   3. 边框变暖琥珀（○ YOU）后，自由用键盘/苹果拼音修改任意字段（如 10000→8800），点右上角【交还】。');
  console.log('   4. Agent 感知并保留你的改动继续补全提交 -> 弹出信号橙可信审批卡 -> 点击【批准提交】或【拒绝】。');
  console.log('----------------------------------------------------------------------');
  console.log('  【外部 MCP Agent 接入片段（Claude Code / Codex / Cursor 均可直接连接）】');
  console.log(mcpSnippet);
  console.log('======================================================================\n');
}

async function runInteractiveDemo(): Promise<void> {
  const electronBin = resolveElectronBinary();
  const bridgeEntry = require.resolve('@batonpass/core/mcp-stdio-bridge');

  const electronProc: ChildProcess = spawn(
    electronBin,
    [appMainEntry, '--start-quote-demo', '--temp-userdata'],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );

  let stderrBuf = '';
  let bridgeStderrBuf = '';
  let exitRequested = false;

  electronProc.stderr?.on('data', (d: Buffer) => {
    stderrBuf += d.toString('utf8');
    if (stderrBuf.length > 16_384) stderrBuf = stderrBuf.slice(-16_384);
  });

  const ready = await new Promise<ReadyBanner>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Electron host failed to emit batonpass_ready within 20s.\n${stderrBuf}`));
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
      reject(new Error(`Electron host exited early (code=${code}).\n${stderrBuf}`));
    });
  });

  printBanner(ready, bridgeEntry);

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
    if (bridgeStderrBuf.length > 8192) bridgeStderrBuf = bridgeStderrBuf.slice(-8192);
  });

  const mcp = new Client({ name: 'batonpass-interactive-agent', version: '0.1.0' });

  const cleanup = async () => {
    if (exitRequested) return;
    exitRequested = true;
    try { await mcp.close(); } catch {}
    if (!electronProc.killed) {
      electronProc.kill('SIGTERM');
      await sleep(350);
      if (!electronProc.killed) electronProc.kill('SIGKILL');
    }
  };

  process.once('SIGINT', () => {
    console.log('\n[play] 收到 Ctrl+C，正在清理座席并退出...');
    void cleanup().then(() => process.exit(0));
  });
  process.once('SIGTERM', () => {
    void cleanup().then(() => process.exit(0));
  });

  try {
    await mcp.connect(transport);
    const listed = await mcp.listTools();
    console.log(`[agent] 官方 MCP stdio 桥接已连接（暴露 ${listed.tools.length} 个 M1 工具，无任何 approve 工具）`);

    const hostStart = {
      frontApp: getFrontmostAppName(),
      pasteboardChangeCount: getHostPasteboardChangeCount(),
    };
    console.log(
      `[host]  开席前宿主机基线：前台应用="${hostStart.frontApp ?? 'unknown'}"，剪贴板 changeCount=${hostStart.pasteboardChangeCount ?? 'n/a'}`,
    );

    const openRes = await callToolJson<{
      seat: { seatId: string; floor: FloorSnap };
    }>(mcp, 'seat.open', { url: ready.quoteUrl, title: '报价单协作演示' });
    if (openRes.isError || !openRes.data) {
      throw new Error(`seat.open failed: ${openRes.rawText}`);
    }

    const seatId = openRes.data.seat.seatId;
    let epoch = openRes.data.seat.floor.epoch;
    let actSeq = 1;
    let didHumanTakeover = false;
    const humanTouched = new Map<string, { before?: string; after?: string }>();

    const nextKey = (tag: string) => `play-${actSeq++}-${tag}`;

    console.log(`[agent] 玻璃窗已打开 (seat=${seatId}, epoch=${epoch}) — 注意：当前前台应用未改变！`);
    await sleep(1200);

    // Observe initial page & note sensitive fields filtered inside browser
    const obs0 = await callToolJson<{ forms?: { redactedCount: number } }>(mcp, 'observe', {
      seatId,
      want: ['url', 'forms'],
    });
    if (!obs0.isError && obs0.data?.forms) {
      console.log(
        `[agent] observe 完成：已自动在浏览器内过滤 ${obs0.data.forms.redactedCount} 个敏感字段（PIN/CSRF 零泄露）`,
      );
    }

    // Helper: checks whether seat is still open and handles Human / TakingOver / Reconciling / Paused states
    const ensureAgentFloor = async (): Promise<{ closed: boolean }> => {
      let printedHumanMsg = false;
      let printedPrivacyProbe = false;

      while (!exitRequested) {
        const stRes = await callToolJson<{ floor: FloorSnap; pendingDelta: HumanDeltaShape | null }>(
          mcp,
          'floor.status',
          { seatId },
        );
        if (stRes.isError || !stRes.data) {
          if (stRes.rawText.includes('SEAT_NOT_FOUND')) {
            console.log('\n[play] 检测到玻璃窗已关闭。');
            return { closed: true };
          }
          await sleep(300);
          continue;
        }

        const { floor, pendingDelta } = stRes.data;
        epoch = floor.epoch;

        if (floor.state === 'Agent') {
          return { closed: false };
        }

        if (floor.state === 'Human' || floor.state === 'TakingOver') {
          didHumanTakeover = true;
          if (!printedHumanMsg) {
            printedHumanMsg = true;
            console.log(
              `\n✋ [floor] 检测到人类接管！（state=${floor.state}, epoch=${floor.epoch}）`,
            );
            console.log(
              '   Agent 的 observe/act 已暂停；请自由使用物理鼠标、键盘或苹果拼音修改任意字段，完成后点击玻璃窗右上角【交还】。',
            );
          }
          if (floor.state === 'Human' && !printedPrivacyProbe) {
            printedPrivacyProbe = true;
            const probe = await callToolJson(mcp, 'observe', { seatId, want: ['forms'] });
            if (probe.isError) {
              console.log('   🔒 [privacy] Human 态实测 Agent observe 被拒（OBSERVATION_BLOCKED），输入零窥探。');
            }
          }
          await callToolJson(mcp, 'floor.wait', {
            seatId,
            sinceEpoch: floor.epoch,
            timeoutMs: 25_000,
          });
          continue;
        }

        if (floor.state === 'Reconciling') {
          didHumanTakeover = true;
          const delta = pendingDelta;
          console.log(
            `\n⟳ [floor] 人类已交还（Reconciling, epoch=${floor.epoch}, deltaVersion=${floor.pendingDeltaVersion}）！`,
          );
          if (delta) {
            if (delta.changed.length === 0 && delta.added.length === 0) {
              console.log('   [delta] 未检测到表单字段变化（可能仅查看或改回原值）。');
            } else {
              for (const ch of delta.changed) {
                const name = ch.identity.name || ch.identity.id;
                humanTouched.set(name, { before: ch.before, after: ch.after });
                console.log(`   ✨ [delta] 感知到人类修改: ${name}: "${ch.before ?? ''}" → "${ch.after ?? ''}"`);
              }
              for (const ad of delta.added) {
                const name = ad.identity.name || ad.identity.id;
                humanTouched.set(name, { after: ad.after });
                console.log(`   ✨ [delta] 感知到人类新增: ${name} = "${ad.after ?? ''}"`);
              }
            }
            console.log(`   [delta] coverage=${delta.coverage}, redactedCount=${delta.redactedCount}（敏感值零泄露）`);
          }

          await sleep(1300);
          const ackRes = await callToolJson<{ ok: boolean; floor: FloorSnap }>(mcp, 'floor.ack_delta', {
            seatId,
            deltaVersion: floor.pendingDeltaVersion,
          });
          if (!ackRes.isError && ackRes.data?.ok) {
            epoch = ackRes.data.floor.epoch;
            console.log(
              `✅ [agent] 已调用 floor.ack_delta（epoch=${epoch}），严格保留人类改动并继续后续填表...\n`,
            );
            return { closed: false };
          }
          await sleep(300);
          continue;
        }

        if (floor.state === 'Paused') {
          console.log('[floor] 座席处于 Paused，等待点击右上角【接管】或【交还】...');
          await callToolJson(mcp, 'floor.wait', {
            seatId,
            sinceEpoch: floor.epoch,
            timeoutMs: 25_000,
          });
        }
      }
      return { closed: true };
    };

    const safeAct = async (
      tag: string,
      action: Record<string, unknown>,
    ): Promise<'ok' | 'preempted' | 'closed'> => {
      const floorReady = await ensureAgentFloor();
      if (floorReady.closed) return 'closed';

      const res = await callToolJson<{ ok: boolean; epoch?: number; code?: string; message?: string }>(
        mcp,
        'act',
        {
          seatId,
          epoch,
          idempotencyKey: nextKey(tag),
          action,
        },
      );
      if (res.isError) {
        if (res.rawText.includes('SEAT_NOT_FOUND')) return 'closed';
        return 'preempted';
      }
      if (res.data?.ok) {
        if (typeof res.data.epoch === 'number') epoch = res.data.epoch;
        return 'ok';
      }
      if (res.data?.code === 'SEAT_NOT_FOUND') return 'closed';
      console.log(`⚡ [act] 被抢占/退回 (${res.data?.code ?? 'PREEMPTED'})，立刻让出话语权给人类...`);
      return 'preempted';
    };

    const defaultPlan: Array<{
      name: string;
      label: string;
      selector: string;
      value: string;
      pt: [number, number];
    }> = [
      { name: 'customer', label: '客户名称', selector: '#customer', value: 'Acme Corp', pt: [280, 120] },
      { name: 'item', label: '品项', selector: '#item', value: 'GPU Cluster Q1', pt: [280, 186] },
      { name: 'amount', label: '报价金额', selector: '#amount', value: '10000', pt: [280, 252] },
    ];

    const glideAndFill = async (step: {
      name: string;
      label: string;
      selector: string;
      value: string;
      pt: [number, number];
    }, prefix: string): Promise<'ok' | 'preempted' | 'closed'> => {
      // 1. Glide colored Figma-style pointer onto target input before writing
      const moveSt = await safeAct(`${prefix}-move-${step.name}`, {
        kind: 'scroll',
        x: step.pt[0],
        y: step.pt[1],
        deltaX: 0,
        deltaY: 0,
      });
      if (moveSt !== 'ok') return moveSt;
      await sleep(460);
      // 2. Write value & emit click ripple on target
      return safeAct(`${prefix}-fill-${step.name}`, {
        kind: 'fill_field',
        selector: step.selector,
        value: step.value,
      });
    };

    // Phase 1: Gently fill initial 3 fields (glide pointer -> ripple -> write), yielding immediately if human clicks
    for (const step of defaultPlan) {
      if (exitRequested) break;
      if (humanTouched.has(step.name)) {
        console.log(`🛡️ [agent] 跳过已由人类修改的 ${step.label} (${step.name})`);
        continue;
      }
      console.log(`[agent] 指针移至 ${step.label} (${step.name}) 并填写 "${step.value}" ...`);
      const st = await glideAndFill(step, 'init');
      if (st === 'closed') return;
      if (st === 'preempted') {
        const after = await ensureAgentFloor();
        if (after.closed) return;
      } else {
        await sleep(1150);
      }
    }

    // Phase 2: Slow patrol window (~10s) inviting the human to physically click into #amount!
    if (!didHumanTakeover && !exitRequested) {
      console.log('\n👀 [agent] 已填完客户/品项/初始金额（10000），放慢核对 10 秒 — 请现在试试：');
      console.log('   ① 先在别的软件里随便打几个字（验证右侧玻璃窗不抢前台）');
      console.log('   ② 用物理鼠标直接点玻璃窗里的【报价金额】输入框，把 10000 改成 8800（或用苹果拼音改任意字），再点右上角【交还】！\n');

      const patrolPoints: Array<[number, number]> = [
        [280, 252],
        [370, 252],
        [270, 186],
        [320, 252],
        [260, 120],
        [310, 252],
      ];
      for (let i = 0; i < patrolPoints.length && !didHumanTakeover && !exitRequested; i++) {
        const remSec = Math.max(1, Math.round((patrolPoints.length - i) * 1.6));
        const [x, y] = patrolPoints[i]!;
        console.log(`   ... 核对中（还有约 ${remSec}s 自动继续；随时直接点击玻璃内任意框接管）`);
        const st = await safeAct(`patrol-${i}`, {
          kind: 'scroll',
          x,
          y,
          deltaX: 0,
          deltaY: 0,
        });
        if (st === 'closed') return;
        if (st === 'preempted') {
          const after = await ensureAgentFloor();
          if (after.closed) return;
          break;
        }
        await sleep(1600);
      }
    }

    // Phase 3 + 4 loop: Preserve ALL human-edited fields, complete remaining fields, click Submit,
    // wait for human Commit Card decision (and gracefully handle re-takeover during HOLD!).
    let finalDecision: OutboxTx | null = null;
    while (!exitRequested && !finalDecision) {
      const floorReady = await ensureAgentFloor();
      if (floorReady.closed) return;

      // Observe current form state so we preserve BOTH humanTouched fields AND any non-empty user entries
      const obsRes = await callToolJson<{
        forms?: { fields: Array<{ identity: { name: string; id: string }; value: string }> };
      }>(mcp, 'observe', { seatId, want: ['forms'] });
      if (obsRes.isError) {
        if (obsRes.rawText.includes('SEAT_NOT_FOUND')) return;
        continue;
      }

      const currentVals = new Map<string, string>();
      for (const f of obsRes.data?.forms?.fields ?? []) {
        const key = f.identity.name || f.identity.id;
        if (key) currentVals.set(key, f.value);
      }

      const completePlan: Array<{
        name: string;
        label: string;
        selector: string;
        value: string;
        pt: [number, number];
      }> = [
        ...defaultPlan,
        {
          name: 'note',
          label: '备注',
          selector: '#note',
          value: didHumanTakeover ? '已完整保留人工修改，确认 2 周内交付' : '标准 12% 合作伙伴折扣',
          pt: [280, 330],
        },
      ];

      let preemptedWhileCompleting = false;
      for (const step of completePlan) {
        const cur = (currentVals.get(step.name) ?? '').trim();
        if (humanTouched.has(step.name)) {
          console.log(`🛡️ [agent] 严格保留人类修改的 ${step.label} (${step.name}) = "${cur}"`);
          continue;
        }
        if (cur.length > 0) continue; // Already filled

        console.log(`[agent] 指针移至 ${step.label} (${step.name}) 并补全 "${step.value}" ...`);
        const st = await glideAndFill(step, 'complete');
        if (st === 'closed') return;
        if (st === 'preempted') {
          preemptedWhileCompleting = true;
          break;
        }
        await sleep(1100);
      }
      if (preemptedWhileCompleting) continue;

      // Glide pointer onto Submit button, pause briefly, then click!
      console.log('\n[agent] 表单已就绪，指针移至【提交报价单】并点击...');
      const preSub = await safeAct('move-submit', {
        kind: 'scroll',
        x: 112,
        y: 462,
        deltaX: 0,
        deltaY: 0,
      });
      if (preSub === 'closed') return;
      if (preSub === 'preempted') continue;
      await sleep(420);
      const submitSt = await safeAct('click-submit', {
        kind: 'click_selector',
        selector: '#submit-btn',
      });
      if (submitSt === 'closed') return;
      if (submitSt === 'preempted') continue;

      // Find the newly held transaction in outbox
      let heldTx: OutboxTx | null = null;
      for (let attempt = 0; attempt < 20 && !heldTx; attempt++) {
        await sleep(100);
        const outboxRes = await callToolJson<{ transactions: OutboxTx[] }>(mcp, 'outbox.list', { seatId });
        const list = outboxRes.data?.transactions ?? [];
        heldTx = list.filter((t) => t.status === 'held').pop() ?? null;
      }

      if (!heldTx) {
        console.log('[agent] 未发现处于 HOLD 的事务，检查当前座席状态...');
        await sleep(500);
        continue;
      }

      const preRows = await fetchSubmissions(ready.quoteOrigin);
      console.log('\n🛡️ [airlock] 提交已被出站气闸拦截（HOLD）！');
      console.log(`   事务 ID: ${heldTx.txId} · 目标: ${heldTx.target.method} ${heldTx.target.pathname}`);
      console.log(`   精确业务字段: ${JSON.stringify(heldTx.businessFields)}`);
      console.log(`   源站当前收到记录数: ${preRows.length}（放行前绝不发送！）`);
      console.log('   👉 请在玻璃窗中核对信号橙可信审批卡，亲手点击【批准提交】或【拒绝】（也可点右上角【接管】再改一轮）...\n');

      // Wait for human decision on the Commit Card
      while (!exitRequested) {
        await sleep(300);
        const txRes = await callToolJson<{ transaction: OutboxTx | null }>(mcp, 'outbox.get', {
          txId: heldTx.txId,
        });
        const tx = txRes.data?.transaction;
        if (!tx) break;
        if (tx.status === 'held') continue;

        if (tx.status === 'cancelled') {
          console.log(
            `\n🔄 [airlock] 待发事务已自动撤销（reason=${tx.terminalReason ?? 'cancelled'}，0 条提交发出）。`,
          );
          if (tx.terminalReason === 'seat_closed') {
            console.log('[play] 玻璃窗已关闭。');
            return;
          }
          // Human took over again during Commit Card -> loop back to wait for handoff & resubmit!
          break;
        }

        finalDecision = tx;
        break;
      }
    }

    if (!finalDecision || exitRequested) return;

    // Wait briefly for released POST to hit quote server AND host focus return to complete
    await sleep(600);
    const finalRows = await fetchSubmissions(ready.quoteOrigin);
    const hostEnd = {
      frontApp: getFrontmostAppName(),
      pasteboardChangeCount: getHostPasteboardChangeCount(),
    };

    console.log('\n======================================================================');
    console.log('  🎉  BatonPass Week-1 真人交互演示汇总');
    console.log('======================================================================');
    console.log(`  审批结论:     ${finalDecision.status.toUpperCase()} (${finalDecision.terminalReason ?? ''})`);
    console.log(`  源站实收记录: ${finalRows.length} 条`);
    if (finalRows.length > 0) {
      const row = finalRows[finalRows.length - 1]!;
      console.log(`    customer = "${row.customer}"`);
      console.log(`    item     = "${row.item}"`);
      console.log(`    amount   = "${row.amount}"`);
      console.log(`    note     = "${row.note}"`);
    }

    if (humanTouched.size > 0) {
      console.log('  人类修改保留核验:');
      const finalRow = finalRows[finalRows.length - 1];
      for (const [field, change] of humanTouched.entries()) {
        const expected = change.after ?? '';
        const submitted = finalRow ? String((finalRow as unknown as Record<string, unknown>)[field] ?? '') : String(finalDecision.businessFields[field] ?? '');
        const ok = submitted === expected;
        console.log(
          `    ${ok ? '✅' : '❌'} ${field}: 人类改成 "${expected}" -> 最终提交 "${submitted}"`,
        );
      }
    } else {
      console.log('  人类修改记录: 本次未中途修改表单（可再跑一次体验点击玻璃接管改价！）');
    }

    console.log(
      `  前台应用对比: "${hostStart.frontApp ?? 'n/a'}" -> "${hostEnd.frontApp ?? 'n/a'}" ${
        hostStart.frontApp === hostEnd.frontApp
          ? '✅ 焦点已自动归还原前台应用'
          : '⚠️ 前台应用发生变化（若期间主动切换过其他软件属正常）'
      }`,
    );
    console.log(
      `  剪贴板 changeCount: ${hostStart.pasteboardChangeCount ?? 'n/a'} -> ${hostEnd.pasteboardChangeCount ?? 'n/a'} ${
        hostStart.pasteboardChangeCount === hostEnd.pasteboardChangeCount ? '✅ 零污染' : 'ℹ️ 期间宿主机剪贴板有变动'
      }`,
    );
    console.log('======================================================================');
    console.log('  🪟 玻璃窗保持打开供你继续查看；关闭玻璃窗（点右上角 ✕）或按 Ctrl+C 即可退出。');
    console.log('======================================================================\n');

    // Keep glass window open until user closes it or presses Ctrl+C
    while (!exitRequested) {
      await sleep(800);
      const seatsRes = await callToolJson<{ seats: Array<{ seatId: string }> }>(mcp, 'seat.list', {});
      if (seatsRes.isError || !seatsRes.data || !seatsRes.data.seats.some((s) => s.seatId === seatId)) {
        console.log('[play] 玻璃窗已关闭，正在干净退出...');
        break;
      }
    }
  } catch (err) {
    if (stderrBuf.trim()) {
      console.error('\n--- Electron host stderr ---\n' + stderrBuf.trim().slice(-4096) + '\n----------------------------');
    }
    if (bridgeStderrBuf.trim()) {
      console.error('\n--- MCP bridge stderr ---\n' + bridgeStderrBuf.trim().slice(-2048) + '\n-------------------------');
    }
    throw err;
  } finally {
    await cleanup();
  }
}

runInteractiveDemo().catch((err) => {
  console.error('\n[play] FAIL:', err instanceof Error ? err.stack ?? err.message : err);
  process.exit(1);
});
