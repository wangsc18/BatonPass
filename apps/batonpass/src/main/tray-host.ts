import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { clipboard, Menu, nativeImage, Tray, type MenuItemConstructorOptions } from 'electron';
import type { SeatPolicyMode, VmWindowMode } from '@batonpass/protocol';
import { deriveTrayDisplay, type TraySeatSummary } from './tray-state.js';
import type { GlassDisplayMode } from './window-mode.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export interface BatonPassTrayHostOptions {
  initialSummary: TraySeatSummary;
  mcpConfigJson: string;
  onSetDisplayMode: (mode: GlassDisplayMode) => void;
  onToggleGlassPinned?: (pinned: boolean) => void;
  onNewTab: (url?: string) => void;
  onShowMacosTab?: () => void;
  onOpenVmStudio?: () => void;
  onVmQuickAction?: (action: 'pause' | 'resume' | 'mini' | 'full' | 'suspend') => void;
  onSwitchPolicyMode: (mode: SeatPolicyMode) => void;
  onRestart: () => void;
  onQuit: () => void;
}

/**
 * macOS menu-bar resident Tray controller (strictly OS human surface; unreachable by Agent/MCP).
 * Enabled ONLY in `--app` mode (coexists with the macOS Dock icon).
 */
export class BatonPassTrayHost {
  private readonly tray: Tray;
  private readonly opts: BatonPassTrayHostOptions;
  private summary: TraySeatSummary;
  private disposed = false;

  constructor(opts: BatonPassTrayHostOptions) {
    this.opts = opts;
    this.summary = opts.initialSummary;

    const iconPath = path.join(__dirname, '..', 'ui', 'tray-iconTemplate.png');
    const icon = nativeImage.createFromPath(iconPath);
    if (!icon.isEmpty()) {
      icon.setTemplateImage(true);
    } else {
      console.error(`[batonpass:tray] Warning: failed to load tray template icon at "${iconPath}"`);
    }

    this.tray = new Tray(icon);
    this.tray.setIgnoreDoubleClickEvents(true);
    this.update(opts.initialSummary);
  }

  update(next: TraySeatSummary): void {
    if (this.disposed || this.tray.isDestroyed()) return;
    this.summary = next;
    const display = deriveTrayDisplay(next);

    this.tray.setTitle(display.title);
    this.tray.setToolTip(display.tooltip);

    const vmQuickItems: MenuItemConstructorOptions[] = [];
    if (this.opts.onShowMacosTab) {
      vmQuickItems.push({
        label: '🖥 显示虚拟 macOS',
        click: () => this.opts.onShowMacosTab?.(),
      });
    }
    if (this.opts.onOpenVmStudio) {
      vmQuickItems.push({
        label: display.vmMenuLabel,
        click: () => this.opts.onOpenVmStudio?.(),
      });
      if (display.vmChangesLabel) {
        vmQuickItems.push({
          label: display.vmChangesLabel,
          click: () => this.opts.onOpenVmStudio?.(),
        });
      }
      if (display.vmActive && this.opts.onVmQuickAction) {
        const vmWinMode: VmWindowMode = this.summary.vmWindowMode ?? 'full';
        vmQuickItems.push({
          label: '隔离 macOS 快捷控制',
          submenu: [
            {
              label: display.vmPaused ? '▶ 继续运行隔离 macOS' : '⏸ 冻结隔离 macOS',
              click: () => this.opts.onVmQuickAction?.(display.vmPaused ? 'resume' : 'pause'),
            },
            {
              label: vmWinMode === 'mini' ? '🖥 展开隔离 macOS 完整窗口' : '⊟ 隔离 macOS 迷你浮窗',
              click: () => this.opts.onVmQuickAction?.(vmWinMode === 'mini' ? 'full' : 'mini'),
            },
            {
              label: '💤 挂起隔离 macOS（省内存）',
              click: () => this.opts.onVmQuickAction?.('suspend'),
            },
          ],
        });
      }
      vmQuickItems.push({ type: 'separator' });
    }

    const template: MenuItemConstructorOptions[] = [
      { label: display.statusLine, enabled: false },
      { label: display.mcpLine, enabled: false },
      { type: 'separator' },
      ...vmQuickItems,
      {
        label: '显示完整玻璃窗',
        type: 'radio',
        checked: display.fullModeChecked,
        click: () => this.opts.onSetDisplayMode('full'),
      },
      {
        label: '迷你浮窗模式（小窗监控）',
        type: 'radio',
        checked: display.miniModeChecked,
        enabled: display.miniModeEnabled,
        click: () => this.opts.onSetDisplayMode('mini'),
      },
      {
        label: '隐藏到后台（Agent 继续运行）',
        type: 'radio',
        checked: display.hiddenModeChecked,
        enabled: this.summary.pendingHoldCount === 0,
        click: () => this.opts.onSetDisplayMode('hidden'),
      },
      {
        label: '完整玻璃窗始终置顶',
        type: 'checkbox',
        checked: display.glassPinnedChecked,
        click: (menuItem) => this.opts.onToggleGlassPinned?.(Boolean(menuItem.checked)),
      },
      { type: 'separator' },
      {
        label: '新建隔离标签页',
        submenu: [
          { label: '空白标签页', click: () => this.opts.onNewTab() },
          { type: 'separator' },
          { label: 'GitHub', click: () => this.opts.onNewTab('https://github.com/trending') },
          { label: 'Notion', click: () => this.opts.onNewTab('https://www.notion.so') },
          { label: 'Figma', click: () => this.opts.onNewTab('https://www.figma.com/community') },
        ],
      },
      { type: 'separator' },
      {
        label: '安全模式',
        submenu: [
          {
            label: 'Open-Web（默认：任意公网 + Stage A 审批）',
            type: 'radio',
            checked: this.summary.policyMode === 'open-web',
            click: () => {
              if (this.summary.policyMode !== 'open-web') {
                this.opts.onSwitchPolicyMode('open-web');
              }
            },
          },
          {
            label: 'Strict Airlock（严格白名单）',
            type: 'radio',
            checked: this.summary.policyMode === 'strict',
            click: () => {
              if (this.summary.policyMode !== 'strict') {
                this.opts.onSwitchPolicyMode('strict');
              }
            },
          },
        ],
      },
      {
        label: '复制 MCP 配置 JSON',
        click: () => {
          // Human-only OS menu action: copies zero-secret auto-discovery MCP JSON to clipboard
          clipboard.writeText(this.opts.mcpConfigJson);
        },
      },
      { type: 'separator' },
      {
        label: '重启 BatonPass（加载最新编译）',
        click: () => this.opts.onRestart(),
      },
      {
        label: '退出 BatonPass',
        click: () => this.opts.onQuit(),
      },
    ];

    this.tray.setContextMenu(Menu.buildFromTemplate(template));
  }

  destroy(): void {
    if (this.disposed) return;
    this.disposed = true;
    try {
      if (!this.tray.isDestroyed()) {
        this.tray.destroy();
      }
    } catch {}
  }
}
