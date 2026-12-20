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
  onState(cb: (payload: unknown) => void) {
    ipcRenderer.on('batonpass:timeline:state', (_ev, payload) => cb(payload));
  },
});
