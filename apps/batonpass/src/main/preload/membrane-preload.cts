import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('__batonpassMembrane', {
  sendInput(payload: unknown) {
    ipcRenderer.send('batonpass:membrane:input', payload);
  },
  onAgentCursor(cb: (payload: unknown) => void) {
    ipcRenderer.on('batonpass:membrane:cursor', (_ev, payload) => cb(payload));
  },
});
