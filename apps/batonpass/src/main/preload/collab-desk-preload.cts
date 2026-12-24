import { contextBridge, ipcRenderer } from 'electron';

// Human-only trusted Host Collaboration Desk preload bridge (M1–M3; ZERO MCP exposure, sandboxed)
contextBridge.exposeInMainWorld('__batonpassCollabDesk', {
  async getState() {
    const res = await ipcRenderer.invoke('batonpass:collab:invoke', { action: 'get_state' });
    return res && typeof res === 'object' && 'state' in res ? res.state : res;
  },
  invoke(payload: Record<string, unknown>) {
    const safePayload =
      payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
    return ipcRenderer.invoke('batonpass:collab:invoke', safePayload);
  },
  onState(cb: (state: unknown) => void) {
    const listener = (_event: Electron.IpcRendererEvent, state: unknown) => {
      cb(state);
    };
    ipcRenderer.on('batonpass:collab:state', listener);
    return () => {
      ipcRenderer.removeListener('batonpass:collab:state', listener);
    };
  },
});
