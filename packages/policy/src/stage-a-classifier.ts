import type {
  PreClickElementInfo,
  PreClickRiskAssessment,
  RiskLevel,
} from '@batonpass/protocol';

const NON_CLICK_INPUT_TYPES = new Set([
  'text',
  'search',
  'email',
  'url',
  'tel',
  'number',
  'password',
  'date',
  'datetime-local',
  'month',
  'week',
  'time',
  'color',
  'range',
  'checkbox',
  'radio',
  'hidden',
]);

/**
 * High-impact destructive / financial / irreversible security verbs (R4).
 * Evaluated BEFORE any safe read-only exclusion so deceptive labels like
 * "Cancel and Delete Account" can never bypass Stage A approval.
 */
const R4_EN_RE =
  /\b(delete|remove|destroy|purge|wipe|erase|terminate|revoke|pay|checkout|check\s+out|purchase|buy|place\s+order|order\s+now|submit\s+order|transfer|wire|withdraw|deploy|merge|approve|grant)\b/i;

const R4_ZH_KEYWORDS = [
  '删除',
  '移除',
  '清空',
  '注销',
  '销毁',
  '撤销授权',
  '支付',
  '付款',
  '下单',
  '购买',
  '结算',
  '转账',
  '提现',
  '部署',
  '合并',
  '批准',
  '授权',
];

/**
 * External communication / state mutation verbs (R3).
 */
const R3_EN_RE =
  /\b(submit|send|publish|post|comment|reply|confirm|invite|share|create\s+issue|create\s+pull|save\s+changes)\b/i;

const R3_ZH_KEYWORDS = [
  '确认提交',
  '提交',
  '发送',
  '发布',
  '发表',
  '评论',
  '回复',
  '邀请',
  '分享',
];

/**
 * Clean read-only phrases that legitimately contain words like `comment`, `post`, or `order`
 * (e.g. "View 12 comments", "Show comments", "Order history", "Sort order") — ONLY exempts
 * when no R4 destructive/financial verb is present!
 */
const SAFE_READONLY_PHRASE_RE =
  /^(?:(?:(?:view|show|hide|read|load|see|expand|collapse|open|my|all|recent|sort|filter(?:\s+by)?)\s+(?:\d+\s+)?|\d+\s+)(?:comments?|posts?|replies|orders?)|order\s+history)$/i;

const SAFE_READONLY_EXACT_EN_RE =
  /^(?:search|find|filter|apply\s+filters?|sort|view|show(?:\s+more|\s+less)?|hide|close|cancel|dismiss|next(?:\s+page)?|prev(?:ious)?(?:\s+page)?|back|forward|reload|refresh|log\s*in|sign\s*in|learn\s+more|read\s+more|details|preview|copy|reset(?:\s+filters?)?|clear\s+filters?)$/i;

const SAFE_READONLY_EXACT_ZH_RE =
  /^(?:搜索|查找|筛选|过滤|应用筛选|排序|查看|查看更多|显示|隐藏|展开|收起|取消|关闭|下一页|上一页|返回|前进|刷新|登录|登入|了解更多|查看详情|预览|复制|重置筛选)$/;

function collapseWs(raw: string | undefined): string {
  return (raw ?? '').replace(/\s+/g, ' ').trim();
}

function buildDisplayAction(info: PreClickElementInfo): string {
  const candidate =
    collapseWs(info.text) ||
    collapseWs(info.ariaLabel) ||
    collapseWs(info.title) ||
    collapseWs(info.name) ||
    (info.tag || 'element').toLowerCase();
  return candidate.slice(0, 80);
}

function isSafeReadOnlyLabel(normalizedText: string): boolean {
  if (!normalizedText) return false;
  if (SAFE_READONLY_EXACT_EN_RE.test(normalizedText)) return true;
  if (SAFE_READONLY_EXACT_ZH_RE.test(normalizedText)) return true;
  if (SAFE_READONLY_PHRASE_RE.test(normalizedText)) return true;
  // Also allow simple "Search <noun>" / "Filter <noun>" / "搜索..." ONLY when no risky keyword exists
  if (/^(?:search|filter|view|show|查看|搜索|筛选)\b/i.test(normalizedText)) {
    return true;
  }
  return false;
}

/**
 * Stage A generic pre-click risk classifier for `open-web` Agent clicks.
 * Runs synchronously (<1 ms) on read-only DOM element metadata prior to dispatching
 * real CDP clicks so destructive/external-effect actions on ANY website enter the
 * trusted Commit Card flow without per-site selectors.
 */
export function assessPreClickRisk(info: PreClickElementInfo): PreClickRiskAssessment {
  const tag = (info.tag ?? '').trim().toLowerCase();
  const inputType = (info.inputType ?? '').trim().toLowerCase();
  const role = (info.role ?? '').trim().toLowerCase();
  const displayAction = buildDisplayAction(info);

  // 1. Focusing non-submit form inputs (`<textarea>`, `<select>`, `<input type="text">`, etc.)
  //    never submits a side-effect action on click.
  if (
    tag === 'textarea' ||
    tag === 'select' ||
    (tag === 'input' && NON_CLICK_INPUT_TYPES.has(inputType || 'text'))
  ) {
    return {
      risky: false,
      risk: 'R0',
      reason: 'non_submit_input_focus',
      displayAction,
    };
  }

  const labelParts = [
    collapseWs(info.text),
    collapseWs(info.ariaLabel),
    collapseWs(info.title),
  ].filter(Boolean);
  // Icon-only buttons often identify intent solely via `name` (e.g. `name="delete"` or `name="delete_item"`)
  const fallbackName =
    labelParts.length === 0 ? collapseWs(info.name).replace(/[_-]+/g, ' ').trim() : '';
  const combinedLabel = labelParts.length > 0 ? labelParts.join(' ') : fallbackName;
  const primaryLabel = labelParts[0] ?? fallbackName;

  // 2. Check R4 destructive / financial / security keywords FIRST (cannot be bypassed by safe prefix like "Cancel and Delete")
  const r4En = R4_EN_RE.exec(combinedLabel);
  if (r4En) {
    return {
      risky: true,
      risk: 'R4',
      reason: 'destructive_or_financial_action',
      matchedKeyword: r4En[1]!.toLowerCase(),
      displayAction,
    };
  }
  for (const kw of R4_ZH_KEYWORDS) {
    if (combinedLabel.includes(kw)) {
      return {
        risky: true,
        risk: 'R4',
        reason: 'destructive_or_financial_action',
        matchedKeyword: kw,
        displayAction,
      };
    }
  }
  // Standalone "Order" button (e.g. `<button>Order</button>`), excluding "Order history" / "My orders" / "Sort order"
  if (
    /\border\b/i.test(combinedLabel) &&
    !SAFE_READONLY_PHRASE_RE.test(combinedLabel) &&
    !isSafeReadOnlyLabel(combinedLabel)
  ) {
    return {
      risky: true,
      risk: 'R4',
      reason: 'destructive_or_financial_action',
      matchedKeyword: 'order',
      displayAction,
    };
  }

  // 3. Clean read-only phrases (e.g. "View 12 comments", "Show comments", "Search", "Cancel", "Sign in", "搜索", "下一页")
  if (combinedLabel && isSafeReadOnlyLabel(combinedLabel)) {
    // Double-check no explicit Chinese R3 verb was appended (e.g. "查看并提交")
    const hasZhR3 = R3_ZH_KEYWORDS.some((kw) => combinedLabel.includes(kw));
    const hasEnR3 =
      !SAFE_READONLY_PHRASE_RE.test(combinedLabel) && R3_EN_RE.test(combinedLabel);
    if (!hasZhR3 && !hasEnR3) {
      return {
        risky: false,
        risk: 'R0',
        reason: 'safe_readonly_control',
        displayAction,
      };
    }
  }

  // 4. Check R3 external communication / submission keywords
  const r3En = R3_EN_RE.exec(combinedLabel);
  if (r3En) {
    return {
      risky: true,
      risk: 'R3',
      reason: 'external_side_effect_action',
      matchedKeyword: r3En[1]!.toLowerCase(),
      displayAction,
    };
  }
  for (const kw of R3_ZH_KEYWORDS) {
    if (combinedLabel.includes(kw)) {
      return {
        risky: true,
        risk: 'R3',
        reason: 'external_side_effect_action',
        matchedKeyword: kw,
        displayAction,
      };
    }
  }

  // 5. Generic HTML form submit control inside a `<form>` (when not already excluded as a safe read-only action like Search/Filter/Log in)
  const isFormSubmitControl =
    info.isInsideForm &&
    ((tag === 'input' && inputType === 'submit') ||
      (tag === 'button' && (!inputType || inputType === 'submit')) ||
      (role === 'button' && inputType === 'submit'));

  if (isFormSubmitControl) {
    if (primaryLabel && isSafeReadOnlyLabel(primaryLabel)) {
      return {
        risky: false,
        risk: 'R0',
        reason: 'safe_readonly_form_action',
        displayAction,
      };
    }
    const risk: RiskLevel = 'R3';
    return {
      risky: true,
      risk,
      reason: 'form_submit_button',
      matchedKeyword: 'submit',
      displayAction,
    };
  }

  return {
    risky: false,
    risk: 'R0',
    reason: 'non_risky_click',
    displayAction,
  };
}
