'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('__membrane', {
  pointerDown(payload) {
    ipcRenderer.send('membrane:pointerdown', payload);
  },
  hover(payload) {
    ipcRenderer.send('membrane:hover', payload);
  },
});
