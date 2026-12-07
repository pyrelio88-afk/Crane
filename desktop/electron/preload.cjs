const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("CraneDesktop", {
  isDesktopApp: true,
  platform: process.platform,
  getPhoneAccess: () => ipcRenderer.invoke("crane-desktop:get-phone-access"),
  setPhoneAccess: (prefs) => ipcRenderer.invoke("crane-desktop:set-phone-access", prefs),
  setTheme: (themePayload) => ipcRenderer.invoke("crane-desktop:set-theme", themePayload),
  getWindowEnv: () => ipcRenderer.invoke("crane-desktop:get-window-env"),
  zoom: (action) => ipcRenderer.invoke("crane-desktop:zoom", action),
  quitApp: () => ipcRenderer.invoke("crane-desktop:quit-app"),
  setOverlayCount: (count) => ipcRenderer.invoke("crane-desktop:set-overlay-count", count),
  botAccountLogin: (payload) => ipcRenderer.invoke("crane-desktop:bot-account-login", payload),
  botAccountImportSession: (accountId, value) => ipcRenderer.invoke("crane-desktop:bot-account-import-session", { accountId, value }),
  botView: {
    mount: (payload) => ipcRenderer.invoke("crane-desktop:bot-view-mount", payload),
    setBounds: (bounds, botId) => ipcRenderer.invoke("crane-desktop:bot-view-bounds", bounds, botId),
    hide: () => ipcRenderer.invoke("crane-desktop:bot-view-hide"),
    navigate: (botId, url) => ipcRenderer.invoke("crane-desktop:bot-view-navigate", { botId, url }),
    reload: (botId) => ipcRenderer.invoke("crane-desktop:bot-view-reload", botId),
    history: (botId, direction) => ipcRenderer.invoke("crane-desktop:bot-view-history", { botId, direction }),
    watchState: (listener) => {
      const onState = (_event, state) => listener(state);
      ipcRenderer.on("crane-desktop:bot-view-state", onState);
      return () => { ipcRenderer.removeListener("crane-desktop:bot-view-state", onState); };
    },
    watchDownloads: (listener) => {
      const onDownload = (_event, download) => listener(download);
      ipcRenderer.on("crane-desktop:bot-view-download", onDownload);
      return () => { ipcRenderer.removeListener("crane-desktop:bot-view-download", onDownload); };
    },
    showDownload: (botId, id) => ipcRenderer.invoke("crane-desktop:bot-view-show-download", { botId, id }),
    watchPermissions: (listener) => {
      const onPermission = (_event, prompt) => listener(prompt);
      ipcRenderer.on("crane-desktop:bot-view-permission", onPermission);
      return () => { ipcRenderer.removeListener("crane-desktop:bot-view-permission", onPermission); };
    },
    pendingPermissions: (botId) => ipcRenderer.invoke("crane-desktop:bot-view-permission-pending", botId),
    respondPermission: (id, decision) => ipcRenderer.invoke("crane-desktop:bot-view-permission-respond", { id, decision }),
    refreshPermissions: (botId) => ipcRenderer.invoke("crane-desktop:bot-view-permissions-refresh", botId),
    openSignInExternally: (botId) => ipcRenderer.invoke("crane-desktop:bot-view-open-signin-external", botId),
    importSession: (botId, value) => ipcRenderer.invoke("crane-desktop:bot-view-import-session", { botId, value }),
    pin: (botId, ttlMs) => ipcRenderer.invoke("crane-desktop:bot-view-pin", { botId, ttlMs }),
    hibernate: (botId) => ipcRenderer.invoke("crane-desktop:bot-view-hibernate", botId),
  },
  pty: {
    ensure: (id, opts) => ipcRenderer.invoke("crane-desktop:pty-ensure", { id, opts }),
    write: (id, data) => ipcRenderer.invoke("crane-desktop:pty-write", { id, data }),
    read: (id, sinceSeq) => ipcRenderer.invoke("crane-desktop:pty-read", { id, sinceSeq }),
    kill: (id) => ipcRenderer.invoke("crane-desktop:pty-kill", id),
    ports: () => ipcRenderer.invoke("crane-desktop:pty-ports"),
  },
});
