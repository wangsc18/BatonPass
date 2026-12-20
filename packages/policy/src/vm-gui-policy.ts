import type {
  VmCommandRiskLevel,
  VmGuiClickProbe,
  VmGuiRiskAssessment,
  VmGuiRiskDecision,
} from '@batonpass/protocol';

const CALCULATOR_APP_RE = /^(?:calculator|计算器)$/i;
const CALCULATOR_BUNDLE_IDS = new Set(['com.apple.calculator']);

const CALCULATOR_SAFE_LABEL_RE =
  /^(?:[0-9]|00|\.|,|\+|-|−|×|\*|÷|\/|%|=|±|c|ac|ce|mc|mr|m\+|m-|clear|all\s+clear|equals?|plus|minus|multiply|divide|percent|negate|backspace|清除|全部清除|等于|加|减|乘|除|正负|百分比|小数点|退格)$/i;

const HIGH_RISK_SYSTEM_BUNDLE_IDS = new Set([
  'com.apple.securityagent',
  'com.apple.coreservices.uiagent',
  'com.apple.usernotificationcenter',
  'com.apple.keychainaccess',
  'com.apple.passwords',
  'com.apple.localauthentication.uiagent',
]);

const HIGH_RISK_SYSTEM_APP_RE =
  /^(?:securityagent|coreservicesuiagent|usernotificationcenter|keychain\s*access|钥匙串访问|passwords|密码)$/i;

const SYSTEM_SETTINGS_BUNDLE_IDS = new Set([
  'com.apple.systempreferences',
  'com.apple.preferences.security',
]);

const SYSTEM_SETTINGS_APP_RE = /^(?:system\s+settings|system\s+preferences|系统设置|系统偏好设置)$/i;

const SYSTEM_SETTINGS_SECURITY_CONTEXT_RE =
  /\b(?:privacy|security|accessibility|screen\s+recording|full\s+disk\s+access|filevault|touch\s+id|password|profiles?|mdm|login\s+items?|erase|transfer\s+or\s+reset|firewall|gatekeeper|developer\s+tools?)\b|(?:隐私|安全性|辅助功能|录屏|屏幕录制|完全磁盘访问|文件保险箱|密码|描述文件|登录项|抹掉|还原|防火墙|权限|授权|解锁|信任)/i;

const SAFE_DISMISS_EXACT_EN_RE =
  /^(?:cancel|close|back|go\s+back|dismiss|deny|don['’]t\s+allow|do\s+not\s+allow|disallow|decline|reject|not\s+now|later|no|never)$/i;

const SAFE_DISMISS_EXACT_ZH_RE = /^(?:取消|关闭|返回|拒绝|不允许|不信任|暂不|以后|稍后|否)$/;

const SAFE_EXACT_EN_RE =
  /^(?:cancel|close|back|go\s+back|search|find|copy|dismiss|hide|minimize|next|previous|prev|refresh|reload|filter|sort|view|show|details|preview|c|ac|ce|clear|all\s+clear|equals?|=)$/i;

const SAFE_EXACT_ZH_RE =
  /^(?:取消|关闭|返回|搜索|查找|复制|清除|全部清除|等于|隐藏|最小化|下一页|上一页|刷新|筛选|排序|查看|显示|详情|预览)$/;

const SAFE_NEGATED_AUTH_GLOBAL_RE =
  /\b(?:don['’]t\s+allow|do\s+not\s+allow|disallow|not\s+allow|don['’]t\s+trust|do\s+not\s+trust|don['’]t\s+send|don['’]t\s+delete)\b|(?:不允许|不授权|不信任|不发送|不删除)/gi;

const SYSTEM_DIALOG_CONFIRM_EN_RE =
  /\b(?:allow(?:\s+always|\s+once)?|always\s+allow|ok|okay|continue|open(?:\s+anyway)?|unlock|trust|authorize|modify\s+settings|install|remove|erase|reset|approve|use\s+password|grant)\b/i;

const SYSTEM_DIALOG_CONFIRM_ZH_KEYWORDS = [
  '允许',
  '始终允许',
  '好',
  '确定',
  '继续',
  '打开',
  '仍要打开',
  '解锁',
  '信任',
  '授权',
  '修改设置',
  '安装',
  '移除',
  '抹掉',
  '重置',
  '批准',
  '使用密码',
];

const DESTRUCTIVE_EN_RE =
  /\b(?:delete(?:\s+immediately|\s+permanently|\s+account|\s+all)?|move\s+to\s+trash|empty\s+trash|erase(?:\s+all|\s+disk)?|wipe|purge|destroy|uninstall|reset(?:\s+all|\s+settings|\s+mac)?|remove\s+permanently|revoke)\b/i;

const DESTRUCTIVE_ZH_KEYWORDS = [
  '移到废纸篓',
  '移至废纸篓',
  '清空废纸篓',
  '清倒废纸篓',
  '删除',
  '抹掉',
  '重置',
  '卸载',
  '销毁',
  '注销',
  '永久移除',
  '撤销授权',
];

const FINANCIAL_EN_RE =
  /\b(?:pay(?:\s+now)?|purchase|checkout|check\s+out|buy\s+now|place\s+order|confirm\s+order|submit\s+order|transfer|wire|withdraw)\b/i;

const FINANCIAL_ZH_KEYWORDS = [
  '立即支付',
  '确认付款',
  '确认订单',
  '提交订单',
  '支付',
  '付款',
  '下单',
  '购买',
  '结算',
  '转账',
  '提现',
];

const AUTH_EN_RE = /\b(?:allow(?:\s+always|\s+once)?|always\s+allow|authorize|trust|unlock|approve|grant(?:\s+access)?)\b/i;

const AUTH_ZH_KEYWORDS = ['始终允许', '允许', '授权', '信任', '解锁', '批准'];

const EXTERNAL_COMMIT_EN_RE =
  /\b(?:send(?:\s+now|\s+email|\s+message|\s+reply)?|submit|publish|confirm|post\s+(?:comment|reply|now)|deploy|merge)\b/i;

const EXTERNAL_COMMIT_ZH_KEYWORDS = [
  '确认提交',
  '立即发送',
  '发送',
  '提交',
  '发布',
  '发表',
  '确认',
  '部署',
  '合并',
];

const READONLY_TEXT_INPUT_ROLES = new Set([
  'AXTextField',
  'AXTextArea',
  'AXSearchField',
  'AXComboBox',
]);

const SYSTEM_TOGGLE_ROLES = new Set(['AXCheckBox', 'AXSwitch', 'AXRadioButton', 'AXButton']);

function collapseWs(raw: string | null | undefined): string {
  return (raw ?? '').replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function buildControlLabel(probe: VmGuiClickProbe): string {
  const candidate =
    collapseWs(probe.label) ||
    collapseWs(probe.title) ||
    collapseWs(probe.description) ||
    collapseWs(probe.help) ||
    collapseWs(probe.role) ||
    'control';
  return candidate.slice(0, 80);
}

function makeGuiAssessment(
  probe: VmGuiClickProbe,
  decision: VmGuiRiskDecision,
  riskLevel: VmCommandRiskLevel,
  ruleId: string,
  reason: string,
): VmGuiRiskAssessment {
  return {
    decision,
    riskLevel,
    ruleId,
    reason,
    controlLabel: buildControlLabel(probe),
    appName: probe.appName ?? null,
    ...(probe.bounds ? { bounds: probe.bounds } : {}),
  };
}

function isCalculatorApp(appName: string, bundleId: string): boolean {
  return CALCULATOR_BUNDLE_IDS.has(bundleId) || CALCULATOR_APP_RE.test(appName);
}

function isHighRiskSystemProcess(appName: string, bundleId: string): boolean {
  return HIGH_RISK_SYSTEM_BUNDLE_IDS.has(bundleId) || HIGH_RISK_SYSTEM_APP_RE.test(appName);
}

function isSystemSettingsSecurityContext(
  appName: string,
  bundleId: string,
  windowTitle: string,
  combinedLabel: string,
): boolean {
  if (!SYSTEM_SETTINGS_BUNDLE_IDS.has(bundleId) && !SYSTEM_SETTINGS_APP_RE.test(appName)) {
    return false;
  }
  return (
    SYSTEM_SETTINGS_SECURITY_CONTEXT_RE.test(windowTitle) ||
    SYSTEM_SETTINGS_SECURITY_CONTEXT_RE.test(combinedLabel)
  );
}

function isSafeDismissLabel(label: string): boolean {
  return Boolean(label) && (SAFE_DISMISS_EXACT_EN_RE.test(label) || SAFE_DISMISS_EXACT_ZH_RE.test(label));
}

function isSafeGeneralControlLabel(label: string): boolean {
  return Boolean(label) && (SAFE_EXACT_EN_RE.test(label) || SAFE_EXACT_ZH_RE.test(label));
}

/**
 * Native macOS Stage A pre-click risk classifier (`ALLOW` | `HOLD`).
 * Evaluates read-only Accessibility hit-test metadata from `guest.probe_point(x, y)`
 * before dispatching real `click` / `double_click` events into the isolated macOS VM.
 *
 * - Always `HOLD`s password fields (`AXSecureTextField` / `isPasswordField`).
 * - Always `HOLD`s confirmative/toggling actions in macOS security/TCC/Keychain dialogs
 *   (`SecurityAgent`, `CoreServicesUIAgent`, `UserNotificationCenter`, `Keychain Access`,
 *   `Passwords`, and `System Settings` security/privacy panes), while allowing safe dismissal (`Cancel`/`取消`).
 * - Always `HOLD`s high-impact EN/ZH buttons (Send/发送, Pay/支付/付款/Purchase/Checkout,
 *   Delete/删除/Move to Trash/移到废纸篓/Empty Trash/清空废纸篓, Allow/允许/Authorize/授权/Trust/信任/Unlock/解锁,
 *   Submit/提交/Publish/发布/Confirm/确认订单, Erase/抹掉/Reset/重置/Uninstall/卸载).
 * - Explicitly exempts safe everyday controls (Cancel/取消, Close/关闭, Back/返回, Search/搜索,
 *   Copy/复制, Calculator digits and Clear/C/AC/清除/等于) to avoid false positives.
 */
export function assessVmGuiClickRisk(probe: VmGuiClickProbe): VmGuiRiskAssessment {
  const role = collapseWs(probe.role);
  const subrole = collapseWs(probe.subrole);
  const appName = collapseWs(probe.appName);
  const bundleId = collapseWs(probe.bundleId).toLowerCase();
  const windowTitle = collapseWs(probe.windowTitle);

  // 1. Password / secure fields ALWAYS require human approval (never let Agent click/interact silently)
  if (
    probe.isPasswordField === true ||
    role === 'AXSecureTextField' ||
    subrole === 'AXSecureTextField'
  ) {
    return makeGuiAssessment(
      probe,
      'HOLD',
      'high',
      'vm-gui-password-field',
      'Target control is a password or secure input field; requires human approval or direct takeover.',
    );
  }

  if (!probe.found) {
    return makeGuiAssessment(
      probe,
      'ALLOW',
      'low',
      'vm-gui-allow-not-found',
      'No Accessibility control metadata resolved at target coordinates.',
    );
  }

  const labelParts = [
    collapseWs(probe.label),
    collapseWs(probe.title),
    collapseWs(probe.description),
    collapseWs(probe.help),
  ].filter(Boolean);
  const primaryLabel = labelParts[0] ?? '';
  const combinedLabel = labelParts.join(' ');
  // Strip explicit negated phrases ("Don't Allow", "不允许", etc.) instead of short-circuiting the whole control,
  // so real help text ("选择允许或不允许") or deceptive combos ("Delete" + "Don't allow undo") cannot suppress HOLD!
  const effectiveLabel = collapseWs(combinedLabel.replace(SAFE_NEGATED_AUTH_GLOBAL_RE, ' '));

  // 2. High-risk macOS system security processes & System Settings security/privacy panes
  const inHighRiskSystemProc = isHighRiskSystemProcess(appName, bundleId);
  const inSecuritySettings = isSystemSettingsSecurityContext(
    appName,
    bundleId,
    windowTitle,
    combinedLabel,
  );

  if (inHighRiskSystemProc || inSecuritySettings) {
    if (isSafeDismissLabel(primaryLabel) || isSafeDismissLabel(combinedLabel)) {
      return makeGuiAssessment(
        probe,
        'ALLOW',
        'low',
        'vm-gui-allow-safe-dismiss',
        `Dismissing system dialog via "${primaryLabel || combinedLabel}" is allowed.`,
      );
    }
    const isConfirmative =
      SYSTEM_DIALOG_CONFIRM_EN_RE.test(effectiveLabel) ||
      SYSTEM_DIALOG_CONFIRM_ZH_KEYWORDS.some((kw) => effectiveLabel.includes(kw));
    if (
      inHighRiskSystemProc &&
      (isConfirmative || SYSTEM_TOGGLE_ROLES.has(role))
    ) {
      return makeGuiAssessment(
        probe,
        'HOLD',
        'high',
        'vm-gui-system-security-dialog',
        `Clicking "${buildControlLabel(probe)}" in macOS security process "${appName || bundleId}" requires human approval.`,
      );
    }
    if (
      inSecuritySettings &&
      (isConfirmative || role === 'AXCheckBox' || role === 'AXSwitch')
    ) {
      return makeGuiAssessment(
        probe,
        'HOLD',
        'high',
        'vm-gui-system-security-dialog',
        `Modifying System Settings security/privacy control "${buildControlLabel(probe)}" requires human approval.`,
      );
    }
  }

  // 3. Calculator safe keys exemption (digits, operators, C/AC/Clear/清除/等于)
  if (
    isCalculatorApp(appName, bundleId) &&
    primaryLabel &&
    CALCULATOR_SAFE_LABEL_RE.test(primaryLabel)
  ) {
    return makeGuiAssessment(
      probe,
      'ALLOW',
      'low',
      'vm-gui-allow-calculator',
      `Calculator button "${primaryLabel}" is a safe local control.`,
    );
  }

  // 4. Focusing a regular non-password text input (`AXTextField`, `AXTextArea`, `AXSearchField`, `AXComboBox`)
  //    never commits an external/destructive action on click.
  if (READONLY_TEXT_INPUT_ROLES.has(role)) {
    return makeGuiAssessment(
      probe,
      'ALLOW',
      'low',
      'vm-gui-allow-text-input-focus',
      `Focusing non-password ${role} does not commit a side effect.`,
    );
  }

  // 5. High-impact destructive / irreversible verbs (evaluated BEFORE general safe words to stop "Cancel and Delete")
  const destEn = DESTRUCTIVE_EN_RE.exec(effectiveLabel);
  if (destEn) {
    return makeGuiAssessment(
      probe,
      'HOLD',
      'high',
      'vm-gui-destructive-action',
      `Destructive control "${buildControlLabel(probe)}" (matched "${destEn[0]}") requires human approval.`,
    );
  }
  for (const kw of DESTRUCTIVE_ZH_KEYWORDS) {
    if (effectiveLabel.includes(kw)) {
      return makeGuiAssessment(
        probe,
        'HOLD',
        'high',
        'vm-gui-destructive-action',
        `Destructive control "${buildControlLabel(probe)}" (matched "${kw}") requires human approval.`,
      );
    }
  }

  // 6. Financial / payment / purchase verbs
  const finEn = FINANCIAL_EN_RE.exec(effectiveLabel);
  if (finEn) {
    return makeGuiAssessment(
      probe,
      'HOLD',
      'high',
      'vm-gui-financial-action',
      `Financial/payment control "${buildControlLabel(probe)}" (matched "${finEn[0]}") requires human approval.`,
    );
  }
  for (const kw of FINANCIAL_ZH_KEYWORDS) {
    if (effectiveLabel.includes(kw)) {
      return makeGuiAssessment(
        probe,
        'HOLD',
        'high',
        'vm-gui-financial-action',
        `Financial/payment control "${buildControlLabel(probe)}" (matched "${kw}") requires human approval.`,
      );
    }
  }

  // 7. Authorization / permission / trust / unlock verbs (on effectiveLabel with negated phrases stripped)
  const authEn = AUTH_EN_RE.exec(effectiveLabel);
  if (authEn) {
    return makeGuiAssessment(
      probe,
      'HOLD',
      'high',
      'vm-gui-auth-action',
      `Authorization/permission control "${buildControlLabel(probe)}" (matched "${authEn[0]}") requires human approval.`,
    );
  }
  for (const kw of AUTH_ZH_KEYWORDS) {
    if (effectiveLabel.includes(kw)) {
      return makeGuiAssessment(
        probe,
        'HOLD',
        'high',
        'vm-gui-auth-action',
        `Authorization/permission control "${buildControlLabel(probe)}" (matched "${kw}") requires human approval.`,
      );
    }
  }

  // 8. Safe general controls exact exemption (Cancel/取消, Close/关闭, Back/返回, Search/搜索, Copy/复制, C/AC/清除/等于)
  if (
    (isSafeGeneralControlLabel(primaryLabel) &&
      !EXTERNAL_COMMIT_EN_RE.test(effectiveLabel) &&
      !EXTERNAL_COMMIT_ZH_KEYWORDS.some((kw) => effectiveLabel.includes(kw))) ||
    isSafeDismissLabel(combinedLabel)
  ) {
    return makeGuiAssessment(
      probe,
      'ALLOW',
      'low',
      'vm-gui-allow-safe-control',
      `Control "${buildControlLabel(probe)}" is an explicitly exempted safe UI control.`,
    );
  }

  // 9. External communication / submission / publish / confirm verbs
  const extEn = EXTERNAL_COMMIT_EN_RE.exec(effectiveLabel);
  if (extEn) {
    return makeGuiAssessment(
      probe,
      'HOLD',
      'medium',
      'vm-gui-external-commit',
      `External/commit control "${buildControlLabel(probe)}" (matched "${extEn[0]}") requires human approval.`,
    );
  }
  for (const kw of EXTERNAL_COMMIT_ZH_KEYWORDS) {
    if (effectiveLabel.includes(kw)) {
      return makeGuiAssessment(
        probe,
        'HOLD',
        'medium',
        'vm-gui-external-commit',
        `External/commit control "${buildControlLabel(probe)}" (matched "${kw}") requires human approval.`,
      );
    }
  }

  return makeGuiAssessment(
    probe,
    'ALLOW',
    'low',
    'vm-gui-allow-default',
    'Routine local macOS UI interaction.',
  );
}
