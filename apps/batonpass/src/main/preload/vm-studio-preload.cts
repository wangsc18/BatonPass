import { contextBridge, ipcRenderer } from 'electron';

// Human-only trusted VM Studio preload bridge (zero MCP exposure, zero token access, #107)
contextBridge.exposeInMainWorld('__batonpassVmStudio', {
  getState() {
    return ipcRenderer.invoke('batonpass:vm:invoke', { action: 'get_state' });
  },
  refreshPreflight(fetchRestoreInfo = false) {
    return ipcRenderer.invoke('batonpass:vm:invoke', {
      action: 'refresh_preflight',
      fetchRestoreInfo: Boolean(fetchRestoreInfo),
    });
  },
  setStorageDir(storageDir: string) {
    return ipcRenderer.invoke('batonpass:vm:invoke', {
      action: 'set_storage_dir',
      storageDir,
    });
  },
  setVmConfig(config: {
    preset?: 'eco' | 'balanced' | 'performance';
    cpuCount?: number;
    memoryGb?: number;
    diskGb?: number;
  }) {
    return ipcRenderer.invoke('batonpass:vm:invoke', {
      action: 'vm.set_config',
      ...(config.preset ? { preset: config.preset } : {}),
      ...(typeof config.cpuCount === 'number' ? { cpuCount: config.cpuCount } : {}),
      ...(typeof config.memoryGb === 'number' ? { memoryGb: config.memoryGb } : {}),
      ...(typeof config.diskGb === 'number' ? { diskGb: config.diskGb } : {}),
    });
  },
  setAudioConfig(config: { audioOutputEnabled?: boolean; microphoneEnabled?: boolean }) {
    return ipcRenderer.invoke('batonpass:vm:invoke', {
      action: 'set_audio_config',
      ...(typeof config.audioOutputEnabled === 'boolean'
        ? { audioOutputEnabled: config.audioOutputEnabled }
        : {}),
      ...(typeof config.microphoneEnabled === 'boolean'
        ? { microphoneEnabled: config.microphoneEnabled }
        : {}),
    });
  },
  openMicSettings() {
    return ipcRenderer.invoke('batonpass:vm:invoke', { action: 'open_mic_settings' });
  },
  vmRestart() {
    return ipcRenderer.invoke('batonpass:vm:invoke', { action: 'vm_restart' });
  },
  pickLocalIpsw() {
    return ipcRenderer.invoke('batonpass:vm:invoke', { action: 'pick_local_ipsw' });
  },
  startInstall(localIpswPath?: string) {
    return ipcRenderer.invoke('batonpass:vm:invoke', {
      action: 'start_install',
      ...(localIpswPath ? { localIpswPath } : {}),
    });
  },
  cancelInstall() {
    return ipcRenderer.invoke('batonpass:vm:invoke', { action: 'cancel_install' });
  },
  vmStart() {
    return ipcRenderer.invoke('batonpass:vm:invoke', { action: 'vm_start' });
  },
  vmPause() {
    return ipcRenderer.invoke('batonpass:vm:invoke', { action: 'vm_pause' });
  },
  vmResume() {
    return ipcRenderer.invoke('batonpass:vm:invoke', { action: 'vm_resume' });
  },
  vmSuspend() {
    return ipcRenderer.invoke('batonpass:vm:invoke', { action: 'vm_suspend' });
  },
  vmStop(force = false) {
    return ipcRenderer.invoke('batonpass:vm:invoke', {
      action: 'vm_stop',
      force: Boolean(force),
    });
  },
  vmWindowMode(mode: 'full' | 'mini' | 'hidden') {
    return ipcRenderer.invoke('batonpass:vm:invoke', {
      action: 'vm_window_mode',
      mode,
    });
  },
  vmReveal() {
    return ipcRenderer.invoke('batonpass:vm:invoke', { action: 'vm_reveal' });
  },
  createVmSnapshot(opts?: { label?: string; isGolden?: boolean }) {
    return ipcRenderer.invoke('batonpass:vm:invoke', {
      action: 'vm.snapshot_create',
      ...(typeof opts?.label === 'string' ? { label: opts.label } : {}),
      ...(typeof opts?.isGolden === 'boolean' ? { isGolden: opts.isGolden } : {}),
    });
  },
  restoreVmSnapshot(snapshotId: string) {
    return ipcRenderer.invoke('batonpass:vm:invoke', {
      action: 'vm.snapshot_restore',
      snapshotId,
    });
  },
  deleteVmSnapshot(snapshotId: string) {
    return ipcRenderer.invoke('batonpass:vm:invoke', {
      action: 'vm.snapshot_delete',
      snapshotId,
    });
  },
  expandVmDisk(targetDiskGb: number) {
    return ipcRenderer.invoke('batonpass:vm:invoke', {
      action: 'vm.expand_disk',
      targetDiskGb,
    });
  },
  relocateVmRecovery() {
    return ipcRenderer.invoke('batonpass:vm:invoke', {
      action: 'vm.relocate_recovery',
    });
  },
  copyDiskResizeCommand() {
    return ipcRenderer.invoke('batonpass:vm:invoke', {
      action: 'vm.copy_disk_resize_cmd',
    });
  },
  dismissDiskExpandGuide() {
    return ipcRenderer.invoke('batonpass:vm:invoke', {
      action: 'vm.dismiss_disk_expand_guide',
    });
  },
  sendClipboardToGuest() {
    return ipcRenderer.invoke('batonpass:vm:invoke', {
      action: 'vm.send_clipboard_to_guest',
    });
  },
  pickAndAddFolder(defaultMode: 'ro' | 'rw' = 'ro') {
    return ipcRenderer.invoke('batonpass:vm:invoke', {
      action: 'pick_and_add_folder',
      mode: defaultMode === 'rw' ? 'rw' : 'ro',
    });
  },
  setFolderMode(id: string, mode: 'ro' | 'rw') {
    return ipcRenderer.invoke('batonpass:vm:invoke', {
      action: 'set_folder_mode',
      id,
      mode: mode === 'rw' ? 'rw' : 'ro',
    });
  },
  setFolderEnabled(id: string, enabled: boolean) {
    return ipcRenderer.invoke('batonpass:vm:invoke', {
      action: 'set_folder_enabled',
      id,
      enabled: Boolean(enabled),
    });
  },
  removeFolder(id: string) {
    return ipcRenderer.invoke('batonpass:vm:invoke', {
      action: 'remove_folder',
      id,
    });
  },
  createSnapshot(id: string, label?: string) {
    return ipcRenderer.invoke('batonpass:vm:invoke', {
      action: 'create_snapshot',
      id,
      ...(label ? { label } : {}),
    });
  },
  previewRestore(id: string) {
    return ipcRenderer.invoke('batonpass:vm:invoke', {
      action: 'preview_restore',
      id,
    });
  },
  restoreSnapshot(id: string, snapshotId: string) {
    return ipcRenderer.invoke('batonpass:vm:invoke', {
      action: 'restore_snapshot',
      id,
      snapshotId,
    });
  },
  getFolderHandoffBrief(grantId?: string) {
    return ipcRenderer.invoke('batonpass:vm:invoke', {
      action: 'vm.folder_handoff_brief',
      ...(typeof grantId === 'string' && grantId ? { grantId } : {}),
    });
  },
  copyFolderHandoffBrief(opts?: { grantId?: string; markSynced?: boolean }) {
    return ipcRenderer.invoke('batonpass:vm:invoke', {
      action: 'vm.folder_handoff_copy',
      ...(typeof opts?.grantId === 'string' && opts.grantId ? { grantId: opts.grantId } : {}),
      markSynced: Boolean(opts?.markSynced),
    });
  },
  onState(cb: (payload: unknown) => void) {
    ipcRenderer.on('batonpass:vm:state', (_ev, payload) => cb(payload));
  },
  onCommand(cb: (cmd: unknown) => void) {
    ipcRenderer.on('batonpass:vm:command', (_ev, cmd) => cb(cmd));
  },
});
