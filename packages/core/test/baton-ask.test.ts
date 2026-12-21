import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { GUEST_CALL_METHODS } from '@batonpass/protocol';
import {
  BatonAskError,
  BatonAskManager,
  DEFAULT_CHOICE_ASK_TIMEOUT_MS,
  DEFAULT_NEED_HUMAN_TIMEOUT_MS,
  MAX_ASK_DETAIL_CHARS,
  MAX_ASK_OPTION_LABEL_CHARS,
  MAX_ASK_OPTIONS,
  MAX_ASK_PREVIEW_BASE64_CHARS,
  MAX_ASK_PREVIEWS,
  MAX_ASK_QUESTION_CHARS,
  MAX_ASK_TIMEOUT_MS,
  MIN_ASK_TIMEOUT_MS,
} from '../src/index.js';

// Minimal valid magic headers for raster image preview tests
const VALID_PNG_B64 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]).toString('base64');
const VALID_JPEG_B64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]).toString(
  'base64',
);
const VALID_WEBP_B64 = Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 ', 'binary').toString('base64');
const FAKE_SVG_B64 = Buffer.from('<svg onload="alert(1)"></svg>', 'utf8').toString('base64');

describe('Stage 6A: BatonAskManager (bounded queue, strict sanitization, nonce verification & lifecycle)', () => {
  it('locks exact 17 whitelisted GUEST_CALL_METHODS', () => {
    assert.equal(GUEST_CALL_METHODS.length, 17);
    assert.deepEqual([...GUEST_CALL_METHODS], [
      'bp.ping',
      'bp.status',
      'bp.context',
      'bp.observe',
      'bp.act',
      'bp.exec',
      'bp.ack',
      'bp.ask',
      'bp.need_human',
      'bp.tree',
      'bp.milestone',
      'bp.relay.create',
      'bp.relay.list',
      'bp.relay.inspect',
      'bp.relay.claim',
      'bp.relay.complete',
      'bp.relay.cancel',
    ]);
  });

  it('enforces bounded queue (1 active + 4 queued -> ASK_QUEUE_FULL), rejects duplicate guestReqId, sanitizes fields/previews, and enforces trustedUiNonce', async () => {
    let changeEvents = 0;
    const mgr = new BatonAskManager({
      onChanged: () => {
        changeEvents += 1;
      },
    });

    try {
      // 1. Enqueue rich choice ask with oversized text, >8 options, mixed valid/invalid previews, and secrets
      const first = mgr.enqueueAsk({
        guestReqId: 'greq-1',
        kind: 'choice',
        question: `选择版本 /Users/alice/secret Bearer sk-ant-1234567890abcdef ${'q'.repeat(500)}`,
        detail: `详情 ${'d'.repeat(1500)}`,
        options: Array.from({ length: 12 }, (_, idx) => ({
          id: `opt_${idx + 1}`,
          label: `选项 ${idx + 1} ${'L'.repeat(100)}`,
          description: `说明 ${idx + 1}`,
        })),
        previews: [
          { label: 'PNG 图', mimeType: 'image/png', base64: `data:image/png;base64,${VALID_PNG_B64}` },
          { label: 'JPEG 图', mimeType: 'image/jpeg', base64: VALID_JPEG_B64 },
          { label: 'WebP 图', mimeType: 'image/webp', base64: VALID_WEBP_B64 },
          // Malicious SVG MIME -> must be dropped
          { label: 'Bad SVG', mimeType: 'image/svg+xml' as 'image/png', base64: FAKE_SVG_B64 },
          // Disguised SVG bytes under image/png MIME -> magic byte check must drop!
          { label: 'Spoofed PNG', mimeType: 'image/png', base64: FAKE_SVG_B64 },
          // Oversized preview -> must be dropped
          {
            label: 'Huge PNG',
            mimeType: 'image/png',
            base64: VALID_PNG_B64 + 'A'.repeat(MAX_ASK_PREVIEW_BASE64_CHARS),
          },
          { label: '4th valid PNG', mimeType: 'image/png', base64: VALID_PNG_B64 },
          { label: '5th valid PNG (over cap)', mimeType: 'image/png', base64: VALID_PNG_B64 },
        ],
        agent: {
          agentId: 'dsh-main',
          harness: 'dsh',
          model: 'deepseek-4-flash',
          label: 'VM Terminal Agent',
        },
        timeoutMs: 999_999_999, // clamped to MAX_ASK_TIMEOUT_MS
      });

      // Public ask returned to Guest omits trustedUiNonce
      assert.equal(first.ask.trustedUiNonce, undefined);
      assert.ok(first.ask.question.length <= MAX_ASK_QUESTION_CHARS);
      assert.equal(first.ask.question.includes('/Users/alice'), false);
      assert.equal(first.ask.question.includes('sk-ant-1234567890'), false);
      assert.ok((first.ask.detail?.length ?? 0) <= MAX_ASK_DETAIL_CHARS);
      assert.equal(first.ask.options.length, MAX_ASK_OPTIONS);
      assert.ok(first.ask.options.every((o) => o.label.length <= MAX_ASK_OPTION_LABEL_CHARS));
      assert.equal(first.ask.previews.length, MAX_ASK_PREVIEWS);
      assert.deepEqual(
        first.ask.previews.map((p) => p.mimeType),
        ['image/png', 'image/jpeg', 'image/webp', 'image/png'],
      );
      assert.equal(first.ask.timeoutMs, MAX_ASK_TIMEOUT_MS);

      // Duplicate guestReqId rejected
      assert.throws(
        () => mgr.enqueueAsk({ guestReqId: 'greq-1', question: 'dup' }),
        (err: unknown) => err instanceof BatonAskError && err.code === 'DUPLICATE_GUEST_REQ_ID',
      );

      // Fill remaining 4 queued slots (default choice & need_human timeouts + min clamp)
      const q2 = mgr.enqueueAsk({ guestReqId: 'greq-2', kind: 'choice', question: 'Q2', timeoutMs: 1 });
      assert.equal(q2.ask.timeoutMs, MIN_ASK_TIMEOUT_MS);
      const q3 = mgr.enqueueAsk({ guestReqId: 'greq-3', kind: 'choice', question: 'Q3' });
      assert.equal(q3.ask.timeoutMs, DEFAULT_CHOICE_ASK_TIMEOUT_MS);
      const q4 = mgr.enqueueAsk({ guestReqId: 'greq-4', kind: 'need_human', question: '需要人类登录 2FA' });
      assert.equal(q4.ask.timeoutMs, DEFAULT_NEED_HUMAN_TIMEOUT_MS);
      const q5 = mgr.enqueueAsk({ guestReqId: 'greq-5', kind: 'choice', question: 'Q5' });

      // 6th ask hits bounded queue limit immediately -> ASK_QUEUE_FULL!
      assert.throws(
        () => mgr.enqueueAsk({ guestReqId: 'greq-6', question: 'overflow' }),
        (err: unknown) => err instanceof BatonAskError && err.code === 'ASK_QUEUE_FULL',
      );

      const pendingSummary = mgr.getPendingSummary();
      assert.equal(pendingSummary.active?.askId, first.ask.askId);
      assert.equal(pendingSummary.queuedCount, 4);
      assert.equal('trustedUiNonce' in (pendingSummary.active ?? {}), false);

      // Host UI gets active ask WITH trustedUiNonce
      const activeHost = mgr.getActiveAsk();
      assert.ok(activeHost?.trustedUiNonce);

      // Wrong nonce rejected fail-closed
      assert.throws(
        () =>
          mgr.resolveAsk(first.ask.askId, {
            trustedUiNonce: 'wrong-nonce',
            status: 'answered',
            selectedOptionId: 'opt_1',
          }),
        (err: unknown) => err instanceof BatonAskError && err.code === 'INVALID_NONCE',
      );

      // Unknown option rejected fail-closed
      assert.throws(
        () =>
          mgr.resolveAsk(first.ask.askId, {
            trustedUiNonce: activeHost!.trustedUiNonce!,
            status: 'answered',
            selectedOptionId: 'opt_does_not_exist',
          }),
        (err: unknown) => err instanceof BatonAskError && err.code === 'INVALID_OPTION',
      );

      // Valid resolution settles first.promise AND promotes q2 immediately!
      const resolved = mgr.resolveAsk(first.ask.askId, {
        trustedUiNonce: activeHost!.trustedUiNonce!,
        status: 'answered',
        selectedOptionId: 'opt_2',
        customText: '选方案 2，记得保留注释',
      });
      assert.equal(resolved.status, 'answered');
      assert.equal(resolved.selectedOptionId, 'opt_2');
      assert.ok(resolved.selectedOptionLabel?.startsWith('选项 2'));
      assert.equal(resolved.customText, '选方案 2，记得保留注释');

      const awaitedFirst = await first.promise;
      assert.deepEqual(awaitedFirst, resolved);

      // q2 is now active; cancel q3 while queued and q2 while active via guestReqId!
      assert.equal(mgr.getActiveAsk()?.askId, q2.ask.askId);
      assert.equal(mgr.cancelByGuestReqId('greq-3', 'ctrl_c'), true);
      assert.equal((await q3.promise).status, 'cancelled');

      assert.equal(mgr.cancelByGuestReqId('greq-2', 'client_eof'), true);
      assert.equal((await q2.promise).status, 'cancelled');
      // q4 automatically promoted!
      assert.equal(mgr.getActiveAsk()?.askId, q4.ask.askId);

      // cancelAll settles q4 & q5 cleanly with zero leaks
      const cancelled = mgr.cancelAll('vm_stopped');
      assert.equal(cancelled, 2);
      assert.equal((await q4.promise).status, 'cancelled');
      assert.equal((await q5.promise).status, 'cancelled');
      assert.equal(mgr.getActiveAsk(), null);
      assert.ok(changeEvents > 0);
    } finally {
      mgr.dispose();
    }
  });

  it('settles timed-out asks fail-closed and promotes the next queued ask without leaking timers', async () => {
    const mgr = new BatonAskManager({ minTimeoutMsForTest: 20 });
    try {
      const a1 = mgr.enqueueAsk({
        guestReqId: 't-1',
        question: '快超时',
        timeoutMs: 30,
      });
      const a2 = mgr.enqueueAsk({
        guestReqId: 't-2',
        question: '第二个',
        timeoutMs: 5_000,
      });

      const res1 = await a1.promise;
      assert.equal(res1.status, 'timeout');
      assert.equal(mgr.getActiveAsk()?.askId, a2.ask.askId);

      const host2 = mgr.getActiveAsk()!;
      mgr.resolveAsk(a2.ask.askId, {
        trustedUiNonce: host2.trustedUiNonce!,
        status: 'takeover',
      });
      assert.equal((await a2.promise).status, 'takeover');
    } finally {
      mgr.dispose();
    }
  });
});
