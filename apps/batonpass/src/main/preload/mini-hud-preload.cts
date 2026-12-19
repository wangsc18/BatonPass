import { contextBridge, ipcRenderer } from 'electron';

// Strictly non-approval Mini-HUD PiP bridge: ZERO approve/reject methods exposed (#100 #3)
contextBridge.exposeInMainWorld('__batonpassMini', {
  expand() {
    ipcRenderer.send('batonpass:mini:action', { action: 'expand' });
  },
  hide() {
    ipcRenderer.send('batonpass:mini:action', { action: 'hide' });
  },
  takeover() {
    ipcRenderer.send('batonpass:mini:action', { action: 'takeover' });
  },
  cycleTab(delta: -1 | 1) {
    ipcRenderer.send('batonpass:mini:action', { action: 'cycle_tab', delta });
  },
  onState(cb: (state: unknown) => void) {
    ipcRenderer.on('batonpass:mini:state', (_ev, state) => cb(state));
  },
  onPreview(cb: (frame: unknown) => void) {
    ipcRenderer.on('batonpass:mini:preview', (_ev, frame) => cb(frame));
  },
  onCursor(cb: (cursor: unknown) => void) {
    ipcRenderer.on('batonpass:mini:cursor', (_ev, cursor) => cb(cursor));
  },
});
