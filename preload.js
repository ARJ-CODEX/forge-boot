'use strict';
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('forgeBoot', {
  reportExitState: state => { ipcRenderer.invoke('back-law:state', state).catch(() => {}); },
  state: () => ipcRenderer.invoke('fb:state'),
  devices: () => ipcRenderer.invoke('fb:devices'),
  addImages: () => ipcRenderer.invoke('fb:add-images'),
  removeImage: id => ipcRenderer.invoke('fb:remove-image', { id }),
  reinspect: id => ipcRenderer.invoke('fb:reinspect', { id }),
  hashImage: id => ipcRenderer.invoke('fb:hash-image', { id }),
  verifyChecksum: id => ipcRenderer.invoke('fb:verify-checksum', { id }),
  exportCatalog: () => ipcRenderer.invoke('fb:export-catalog'),
  importCatalog: () => ipcRenderer.invoke('fb:import-catalog'),
  createPlan: (imageId, devicePath, allowNonRemovable) =>
    ipcRenderer.invoke('fb:create-plan', { imageId, devicePath, allowNonRemovable }),
  executePlan: (planId, typed, ackWarnings) =>
    ipcRenderer.invoke('fb:execute-plan', { planId, typed, ackWarnings }),
  cancel: () => ipcRenderer.invoke('fb:cancel'),
  exportReport: () => ipcRenderer.invoke('fb:export-report'),
  onProgress: callback => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('fb:progress', listener);
    return () => ipcRenderer.removeListener('fb:progress', listener);
  },
});
