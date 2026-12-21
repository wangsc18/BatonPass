import { contextBridge, ipcRenderer } from 'electron';

// Human-only trusted Operation Timeline & Synchronized Rewind preload bridge (zero MCP exposure, zero token/hostPath access, Wave 4 #271)
contextBridge.exposeInMainWorld('__batonpassTimeline', {
  getState() {
    return ipcRenderer.invoke('batonpass:timeline:invoke', { action: 'get_state' });
  },
  refresh() {
    return ipcRenderer.invoke('batonpass:timeline:invoke', { action: 'refresh' });
  },
  createCheckpoint(label?: string) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'create_checkpoint',
      ...(typeof label === 'string' && label.trim() ? { label: label.trim().slice(0, 64) } : {}),
    });
  },
  setRecording(enabled: boolean) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'set_recording',
      enabled: Boolean(enabled),
    });
  },
  setTreeThumbnails(enabled: boolean) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'set_tree_thumbnails',
      enabled: Boolean(enabled),
    });
  },
  rewind(checkpointId: string, instruction?: string) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'rewind',
      checkpointId,
      ...(typeof instruction === 'string' && instruction.trim()
        ? { instruction: instruction.trim().slice(0, 200) }
        : {}),
    });
  },
  exportJsonl() {
    return ipcRenderer.invoke('batonpass:timeline:invoke', { action: 'export_jsonl' });
  },
  acknowledgeRecovery() {
    return ipcRenderer.invoke('batonpass:timeline:invoke', { action: 'acknowledge_recovery' });
  },
  markHere(opts?: { label?: string; note?: string; sealOnNextSave?: boolean }) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'mark_here',
      ...(typeof opts?.label === 'string' && opts.label.trim()
        ? { label: opts.label.trim().slice(0, 80) }
        : {}),
      ...(typeof opts?.note === 'string' && opts.note.trim()
        ? { note: opts.note.trim().slice(0, 240) }
        : {}),
      ...(typeof opts?.sealOnNextSave === 'boolean' ? { sealOnNextSave: opts.sealOnNextSave } : {}),
    });
  },
  selectViewNode(nodeId: string | null) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'select_view_node',
      nodeId: typeof nodeId === 'string' && nodeId.trim() ? nodeId.trim() : null,
    });
  },
  forkBranch(nodeId: string, label?: string) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'fork_branch',
      nodeId,
      ...(typeof label === 'string' && label.trim() ? { label: label.trim().slice(0, 80) } : {}),
    });
  },
  forkAndSwitch(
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
  switchBranch(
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
  compareNodes(nodeId: string, targetNodeId?: string | 'live') {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'compare_nodes',
      nodeId,
      ...(typeof targetNodeId === 'string' && targetNodeId.trim()
        ? { targetNodeId: targetNodeId.trim() }
        : {}),
    });
  },
  toggleStar(nodeId: string) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'toggle_star',
      nodeId,
    });
  },
  toggleReject(nodeId: string) {
    return ipcRenderer.invoke('batonpass:timeline:invoke', {
      action: 'toggle_reject',
      nodeId,
    });
  },
  takeoverLive() {
    return ipcRenderer.invoke('batonpass:timeline:invoke', { action: 'takeover_live' });
  },
  onState(cb: (payload: unknown) => void) {
    ipcRenderer.on('batonpass:timeline:state', (_ev, payload) => cb(payload));
  },
});
