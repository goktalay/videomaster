'use strict';
// Köprü kanalını taşıyan gizli pencerenin ön yüklemesi (src/renderer/bridge.html)
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('bridge', {
  ready: () => ipcRenderer.invoke('bridge:ready'),
  signal: (m) => ipcRenderer.send('bridge:signal', m),
  open: () => ipcRenderer.send('bridge:open'),
  data: (d) => ipcRenderer.send('bridge:data', d),
  ack: (n) => ipcRenderer.send('bridge:ack', n),
  end: (why) => ipcRenderer.send('bridge:end', String(why || '')),
  onSignal: (fn) => ipcRenderer.on('bridge:signal', (_e, m) => fn(m)),
  onSend: (fn) => ipcRenderer.on('bridge:send', (_e, d) => fn(d)),
});
