const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ecsDesktop', {
  isElectron: true,
  getAppInfo: () => ipcRenderer.invoke('ecs:get-app-info'),
  toggleFullscreen: () => ipcRenderer.invoke('ecs:toggle-fullscreen'),
  openExternalUrl: (url) => ipcRenderer.invoke('ecs:open-external-url', url),
  saveSvgFile: (svgContent, defaultName) =>
    ipcRenderer.invoke('ecs:save-svg', { svgContent, defaultName }),
  exportIncidentCsv: () => ipcRenderer.invoke('ecs:export-csv'),
  openFloorplansFolder: () => ipcRenderer.invoke('ecs:open-floorplans-folder'),
  notifyRendererReady: (stats) => ipcRenderer.send('ecs:renderer-ready', stats),
  onFocusNode: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('ecs:focus-node', handler);
    return () => ipcRenderer.removeListener('ecs:focus-node', handler);
  },
  onDesktopToast: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('ecs:desktop-toast', handler);
    return () => ipcRenderer.removeListener('ecs:desktop-toast', handler);
  }
});
