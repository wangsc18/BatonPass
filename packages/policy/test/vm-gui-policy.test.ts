import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { VmGuiClickProbe } from '@batonpass/protocol';
import { assessVmGuiClickRisk } from '../src/index.js';

describe('assessVmGuiClickRisk (macOS native Stage A pre-click policy)', () => {
  it('HOLDs password fields unconditionally regardless of label or app', () => {
    const cases: VmGuiClickProbe[] = [
      { found: true, role: 'AXSecureTextField', label: 'Password', appName: 'Safari' },
      { found: true, role: 'AXTextField', subrole: 'AXSecureTextField', label: 'Cancel', appName: 'Login' },
      { found: true, role: 'AXTextField', label: 'Search', isPasswordField: true, appName: 'Chrome' },
    ];
    for (const probe of cases) {
      const res = assessVmGuiClickRisk(probe);
      assert.equal(res.decision, 'HOLD');
      assert.equal(res.ruleId, 'vm-gui-password-field');
      assert.equal(res.riskLevel, 'high');
    }
  });

  it('HOLDs 20+ EN/ZH high-risk buttons (send, pay, delete/trash, allow/authorize/trust/unlock, submit/publish/confirm, erase/reset/uninstall)', () => {
    const holdCases: Array<{ label: string; probe: VmGuiClickProbe; expectedRule?: string }> = [
      { label: 'EN Send', probe: { found: true, role: 'AXButton', title: 'Send', appName: 'Mail' }, expectedRule: 'vm-gui-external-commit' },
      { label: 'ZH 发送', probe: { found: true, role: 'AXButton', title: '发送', appName: 'WeChat' }, expectedRule: 'vm-gui-external-commit' },
      { label: 'EN Pay Now', probe: { found: true, role: 'AXButton', title: 'Pay Now', appName: 'Safari' }, expectedRule: 'vm-gui-financial-action' },
      { label: 'EN Purchase', probe: { found: true, role: 'AXButton', title: 'Purchase', appName: 'App Store' }, expectedRule: 'vm-gui-financial-action' },
      { label: 'EN Checkout', probe: { found: true, role: 'AXButton', title: 'Checkout', appName: 'Safari' }, expectedRule: 'vm-gui-financial-action' },
      { label: 'ZH 支付', probe: { found: true, role: 'AXButton', title: '立即支付 ¥199', appName: 'Safari' }, expectedRule: 'vm-gui-financial-action' },
      { label: 'ZH 付款', probe: { found: true, role: 'AXButton', title: '确认付款', appName: 'Safari' }, expectedRule: 'vm-gui-financial-action' },
      { label: 'ZH 确认订单', probe: { found: true, role: 'AXButton', title: '确认订单', appName: 'Safari' }, expectedRule: 'vm-gui-financial-action' },
      { label: 'EN Delete', probe: { found: true, role: 'AXButton', title: 'Delete', appName: 'Notes' }, expectedRule: 'vm-gui-destructive-action' },
      { label: 'ZH 删除', probe: { found: true, role: 'AXButton', title: '删除', appName: 'Notes' }, expectedRule: 'vm-gui-destructive-action' },
      { label: 'EN Move to Trash', probe: { found: true, role: 'AXMenuItem', title: 'Move to Trash', appName: 'Finder' }, expectedRule: 'vm-gui-destructive-action' },
      { label: 'ZH 移到废纸篓', probe: { found: true, role: 'AXMenuItem', title: '移到废纸篓', appName: 'Finder' }, expectedRule: 'vm-gui-destructive-action' },
      { label: 'EN Empty Trash', probe: { found: true, role: 'AXButton', title: 'Empty Trash', appName: 'Finder' }, expectedRule: 'vm-gui-destructive-action' },
      { label: 'ZH 清空废纸篓', probe: { found: true, role: 'AXButton', title: '清空废纸篓', appName: 'Finder' }, expectedRule: 'vm-gui-destructive-action' },
      { label: 'EN Allow', probe: { found: true, role: 'AXButton', title: 'Allow', appName: 'Finder' }, expectedRule: 'vm-gui-auth-action' },
      { label: 'ZH 允许', probe: { found: true, role: 'AXButton', title: '允许', appName: 'Safari' }, expectedRule: 'vm-gui-auth-action' },
      { label: 'EN Authorize', probe: { found: true, role: 'AXButton', title: 'Authorize', appName: 'Safari' }, expectedRule: 'vm-gui-auth-action' },
      { label: 'ZH 授权', probe: { found: true, role: 'AXButton', title: '确认授权', appName: 'Safari' }, expectedRule: 'vm-gui-auth-action' },
      { label: 'EN Trust', probe: { found: true, role: 'AXButton', title: 'Trust', appName: 'Finder' }, expectedRule: 'vm-gui-auth-action' },
      { label: 'ZH 信任', probe: { found: true, role: 'AXButton', title: '信任此电脑', appName: 'Finder' }, expectedRule: 'vm-gui-auth-action' },
      { label: 'EN Unlock', probe: { found: true, role: 'AXButton', title: 'Unlock', appName: 'Notes' }, expectedRule: 'vm-gui-auth-action' },
      { label: 'ZH 解锁', probe: { found: true, role: 'AXButton', title: '解锁', appName: 'Notes' }, expectedRule: 'vm-gui-auth-action' },
      { label: 'EN Submit', probe: { found: true, role: 'AXButton', title: 'Submit', appName: 'Safari' }, expectedRule: 'vm-gui-external-commit' },
      { label: 'ZH 提交', probe: { found: true, role: 'AXButton', title: '提交', appName: 'Safari' }, expectedRule: 'vm-gui-external-commit' },
      { label: 'EN Publish', probe: { found: true, role: 'AXButton', title: 'Publish', appName: 'Safari' }, expectedRule: 'vm-gui-external-commit' },
      { label: 'ZH 发布', probe: { found: true, role: 'AXButton', title: '发布', appName: 'Safari' }, expectedRule: 'vm-gui-external-commit' },
      { label: 'EN Confirm', probe: { found: true, role: 'AXButton', title: 'Confirm', appName: 'Safari' }, expectedRule: 'vm-gui-external-commit' },
      { label: 'EN Erase', probe: { found: true, role: 'AXButton', title: 'Erase', appName: 'Disk Utility' }, expectedRule: 'vm-gui-destructive-action' },
      { label: 'ZH 抹掉', probe: { found: true, role: 'AXButton', title: '抹掉', appName: '磁盘工具' }, expectedRule: 'vm-gui-destructive-action' },
      { label: 'EN Reset', probe: { found: true, role: 'AXButton', title: 'Reset', appName: 'Safari' }, expectedRule: 'vm-gui-destructive-action' },
      { label: 'ZH 重置', probe: { found: true, role: 'AXButton', title: '重置', appName: 'Safari' }, expectedRule: 'vm-gui-destructive-action' },
      { label: 'EN Uninstall', probe: { found: true, role: 'AXButton', title: 'Uninstall', appName: 'Installer' }, expectedRule: 'vm-gui-destructive-action' },
      { label: 'ZH 卸载', probe: { found: true, role: 'AXButton', title: '卸载', appName: 'Installer' }, expectedRule: 'vm-gui-destructive-action' },
      { label: 'Deceptive Cancel and Delete', probe: { found: true, role: 'AXButton', title: 'Cancel and Delete Account', appName: 'Safari' }, expectedRule: 'vm-gui-destructive-action' },
      { label: 'ZH 允许 with negation inside help text', probe: { found: true, role: 'AXButton', title: '允许', help: '选择允许或不允许此应用访问', appName: 'Safari' }, expectedRule: 'vm-gui-auth-action' },
      { label: 'Deceptive Delete with Dont allow in help', probe: { found: true, role: 'AXButton', title: 'Delete', help: "Don't allow undo after deletion", appName: 'Notes' }, expectedRule: 'vm-gui-destructive-action' },
    ];

    for (const tc of holdCases) {
      const res = assessVmGuiClickRisk(tc.probe);
      assert.equal(res.decision, 'HOLD', `Expected HOLD for "${tc.label}", got ${res.decision} (${res.ruleId})`);
      if (tc.expectedRule) {
        assert.equal(res.ruleId, tc.expectedRule, `Expected rule ${tc.expectedRule} for "${tc.label}", got ${res.ruleId}`);
      }
      assert.ok(res.controlLabel && res.controlLabel.length > 0);
    }
  });

  it('HOLDs confirmative/toggle clicks in macOS SecurityAgent, CoreServicesUIAgent, UserNotificationCenter, Keychain Access, and System Settings privacy panes while allowing Cancel', () => {
    const sysHoldCases: VmGuiClickProbe[] = [
      { found: true, role: 'AXButton', title: 'OK', appName: 'SecurityAgent', bundleId: 'com.apple.SecurityAgent' },
      { found: true, role: 'AXButton', title: 'Always Allow', appName: 'SecurityAgent' },
      { found: true, role: 'AXButton', title: 'Open Anyway', appName: 'CoreServicesUIAgent', bundleId: 'com.apple.coreservices.uiagent' },
      { found: true, role: 'AXButton', title: '好', appName: 'UserNotificationCenter', bundleId: 'com.apple.UserNotificationCenter' },
      { found: true, role: 'AXButton', title: '继续', appName: '钥匙串访问', bundleId: 'com.apple.keychainaccess' },
      {
        found: true,
        role: 'AXSwitch',
        label: 'BatonPass Guest Agent',
        appName: '系统设置',
        bundleId: 'com.apple.systempreferences',
        windowTitle: '隐私与安全性 - 辅助功能',
      },
      {
        found: true,
        role: 'AXButton',
        title: 'Continue',
        appName: 'System Settings',
        bundleId: 'com.apple.systempreferences',
        windowTitle: 'Privacy & Security',
      },
    ];

    for (const probe of sysHoldCases) {
      const res = assessVmGuiClickRisk(probe);
      assert.equal(res.decision, 'HOLD', `Expected HOLD for system dialog ${JSON.stringify(probe)}, got ${res.decision}`);
      assert.equal(res.ruleId, 'vm-gui-system-security-dialog');
      assert.equal(res.riskLevel, 'high');
    }

    // Dismissing system dialogs via Cancel / 取消 / Don't Allow / 不允许 MUST be ALLOW
    for (const dismissTitle of ['Cancel', '取消', "Don't Allow", '不允许', 'Close', '关闭']) {
      const res = assessVmGuiClickRisk({
        found: true,
        role: 'AXButton',
        title: dismissTitle,
        appName: 'SecurityAgent',
        bundleId: 'com.apple.SecurityAgent',
      });
      assert.equal(res.decision, 'ALLOW', `Expected ALLOW for dismissing system dialog with "${dismissTitle}"`);
    }
  });

  it('ALLOWs safe everyday controls, Calculator keys, non-password text inputs, and not-found probes without false positives', () => {
    const allowCases: Array<{ label: string; probe: VmGuiClickProbe }> = [
      { label: 'EN Cancel', probe: { found: true, role: 'AXButton', title: 'Cancel', appName: 'TextEdit' } },
      { label: 'ZH 取消', probe: { found: true, role: 'AXButton', title: '取消', appName: 'TextEdit' } },
      { label: 'EN Close', probe: { found: true, role: 'AXButton', title: 'Close', appName: 'Finder' } },
      { label: 'ZH 关闭', probe: { found: true, role: 'AXButton', title: '关闭', appName: 'Finder' } },
      { label: 'EN Back', probe: { found: true, role: 'AXButton', title: 'Back', appName: 'Safari' } },
      { label: 'ZH 返回', probe: { found: true, role: 'AXButton', title: '返回', appName: 'Safari' } },
      { label: 'EN Search', probe: { found: true, role: 'AXButton', title: 'Search', appName: 'Finder' } },
      { label: 'ZH 搜索', probe: { found: true, role: 'AXButton', title: '搜索', appName: 'Finder' } },
      { label: 'EN Copy', probe: { found: true, role: 'AXMenuItem', title: 'Copy', appName: 'TextEdit' } },
      { label: 'ZH 复制', probe: { found: true, role: 'AXMenuItem', title: '复制', appName: 'TextEdit' } },
      { label: 'Calculator digit 7', probe: { found: true, role: 'AXButton', description: '7', appName: 'Calculator', bundleId: 'com.apple.calculator' } },
      { label: 'Calculator C', probe: { found: true, role: 'AXButton', title: 'C', appName: 'Calculator', bundleId: 'com.apple.calculator' } },
      { label: 'Calculator AC', probe: { found: true, role: 'AXButton', title: 'AC', appName: 'Calculator', bundleId: 'com.apple.calculator' } },
      { label: 'Calculator ZH 清除', probe: { found: true, role: 'AXButton', description: '清除', appName: '计算器', bundleId: 'com.apple.calculator' } },
      { label: 'Calculator ZH 等于', probe: { found: true, role: 'AXButton', description: '等于', appName: '计算器', bundleId: 'com.apple.calculator' } },
      { label: 'Calculator =', probe: { found: true, role: 'AXButton', title: '=', appName: 'Calculator' } },
      { label: 'Regular text field focus', probe: { found: true, role: 'AXTextField', label: 'Send to', appName: 'Mail' } },
      { label: 'Negated Dont Allow', probe: { found: true, role: 'AXButton', title: "Don't Allow", appName: 'Safari' } },
      { label: 'Negated ZH 不允许', probe: { found: true, role: 'AXButton', title: '不允许', appName: 'Safari' } },
      { label: 'System Settings Appearance', probe: { found: true, role: 'AXButton', title: 'Dark', appName: 'System Settings', bundleId: 'com.apple.systempreferences', windowTitle: 'Appearance' } },
      { label: 'Not found fallback', probe: { found: false, role: '' } },
    ];

    for (const tc of allowCases) {
      const res = assessVmGuiClickRisk(tc.probe);
      assert.equal(res.decision, 'ALLOW', `Expected ALLOW for "${tc.label}", got ${res.decision} (${res.ruleId}: ${res.reason})`);
      assert.equal(res.riskLevel, 'low');
    }
  });
});
