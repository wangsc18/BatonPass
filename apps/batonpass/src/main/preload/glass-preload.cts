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
      | 'focus_active_ask'
      | 'send_clipboard'
      | 'start_vm'
      | 'pause_vm'
      | 'resume_vm'
      | 'suspend_vm'
      | 'stop_vm'
      | 'restart_vm'
      | 'detach_vm'
      | 'redock_vm'
      | 'toggle_microphone'
      | 'takeover'
      | 'handoff'
      | 'spatial_tool_steer'
      | 'spatial_tool_allow'
      | 'spatial_tool_deny'
      | 'spatial_clear'
      | 'membrane_drop_picker'
      | 'open_timeline'
      | 'toggle_process_tree'
      | 'open_process_tree'
      | 'exit_process_tree'
      | 'mark_here'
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
  // Stage 5B-UX: Host-only inline Process Tree IPC (shares strict batonpass:timeline:invoke gate; 0 MCP exposure)
  vmTreeForkAndSwitch(
    nodeId: string,
    opts?: { label?: string; instruction?: string; returnToDesktop?: boolean },
  ) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'fork_and_switch',
      nodeId,
      ...(typeof opts?.label === 'string' && opts.label.trim()
        ? { label: opts.label.trim().slice(0, 80) }
        : {}),
      ...(typeof opts?.instruction === 'string' && opts.instruction.trim()
        ? { instruction: opts.instruction.trim().slice(0, 200) }
        : {}),
      ...(typeof opts?.returnToDesktop === 'boolean'
        ? { returnToDesktop: opts.returnToDesktop }
        : {}),
    });
  },
  vmTreeSwitchBranch(
    branchId: string,
    opts?: { nodeId?: string; instruction?: string; returnToDesktop?: boolean },
  ) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'switch_branch',
      branchId,
      ...(typeof opts?.nodeId === 'string' && opts.nodeId.trim()
        ? { nodeId: opts.nodeId.trim() }
        : {}),
      ...(typeof opts?.instruction === 'string' && opts.instruction.trim()
        ? { instruction: opts.instruction.trim().slice(0, 200) }
        : {}),
      ...(typeof opts?.returnToDesktop === 'boolean'
        ? { returnToDesktop: opts.returnToDesktop }
        : {}),
    });
  },
  vmTreeCompareNodes(nodeId: string, targetNodeId?: string | 'live') {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'compare_nodes',
      nodeId,
      ...(typeof targetNodeId === 'string' && targetNodeId.trim()
        ? { targetNodeId: targetNodeId.trim() }
        : {}),
    });
  },
  vmTreeMarkHere(opts?: { label?: string; note?: string; sealOnNextSave?: boolean }) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'mark_here',
      ...(typeof opts?.label === 'string' && opts.label.trim()
        ? { label: opts.label.trim().slice(0, 80) }
        : {}),
      ...(typeof opts?.note === 'string' && opts.note.trim()
        ? { note: opts.note.trim().slice(0, 240) }
        : {}),
      ...(typeof opts?.sealOnNextSave === 'boolean'
        ? { sealOnNextSave: opts.sealOnNextSave }
        : {}),
    });
  },
  vmTreeSelectViewNode(nodeId: string | null) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'select_view_node',
      nodeId: typeof nodeId === 'string' && nodeId.trim() ? nodeId.trim() : null,
    });
  },
  vmTreeToggleStar(nodeId: string) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'toggle_star',
      nodeId,
    });
  },
  vmTreeToggleReject(nodeId: string) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'toggle_reject',
      nodeId,
    });
  },
  vmTreeCreateCheckpoint(label?: string) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'create_checkpoint',
      ...(typeof label === 'string' && label.trim() ? { label: label.trim().slice(0, 64) } : {}),
    });
  },
  vmTreeSetRecording(enabled: boolean) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'set_recording',
      enabled: Boolean(enabled),
    });
  },
  vmTreeSetThumbnails(enabled: boolean) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'set_tree_thumbnails',
      enabled: Boolean(enabled),
    });
  },
  vmTreeExportJsonl() {
    return ipcRenderer.invoke('batonpass:timeline:invoke', { action: 'export_jsonl' });
  },
  vmTreeAcknowledgeRecovery() {
    return ipcRenderer.invoke('batonpass:timeline:invoke', { action: 'acknowledge_recovery' });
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
