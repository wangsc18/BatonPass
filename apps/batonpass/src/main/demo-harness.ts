import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import type { QuoteServerHandle } from '../demo/quote-server.js';
import { getFrontmostAppName, getHostPasteboardChangeCount } from './clipboard-guard.js';
import type { L4GateHost } from './l4-host.js';
import type { SeatManager } from './seat-manager.js';

interface HarnessRequest {
  id: number;
  token: string;
  cmd: string;
  args?: Record<string, unknown>;
}

export interface DemoHarnessServer {
  socketPath: string;
  token: string;
  stop(): Promise<void>;
}

function timingSafeEq(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

/**
 * Internal human-interaction simulation server ONLY instantiated when `--demo-week1-harness`
 * is explicitly passed on the CLI. Never enabled in normal runtime, never exposed via MCP.
 * Every simulated human gesture goes through the REAL UI WebContents (`membrane.html`,
 * `glass.html`, `commit-card.html`) -> preload -> main IPC path.
 */
export async function startDemoHarnessServer(opts: {
  socketPath: string;
  seatManager: SeatManager;
  l4Host: L4GateHost;
  quoteServer: QuoteServerHandle | null;
}): Promise<DemoHarnessServer> {
  const token = crypto.randomBytes(24).toString('hex');
  try {
    fs.unlinkSync(opts.socketPath);
  } catch {}

  const dispatch = async (cmd: string, args: Record<string, unknown>): Promise<unknown> => {
    const seatId = typeof args.seatId === 'string' ? args.seatId : '';

    if (cmd === 'inspect_host') {
      const seat = seatId ? opts.seatManager.getManagedSeat(seatId) : undefined;
      let pageStatus: string | null = null;
      if (seat && !seat.closed && !seat.seatView.webContents.isDestroyed()) {
        try {
          pageStatus = await seat.seatView.webContents.executeJavaScript(
            'document.getElementById("status")?.textContent ?? null',
          );
        } catch {
          pageStatus = null;
        }
      }
      return {
        frontApp: getFrontmostAppName(),
        pasteboardChangeCount: getHostPasteboardChangeCount(),
        quoteSubmissions: opts.quoteServer ? opts.quoteServer.getSubmissions() : [],
        l4AuditCount: opts.l4Host.getAuditLog().length,
        floor: seatId ? opts.seatManager.arbiter.getSnapshot(seatId) : null,
        winFocused: seat && !seat.window.isDestroyed() ? seat.window.isFocused() : null,
        seatFocused: seat && !seat.seatView.webContents.isDestroyed() ? seat.seatView.webContents.isFocused() : null,
        activeCommitTxId: seat ? seat.activeCommitTxId : null,
        pageStatus,
      };
    }

    const seat = opts.seatManager.getManagedSeat(seatId);
    if (!seat || seat.closed) {
      throw new Error(`Seat "${seatId}" not found`);
    }

    if (cmd === 'human_click_membrane_on_selector') {
      const selector = String(args.selector ?? '');
      const pt = (await seat.seatView.webContents.executeJavaScript(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        el.scrollIntoView({ block: 'center', inline: 'center' });
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
      })()`)) as { x: number; y: number } | null;
      if (!pt) throw new Error(`Selector "${selector}" not found in seatView`);

      // Deliver synthetic click directly into the REAL membraneView -> membrane.js -> preload -> ipcMain
      seat.membraneView.webContents.sendInputEvent({ type: 'mouseMove', x: pt.x, y: pt.y });
      seat.membraneView.webContents.sendInputEvent({
        type: 'mouseDown',
        x: pt.x,
        y: pt.y,
        button: 'left',
        clickCount: 1,
      });
      seat.membraneView.webContents.sendInputEvent({
        type: 'mouseUp',
        x: pt.x,
        y: pt.y,
        button: 'left',
        clickCount: 1,
      });

      // Wait up to 3s for FloorArbiter to reach Human
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        const snap = opts.seatManager.arbiter.getSnapshot(seatId);
        if (snap && snap.state === 'Human') {
          const activeId = await seat.seatView.webContents.executeJavaScript(
            'document.activeElement ? document.activeElement.id : ""',
          );
          return { ok: true, clickedAt: pt, activeId, floor: snap };
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      return {
        ok: false,
        clickedAt: pt,
        floor: opts.seatManager.arbiter.getSnapshot(seatId),
      };
    }

    if (cmd === 'human_edit_input') {
      const selector = String(args.selector ?? '');
      const value = String(args.value ?? '');
      const snap = opts.seatManager.arbiter.getSnapshot(seatId);
      if (!snap || snap.state !== 'Human') {
        throw new Error(`Seat "${seatId}" is in state "${snap?.state}", expected Human`);
      }
      // Focus, select all, and type as human inside seatView
      await seat.seatView.webContents.executeJavaScript(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) throw new Error('Element not found');
        el.focus();
        el.value = '';
        el.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      for (const ch of value) {
        seat.seatView.webContents.sendInputEvent({ type: 'keyDown', keyCode: ch });
        seat.seatView.webContents.sendInputEvent({ type: 'char', keyCode: ch });
        seat.seatView.webContents.sendInputEvent({ type: 'keyUp', keyCode: ch });
      }
      await new Promise((r) => setTimeout(r, 60));
      const actual = await seat.seatView.webContents.executeJavaScript(
        `document.querySelector(${JSON.stringify(selector)})?.value ?? ''`,
      );
      return { ok: actual === value, actual };
    }

    if (cmd === 'human_click_glass_button') {
      const buttonId = String(args.buttonId ?? '');
      const clicked = await seat.window.webContents.executeJavaScript(`(() => {
        const btn = document.getElementById(${JSON.stringify(buttonId)});
        if (!btn || btn.disabled) return { ok: false, disabled: !!btn?.disabled };
        btn.click();
        return { ok: true };
      })()`);
      if (clicked?.ok) {
        const wantState = buttonId === 'btn-takeover' ? 'Human' : buttonId === 'btn-handoff' ? 'Reconciling' : null;
        if (wantState) {
          const deadline = Date.now() + 3000;
          while (Date.now() < deadline) {
            const snap = opts.seatManager.arbiter.getSnapshot(seatId);
            if (snap && snap.state === wantState) break;
            await new Promise((r) => setTimeout(r, 15));
          }
        } else {
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      return {
        ...clicked,
        floor: opts.seatManager.arbiter.getSnapshot(seatId),
        pendingDelta: opts.seatManager.arbiter.getPendingDelta(seatId),
      };
    }

    if (cmd === 'human_inspect_and_click_commit_card') {
      const buttonId = String(args.buttonId ?? 'btn-approve');
      // Read displayed business fields & URL directly from the trusted Commit Card DOM
      const displayed = await seat.commitCardView.webContents.executeJavaScript(`(() => {
        const url = document.getElementById('tx-url')?.textContent || '';
        const method = document.getElementById('tx-method')?.textContent || '';
        const dl = document.getElementById('fields-list');
        const fields = {};
        if (dl) {
          const dts = dl.querySelectorAll('dt');
          const dds = dl.querySelectorAll('dd');
          for (let i = 0; i < dts.length; i++) {
            fields[dts[i].textContent || ''] = dds[i]?.textContent || '';
          }
        }
        return { url, method, fields };
      })()`);

      if (args.click !== false) {
        await seat.commitCardView.webContents.executeJavaScript(`(() => {
          const btn = document.getElementById(${JSON.stringify(buttonId)});
          if (!btn) throw new Error('Commit Card button not found');
          btn.click();
        })()`);
        await new Promise((r) => setTimeout(r, 250));
      }
      return { ok: true, displayed, activeCommitTxId: seat.activeCommitTxId };
    }

    throw new Error(`Unknown harness cmd: ${cmd}`);
  };

  const srv = net.createServer((sock) => {
    sock.setEncoding('utf8');
    let buf = '';
    sock.on('data', (chunk: string) => {
      buf += chunk;
      let nl = buf.indexOf('\n');
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) {
          void (async () => {
            let req: HarnessRequest | null = null;
            try {
              req = JSON.parse(line) as HarnessRequest;
              if (!timingSafeEq(req.token ?? '', token)) {
                sock.write(JSON.stringify({ id: req.id, error: 'Unauthorized' }) + '\n');
                return;
              }
              const result = await dispatch(req.cmd, req.args ?? {});
              sock.write(JSON.stringify({ id: req.id, result }) + '\n');
            } catch (err) {
              sock.write(
                JSON.stringify({
                  id: req?.id ?? null,
                  error: err instanceof Error ? err.message : String(err),
                }) + '\n',
              );
            }
          })();
        }
        nl = buf.indexOf('\n');
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(opts.socketPath, () => {
      srv.off('error', reject);
      try { fs.chmodSync(opts.socketPath, 0o600); } catch {}
      resolve();
    });
  });

  return {
    socketPath: opts.socketPath,
    token,
    stop: async () => {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
      try { fs.unlinkSync(opts.socketPath); } catch {}
    },
  };
}
