import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('__batonpassAsk', {
  decide(decisionInput: {
    askId: string;
    trustedUiNonce: string;
    status: 'answered' | 'takeover' | 'declined';
    selectedOptionId?: string;
    customText?: string;
  }) {
    ipcRenderer.send('batonpass:ask:decision', decisionInput);
  },
  ready() {
    ipcRenderer.send('batonpass:ask:ready');
  },
  onState(cb: (payload: unknown) => void) {
    ipcRenderer.on('batonpass:ask:state', (_ev, payload) => cb(payload));
  },
});
