import type { Debugger, WebContents } from 'electron';
import type {
  ActAction,
  BusinessFields,
  FormSnapshot,
  InteractiveElement,
  KeyModifier,
  LeaseCheckResult,
  ObserveChannel,
  ObserveResult,
  PreClickElementInfo,
  PreClickRiskAssessment,
} from '@batonpass/protocol';
import {
  createFormSnapshot,
  getBrowserFormCollectorScript,
  sanitizeUrl,
  type FloorArbiter,
  type RawCollectedControl,
} from '@batonpass/core';

export const OBSERVER_ISOLATED_WORLD = 'batonpass_observer';

export interface MembraneInputEvent {
  kind: 'pointerdown' | 'wheel';
  seq: number;
  x: number;
  y: number;
  button?: 'left' | 'right' | 'middle';
  clickCount?: number;
  deltaX?: number;
  deltaY?: number;
  modifiers?: Array<'shift' | 'control' | 'alt' | 'meta'>;
  clientTs?: number;
}

export type AgentCursorEvent =
  | { visible: false }
  | { visible: true; x: number; y: number; badge?: string; actionText?: string; pulse?: boolean };

function friendlyTargetLabel(raw?: string): string {
  const s = (raw ?? '').trim().replace(/^#/, '');
  const map: Record<string, string> = {
    customer: '客户名称',
    item: '品项',
    amount: '报价金额',
    note: '备注',
    'submit-btn': '提交报价单',
    'draft-btn': '保存草稿',
    'copy-trap-btn': '剪贴板测试',
  };
  if (map[s]) return map[s]!;
  return s ? s.slice(0, 18) : '控件';
}

export class LeaseRevokedError extends Error {
  readonly check: LeaseCheckResult;
  constructor(check: LeaseCheckResult) {
    super(check.message ?? check.code ?? 'Lease revoked');
    this.name = 'LeaseRevokedError';
    this.check = check;
  }
}

export class ActionExecutionError extends Error {
  readonly code: 'ACTION_BLOCKED' | 'INVALID_TARGET' | 'INTERNAL_ERROR';
  constructor(code: 'ACTION_BLOCKED' | 'INVALID_TARGET' | 'INTERNAL_ERROR', message: string) {
    super(message);
    this.name = 'ActionExecutionError';
    this.code = code;
  }
}

const KEY_CODES: Record<string, { code: string; keyCode: number; text?: string }> = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { code: 'Tab', keyCode: 9 },
  Escape: { code: 'Escape', keyCode: 27 },
  Backspace: { code: 'Backspace', keyCode: 8 },
  Delete: { code: 'Delete', keyCode: 46 },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  Space: { code: 'Space', keyCode: 32, text: ' ' },
  ' ': { code: 'Space', keyCode: 32, text: ' ' },
};

function modifierBitmask(mods?: ReadonlyArray<string>): number {
  if (!mods || mods.length === 0) return 0;
  let mask = 0;
  for (const m of mods) {
    const low = m.toLowerCase();
    if (low === 'alt') mask |= 1;
    else if (low === 'control' || low === 'ctrl') mask |= 2;
    else if (low === 'meta' || low === 'cmd' || low === 'command') mask |= 4;
    else if (low === 'shift') mask |= 8;
  }
  return mask;
}

const SENSITIVE_AX_NAME_RE =
  /(^|[-_.\s])(pass(word|wd|code)?|pwd|secret|token|csrf|xsrf|otp|totp|2fa|mfa|cvv|cvc|csc|ssn|pin|card[-_]?num(ber)?|credit[-_]?card|api[-_]?key|auth[-_]?code)($|[-_.\s])|(密码|验证码|银行卡|口令|密钥)/i;

interface RawAxNode {
  nodeId?: string;
  ignored?: boolean;
  role?: { type?: string; value?: unknown };
  name?: { type?: string; value?: unknown };
  value?: { type?: string; value?: unknown };
  description?: { type?: string; value?: unknown };
  properties?: Array<{ name?: string; value?: { type?: string; value?: unknown } }>;
  [k: string]: unknown;
}

/**
 * Strips sensitive values (passwords/tokens/PIN/CC fields) and sanitizes URLs inside AX nodes
 * BEFORE returning them to external MCP clients (Codex P0-2 / #41 #1).
 */
export function sanitizeAxNodes(nodes: ReadonlyArray<unknown>, limit = 200): unknown[] {
  const out: unknown[] = [];
  for (let i = 0; i < nodes.length && out.length < limit; i++) {
    const raw = nodes[i] as RawAxNode | null;
    if (!raw || typeof raw !== 'object') continue;
    const roleVal = typeof raw.role?.value === 'string' ? raw.role.value.toLowerCase() : '';
    const nameVal = typeof raw.name?.value === 'string' ? raw.name.value : '';
    const descVal = typeof raw.description?.value === 'string' ? raw.description.value : '';
    const isPasswordProp = Array.isArray(raw.properties) && raw.properties.some(
      (p) =>
        (p.name === 'protected' && p.value?.value === true) ||
        (p.name === 'autocomplete' &&
          typeof p.value?.value === 'string' &&
          /(password|cc-|one-time-code)/i.test(p.value.value)),
    );
    const sensitive =
      roleVal.includes('password') ||
      isPasswordProp ||
      SENSITIVE_AX_NAME_RE.test(nameVal) ||
      SENSITIVE_AX_NAME_RE.test(descVal);

    const copy: RawAxNode = { ...raw };
    if (sensitive) {
      if (copy.value !== undefined) copy.value = { type: 'string', value: '[REDACTED]' };
      if (copy.description !== undefined) copy.description = { type: 'string', value: '[REDACTED]' };
    }
    if (Array.isArray(copy.properties)) {
      copy.properties = copy.properties.map((p) => {
        if (!p || typeof p !== 'object') return p;
        if (p.name === 'url' && typeof p.value?.value === 'string') {
          return { ...p, value: { ...p.value, value: sanitizeUrl(p.value.value) } };
        }
        if (sensitive && (p.name === 'valuetext' || p.name === 'value')) {
          return { ...p, value: { type: 'string', value: '[REDACTED]' } };
        }
        return p;
      });
    }
    out.push(copy);
  }
  return out;
}

export function buildFillFieldScript(
  selector: string | undefined,
  stableKey: string | undefined,
  value: string,
): string {
  return `(() => {
    const targetSelector = ${JSON.stringify(selector ?? null)};
    const targetStableKey = ${JSON.stringify(stableKey ?? null)};
    const newValue = ${JSON.stringify(value)};
    const SENSITIVE_TYPES = new Set(['password', 'hidden', 'file']);
    const NON_EDITABLE_TYPES = new Set(['submit', 'button', 'reset', 'image']);
    const SENSITIVE_NAME_RE = /(^|[-_.\\s])(pass(word|wd|code)?|pwd|secret|token|csrf|xsrf|otp|totp|2fa|mfa|cvv|cvc|csc|ssn|pin|card[-_]?num(ber)?|credit[-_]?card|api[-_]?key|auth[-_]?code)($|[-_.\\s])|(密码|验证码|银行卡|口令|密钥)/i;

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
      return ph ? ph.trim().slice(0, 80) : '';
    }

    function isSensitive(el, doc) {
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
      const label = extractLabel(el, doc);
      if (SENSITIVE_NAME_RE.test(name) || SENSITIVE_NAME_RE.test(id) || SENSITIVE_NAME_RE.test(label)) return true;
      return false;
    }

    function isNonEditableInput(el) {
      const tag = (el.tagName || '').toLowerCase();
      if (tag !== 'input') return false;
      const t = (el.getAttribute('type') || el.type || 'text').toLowerCase();
      return NON_EDITABLE_TYPES.has(t);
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

    // Exact parity with @batonpass/core form-diff.ts: skip non-editable & sensitive controls BEFORE incrementing keyCounts
    function findByStableKey(wanted) {
      const keyCounts = new Map();
      let found = null;
      function walk(root, doc, framePath, depth) {
        if (found || depth > 6) return;
        const walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
        let el = walker.nextNode();
        let iframeIdx = 0;
        while (el && !found) {
          const tag = el.tagName.toLowerCase();
          if (tag === 'iframe') {
            const myIdx = iframeIdx++;
            try {
              if (el.contentDocument && el.contentDocument.documentElement) {
                walk(el.contentDocument.documentElement, el.contentDocument, framePath + '>iframe[' + myIdx + ']', depth + 1);
              }
            } catch {}
          }
          const isCeBlock =
            (el.getAttribute && el.getAttribute('contenteditable') === 'true') ||
            Boolean(el.isContentEditable);
          const parentCe = Boolean(
            el.parentElement &&
              (el.parentElement.isContentEditable ||
                (el.parentElement.getAttribute && el.parentElement.getAttribute('contenteditable') === 'true')),
          );
          const isEditable =
            (tag === 'input' && !isNonEditableInput(el)) ||
            tag === 'textarea' ||
            tag === 'select' ||
            (isCeBlock && !parentCe);
          if (isEditable && !isSensitive(el, doc)) {
            const inputType = tag === 'input' ? (el.getAttribute('type') || el.type || 'text').toLowerCase() : '';
            let kind = tag;
            if (tag === 'input' && (inputType === 'checkbox' || inputType === 'radio')) kind = inputType;
            else if (tag !== 'input' && tag !== 'textarea' && tag !== 'select') kind = 'contenteditable';
            const base = framePath + '|' + computeFormKey(el, doc) + '|' + computeDomPath(el, root) + '|' + kind + '|' + (el.getAttribute('name') || '') + '|' + (el.id || '');
            const ord = keyCounts.get(base) || 0;
            keyCounts.set(base, ord + 1);
            if (base + '#' + ord === wanted) {
              found = el;
              return;
            }
          }
          if (el.shadowRoot) {
            walk(el.shadowRoot, doc, framePath + '>shadow(' + computeDomPath(el, root) + ')', depth + 1);
          }
          el = walker.nextNode();
        }
      }
      if (document.documentElement) walk(document.documentElement, document, 'main', 0);
      return found;
    }

    let el = null;
    if (targetStableKey) {
      el = findByStableKey(targetStableKey);
    }
    if (!el && targetSelector) {
      try { el = document.querySelector(targetSelector); } catch {}
    }
    if (!el) return { ok: false, error: 'Target control not found' };

    const ownerDoc = el.ownerDocument || document;
    if (isNonEditableInput(el)) {
      return { ok: false, blocked: true, error: 'Refusing to fill non-editable input control' };
    }
    if (isSensitive(el, ownerDoc)) {
      return { ok: false, blocked: true, error: 'Refusing to fill sensitive control' };
    }

    const tag = el.tagName.toLowerCase();
    if (typeof el.scrollIntoView === 'function') {
      try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch {}
    }
    const r = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
    const rect = r && r.width > 0 && r.height > 0
      ? { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
      : null;
    const fieldHint = (el.getAttribute && el.getAttribute('name')) || el.id || extractLabel(el, ownerDoc) || tag;
    el.focus();
    if (tag === 'input') {
      const t = (el.getAttribute('type') || el.type || 'text').toLowerCase();
      if (t === 'checkbox' || t === 'radio') {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'checked')?.set;
        const boolVal = newValue === 'true' || newValue === '1' || newValue === 'on';
        if (setter) setter.call(el, boolVal); else el.checked = boolVal;
      } else {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        if (setter) setter.call(el, newValue); else el.value = newValue;
      }
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, actual: String(el.value), rect, fieldHint };
    }
    if (tag === 'textarea') {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      if (setter) setter.call(el, newValue); else el.value = newValue;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, actual: String(el.value), rect, fieldHint };
    }
    if (tag === 'select') {
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
      if (setter) setter.call(el, newValue); else el.value = newValue;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, actual: String(el.value), rect, fieldHint };
    }
    if (el.isContentEditable || (el.getAttribute && el.getAttribute('contenteditable') === 'true')) {
      try {
        const range = ownerDoc.createRange ? ownerDoc.createRange() : null;
        const win = ownerDoc.defaultView || window;
        const sel = win && win.getSelection ? win.getSelection() : null;
        if (range && sel) {
          range.selectNodeContents(el);
          sel.removeAllRanges();
          sel.addRange(range);
          return { ok: true, needsCdpInsertText: true, actual: newValue, rect, fieldHint };
        }
      } catch {}
      el.innerText = newValue;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      return { ok: true, actual: String(el.innerText), rect, fieldHint };
    }
    return { ok: false, error: 'Unsupported element tag: ' + tag };
  })()`;
}

/**
 * Isolated-world script for `select_option`: locates `<select>` by `stableKey` or `selector`,
 * refuses sensitive controls (full parity with form-diff.ts incl. label[for] & parent <label>),
 * matches option by `.value` or trimmed `.text`, and sets via native setter + `input`/`change` events
 * without popping up a native macOS menu.
 */
export function buildSelectOptionScript(
  selector: string | undefined,
  stableKey: string | undefined,
  value: string,
): string {
  return `(() => {
    const targetSelector = ${JSON.stringify(selector ?? null)};
    const targetStableKey = ${JSON.stringify(stableKey ?? null)};
    const wanted = ${JSON.stringify(value)};
    const SENSITIVE_NAME_RE = /(^|[-_.\\s])(pass(word|wd|code)?|pwd|secret|token|csrf|xsrf|otp|totp|2fa|mfa|cvv|cvc|csc|ssn|pin|card[-_]?num(ber)?|credit[-_]?card|api[-_]?key|auth[-_]?code)($|[-_.\\s])|(密码|验证码|银行卡|口令|密钥)/i;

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
      return ph ? ph.trim().slice(0, 80) : '';
    }

    function isSensitiveSelect(el, doc) {
      if (el.getAttribute && (el.getAttribute('data-sensitive') === 'true' || el.getAttribute('data-private') === 'true')) return true;
      const ac = (el.getAttribute && el.getAttribute('autocomplete') || '').trim().toLowerCase();
      if (ac) {
        for (const tok of ac.split(/\\s+/)) {
          if (tok.startsWith('cc-') || tok.includes('password') || tok === 'one-time-code') return true;
        }
      }
      const name = el.getAttribute ? (el.getAttribute('name') || '') : '';
      const id = el.id || '';
      const label = extractLabel(el, doc);
      return SENSITIVE_NAME_RE.test(name) || SENSITIVE_NAME_RE.test(id) || SENSITIVE_NAME_RE.test(label);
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

    function findSelectByStableKey(key) {
      const counts = new Map();
      let found = null;
      function walk(root, doc, framePath, depth) {
        if (found || depth > 6) return;
        const walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
        let el = walker.nextNode();
        let iframeIdx = 0;
        while (el && !found) {
          const tag = el.tagName.toLowerCase();
          if (tag === 'iframe') {
            const myIdx = iframeIdx++;
            try {
              if (el.contentDocument && el.contentDocument.documentElement) {
                walk(el.contentDocument.documentElement, el.contentDocument, framePath + '>iframe[' + myIdx + ']', depth + 1);
              }
            } catch {}
          }
          if (tag === 'select' && !isSensitiveSelect(el, doc)) {
            const base = framePath + '|' + computeFormKey(el, doc) + '|' + computeDomPath(el, root) + '|select|' + (el.getAttribute('name') || '') + '|' + (el.id || '');
            const ord = counts.get(base) || 0;
            counts.set(base, ord + 1);
            if (base + '#' + ord === key) {
              found = el;
              return;
            }
          }
          if (el.shadowRoot) {
            walk(el.shadowRoot, doc, framePath + '>shadow(' + computeDomPath(el, root) + ')', depth + 1);
          }
          el = walker.nextNode();
        }
      }
      if (document.documentElement) walk(document.documentElement, document, 'main', 0);
      return found;
    }

    let el = targetStableKey ? findSelectByStableKey(targetStableKey) : null;
    if (!el && targetSelector) {
      try { el = document.querySelector(targetSelector); } catch {}
    }
    if (!el) return { ok: false, error: 'Select element not found' };
    if (el.tagName.toLowerCase() !== 'select') {
      return { ok: false, error: 'Target element is not a <select>' };
    }
    if (isSensitiveSelect(el, el.ownerDocument || document)) {
      return { ok: false, blocked: true, error: 'Refusing to modify sensitive select control' };
    }

    const opts = Array.from(el.options || []);
    let matchedValue = null;
    for (const opt of opts) {
      if (opt.value === wanted) {
        matchedValue = opt.value;
        break;
      }
    }
    if (matchedValue === null) {
      for (const opt of opts) {
        if ((opt.text || opt.textContent || '').trim() === wanted) {
          matchedValue = opt.value;
          break;
        }
      }
    }
    if (matchedValue === null) {
      return { ok: false, error: 'Option not found for value: ' + wanted };
    }

    if (typeof el.scrollIntoView === 'function') {
      try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch {}
    }
    const r = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
    const rect = r && r.width > 0 && r.height > 0
      ? { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) }
      : null;
    const fieldHint = (el.getAttribute && el.getAttribute('name')) || el.id || 'select';
    el.focus();
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
    if (setter) setter.call(el, matchedValue);
    else el.value = matchedValue;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, actual: String(el.value), rect, fieldHint };
  })()`;
}

/**
 * Isolated-world script for `observe(want: ['interactive'])`:
 * collects up to `maxElements` visible, viewport-intersecting interactive controls
 * (links, buttons, roles, form controls, contenteditable blocks), strictly skipping
 * sensitive fields (passwords/tokens/PIN/CC/Chinese labels) and never leaking secret values.
 */
export function buildInteractiveCollectorScript(maxElements = 80): string {
  return `(() => {
    const MAX_ELEMENTS = ${Math.max(1, Math.min(200, Math.round(maxElements)))};
    const SENSITIVE_TYPES = new Set(['password', 'hidden', 'file']);
    const SENSITIVE_NAME_RE = /(^|[-_.\\s])(pass(word|wd|code)?|pwd|secret|token|csrf|xsrf|otp|totp|2fa|mfa|cvv|cvc|csc|ssn|pin|card[-_]?num(ber)?|credit[-_]?card|api[-_]?key|auth[-_]?code)($|[-_.\\s])|(密码|验证码|银行卡|口令|密钥)/i;
    const INTERACTIVE_ROLES = new Set([
      'button', 'link', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
      'textbox', 'searchbox', 'combobox', 'checkbox', 'radio', 'switch', 'option',
    ]);

    function extractLabel(el, doc) {
      const aria = el.getAttribute && el.getAttribute('aria-label');
      if (aria) return aria.trim().slice(0, 100);
      if (el.id) {
        try {
          const lbl = doc.querySelector('label[for="' + CSS.escape(el.id) + '"]');
          if (lbl && lbl.textContent) return lbl.textContent.trim().slice(0, 100);
        } catch {}
      }
      const parentLbl = el.closest ? el.closest('label') : null;
      if (parentLbl && parentLbl.textContent) return parentLbl.textContent.trim().slice(0, 100);
      const ph = el.getAttribute && el.getAttribute('placeholder');
      return ph ? ph.trim().slice(0, 100) : '';
    }

    function isSensitive(el, doc) {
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
      const label = extractLabel(el, doc);
      return SENSITIVE_NAME_RE.test(name) || SENSITIVE_NAME_RE.test(id) || SENSITIVE_NAME_RE.test(label);
    }

    function isInteractive(el) {
      const tag = (el.tagName || '').toLowerCase();
      if (tag === 'button' || tag === 'textarea' || tag === 'select' || tag === 'summary') return true;
      if (tag === 'a' && el.hasAttribute && el.hasAttribute('href')) return true;
      if (tag === 'input') {
        const t = (el.getAttribute('type') || el.type || 'text').toLowerCase();
        return t !== 'hidden';
      }
      const isCeBlock =
        (el.getAttribute && el.getAttribute('contenteditable') === 'true') ||
        Boolean(el.isContentEditable);
      const parentCe = Boolean(
        el.parentElement &&
          (el.parentElement.isContentEditable ||
            (el.parentElement.getAttribute && el.parentElement.getAttribute('contenteditable') === 'true')),
      );
      if (isCeBlock && !parentCe) return true;
      const role = (el.getAttribute && el.getAttribute('role') || '').trim().toLowerCase();
      if (role && INTERACTIVE_ROLES.has(role)) return true;
      return false;
    }

    function isEditable(el) {
      const tag = (el.tagName || '').toLowerCase();
      if (tag === 'textarea' || tag === 'select') return true;
      if (tag === 'input') {
        const t = (el.getAttribute('type') || el.type || 'text').toLowerCase();
        return !new Set(['submit', 'button', 'reset', 'image', 'hidden']).has(t);
      }
      if (el.isContentEditable || (el.getAttribute && el.getAttribute('contenteditable') === 'true')) return true;
      const role = (el.getAttribute && el.getAttribute('role') || '').trim().toLowerCase();
      return role === 'textbox' || role === 'searchbox' || role === 'combobox';
    }

    function isVisibleInViewport(el) {
      if (el.disabled) return false;
      if (el.getAttribute && el.getAttribute('aria-hidden') === 'true') return false;
      if (typeof getComputedStyle === 'function') {
        const st = getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
      }
      const r = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
      if (!r || r.width < 2 || r.height < 2) return false;
      const vw = window.innerWidth || 1040;
      const vh = window.innerHeight || 760;
      if (r.bottom <= 0 || r.right <= 0 || r.top >= vh || r.left >= vw) return false;
      return r;
    }

    function buildUniqueSelector(el, doc) {
      const esc = (s) => (typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(s) : s.replace(/["\\\\]/g, '\\\\$&'));
      const checkUnique = (sel) => {
        try { return doc.querySelector(sel) === el; } catch { return false; }
      };
      if (el.id) {
        const sel = '#' + esc(el.id);
        if (checkUnique(sel)) return sel;
      }
      const tag = el.tagName.toLowerCase();
      for (const attr of ['data-testid', 'name', 'aria-label']) {
        const val = el.getAttribute && el.getAttribute(attr);
        if (val && val.length <= 64 && !val.includes('\\n')) {
          const sel = tag + '[' + attr + '="' + val.replace(/\\\\/g, '\\\\\\\\').replace(/"/g, '\\\\"') + '"]';
          if (checkUnique(sel)) return sel;
        }
      }
      const parts = [];
      let cur = el;
      let depth = 0;
      while (cur && cur.nodeType === 1 && cur !== doc.body && depth < 6) {
        const curTag = cur.tagName.toLowerCase();
        if (cur.id) {
          parts.unshift('#' + esc(cur.id));
          const candidate = parts.join(' > ');
          if (checkUnique(candidate)) return candidate;
        }
        let nth = 1;
        let sib = cur.previousElementSibling;
        while (sib) {
          if (sib.tagName === cur.tagName) nth++;
          sib = sib.previousElementSibling;
        }
        parts.unshift(curTag + ':nth-of-type(' + nth + ')');
        const candidate = parts.join(' > ');
        if (checkUnique(candidate)) return candidate;
        cur = cur.parentElement;
        depth++;
      }
      return parts.join(' > ') || tag;
    }

    function extractText(el, doc) {
      const tag = el.tagName.toLowerCase();
      const label = extractLabel(el, doc);
      if (label) return label.replace(/\\s+/g, ' ').trim().slice(0, 100);
      if (tag === 'input') {
        const t = (el.getAttribute('type') || el.type || 'text').toLowerCase();
        if (t === 'submit' || t === 'button') {
          return String(el.value || '').replace(/\\s+/g, ' ').trim().slice(0, 100);
        }
        return (el.getAttribute('title') || el.getAttribute('name') || '').trim().slice(0, 100);
      }
      const txt = (el.innerText || el.textContent || el.getAttribute('title') || el.getAttribute('alt') || '')
        .replace(/\\s+/g, ' ')
        .trim();
      return txt.slice(0, 100);
    }

    const elements = [];
    let totalFound = 0;
    const root = document.body || document.documentElement;
    if (root && typeof document.createTreeWalker === 'function') {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      let el = walker.nextNode();
      while (el) {
        if (isInteractive(el) && !isSensitive(el, document)) {
          const r = isVisibleInViewport(el);
          if (r) {
            totalFound += 1;
            if (elements.length < MAX_ELEMENTS) {
              const role = el.getAttribute ? el.getAttribute('role') : null;
              elements.push({
                ref: 'el_' + (elements.length + 1),
                tag: el.tagName.toLowerCase(),
                role: role ? role.trim().toLowerCase() : null,
                text: extractText(el, document),
                selector: buildUniqueSelector(el, document),
                bbox: {
                  x: Math.round(r.x),
                  y: Math.round(r.y),
                  w: Math.round(r.width),
                  h: Math.round(r.height),
                },
                editable: isEditable(el),
              });
            }
          }
        }
        el = walker.nextNode();
      }
    }
    return {
      elements,
      truncated: totalFound > elements.length,
      totalFound,
    };
  })()`;
}

const PRE_CLICK_PROBE_HELPERS_JS = `
    const CLICKABLE_ROLES = new Set(['button', 'link', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'option']);
    const BUTTON_INPUT_TYPES = new Set(['submit', 'button', 'image', 'reset']);
    const STRUCTURAL_CONTAINER_TAGS = new Set([
      'html', 'body', 'main', 'form', 'section', 'article', 'header', 'footer',
      'nav', 'aside', 'ul', 'ol', 'table', 'tbody', 'thead', 'tfoot', 'tr',
    ]);

    function isClickableSemantic(el) {
      if (!el || el.nodeType !== 1) return false;
      const tag = (el.tagName || '').toLowerCase();
      if (tag === 'button' || tag === 'a') return true;
      if (tag === 'input') {
        const t = (el.getAttribute && el.getAttribute('type')) || el.type || 'text';
        return BUTTON_INPUT_TYPES.has(String(t).toLowerCase());
      }
      const role = ((el.getAttribute && el.getAttribute('role')) || '').trim().toLowerCase();
      if (role && CLICKABLE_ROLES.has(role)) return true;
      return false;
    }

    function findClickableAncestor(startEl) {
      let cur = startEl;
      let steps = 0;
      while (cur && cur.nodeType === 1 && steps < 8) {
        if (isClickableSemantic(cur)) return cur;
        if ((cur.tagName || '').toLowerCase() === 'label') {
          let ctrl = cur.control || null;
          if (!ctrl && cur.getAttribute) {
            const forId = cur.getAttribute('for');
            const doc = cur.ownerDocument || (typeof document !== 'undefined' ? document : null);
            if (forId && doc && typeof doc.getElementById === 'function') {
              ctrl = doc.getElementById(forId);
            }
          }
          if (ctrl && isClickableSemantic(ctrl)) return ctrl;
        }
        if (cur.parentElement) {
          cur = cur.parentElement;
        } else if (typeof cur.getRootNode === 'function') {
          const root = cur.getRootNode();
          cur = root && root.host ? root.host : null;
        } else {
          cur = null;
        }
        steps++;
      }
      return startEl;
    }

    function sanitizeFormAction(rawAction) {
      if (!rawAction || typeof rawAction !== 'string') return undefined;
      const trimmed = rawAction.trim();
      if (!trimmed) return undefined;
      try {
        const base = (typeof document !== 'undefined' && document.baseURI) || (typeof location !== 'undefined' && location.href) || 'https://localhost/';
        const u = new URL(trimmed, base);
        if (u.protocol === 'http:' || u.protocol === 'https:') {
          return (u.origin + u.pathname).slice(0, 160);
        }
        return (u.protocol + u.pathname).slice(0, 160);
      } catch {
        return trimmed.split('?')[0].split('#')[0].slice(0, 160) || undefined;
      }
    }

    function extractPreClickInfo(hitEl) {
      if (!hitEl || hitEl.nodeType !== 1) return null;
      const el = findClickableAncestor(hitEl);
      const tag = (el.tagName || '').toLowerCase();
      const roleRaw = ((el.getAttribute && el.getAttribute('role')) || '').trim().toLowerCase();
      const role = roleRaw || undefined;

      let form = el.form || (typeof el.closest === 'function' ? el.closest('form') : null);
      if (!form && el.getAttribute) {
        const formId = el.getAttribute('form');
        if (formId && typeof document.getElementById === 'function') {
          form = document.getElementById(formId);
        }
      }
      const isInsideForm = Boolean(form);

      let inputType;
      if (tag === 'input') {
        inputType = String((el.getAttribute && el.getAttribute('type')) || el.type || 'text').trim().toLowerCase();
      } else if (tag === 'button') {
        const attrType = el.getAttribute && el.getAttribute('type');
        if (attrType && String(attrType).trim()) {
          inputType = String(attrType).trim().toLowerCase();
        } else if (isInsideForm) {
          // Per HTML spec, <button> inside <form> defaults to type="submit"
          inputType = String(el.type || 'submit').trim().toLowerCase();
        }
      }

      const ariaLabel = ((el.getAttribute && el.getAttribute('aria-label')) || '').replace(/\\s+/g, ' ').trim().slice(0, 120) || undefined;
      const title = ((el.getAttribute && el.getAttribute('title')) || '').replace(/\\s+/g, ' ').trim().slice(0, 120) || undefined;
      const name = ((el.getAttribute && el.getAttribute('name')) || '').trim().slice(0, 80) || undefined;

      // Never read values of editable/sensitive inputs or giant structural wrappers
      let text = '';
      const semanticClickable = isClickableSemantic(el);
      if (tag === 'input') {
        if (inputType && BUTTON_INPUT_TYPES.has(inputType)) {
          text = String(el.value || (el.getAttribute && el.getAttribute('alt')) || '').replace(/\\s+/g, ' ').trim().slice(0, 120);
        }
      } else if (tag === 'textarea' || tag === 'select') {
        text = '';
      } else if (semanticClickable) {
        text = String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 120);
      } else if (!STRUCTURAL_CONTAINER_TAGS.has(tag)) {
        const hasNestedInteractive = typeof el.querySelector === 'function' && Boolean(el.querySelector('button, a, input, form'));
        if (!hasNestedInteractive) {
          text = String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 120);
        }
      }

      const rawFormAction =
        (el.getAttribute && el.getAttribute('formaction')) ||
        (form && form.getAttribute && form.getAttribute('action')) ||
        '';
      const formAction = sanitizeFormAction(rawFormAction);

      return {
        tag,
        ...(inputType ? { inputType } : {}),
        ...(role ? { role } : {}),
        text,
        ...(ariaLabel ? { ariaLabel } : {}),
        ...(title ? { title } : {}),
        ...(name ? { name } : {}),
        isInsideForm,
        ...(formAction ? { formAction } : {}),
      };
    }

    function hitElementAtPoint(x, y) {
      if (typeof document.elementFromPoint !== 'function') return null;
      let curDoc = document;
      let cx = x;
      let cy = y;
      let el = curDoc.elementFromPoint(cx, cy);
      let depth = 0;
      while (el && depth < 6) {
        if (el.shadowRoot && typeof el.shadowRoot.elementFromPoint === 'function') {
          const inner = el.shadowRoot.elementFromPoint(cx, cy);
          if (!inner || inner === el) break;
          el = inner;
          depth++;
          continue;
        }
        if ((el.tagName || '').toLowerCase() === 'iframe') {
          try {
            const frameDoc = el.contentDocument;
            if (!frameDoc || typeof frameDoc.elementFromPoint !== 'function') break;
            const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
            if (!rect) break;
            const fx = cx - rect.left;
            const fy = cy - rect.top;
            const inner = frameDoc.elementFromPoint(fx, fy);
            if (!inner) break;
            curDoc = frameDoc;
            cx = fx;
            cy = fy;
            el = inner;
            depth++;
            continue;
          } catch {
            break;
          }
        }
        break;
      }
      return el;
    }
`;

function buildDualPointPreClickProbeScript(
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
): string {
  return `(() => {
    ${PRE_CLICK_PROBE_HELPERS_JS}
    const fromEl = hitElementAtPoint(${Math.round(fromX)}, ${Math.round(fromY)});
    const toEl = hitElementAtPoint(${Math.round(toX)}, ${Math.round(toY)});
    return {
      fromInfo: extractPreClickInfo(fromEl),
      toInfo: extractPreClickInfo(toEl),
    };
  })()`;
}

export function buildActiveElementPreClickProbeScript(key: string, hasAccelMod = false): string {
  return `(() => {
    ${PRE_CLICK_PROBE_HELPERS_JS}
    const pressedKey = ${JSON.stringify(key)};
    const hasAccelMod = ${JSON.stringify(hasAccelMod)};
    let active = document.activeElement;
    let depth = 0;
    while (active && depth < 6) {
      if (active.shadowRoot && active.shadowRoot.activeElement) {
        active = active.shadowRoot.activeElement;
        depth++;
        continue;
      }
      if ((active.tagName || '').toLowerCase() === 'iframe') {
        try {
          if (active.contentDocument && active.contentDocument.activeElement) {
            active = active.contentDocument.activeElement;
            depth++;
            continue;
          }
        } catch {
          break;
        }
      }
      break;
    }
    if (!active || active === document.body || active === document.documentElement) return null;
    const tag = (active.tagName || '').toLowerCase();

    // 1. Focused clickable semantic control: Enter/Space triggers click regardless of modifier keys (#89 #2)
    if (isClickableSemantic(active)) {
      return extractPreClickInfo(active);
    }

    const isContentEditable =
      Boolean(active.isContentEditable) ||
      Boolean(active.getAttribute && active.getAttribute('contenteditable') === 'true');
    const role = ((active.getAttribute && active.getAttribute('role')) || '').trim().toLowerCase();
    const inputType =
      tag === 'input'
        ? String((active.getAttribute && active.getAttribute('type')) || active.type || 'text').trim().toLowerCase()
        : '';
    const isSearchBox = (tag === 'input' && inputType === 'search') || role === 'searchbox';
    const isEditableField = tag === 'textarea' || isContentEditable || (tag === 'input' && !isSearchBox);

    // 2. Meta/Control + Enter in textarea / contenteditable / non-search input submits in modern web apps
    //    (Gmail, Slack, Linear, Jira, GitHub) even without a <form> or explicit submit button (#89 #2)
    if (pressedKey === 'Enter' && hasAccelMod && isEditableField) {
      const form = active.form || (typeof active.closest === 'function' ? active.closest('form') : null);
      if (form && typeof form.querySelector === 'function') {
        const submitBtn = form.querySelector('button[type="submit"], button:not([type]), input[type="submit"], input[type="image"]');
        if (submitBtn) {
          return extractPreClickInfo(submitBtn);
        }
      }
      const ariaLabel = ((active.getAttribute && active.getAttribute('aria-label')) || '').replace(/\\s+/g, ' ').trim().slice(0, 120) || undefined;
      const title = ((active.getAttribute && active.getAttribute('title')) || '').replace(/\\s+/g, ' ').trim().slice(0, 120) || undefined;
      const name = ((active.getAttribute && active.getAttribute('name')) || '').trim().slice(0, 80) || undefined;
      const rawFormAction = (form && form.getAttribute && form.getAttribute('action')) || '';
      const formAction = sanitizeFormAction(rawFormAction);
      return {
        tag: 'button',
        inputType: 'submit',
        role: 'button',
        text: 'Submit (Ctrl/Cmd+Enter)',
        ...(ariaLabel ? { ariaLabel } : {}),
        ...(title ? { title } : {}),
        ...(name ? { name } : {}),
        isInsideForm: true,
        ...(formAction ? { formAction } : {}),
      };
    }

    // Plain/Shift Enter inside textarea or contenteditable inserts a newline, not a submit
    if (tag === 'textarea' || isContentEditable) {
      return null;
    }

    // 3. Pressing Enter inside a non-search form <input> triggers the form's default submit button per HTML spec
    if (pressedKey === 'Enter' && tag === 'input' && !isSearchBox) {
      const form = active.form || (typeof active.closest === 'function' ? active.closest('form') : null);
      if (form && typeof form.querySelector === 'function') {
        const submitBtn = form.querySelector('button[type="submit"], button:not([type]), input[type="submit"], input[type="image"]');
        if (submitBtn) {
          return extractPreClickInfo(submitBtn);
        }
      }
    }
    return null;
  })()`;
}

/**
 * Fast (<2ms) read-only isolated-world probe script for Stage A pre-click risk classification (#83 #3).
 * Resolves the clicked element (piercing open shadow roots), walks up to the nearest clickable
 * semantic ancestor (`button`/`a`/`input[type=submit]`/`[role=button]`), and extracts bounded
 * non-sensitive `PreClickElementInfo`. Never reads password/editable input values.
 */
export function buildPreClickProbeScript(
  target: { x: number; y: number } | { selector: string },
): string {
  if ('selector' in target) {
    return `(() => {
      ${PRE_CLICK_PROBE_HELPERS_JS}
      let el = null;
      try { el = document.querySelector(${JSON.stringify(target.selector)}); } catch { return null; }
      return extractPreClickInfo(el);
    })()`;
  }
  return `(() => {
    ${PRE_CLICK_PROBE_HELPERS_JS}
    const el = hitElementAtPoint(${Math.round(target.x)}, ${Math.round(target.y)});
    return extractPreClickInfo(el);
  })()`;
}

function buildDualPreClickProbeScript(selector: string, x: number, y: number): string {
  return `(() => {
    ${PRE_CLICK_PROBE_HELPERS_JS}
    const pointEl = hitElementAtPoint(${Math.round(x)}, ${Math.round(y)});
    let selectorEl = null;
    try { selectorEl = document.querySelector(${JSON.stringify(selector)}); } catch {}
    return {
      pointInfo: extractPreClickInfo(pointEl),
      selectorInfo: extractPreClickInfo(selectorEl),
    };
  })()`;
}

function preClickInfoKey(info: PreClickElementInfo): string {
  return [
    info.tag,
    info.inputType ?? '',
    info.role ?? '',
    info.text,
    info.ariaLabel ?? '',
    info.title ?? '',
    info.name ?? '',
    info.isInsideForm ? '1' : '0',
    info.formAction ?? '',
  ].join('|');
}

/**
 * Builds bounded, sanitized `BusinessFields` for the Stage A pre-click Commit Card (#83 #3),
 * combining the clicked button's semantic metadata with up to 6 non-empty non-sensitive form fields.
 */
export function buildPreClickBusinessFields(
  info: PreClickElementInfo,
  assessment: PreClickRiskAssessment,
  formSnap: FormSnapshot | null,
): BusinessFields {
  const buttonLabel = (info.text || info.ariaLabel || info.title || info.name || info.tag)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  const fields: BusinessFields = {
    action: assessment.displayAction.slice(0, 120),
    button: buttonLabel || info.tag,
    risk: assessment.risk,
    reason: assessment.reason.slice(0, 120),
  };
  if (info.formAction) {
    fields.formAction = info.formAction.slice(0, 140);
  }
  if (formSnap && Array.isArray(formSnap.fields)) {
    let added = 0;
    const usedKeys = new Set<string>(Object.keys(fields));
    for (const f of formSnap.fields) {
      if (added >= 6) break;
      const rawVal =
        f.identity.kind === 'checkbox' || f.identity.kind === 'radio'
          ? (f.checked ? 'true' : '')
          : (f.selectedText || f.value || '').trim();
      if (!rawVal) continue;
      const baseLabel = (f.identity.label || f.identity.name || f.identity.id || f.identity.kind)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 32);
      let key = `form.${baseLabel || `field${added + 1}`}`;
      if (usedKeys.has(key)) {
        key = `${key}#${added + 1}`;
      }
      usedKeys.add(key);
      fields[key] = rawVal.slice(0, 120);
      added += 1;
    }
    if (formSnap.redactedCount > 0) {
      fields.redactedFields = formSnap.redactedCount;
    }
  }
  return fields;
}

export interface PreClickGateResult {
  allow: boolean;
  /** True when this gate actually held for Human approval (triggers post-approval TOCTOU re-verify). */
  held?: boolean;
  reason?: string;
  onDispatched?: (outcome: 'delivered' | 'failed') => void;
}

export type PreClickGateFn = (
  info: PreClickElementInfo,
  ctx: { principalId: string; epoch: number; docGen?: number },
) => Promise<PreClickGateResult>;

export interface SeatCdpDriverOptions {
  seatId: string;
  seatInstanceId: string;
  webContents: WebContents;
  arbiter: FloorArbiter;
  isUrlAllowedForNavigate: (url: string) => { ok: boolean; reason?: string };
  onAgentCursor?: (ev: AgentCursorEvent) => void;
  preClickGate?: PreClickGateFn;
}

/**
 * Serialized per-seat CDP driver.
 * - Serializes every input command through a single queue to eliminate interleaving races.
 * - Re-validates FloorArbiter lease BEFORE AND AFTER every `await`.
 * - Tracks pressed mouse buttons/modifiers so preemption sanitization is deterministic.
 */
export class SeatCdpDriver {
  private readonly seatId: string;
  private readonly seatInstanceId: string;
  private readonly wc: WebContents;
  private readonly dbg: Debugger;
  private readonly arbiter: FloorArbiter;
  private readonly isUrlAllowedForNavigate: (url: string) => { ok: boolean; reason?: string };
  private readonly onAgentCursor?: (ev: AgentCursorEvent) => void;
  private readonly preClickGate?: PreClickGateFn;

  private queue: Promise<unknown> = Promise.resolve();
  private pressedButtons = new Set<'left' | 'right' | 'middle'>();
  private pressedKeys = new Map<string, { key: string; code: string; keyCode: number }>();
  private lastPointer = { x: 0, y: 0 };
  private disposed = false;

  constructor(opts: SeatCdpDriverOptions) {
    this.seatId = opts.seatId;
    this.seatInstanceId = opts.seatInstanceId;
    this.wc = opts.webContents;
    this.dbg = opts.webContents.debugger;
    this.arbiter = opts.arbiter;
    this.isUrlAllowedForNavigate = opts.isUrlAllowedForNavigate;
    this.onAgentCursor = opts.onAgentCursor;
    this.preClickGate = opts.preClickGate;
  }

  markDisposed(): void {
    this.disposed = true;
  }

  private assertNotDisposed(): void {
    if (this.disposed || this.wc.isDestroyed() || !this.dbg.isAttached()) {
      throw new ActionExecutionError('INTERNAL_ERROR', `Seat "${this.seatId}" debugger unavailable`);
    }
  }

  private async sendCdp<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 8000,
  ): Promise<T> {
    this.assertNotDisposed();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const res = await Promise.race([
        this.dbg.sendCommand(method, params) as Promise<T>,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new ActionExecutionError('INTERNAL_ERROR', `CDP timeout (${timeoutMs}ms): ${method}`)),
            timeoutMs,
          );
          timer.unref?.();
        }),
      ]);
      return res;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async evalInIsolatedWorld<T>(expression: string, timeoutMs = 5000): Promise<T> {
    const frameTree = await this.sendCdp<{ frameTree: { frame: { id: string } } }>(
      'Page.getFrameTree',
      {},
      timeoutMs,
    );
    const frameId = frameTree.frameTree.frame.id;
    const world = await this.sendCdp<{ executionContextId: number }>(
      'Page.createIsolatedWorld',
      {
        frameId,
        worldName: OBSERVER_ISOLATED_WORLD,
        grantUniveralAccess: false,
      },
      timeoutMs,
    );
    const evaluated = await this.sendCdp<{
      result?: { value?: T };
      exceptionDetails?: { text?: string };
    }>(
      'Runtime.evaluate',
      {
        contextId: world.executionContextId,
        expression,
        returnByValue: true,
        awaitPromise: true,
      },
      timeoutMs,
    );
    if (evaluated.exceptionDetails) {
      throw new ActionExecutionError(
        'INTERNAL_ERROR',
        `Isolated eval failed: ${evaluated.exceptionDetails.text ?? 'unknown error'}`,
      );
    }
    return evaluated.result?.value as T;
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private assertActLease(
    principalId: string,
    epoch: number,
    docGen?: number,
  ): void {
    const check = this.arbiter.checkActLease(
      this.seatId,
      principalId,
      epoch,
      this.seatInstanceId,
      docGen,
    );
    if (!check.allowed) {
      throw new LeaseRevokedError(check);
    }
  }

  async setFocusEmulation(enabled: boolean): Promise<void> {
    if (this.disposed || this.wc.isDestroyed() || !this.dbg.isAttached()) return;
    await this.sendCdp('Emulation.setFocusEmulationEnabled', { enabled }, 3000);
  }

  /**
   * Captures a sanitized FormSnapshot inside an isolated world (no secret values leave the browser).
   */
  async captureFormSnapshot(docGen: number): Promise<FormSnapshot> {
    const raw = await this.evalInIsolatedWorld<{
      url: string;
      rawControls: RawCollectedControl[];
      redactedCount: number;
      coverage: 'complete' | 'partial';
      note?: string;
      capturedAt: number;
    }>(getBrowserFormCollectorScript(500), 4000);

    const snap = createFormSnapshot({
      url: raw?.url || this.wc.getURL(),
      docGen,
      rawControls: Array.isArray(raw?.rawControls) ? raw.rawControls : [],
      coverage: raw?.coverage ?? 'partial',
      note: raw?.note,
      capturedAt: raw?.capturedAt ?? Date.now(),
    });
    // Preserve redactedCount already counted inside the browser collector
    snap.redactedCount = Math.max(snap.redactedCount, raw?.redactedCount ?? 0);
    return snap;
  }

  /**
   * Executes an Agent `observe` request.
   * Re-checks observation lease AND exact `(epoch, docGen, seatInstanceId)` AFTER EVERY async CDP call
   * so any takeover/handoff/navigation occurring mid-observation discards the late result (Codex P0-2 / #41 #1).
   */
  async observe(principalId: string, want?: ObserveChannel[]): Promise<ObserveResult> {
    const pre = this.arbiter.checkObserveLease(this.seatId, principalId);
    if (!pre.allowed || !pre.snapshot) {
      throw new LeaseRevokedError(pre);
    }

    const startSnap = pre.snapshot;
    const assertSameObserveContext = () => {
      const check = this.arbiter.checkObserveLease(this.seatId, principalId);
      if (!check.allowed || !check.snapshot) {
        throw new LeaseRevokedError(check);
      }
      if (
        check.snapshot.epoch !== startSnap.epoch ||
        check.snapshot.docGen !== startSnap.docGen ||
        check.snapshot.seatInstanceId !== this.seatInstanceId
      ) {
        throw new LeaseRevokedError({
          allowed: false,
          code: 'OBSERVATION_BLOCKED',
          message: `Observation discarded: seat context changed (epoch ${startSnap.epoch}->${check.snapshot.epoch}, docGen ${startSnap.docGen}->${check.snapshot.docGen})`,
          snapshot: check.snapshot,
        });
      }
      return check;
    };

    const channels = new Set<ObserveChannel>(want && want.length > 0 ? want : ['url', 'title', 'forms']);
    const out: ObserveResult = {
      seatId: this.seatId,
      seatInstanceId: this.seatInstanceId,
      epoch: startSnap.epoch,
      docGen: startSnap.docGen,
      state: startSnap.state,
      pendingDelta: pre.pendingDelta ?? null,
    };

    if (channels.has('url')) out.url = sanitizeUrl(this.wc.getURL());
    if (channels.has('title')) out.title = this.wc.getTitle();

    if (channels.has('forms')) {
      const formSnap = await this.captureFormSnapshot(startSnap.docGen);
      assertSameObserveContext();
      out.forms = {
        fields: formSnap.fields,
        coverage: formSnap.coverage,
        redactedCount: formSnap.redactedCount,
        note: formSnap.note,
      };
    }

    if (channels.has('interactive')) {
      const inter = await this.evalInIsolatedWorld<{
        elements: InteractiveElement[];
        truncated: boolean;
        totalFound: number;
      }>(buildInteractiveCollectorScript(80), 4000);
      assertSameObserveContext();
      out.interactive = {
        elements: Array.isArray(inter?.elements) ? inter.elements : [],
        truncated: Boolean(inter?.truncated),
        totalFound: typeof inter?.totalFound === 'number' ? inter.totalFound : 0,
      };
    }

    if (channels.has('ax')) {
      const ax = await this.sendCdp<{ nodes: unknown[] }>('Accessibility.getFullAXTree', { depth: 6 }, 6000);
      assertSameObserveContext();
      out.axSummary = {
        nodeCount: ax.nodes.length,
        truncated: ax.nodes.length > 200,
        nodes: sanitizeAxNodes(ax.nodes, 200),
      };
    }

    if (channels.has('screenshot')) {
      const shot = await this.sendCdp<{ data: string }>(
        'Page.captureScreenshot',
        { format: 'jpeg', quality: 65 },
        6000,
      );
      assertSameObserveContext();
      out.screenshotBase64 = shot.data;
    }

    const post = assertSameObserveContext();
    out.epoch = post.snapshot!.epoch;
    out.docGen = post.snapshot!.docGen;
    out.state = post.snapshot!.state;
    out.pendingDelta = post.pendingDelta ?? null;
    return out;
  }

  private async runPreClickGate(
    candidates: ReadonlyArray<PreClickElementInfo | null | undefined>,
    ctx: { principalId: string; epoch: number; docGen?: number },
    reprobeAfterHold?: () => Promise<ReadonlyArray<PreClickElementInfo | null | undefined>>,
  ): Promise<Array<(outcome: 'delivered' | 'failed') => void>> {
    if (!this.preClickGate) return [];
    const seen = new Set<string>();
    const onDispatchedCallbacks: Array<(outcome: 'delivered' | 'failed') => void> = [];
    const heldApprovedKeys = new Set<string>();
    for (const info of candidates) {
      if (!info) continue;
      const key = preClickInfoKey(info);
      if (seen.has(key)) continue;
      seen.add(key);

      this.assertActLease(ctx.principalId, ctx.epoch, ctx.docGen);
      const gate = await this.preClickGate(info, ctx);
      // Re-validate lease FIRST so Human takeover or mid-HOLD navigation surfaces LeaseRevokedError cleanly
      this.assertActLease(ctx.principalId, ctx.epoch, ctx.docGen);
      if (!gate.allow) {
        throw new ActionExecutionError('ACTION_BLOCKED', gate.reason ?? 'Pre-click approval rejected');
      }
      if (gate.held) {
        heldApprovedKeys.add(key);
      }
      if (gate.onDispatched) {
        onDispatchedCallbacks.push(gate.onDispatched);
      }
    }

    // Anti-TOCTOU re-verification: if we waited for Human approval on a Commit Card, verify the
    // live target element did not mutate underneath the coordinates during the HOLD window.
    if (heldApprovedKeys.size > 0 && reprobeAfterHold) {
      const freshList = await reprobeAfterHold();
      this.assertActLease(ctx.principalId, ctx.epoch, ctx.docGen);
      const freshKeys = new Set<string>();
      for (const f of freshList) {
        if (f) freshKeys.add(preClickInfoKey(f));
      }
      const allMatched =
        freshKeys.size > 0 &&
        [...heldApprovedKeys].every((k) => freshKeys.has(k)) &&
        [...freshKeys].every((k) => seen.has(k));
      if (!allMatched) {
        for (const cb of onDispatchedCallbacks) {
          try { cb('failed'); } catch {}
        }
        throw new ActionExecutionError(
          'ACTION_BLOCKED',
          'Pre-click target mutated during approval window (TOCTOU blocked)',
        );
      }
    }
    return onDispatchedCallbacks;
  }

  /**
   * Executes a single Agent `act` action through the serialized per-seat queue.
   * Re-checks lease before and after EVERY await.
   */
  executeAct(
    principalId: string,
    epoch: number,
    docGen: number | undefined,
    action: ActAction,
  ): Promise<void> {
    return this.enqueue(async () => {
      this.assertActLease(principalId, epoch, docGen);

      switch (action.kind) {
        case 'navigate': {
          const check = this.isUrlAllowedForNavigate(action.url);
          if (!check.ok) {
            throw new ActionExecutionError('ACTION_BLOCKED', check.reason ?? 'Navigation blocked by policy');
          }
          await this.sendCdp('Page.navigate', { url: action.url }, 10_000);
          this.assertActLease(principalId, epoch);
          return;
        }

        case 'click': {
          const btn = action.button ?? 'left';
          const clickCount = action.clickCount ?? 1;
          let onDispatched: Array<(outcome: 'delivered' | 'failed') => void> = [];
          if (this.preClickGate) {
            const probed = await this.evalInIsolatedWorld<PreClickElementInfo | null>(
              buildPreClickProbeScript({ x: action.x, y: action.y }),
              2000,
            );
            this.assertActLease(principalId, epoch, docGen);
            onDispatched = await this.runPreClickGate(
              [probed],
              { principalId, epoch, docGen },
              async () => [
                await this.evalInIsolatedWorld<PreClickElementInfo | null>(
                  buildPreClickProbeScript({ x: action.x, y: action.y }),
                  1500,
                ),
              ],
            );
          }

          this.lastPointer = { x: action.x, y: action.y };
          this.onAgentCursor?.({
            visible: true,
            x: action.x,
            y: action.y,
            badge: 'Agent',
            actionText: '点击页面交互',
            pulse: true,
          });
          let dispatched = false;
          try {
            await this.sendCdp('Input.dispatchMouseEvent', {
              type: 'mouseMoved',
              x: action.x,
              y: action.y,
            });
            this.assertActLease(principalId, epoch, docGen);

            this.pressedButtons.add(btn);
            await this.sendCdp('Input.dispatchMouseEvent', {
              type: 'mousePressed',
              x: action.x,
              y: action.y,
              button: btn,
              clickCount,
            });
            this.assertActLease(principalId, epoch, docGen);

            await this.sendCdp('Input.dispatchMouseEvent', {
              type: 'mouseReleased',
              x: action.x,
              y: action.y,
              button: btn,
              clickCount,
            });
            this.pressedButtons.delete(btn);
            dispatched = true;
          } finally {
            for (const cb of onDispatched) {
              try { cb(dispatched ? 'delivered' : 'failed'); } catch {}
            }
          }
          return;
        }

        case 'click_selector': {
          const pt = await this.evalInIsolatedWorld<{
            ok: boolean;
            x?: number;
            y?: number;
            label?: string;
            error?: string;
          }>(
            `(() => {
              let el;
              try { el = document.querySelector(${JSON.stringify(action.selector)}); } catch (e) {
                return { ok: false, error: 'Invalid selector' };
              }
              if (!el) return { ok: false, error: 'Element not found' };
              el.scrollIntoView({ block: 'center', inline: 'center' });
              const r = el.getBoundingClientRect();
              if (r.width <= 0 || r.height <= 0) return { ok: false, error: 'Element has zero size' };
              const lbl = (el.id || (el.textContent || '').trim()).slice(0, 24);
              return { ok: true, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), label: lbl };
            })()`,
          );
          this.assertActLease(principalId, epoch, docGen);
          if (!pt?.ok || pt.x === undefined || pt.y === undefined) {
            throw new ActionExecutionError('INVALID_TARGET', pt?.error ?? 'Selector target unavailable');
          }

          let onDispatched: Array<(outcome: 'delivered' | 'failed') => void> = [];
          if (this.preClickGate) {
            const probed = await this.evalInIsolatedWorld<{
              pointInfo: PreClickElementInfo | null;
              selectorInfo: PreClickElementInfo | null;
            }>(buildDualPreClickProbeScript(action.selector, pt.x, pt.y), 2000);
            this.assertActLease(principalId, epoch, docGen);
            onDispatched = await this.runPreClickGate(
              [probed?.pointInfo, probed?.selectorInfo],
              { principalId, epoch, docGen },
              async () => {
                const again = await this.evalInIsolatedWorld<{
                  pointInfo: PreClickElementInfo | null;
                  selectorInfo: PreClickElementInfo | null;
                }>(buildDualPreClickProbeScript(action.selector, pt.x!, pt.y!), 1500);
                return [again?.pointInfo, again?.selectorInfo];
              },
            );
          }

          this.lastPointer = { x: pt.x, y: pt.y };
          this.onAgentCursor?.({
            visible: true,
            x: pt.x,
            y: pt.y,
            badge: 'Agent',
            actionText: `点击 ${friendlyTargetLabel(pt.label || action.selector)}`,
            pulse: true,
          });
          let dispatched = false;
          try {
            await this.sendCdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y });
            this.assertActLease(principalId, epoch, docGen);
            this.pressedButtons.add('left');
            await this.sendCdp('Input.dispatchMouseEvent', {
              type: 'mousePressed',
              x: pt.x,
              y: pt.y,
              button: 'left',
              clickCount: 1,
            });
            this.assertActLease(principalId, epoch, docGen);
            await this.sendCdp('Input.dispatchMouseEvent', {
              type: 'mouseReleased',
              x: pt.x,
              y: pt.y,
              button: 'left',
              clickCount: 1,
            });
            this.pressedButtons.delete('left');
            dispatched = true;
          } finally {
            for (const cb of onDispatched) {
              try { cb(dispatched ? 'delivered' : 'failed'); } catch {}
            }
          }
          return;
        }

        case 'fill_field': {
          if (!action.stableKey && !action.selector) {
            throw new ActionExecutionError('INVALID_TARGET', 'fill_field requires stableKey or selector');
          }
          const res = await this.evalInIsolatedWorld<{
            ok: boolean;
            blocked?: boolean;
            needsCdpInsertText?: boolean;
            error?: string;
            actual?: string;
            rect?: { x: number; y: number } | null;
            fieldHint?: string;
          }>(buildFillFieldScript(action.selector, action.stableKey, action.value));
          this.assertActLease(principalId, epoch, docGen);
          if (!res?.ok) {
            throw new ActionExecutionError(
              res?.blocked ? 'ACTION_BLOCKED' : 'INVALID_TARGET',
              res?.error ?? 'fill_field failed',
            );
          }
          if (res.rect) {
            this.lastPointer = res.rect;
            this.onAgentCursor?.({
              visible: true,
              x: res.rect.x,
              y: res.rect.y,
              badge: 'Agent',
              actionText: `正在填写 ${friendlyTargetLabel(res.fieldHint || action.selector)}…`,
              pulse: true,
            });
          }
          if (res.needsCdpInsertText) {
            if (action.value.length === 0) {
              const bsSpec = { key: 'Backspace', code: 'Backspace', keyCode: 8 };
              this.pressedKeys.set('Backspace', bsSpec);
              await this.sendCdp('Input.dispatchKeyEvent', {
                type: 'keyDown',
                key: 'Backspace',
                code: 'Backspace',
                windowsVirtualKeyCode: 8,
              });
              this.assertActLease(principalId, epoch, docGen);
              await this.sendCdp('Input.dispatchKeyEvent', {
                type: 'keyUp',
                key: 'Backspace',
                code: 'Backspace',
                windowsVirtualKeyCode: 8,
              });
              this.pressedKeys.delete('Backspace');
            } else {
              await this.sendCdp('Input.insertText', { text: action.value });
            }
            this.assertActLease(principalId, epoch, docGen);
          }
          return;
        }

        case 'hover': {
          this.lastPointer = { x: action.x, y: action.y };
          this.onAgentCursor?.({
            visible: true,
            x: action.x,
            y: action.y,
            badge: 'Agent',
            actionText: '悬停查看元素',
            pulse: false,
          });
          await this.sendCdp('Input.dispatchMouseEvent', {
            type: 'mouseMoved',
            x: action.x,
            y: action.y,
          });
          this.assertActLease(principalId, epoch, docGen);
          return;
        }

        case 'drag': {
          const steps = Math.max(2, Math.min(40, Math.round(action.steps ?? 12)));
          let onDispatched: Array<(outcome: 'delivered' | 'failed') => void> = [];
          if (this.preClickGate) {
            const probed = await this.evalInIsolatedWorld<{
              fromInfo: PreClickElementInfo | null;
              toInfo: PreClickElementInfo | null;
            }>(buildDualPointPreClickProbeScript(action.fromX, action.fromY, action.toX, action.toY), 2000);
            this.assertActLease(principalId, epoch, docGen);
            onDispatched = await this.runPreClickGate(
              [probed?.fromInfo, probed?.toInfo],
              { principalId, epoch, docGen },
              async () => {
                const again = await this.evalInIsolatedWorld<{
                  fromInfo: PreClickElementInfo | null;
                  toInfo: PreClickElementInfo | null;
                }>(buildDualPointPreClickProbeScript(action.fromX, action.fromY, action.toX, action.toY), 1500);
                return [again?.fromInfo, again?.toInfo];
              },
            );
          }

          this.lastPointer = { x: action.fromX, y: action.fromY };
          this.onAgentCursor?.({
            visible: true,
            x: action.fromX,
            y: action.fromY,
            badge: 'Agent',
            actionText: '正在拖拽画布 / 元素…',
            pulse: true,
          });
          let dispatched = false;
          try {
            await this.sendCdp('Input.dispatchMouseEvent', {
              type: 'mouseMoved',
              x: action.fromX,
              y: action.fromY,
            });
            this.assertActLease(principalId, epoch, docGen);

            this.pressedButtons.add('left');
            await this.sendCdp('Input.dispatchMouseEvent', {
              type: 'mousePressed',
              x: action.fromX,
              y: action.fromY,
              button: 'left',
              clickCount: 1,
            });
            this.assertActLease(principalId, epoch, docGen);

            for (let i = 1; i <= steps; i++) {
              const t = i / steps;
              const nx = Math.round(action.fromX + (action.toX - action.fromX) * t);
              const ny = Math.round(action.fromY + (action.toY - action.fromY) * t);
              this.lastPointer = { x: nx, y: ny };
              this.onAgentCursor?.({
                visible: true,
                x: nx,
                y: ny,
                badge: 'Agent',
                actionText: '正在拖拽画布 / 元素…',
                pulse: false,
              });
              await this.sendCdp('Input.dispatchMouseEvent', {
                type: 'mouseMoved',
                x: nx,
                y: ny,
                button: 'left',
                buttons: 1,
              });
              await new Promise((r) => setTimeout(r, 16));
              this.assertActLease(principalId, epoch, docGen);
            }

            await this.sendCdp('Input.dispatchMouseEvent', {
              type: 'mouseReleased',
              x: action.toX,
              y: action.toY,
              button: 'left',
              clickCount: 1,
            });
            this.pressedButtons.delete('left');
            dispatched = true;
          } finally {
            for (const cb of onDispatched) {
              try { cb(dispatched ? 'delivered' : 'failed'); } catch {}
            }
          }
          return;
        }

        case 'select_option': {
          if (!action.stableKey && !action.selector) {
            throw new ActionExecutionError('INVALID_TARGET', 'select_option requires stableKey or selector');
          }
          const res = await this.evalInIsolatedWorld<{
            ok: boolean;
            blocked?: boolean;
            error?: string;
            actual?: string;
            rect?: { x: number; y: number } | null;
            fieldHint?: string;
          }>(buildSelectOptionScript(action.selector, action.stableKey, action.value));
          this.assertActLease(principalId, epoch, docGen);
          if (!res?.ok) {
            throw new ActionExecutionError(
              res?.blocked ? 'ACTION_BLOCKED' : 'INVALID_TARGET',
              res?.error ?? 'select_option failed',
            );
          }
          if (res.rect) {
            this.lastPointer = res.rect;
            this.onAgentCursor?.({
              visible: true,
              x: res.rect.x,
              y: res.rect.y,
              badge: 'Agent',
              actionText: `选择下拉选项 ${friendlyTargetLabel(res.fieldHint || action.selector)}`,
              pulse: true,
            });
          }
          return;
        }

        case 'history': {
          if (action.direction === 'back') {
            if (this.wc.navigationHistory.canGoBack()) {
              this.wc.navigationHistory.goBack();
            }
          } else if (action.direction === 'forward') {
            if (this.wc.navigationHistory.canGoForward()) {
              this.wc.navigationHistory.goForward();
            }
          } else if (action.direction === 'reload') {
            this.wc.reload();
          }
          this.assertActLease(principalId, epoch);
          return;
        }

        case 'wait_for': {
          if (!action.selector && !action.text) {
            throw new ActionExecutionError('INVALID_TARGET', 'wait_for requires selector or text');
          }
          const timeoutMs = Math.max(100, Math.min(15_000, Math.round(action.timeoutMs ?? 5000)));
          const deadline = Date.now() + timeoutMs;
          const expr = `(() => {
            const sel = ${JSON.stringify(action.selector ?? null)};
            const txt = ${JSON.stringify(action.text ?? null)};
            let selOk = true;
            if (sel) {
              try {
                const el = document.querySelector(sel);
                if (!el) selOk = false;
                else {
                  const r = el.getBoundingClientRect ? el.getBoundingClientRect() : { width: 1, height: 1 };
                  selOk = r.width > 0 && r.height > 0;
                }
              } catch {
                selOk = false;
              }
            }
            let txtOk = true;
            if (txt) {
              const bodyText = document.body ? (document.body.innerText || document.body.textContent || '') : '';
              txtOk = bodyText.includes(txt);
            }
            return selOk && txtOk;
          })()`;

          while (true) {
            this.assertActLease(principalId, epoch, docGen);
            const matched = await this.evalInIsolatedWorld<boolean>(expr, Math.min(2000, timeoutMs));
            this.assertActLease(principalId, epoch, docGen);
            if (matched) return;
            if (Date.now() >= deadline) {
              throw new ActionExecutionError(
                'INVALID_TARGET',
                `wait_for timed out after ${timeoutMs}ms (selector=${action.selector ?? 'none'}, text=${action.text ?? 'none'})`,
              );
            }
            await new Promise((r) => setTimeout(r, 150));
          }
        }

        case 'type': {
          await this.sendCdp('Input.insertText', { text: action.text });
          this.assertActLease(principalId, epoch, docGen);
          return;
        }

        case 'press_key': {
          const mods = modifierBitmask(action.modifiers as KeyModifier[] | undefined);
          const hasAccelMod = (mods & (2 | 4)) !== 0; // Control (2) or Meta (4)
          let onDispatched: Array<(outcome: 'delivered' | 'failed') => void> = [];
          if (
            this.preClickGate &&
            (action.key === 'Enter' || action.key === ' ' || action.key === 'Space')
          ) {
            const normalizedKey = action.key === 'Space' ? ' ' : action.key;
            const activeInfo = await this.evalInIsolatedWorld<PreClickElementInfo | null>(
              buildActiveElementPreClickProbeScript(normalizedKey, hasAccelMod),
              1500,
            );
            this.assertActLease(principalId, epoch, docGen);
            if (activeInfo) {
              onDispatched = await this.runPreClickGate(
                [activeInfo],
                { principalId, epoch, docGen },
                async () => [
                  await this.evalInIsolatedWorld<PreClickElementInfo | null>(
                    buildActiveElementPreClickProbeScript(normalizedKey, hasAccelMod),
                    1500,
                  ),
                ],
              );
            }
          }

          const known = KEY_CODES[action.key];
          const code = known?.code ?? (action.key.length === 1 ? `Key${action.key.toUpperCase()}` : action.key);
          const keyCode = known?.keyCode ?? (action.key.length === 1 ? action.key.toUpperCase().charCodeAt(0) : 0);
          const text = known?.text ?? (action.key.length === 1 && mods === 0 ? action.key : undefined);

          const keySpec = { key: action.key, code, keyCode };
          let dispatched = false;
          try {
            this.pressedKeys.set(code, keySpec);
            await this.sendCdp('Input.dispatchKeyEvent', {
              type: 'keyDown',
              key: action.key,
              code,
              windowsVirtualKeyCode: keyCode,
              modifiers: mods,
              ...(text ? { text } : {}),
            });
            this.assertActLease(principalId, epoch, docGen);
            await this.sendCdp('Input.dispatchKeyEvent', {
              type: 'keyUp',
              key: action.key,
              code,
              windowsVirtualKeyCode: keyCode,
              modifiers: mods,
            });
            this.pressedKeys.delete(code);
            dispatched = true;
          } finally {
            for (const cb of onDispatched) {
              try { cb(dispatched ? 'delivered' : 'failed'); } catch {}
            }
          }
          return;
        }

        case 'scroll': {
          this.lastPointer = { x: action.x, y: action.y };
          const isHoverInspect = action.deltaX === 0 && action.deltaY === 0;
          this.onAgentCursor?.({
            visible: true,
            x: action.x,
            y: action.y,
            badge: 'Agent',
            actionText: isHoverInspect ? '正在核对报价（随时点击金额框接管）' : '滚动浏览页面',
            pulse: false,
          });
          if (isHoverInspect) {
            await this.sendCdp('Input.dispatchMouseEvent', {
              type: 'mouseMoved',
              x: action.x,
              y: action.y,
            });
          } else {
            await this.sendCdp('Input.dispatchMouseEvent', {
              type: 'mouseWheel',
              x: action.x,
              y: action.y,
              deltaX: action.deltaX,
              deltaY: action.deltaY,
            });
          }
          this.assertActLease(principalId, epoch, docGen);
          return;
        }
      }
    });
  }

  /**
   * Releases any Agent-held mouse buttons and keys during preemption sanitization.
   * Runs inside the serialized queue so it strictly follows any in-flight CDP call.
   */
  sanitizeAfterPreemption(): Promise<void> {
    return this.enqueue(async () => {
      if (this.disposed || this.wc.isDestroyed() || !this.dbg.isAttached()) return;
      for (const btn of [...this.pressedButtons]) {
        try {
          await this.sendCdp('Input.dispatchMouseEvent', {
            type: 'mouseReleased',
            x: this.lastPointer.x,
            y: this.lastPointer.y,
            button: btn,
            clickCount: 1,
          }, 1500);
        } catch {
          // Best-effort sanitization
        }
        this.pressedButtons.delete(btn);
      }
      for (const [code, spec] of [...this.pressedKeys.entries()]) {
        try {
          await this.sendCdp('Input.dispatchKeyEvent', {
            type: 'keyUp',
            key: spec.key,
            code: spec.code,
            windowsVirtualKeyCode: spec.keyCode,
            modifiers: 0,
          }, 1500);
        } catch {
          // Best-effort sanitization
        }
        this.pressedKeys.delete(code);
      }
    });
  }

  /**
   * Replays the intercepted human first gesture into the seat WebContents.
   * Validates epoch & focusSeq inside the serialized queue before dispatching.
   */
  replayHumanGesture(
    input: MembraneInputEvent,
    expectedEpoch: number,
    expectedFocusSeq: number,
  ): Promise<boolean> {
    return this.enqueue(async () => {
      const snap = this.arbiter.getSnapshot(this.seatId);
      if (
        !snap ||
        snap.state !== 'TakingOver' ||
        snap.epoch !== expectedEpoch ||
        snap.globalFocusSeq !== expectedFocusSeq
      ) {
        return false;
      }

      const mods = modifierBitmask(input.modifiers);
      if (input.kind === 'wheel') {
        await this.sendCdp('Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          x: input.x,
          y: input.y,
          deltaX: input.deltaX ?? 0,
          deltaY: input.deltaY ?? 0,
          modifiers: mods,
        }, 3000);
        return true;
      }

      const btn = input.button ?? 'left';
      const clickCount = Math.max(1, input.clickCount ?? 1);
      await this.sendCdp('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: input.x,
        y: input.y,
        modifiers: mods,
      }, 3000);
      await this.sendCdp('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: input.x,
        y: input.y,
        button: btn,
        clickCount,
        modifiers: mods,
      }, 3000);
      await this.sendCdp('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: input.x,
        y: input.y,
        button: btn,
        clickCount,
        modifiers: mods,
      }, 3000);
      return true;
    });
  }
}
