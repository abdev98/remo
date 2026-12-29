const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('remoAPI', {
  getConfig: () => ipcRenderer.invoke('config:get'),
  saveConfig: (partial) => ipcRenderer.invoke('config:save', partial),
  setPassword: (password) => ipcRenderer.invoke('password:set', password),
  clearPassword: () => ipcRenderer.invoke('password:clear'),
  verifyPassword: (password) => ipcRenderer.invoke('password:verify', password),
  getDiagnostics: () => ipcRenderer.invoke('system:diagnostics'),
  getScreenSources: () => ipcRenderer.invoke('screen:sources'),
  setActiveDisplay: (displayId) => ipcRenderer.invoke('screen:set-active-display', displayId),
  getPrimaryDisplayBounds: () => ipcRenderer.invoke('screen:bounds'),
  sendInputEvent: (event) => ipcRenderer.send('input:event', event),
  readClipboard: () => ipcRenderer.invoke('clipboard:read'),
  writeClipboard: (text) => ipcRenderer.invoke('clipboard:write', text),
  performSystemAction: (action) => ipcRenderer.invoke('system:action', action),
  chooseAndReadFile: () => ipcRenderer.invoke('file:choose-read'),
  saveReceivedFile: (name, base64Data) => ipcRenderer.invoke('file:save', { name, base64Data }),
  setAutoStart: (enabled) => ipcRenderer.invoke('autostart:set', enabled),
  getAutoStart: () => ipcRenderer.invoke('autostart:get'),
  openExternal: (url) => ipcRenderer.invoke('shell:open-external', url),
  startLocalRelay: () => ipcRenderer.invoke('relay:start-local'),
  stopLocalRelay: () => ipcRenderer.invoke('relay:stop-local'),
  getLocalRelayStatus: () => ipcRenderer.invoke('relay:status'),
  onWindowShowTab: (cb) => ipcRenderer.on('ui:show-tab', (_e, tab) => cb(tab))
});
