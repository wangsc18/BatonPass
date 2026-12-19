import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('__batonpassCommit', {
  decide(decisionInput: unknown) {
    ipcRenderer.send('batonpass:commit:decision', decisionInput);
  },
  onTransaction(cb: (payload: unknown) => void) {
    ipcRenderer.on('batonpass:commit:tx', (_ev, payload) => cb(payload));
  },
});
