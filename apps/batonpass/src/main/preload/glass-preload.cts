import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('__batonpassGlass', {
  requestTakeover() {
    ipcRenderer.send('batonpass:glass:action', { action: 'takeover' });
  },
  requestHandoff() {
    ipcRenderer.send('batonpass:glass:action', { action: 'handoff' });
  },
  requestClose() {
    ipcRenderer.send('batonpass:glass:action', { action: 'close_window' });
  },
  enterMini() {
    ipcRenderer.send('batonpass:glass:action', { action: 'enter_mini' });
  },
  hideWindow() {
    ipcRenderer.send('batonpass:glass:action', { action: 'hide_window' });
  },
  openVmStudio() {
    ipcRenderer.send('batonpass:glass:action', { action: 'open_vm_studio' });
  },
  selectSurface(surface: 'web' | 'macos') {
    ipcRenderer.send('batonpass:glass:action', { action: 'select_surface', surface });
  },
  vmAction(
    vmAction:
      | 'open_studio'
      | 'open_handoff'
      | 'show_guest_agent_guide'
      | 'send_clipboard'
      | 'start_vm'
      | 'pause_vm'
      | 'resume_vm'
      | 'suspend_vm'
      | 'stop_vm'
      | 'detach_vm'
      | 'redock_vm'
      | 'takeover'
      | 'handoff'
      | 'spatial_tool_steer'
      | 'spatial_tool_allow'
      | 'spatial_tool_deny'
      | 'spatial_clear'
      | 'membrane_drop_picker'
      | 'open_timeline'
      | 'create_checkpoint'
      | 'toggle_trajectory_recording'
      | 'export_trajectory_jsonl',
  ) {
    ipcRenderer.send('batonpass:glass:action', { action: 'vm_action', vmAction });
  },
  openVmMoreMenu(anchor?: { x: number; y: number }) {
    ipcRenderer.send('batonpass:glass:action', {
      action: 'open_vm_more_menu',
      ...(anchor ? { anchor } : {}),
    });
  },
  togglePin() {
    ipcRenderer.send('batonpass:glass:action', { action: 'toggle_pin' });
  },
  switchTab(seatId: string) {
    ipcRenderer.send('batonpass:glass:action', { action: 'switch_tab', seatId });
  },
  closeTab(seatId: string) {
    ipcRenderer.send('batonpass:glass:action', { action: 'close_tab', seatId });
  },
  newTab(url?: string) {
    ipcRenderer.send('batonpass:glass:action', { action: 'new_tab', ...(url ? { url } : {}) });
  },
  history(direction: 'back' | 'forward' | 'reload') {
    ipcRenderer.send('batonpass:glass:action', { action: 'history', direction });
  },
  navigate(url: string) {
    ipcRenderer.send('batonpass:glass:action', { action: 'navigate', url });
  },
  allowHostForSession(host: string) {
    ipcRenderer.send('batonpass:glass:action', { action: 'allow_host_session', host });
  },
  onState(cb: (snapshot: unknown) => void) {
    ipcRenderer.on('batonpass:glass:state', (_ev, snapshot) => cb(snapshot));
  },
});
