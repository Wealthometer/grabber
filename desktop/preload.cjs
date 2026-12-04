// Small, safe bridge between the web UI and the desktop app.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("grabberDesktop", {
  isDesktop: true,
  openDownloads: () => ipcRenderer.send("grabber:open-downloads"),
  showItem: (name) => ipcRenderer.send("grabber:show-item", name),
  onDownloaded: (cb) => {
    const listener = (_event, data) => cb({ name: data.name, state: data.state });
    ipcRenderer.on("grabber:downloaded", listener);
    return () => ipcRenderer.removeListener("grabber:downloaded", listener);
  },
});
