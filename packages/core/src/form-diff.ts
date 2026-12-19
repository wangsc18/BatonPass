import type {
  ControlField,
  ControlIdentity,
  ControlKind,
  FormFieldChange,
  FormSnapshot,
  HumanDelta,
} from '@batonpass/protocol';

/**
 * Raw unredacted control entry as read inside a browser frame or unit test fixture.
 * `sanitizeAndNormalizeControls` strips sensitive fields BEFORE constructing a `FormSnapshot`.
 */
export interface RawCollectedControl {
  framePath?: string;
  formKey?: string;
  domPath?: string;
  kind: ControlKind;
  inputType?: string;
  autocomplete?: string;
  name?: string;
  id?: string;
  label?: string;
  value: string;
  checked?: boolean;
  selectedText?: string;
  disabled?: boolean;
  readOnly?: boolean;
  dataSensitive?: boolean;
}

const SENSITIVE_INPUT_TYPES = new Set(['password', 'hidden', 'file']);
const NON_EDITABLE_INPUT_TYPES = new Set(['submit', 'button', 'reset', 'image']);

const SENSITIVE_AUTOCOMPLETE_PATTERNS = [
  'current-password',
  'new-password',
  'one-time-code',
  'cc-number',
  'cc-csc',
  'cc-exp',
  'cc-exp-month',
  'cc-exp-year',
  'cc-name',
  'cc-given-name',
  'cc-family-name',
  'cc-type',
];

const SENSITIVE_NAME_ID_RE =
  /(^|[-_.\s])(pass(word|wd|code)?|pwd|secret|token|csrf|xsrf|otp|totp|2fa|mfa|cvv|cvc|csc|ssn|pin|card[-_]?num(ber)?|credit[-_]?card|api[-_]?key|auth[-_]?code)($|[-_.\s])|(密码|验证码|银行卡|口令|密钥)/i;

const SENSITIVE_URL_PARAM_RE =
  /^(code|token|access_token|id_token|refresh_token|auth|auth_token|key|api_key|apikey|secret|password|passwd|pwd|session|session_id|sid|jwt|sig|signature|state|nonce|otp|csrf|xsrf)$/i;

/**
 * Strips credentials, sensitive query parameter values, and sensitive fragments from a URL
 * before storing in FormSnapshot / HumanDelta or returning over MCP.
 */
export function sanitizeUrl(rawUrl: string): string {
  if (!rawUrl) return '';
  try {
    const u = new URL(rawUrl);
    u.username = '';
    u.password = '';
    for (const key of [...u.searchParams.keys()]) {
      if (SENSITIVE_URL_PARAM_RE.test(key) || SENSITIVE_NAME_ID_RE.test(key)) {
        u.searchParams.set(key, '[REDACTED]');
      }
    }
    if (u.hash && u.hash.length > 1) {
      const frag = u.hash.slice(1);
      if (frag.includes('=') || SENSITIVE_NAME_ID_RE.test(frag)) {
        u.hash = '#[REDACTED]';
      }
    }
    return u.toString();
  } catch {
    return '';
  }
}

export function isNonEditableControl(raw: RawCollectedControl): boolean {
  if (raw.kind !== 'input') return false;
  const inputType = (raw.inputType ?? '').trim().toLowerCase();
  return NON_EDITABLE_INPUT_TYPES.has(inputType);
}

/**
 * Determines whether a control must be excluded BEFORE serialization / storage / IPC.
 */
export function isSensitiveControl(raw: RawCollectedControl): boolean {
  if (raw.dataSensitive) return true;

  const inputType = (raw.inputType ?? '').trim().toLowerCase();
  if (SENSITIVE_INPUT_TYPES.has(inputType)) return true;

  const ac = (raw.autocomplete ?? '').trim().toLowerCase();
  if (ac) {
    const tokens = ac.split(/\s+/);
    for (const tok of tokens) {
      if (
        tok.startsWith('cc-') ||
        SENSITIVE_AUTOCOMPLETE_PATTERNS.includes(tok)
      ) {
        return true;
      }
    }
  }

  const name = raw.name ?? '';
  const id = raw.id ?? '';
  const label = raw.label ?? '';
  if (
    SENSITIVE_NAME_ID_RE.test(name) ||
    SENSITIVE_NAME_ID_RE.test(id) ||
    SENSITIVE_NAME_ID_RE.test(label)
  ) {
    return true;
  }

  return false;
}

export function buildBaseStableKey(raw: RawCollectedControl): string {
  const framePath = raw.framePath ?? 'main';
  const formKey = raw.formKey ?? 'noform';
  const domPath = raw.domPath ?? '';
  const kind = raw.kind;
  const name = raw.name ?? '';
  const id = raw.id ?? '';
  return `${framePath}|${formKey}|${domPath}|${kind}|${name}|${id}`;
}

/**
 * Filters out sensitive controls BEFORE creating ControlField objects, and assigns
 * collision-free stable identities (disambiguating identical keys by occurrence ordinal
 * so same-name controls are never silently collapsed).
 */
export function sanitizeAndNormalizeControls(rawControls: RawCollectedControl[]): {
  fields: ControlField[];
  redactedCount: number;
} {
  const fields: ControlField[] = [];
  let redactedCount = 0;
  const keyCounts = new Map<string, number>();

  for (const raw of rawControls) {
    if (isNonEditableControl(raw)) {
      continue;
    }
    if (isSensitiveControl(raw)) {
      redactedCount += 1;
      continue;
    }

    const baseKey = buildBaseStableKey(raw);
    const ordinal = keyCounts.get(baseKey) ?? 0;
    keyCounts.set(baseKey, ordinal + 1);
    const stableKey = `${baseKey}#${ordinal}`;

    const identity: ControlIdentity = {
      stableKey,
      framePath: raw.framePath ?? 'main',
      formKey: raw.formKey ?? 'noform',
      domPath: raw.domPath ?? '',
      kind: raw.kind,
      name: raw.name ?? '',
      id: raw.id ?? '',
      ...(raw.label ? { label: raw.label } : {}),
    };

    const normalizedValue =
      raw.kind === 'contenteditable' ? raw.value.slice(0, 2048) : raw.value;

    const field: ControlField = {
      identity,
      value: normalizedValue,
      ...(raw.checked !== undefined ? { checked: raw.checked } : {}),
      ...(raw.selectedText !== undefined ? { selectedText: raw.selectedText } : {}),
      ...(raw.disabled !== undefined ? { disabled: raw.disabled } : {}),
      ...(raw.readOnly !== undefined ? { readOnly: raw.readOnly } : {}),
    };
    fields.push(field);
  }

  return { fields, redactedCount };
}

export function createFormSnapshot(opts: {
  url: string;
  docGen: number;
  rawControls: RawCollectedControl[];
  hasCanvas?: boolean;
  coverage?: 'complete' | 'partial';
  note?: string;
  capturedAt?: number;
}): FormSnapshot {
  const { fields, redactedCount } = sanitizeAndNormalizeControls(opts.rawControls);
  const notes: string[] = [];
  if (opts.note) notes.push(opts.note);
  if (opts.hasCanvas && !notes.some((n) => /canvas/i.test(n))) {
    notes.push('Canvas elements detected');
  }
  const coverage: 'complete' | 'partial' =
    opts.hasCanvas ? 'partial' : (opts.coverage ?? 'complete');
  return {
    url: sanitizeUrl(opts.url),
    docGen: opts.docGen,
    fields,
    redactedCount,
    coverage,
    ...(notes.length > 0 ? { note: notes.join('; ') } : {}),
    capturedAt: opts.capturedAt ?? Date.now(),
  };
}

export interface DiffFormOptions {
  before: FormSnapshot | null;
  after: FormSnapshot;
  note?: string;
}

/**
 * Pure diff between `before` and `after` FormSnapshots.
 * Fixes all 4 counterexamples from Codex phase-1-review-checks.md §B:
 *  1. Single field edit: [['x'], ['y']]       -> changed=1, deleted=0, added=0 (total 1)
 *  2. Delete unique field: [['x'], []]        -> changed=0, deleted=1, added=0 (total 1)
 *  3. Same-name unchanged: [['x','y'],['x','y']] -> total 0
 *  4. Same-name first edited to second's value: [['x','y'],['y','y']] -> changed=1 (total 1)
 */
export function diffFormSnapshots(
  opts: DiffFormOptions,
): Omit<HumanDelta, 'deltaVersion' | 'seatId' | 'seatInstanceId' | 'epoch' | 'docGen'> {
  const { before, after } = opts;
  const changed: FormFieldChange[] = [];
  const deleted: FormFieldChange[] = [];
  const added: FormFieldChange[] = [];

  const notes: string[] = [];
  if (opts.note) notes.push(opts.note);
  if (after.note) notes.push(after.note);

  if (!before) {
    for (const f of after.fields) {
      added.push({
        identity: f.identity,
        after: f.value,
        ...(f.checked !== undefined ? { afterChecked: f.checked } : {}),
      });
    }
    notes.push('baseline_unavailable');
    return {
      coverage: 'partial',
      changed,
      deleted,
      added,
      urlBefore: undefined,
      urlAfter: after.url,
      urlChanged: false,
      redactedCount: after.redactedCount,
      note: notes.join('; '),
      capturedAt: after.capturedAt,
    };
  }

  if (before.note && before.note !== after.note) notes.push(`before:${before.note}`);

  const beforeMap = new Map<string, ControlField>();
  for (const f of before.fields) {
    beforeMap.set(f.identity.stableKey, f);
  }
  const afterMap = new Map<string, ControlField>();
  for (const f of after.fields) {
    afterMap.set(f.identity.stableKey, f);
  }

  for (const [key, bField] of beforeMap.entries()) {
    const aField = afterMap.get(key);
    if (!aField) {
      deleted.push({
        identity: bField.identity,
        before: bField.value,
        ...(bField.checked !== undefined ? { beforeChecked: bField.checked } : {}),
      });
      continue;
    }
    if (bField.value !== aField.value || bField.checked !== aField.checked) {
      changed.push({
        identity: aField.identity,
        before: bField.value,
        after: aField.value,
        ...(bField.checked !== undefined ? { beforeChecked: bField.checked } : {}),
        ...(aField.checked !== undefined ? { afterChecked: aField.checked } : {}),
      });
    }
  }

  for (const [key, aField] of afterMap.entries()) {
    if (!beforeMap.has(key)) {
      added.push({
        identity: aField.identity,
        after: aField.value,
        ...(aField.checked !== undefined ? { afterChecked: aField.checked } : {}),
      });
    }
  }

  const urlChanged = before.url !== after.url;
  const docGenChanged = before.docGen !== after.docGen;
  if (urlChanged) notes.push('url_changed');
  if (docGenChanged) notes.push('doc_gen_changed');

  const coverage: 'complete' | 'partial' =
    before.coverage === 'complete' &&
    after.coverage === 'complete' &&
    !urlChanged &&
    !docGenChanged
      ? 'complete'
      : 'partial';

  return {
    coverage,
    changed,
    deleted,
    added,
    urlBefore: before.url,
    urlAfter: after.url,
    urlChanged,
    redactedCount: Math.max(before.redactedCount, after.redactedCount),
    ...(notes.length > 0 ? { note: notes.join('; ') } : {}),
    capturedAt: after.capturedAt,
  };
}

/**
 * Returns an isolated-world browser JS expression that collects editable controls
 * while filtering sensitive fields INSIDE the browser before anything crosses IPC.
 * Traverses open Shadow DOM and same-origin iframes up to bounded limits and reports
 * `coverage: 'partial'` when cross-origin iframes, canvas, or limits are hit.
 */
export function getBrowserFormCollectorScript(maxControls = 500): string {
  return `(() => {
    const MAX_CONTROLS = ${Math.max(10, Math.min(2000, Math.floor(maxControls)))};
    const MAX_DEPTH = 6;
    const SENSITIVE_TYPES = new Set(['password', 'hidden', 'file']);
    const NON_EDITABLE_TYPES = new Set(['submit', 'button', 'reset', 'image']);
    const SENSITIVE_NAME_RE = /(^|[-_.\\s])(pass(word|wd|code)?|pwd|secret|token|csrf|xsrf|otp|totp|2fa|mfa|cvv|cvc|csc|ssn|pin|card[-_]?num(ber)?|credit[-_]?card|api[-_]?key|auth[-_]?code)($|[-_.\\s])|(密码|验证码|银行卡|口令|密钥)/i;
    const SENSITIVE_URL_PARAM_RE = /^(code|token|access_token|id_token|refresh_token|auth|auth_token|key|api_key|apikey|secret|password|passwd|pwd|session|session_id|sid|jwt|sig|signature|state|nonce|otp|csrf|xsrf)$/i;

    function sanitizeBrowserUrl(raw) {
      try {
        const u = new URL(raw);
        u.username = '';
        u.password = '';
        for (const k of Array.from(u.searchParams.keys())) {
          if (SENSITIVE_URL_PARAM_RE.test(k) || SENSITIVE_NAME_RE.test(k)) {
            u.searchParams.set(k, '[REDACTED]');
          }
        }
        if (u.hash && u.hash.length > 1) {
          const frag = u.hash.slice(1);
          if (frag.includes('=') || SENSITIVE_NAME_RE.test(frag)) {
            u.hash = '#[REDACTED]';
          }
        }
        return u.toString();
      } catch {
        return '';
      }
    }

    const rawControls = [];
    let redactedCount = 0;
    const partialReasons = new Set();

    function isSensitive(el, labelText) {
      if (el.getAttribute && (el.getAttribute('data-sensitive') === 'true' || el.getAttribute('data-private') === 'true')) return true;
      const tag = (el.tagName || '').toLowerCase();
      if (tag === 'input') {
        const t = (el.getAttribute('type') || el.type || 'text').toLowerCase();
        if (SENSITIVE_TYPES.has(t)) return true;
      }
      const ac = (el.getAttribute && el.getAttribute('autocomplete') || '').trim().toLowerCase();
      if (ac) {
        for (const tok of ac.split(/\\s+/)) {
          if (tok.startsWith('cc-') || tok.includes('password') || tok === 'one-time-code') return true;
        }
      }
      const name = el.getAttribute ? (el.getAttribute('name') || '') : '';
      const id = el.id || '';
      if (SENSITIVE_NAME_RE.test(name) || SENSITIVE_NAME_RE.test(id) || (labelText && SENSITIVE_NAME_RE.test(labelText))) return true;
      return false;
    }

    function computeDomPath(el, root) {
      const parts = [];
      let cur = el;
      while (cur && cur !== root && cur.nodeType === 1) {
        const tag = cur.tagName.toLowerCase();
        let idx = 0;
        let sib = cur.previousElementSibling;
        while (sib) {
          if (sib.tagName === cur.tagName) idx++;
          sib = sib.previousElementSibling;
        }
        parts.push(tag + '[' + idx + ']');
        cur = cur.parentElement;
      }
      return parts.reverse().join('>');
    }

    function computeFormKey(el, doc) {
      const form = el.form || (el.closest ? el.closest('form') : null);
      if (!form) return 'noform';
      if (form.id) return 'form#' + form.id;
      if (form.getAttribute('name')) return 'form@' + form.getAttribute('name');
      const forms = Array.from(doc.forms || []);
      const fi = forms.indexOf(form);
      return fi >= 0 ? 'form[' + fi + ']' : 'form';
    }

    function extractLabel(el, doc) {
      const aria = el.getAttribute && el.getAttribute('aria-label');
      if (aria) return aria.trim().slice(0, 80);
      if (el.id) {
        try {
          const lbl = doc.querySelector('label[for="' + CSS.escape(el.id) + '"]');
          if (lbl && lbl.textContent) return lbl.textContent.trim().slice(0, 80);
        } catch {}
      }
      const parentLbl = el.closest ? el.closest('label') : null;
      if (parentLbl && parentLbl.textContent) return parentLbl.textContent.trim().slice(0, 80);
      const ph = el.getAttribute && el.getAttribute('placeholder');
      return ph ? ph.trim().slice(0, 80) : undefined;
    }

    function walkRoot(root, doc, framePath, depth) {
      if (depth > MAX_DEPTH) { partialReasons.add('max_depth_exceeded'); return; }
      const walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      let el = walker.nextNode();
      let iframeIdx = 0;
      while (el) {
        const tag = el.tagName.toLowerCase();
        if (tag === 'canvas') {
          partialReasons.add('Canvas elements detected');
        }
        if (tag === 'iframe') {
          const myIdx = iframeIdx++;
          try {
            const subDoc = el.contentDocument;
            if (subDoc && subDoc.documentElement) {
              walkRoot(subDoc.documentElement, subDoc, framePath + '>iframe[' + myIdx + ']', depth + 1);
            } else {
              partialReasons.add('inaccessible_iframe');
            }
          } catch {
            partialReasons.add('cross_origin_iframe');
          }
        }
        const inputTypeForCheck = tag === 'input' ? (el.getAttribute('type') || el.type || 'text').toLowerCase() : '';
        const isContentEditableBlock =
          (el.getAttribute && el.getAttribute('contenteditable') === 'true') ||
          Boolean(el.isContentEditable);
        const parentContentEditable =
          Boolean(el.parentElement && (el.parentElement.isContentEditable || el.parentElement.getAttribute?.('contenteditable') === 'true'));
        const isEditable =
          (tag === 'input' && !NON_EDITABLE_TYPES.has(inputTypeForCheck)) ||
          tag === 'textarea' ||
          tag === 'select' ||
          (isContentEditableBlock && !parentContentEditable);
        if (isEditable) {
          const labelText = extractLabel(el, doc);
          if (isSensitive(el, labelText)) {
            redactedCount += 1;
          } else if (rawControls.length >= MAX_CONTROLS) {
            partialReasons.add('max_controls_exceeded');
          } else {
            let kind = tag;
            let value = '';
            let checked = undefined;
            let selectedText = undefined;
            const inputType = tag === 'input' ? inputTypeForCheck : undefined;
            if (tag === 'input' && (inputType === 'checkbox' || inputType === 'radio')) {
              kind = inputType;
              checked = !!el.checked;
              value = el.value || '';
            } else if (tag === 'select') {
              kind = 'select';
              value = el.value || '';
              const opt = el.options && el.selectedIndex >= 0 ? el.options[el.selectedIndex] : null;
              selectedText = opt ? (opt.text || '').trim().slice(0, 120) : undefined;
            } else if (tag === 'input' || tag === 'textarea') {
              kind = tag;
              value = String(el.value ?? '').slice(0, 4096);
            } else {
              kind = 'contenteditable';
              value = String(el.innerText ?? el.textContent ?? '').trim().slice(0, 2048);
            }
            rawControls.push({
              framePath,
              formKey: computeFormKey(el, doc),
              domPath: computeDomPath(el, root),
              kind,
              inputType,
              name: el.getAttribute('name') || '',
              id: el.id || '',
              label: labelText,
              value,
              checked,
              selectedText,
              disabled: !!el.disabled,
              readOnly: !!el.readOnly,
            });
          }
        }
        if (el.shadowRoot) {
          walkRoot(el.shadowRoot, doc, framePath + '>shadow(' + computeDomPath(el, root) + ')', depth + 1);
        }
        el = walker.nextNode();
      }
    }

    if (document.documentElement) {
      walkRoot(document.documentElement, document, 'main', 0);
    }

    return {
      url: sanitizeBrowserUrl(location.href),
      rawControls,
      redactedCount,
      coverage: partialReasons.size === 0 ? 'complete' : 'partial',
      note: partialReasons.size > 0 ? Array.from(partialReasons).join(', ') : undefined,
      capturedAt: Date.now(),
    };
  })()`;
}
