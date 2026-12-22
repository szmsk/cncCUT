'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('cncApi', {
  openFile: () => ipcRenderer.invoke('dialog:openFile'),
  openFiles: () => ipcRenderer.invoke('dialog:openFiles'),
  readFile: (filePath) => ipcRenderer.invoke('file:read', filePath),
  saveFile: (filePath, content) => ipcRenderer.invoke('file:save', filePath, content),
  saveFileAs: (defaultName, content) => ipcRenderer.invoke('dialog:saveFile', defaultName, content),
  loadSettings: () => ipcRenderer.invoke('settings:load'),
  saveSettings: (settings) => ipcRenderer.invoke('settings:save', settings),
  onMenuAction: (cb) => {
    if (typeof cb !== 'function') return () => {};
    const listener = (_event, action, payload) => {
      cb(action, payload);
    };
    ipcRenderer.on('menu-action', listener);
    return () => ipcRenderer.removeListener('menu-action', listener);
  },
  getPathForFile: (file) => {
    if (!file) return null;
    if (webUtils && typeof webUtils.getPathForFile === 'function') {
      try {
        const resolved = webUtils.getPathForFile(file);
        if (resolved) return resolved;
      } catch {
        // Fallback when passed a plain object in tests/drag events
      }
    }
    return typeof file.path === 'string' && file.path.length > 0 ? file.path : null;
  }
});
