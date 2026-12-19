import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  createFormSnapshot,
  diffFormSnapshots,
  getBrowserFormCollectorScript,
  type RawCollectedControl,
} from '../src/form-diff.js';

function makeSameNameSnapshot(values: string[]) {
  const rawControls: RawCollectedControl[] = values.map((value, idx) => ({
    framePath: 'main',
    formKey: 'form[0]',
    // Deliberately omit domPath in case 3/4 variant as well, AND verify with distinct domPath
    domPath: `form[0]>input[${idx}]`,
    kind: 'input',
    name: 'same',
    id: '',
    value,
  }));
  return createFormSnapshot({ url: 'http://127.0.0.1:4100/quote', docGen: 1, rawControls });
}

function makeSameNameNoDomPathSnapshot(values: string[]) {
  const rawControls: RawCollectedControl[] = values.map((value) => ({
    kind: 'input',
    name: 'same',
    value,
  }));
  return createFormSnapshot({ url: 'http://127.0.0.1:4100/quote', docGen: 1, rawControls });
}

describe('form-diff (Codex phase-1-review-checks.md §B counterexamples + privacy redaction)', () => {
  it('passes all 4 Codex §B counterexamples with structural domPath', () => {
    const cases: Array<[string[], string[], number, number, number]> = [
      [['x'], ['y'], 1, 0, 0],           // 1. normal edit => 1 change
      [['x'], [], 0, 1, 0],              // 2. delete unique field => 1 deletion
      [['x', 'y'], ['x', 'y'], 0, 0, 0], // 3. two same-name unchanged => 0 changes
      [['x', 'y'], ['y', 'y'], 1, 0, 0], // 4. two same-name, first edited to second's value => 1 change
    ];

    for (const [beforeVals, afterVals, expChanged, expDeleted, expAdded] of cases) {
      const delta = diffFormSnapshots({
        before: makeSameNameSnapshot(beforeVals),
        after: makeSameNameSnapshot(afterVals),
      });
      assert.equal(delta.coverage, 'complete');
      assert.equal(delta.changed.length, expChanged, `changed mismatch for ${JSON.stringify(beforeVals)} -> ${JSON.stringify(afterVals)}`);
      assert.equal(delta.deleted.length, expDeleted, `deleted mismatch for ${JSON.stringify(beforeVals)} -> ${JSON.stringify(afterVals)}`);
      assert.equal(delta.added.length, expAdded, `added mismatch for ${JSON.stringify(beforeVals)} -> ${JSON.stringify(afterVals)}`);
      assert.equal(
        delta.changed.length + delta.deleted.length + delta.added.length,
        expChanged + expDeleted + expAdded,
      );
    }
  });

  it('still passes all 4 Codex §B counterexamples even when domPath is omitted (ordinal disambiguation)', () => {
    const cases: Array<[string[], string[], number]> = [
      [['x'], ['y'], 1],
      [['x'], [], 1],
      [['x', 'y'], ['x', 'y'], 0],
      [['x', 'y'], ['y', 'y'], 1],
    ];
    for (const [b, a, expTotal] of cases) {
      const delta = diffFormSnapshots({
        before: makeSameNameNoDomPathSnapshot(b),
        after: makeSameNameNoDomPathSnapshot(a),
      });
      const total = delta.changed.length + delta.deleted.length + delta.added.length;
      assert.equal(total, expTotal);
    }
  });

  it('captures exact quote amount edit (10000 -> 8800) while preserving untouched fields', () => {
    const before = createFormSnapshot({
      url: 'http://127.0.0.1:4100/quote',
      docGen: 1,
      rawControls: [
        { kind: 'input', name: 'customer', id: 'customer', domPath: 'form[0]>input[0]', value: 'Acme' },
        { kind: 'input', name: 'item', id: 'item', domPath: 'form[0]>input[1]', value: 'Widget' },
        { kind: 'input', name: 'amount', id: 'amount', domPath: 'form[0]>input[2]', value: '10000' },
        { kind: 'textarea', name: 'note', id: 'note', domPath: 'form[0]>textarea[0]', value: '' },
      ],
    });
    const after = createFormSnapshot({
      url: 'http://127.0.0.1:4100/quote',
      docGen: 1,
      rawControls: [
        { kind: 'input', name: 'customer', id: 'customer', domPath: 'form[0]>input[0]', value: 'Acme' },
        { kind: 'input', name: 'item', id: 'item', domPath: 'form[0]>input[1]', value: 'Widget' },
        { kind: 'input', name: 'amount', id: 'amount', domPath: 'form[0]>input[2]', value: '8800' },
        { kind: 'textarea', name: 'note', id: 'note', domPath: 'form[0]>textarea[0]', value: '' },
      ],
    });
    const delta = diffFormSnapshots({ before, after });
    assert.equal(delta.coverage, 'complete');
    assert.equal(delta.changed.length, 1);
    assert.equal(delta.changed[0]?.identity.name, 'amount');
    assert.equal(delta.changed[0]?.before, '10000');
    assert.equal(delta.changed[0]?.after, '8800');
  });

  it('filters sensitive fields (including labels), skips submit/button inputs, and sanitizes URL query/hash secrets', () => {
    const snap = createFormSnapshot({
      url: 'https://user:pass@app.example.test/checkout?tab=quote&token=TOK_SECRET&code=OAUTH_CODE#access_token=HASH_SECRET',
      docGen: 1,
      rawControls: [
        { kind: 'input', inputType: 'text', name: 'customer', value: 'Acme' },
        { kind: 'input', inputType: 'submit', name: 'go', value: 'Submit' },
        { kind: 'input', inputType: 'button', name: 'btn', value: 'Click' },
        { kind: 'input', inputType: 'password', name: 'user_pw', value: 'SUPER_SECRET_PW' },
        { kind: 'input', inputType: 'hidden', name: 'state', value: 'HIDDEN_NONCE_123' },
        { kind: 'input', inputType: 'text', autocomplete: 'cc-number', name: 'pan', value: '4111-1111-1111' },
        { kind: 'input', inputType: 'text', autocomplete: 'one-time-code', name: 'code', value: '998877' },
        { kind: 'input', inputType: 'text', name: 'csrf_token', value: 'CSRF_XYZ' },
        { kind: 'input', inputType: 'text', name: 'field1', label: '登录密码', value: 'LABEL_PW_SECRET' },
        { kind: 'input', inputType: 'text', name: 'memo', dataSensitive: true, value: 'PRIVATE_MEMO' },
      ],
    });

    assert.equal(snap.fields.length, 1);
    assert.equal(snap.fields[0]?.identity.name, 'customer');
    assert.equal(snap.redactedCount, 7);
    assert.match(snap.url, /tab=quote/);

    const serialized = JSON.stringify(snap);
    for (const secret of [
      'SUPER_SECRET_PW',
      'HIDDEN_NONCE_123',
      '4111-1111-1111',
      '998877',
      'CSRF_XYZ',
      'LABEL_PW_SECRET',
      'PRIVATE_MEMO',
      'TOK_SECRET',
      'OAUTH_CODE',
      'HASH_SECRET',
      'user:pass',
    ]) {
      assert.equal(serialized.includes(secret), false, `Secret "${secret}" leaked into snapshot`);
    }
  });

  it('marks coverage partial when baseline is missing or URL changes', () => {
    const after = makeSameNameSnapshot(['8800']);
    const noBase = diffFormSnapshots({ before: null, after });
    assert.equal(noBase.coverage, 'partial');
    assert.match(noBase.note ?? '', /baseline_unavailable/);

    const otherUrl = createFormSnapshot({
      url: 'http://127.0.0.1:4100/other',
      docGen: 2,
      rawControls: [{ kind: 'input', name: 'same', value: '8800' }],
    });
    const navDelta = diffFormSnapshots({ before: after, after: otherUrl });
    assert.equal(navDelta.coverage, 'partial');
    assert.equal(navDelta.urlChanged, true);
  });

  it('collects and diffs contenteditable blocks (truncated <= 2048 chars, pre-redacted) and marks canvas pages partial', () => {
    const longText = 'N'.repeat(2500);
    const before = createFormSnapshot({
      url: 'https://www.notion.so/My-Page-123',
      docGen: 1,
      rawControls: [
        { kind: 'contenteditable', domPath: 'main[0]>div[0]', id: 'block-1', value: 'Original draft' },
        { kind: 'contenteditable', domPath: 'main[0]>div[1]', id: 'secret_notes', label: '密码备忘', value: 'TOP_SECRET_CE' },
      ],
    });
    const after = createFormSnapshot({
      url: 'https://www.notion.so/My-Page-123',
      docGen: 1,
      rawControls: [
        { kind: 'contenteditable', domPath: 'main[0]>div[0]', id: 'block-1', value: longText },
        { kind: 'contenteditable', domPath: 'main[0]>div[1]', id: 'secret_notes', label: '密码备忘', value: 'TOP_SECRET_CE_2' },
      ],
    });

    assert.equal(before.redactedCount, 1);
    assert.equal(after.fields.length, 1);
    assert.equal(after.fields[0]?.value.length, 2048);
    assert.equal(JSON.stringify(after).includes('TOP_SECRET_CE'), false);

    const delta = diffFormSnapshots({ before, after });
    assert.equal(delta.coverage, 'complete');
    assert.equal(delta.changed.length, 1);
    assert.equal(delta.changed[0]?.identity.kind, 'contenteditable');
    assert.equal(delta.changed[0]?.before, 'Original draft');
    assert.equal(delta.changed[0]?.after?.length, 2048);

    // Canvas detection marks snapshot & diff as partial with "Canvas elements detected"
    const figmaBefore = createFormSnapshot({
      url: 'https://www.figma.com/file/abc123/Design',
      docGen: 1,
      hasCanvas: true,
      rawControls: [],
    });
    const figmaAfter = createFormSnapshot({
      url: 'https://www.figma.com/file/abc123/Design',
      docGen: 1,
      hasCanvas: true,
      rawControls: [],
    });
    assert.equal(figmaBefore.coverage, 'partial');
    assert.match(figmaBefore.note ?? '', /Canvas elements detected/);

    const figmaDelta = diffFormSnapshots({ before: figmaBefore, after: figmaAfter });
    assert.equal(figmaDelta.coverage, 'partial');
    assert.equal(figmaDelta.note, 'Canvas elements detected');
  });

  it('generates syntactically valid browser collector JS with contenteditable and canvas support', () => {
    const code = getBrowserFormCollectorScript(200);
    assert.doesNotThrow(() => new Function(code));
    assert.match(code, /contenteditable/);
    assert.match(code, /Canvas elements detected/);
  });
});
