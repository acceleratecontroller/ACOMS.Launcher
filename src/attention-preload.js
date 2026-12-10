'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// The alert page is told who wants attention and can say what the person did
// about it. Nothing else.
contextBridge.exposeInMainWorld('acomsAttentionAlert', {
  onShow: (callback) => {
    ipcRenderer.on('attention:show', (_event, message) => callback(message));
  },
  open: (key) => ipcRenderer.send('attention:open', key),
  dismiss: (key) => ipcRenderer.send('attention:dismiss', key)
});
