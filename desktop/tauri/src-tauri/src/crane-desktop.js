// Crane Tauri shell: window.CraneDesktop for the Core page (same shape as desktop/electron/preload.cjs).
// Injected with WebviewBuilder::initialization_script into the main window only. Bot web pages are
// separate child webviews that never receive this script, and the capability that lets these calls
// through is limited to http://127.0.0.1 (src-tauri/capabilities/main.json).
(() => {
  if (window.CraneDesktop || !/^http:\/\/127\.0\.0\.1:\d+$/.test(window.location.origin)) return;
  const call = (cmd, args) => {
    const ipc = window.__TAURI_INTERNALS__;
    return ipc && typeof ipc.invoke === "function"
      ? ipc.invoke(cmd, args || {})
      : Promise.reject(new Error("Crane desktop bridge unavailable"));
  };
  const listeners = { state: new Set(), download: new Set(), permission: new Set() };
  Object.defineProperty(window, "__craneDesktopEmit", {
    value: (kind, payload) => {
      for (const fn of listeners[kind] || []) { try { fn(payload); } catch { /* listener errors stay in the page */ } }
    },
  });
  const watch = (kind) => (fn) => {
    if (typeof fn !== "function") return () => {};
    listeners[kind].add(fn);
    return () => { listeners[kind].delete(fn); };
  };
  const platform = "__CRANE_PLATFORM__";

  window.CraneDesktop = Object.freeze({
    isDesktopApp: true,
    shell: "tauri",
    platform,
    // Windows and Linux keep the system title bar, so the top bar reserves no room for overlay buttons.
    titleBarOverlay: platform === "darwin",
    getPhoneAccess: () => call("crane_get_phone_access"),
    setPhoneAccess: (prefs) => call("crane_set_phone_access", { phoneAccess: !!prefs?.phoneAccess, phoneTls: !!prefs?.phoneTls }),
    setTheme: (payload) => call("crane_set_theme", { payload: payload || {} }),
    getWindowEnv: () => call("crane_get_window_env"),
    zoom: (action) => call("crane_zoom", { action: typeof action === "number" ? String(action) : String(action || "") }),
    quitApp: () => call("crane_quit_app"),
    setOverlayCount: (count) => call("crane_set_overlay_count", { count: Number(count) || 0 }),
    botAccountLogin: (payload) => call("crane_bot_account_login", { accountId: String(payload?.accountId || ""), title: String(payload?.title || "") }),
    botAccountImportSession: (accountId, value) => call("crane_bot_account_import_session", { accountId: String(accountId || ""), value: String(value ?? "") }),
    botView: Object.freeze({
      mount: (payload) => call("crane_bot_view_mount", { botId: String(payload?.botId || ""), bounds: payload?.bounds || null }),
      setBounds: (bounds, botId) => call("crane_bot_view_bounds", { bounds: bounds || null, botId: botId || null }),
      hide: () => call("crane_bot_view_hide"),
      navigate: (botId, url) => call("crane_bot_view_navigate", { botId: String(botId || ""), url: String(url || "") }),
      reload: (botId) => call("crane_bot_view_reload", { botId: String(botId || "") }),
      history: (botId, direction) => call("crane_bot_view_history", { botId: String(botId || ""), direction: String(direction || "") }),
      watchState: watch("state"),
      watchDownloads: watch("download"),
      showDownload: (botId, id) => call("crane_bot_view_show_download", { botId: String(botId || ""), id: String(id || "") }),
      watchPermissions: watch("permission"),
      pendingPermissions: (botId) => call("crane_bot_view_permission_pending", { botId: String(botId || "") }),
      respondPermission: (id, decision) => call("crane_bot_view_permission_respond", { id: String(id || ""), decision: String(decision || "") }),
      refreshPermissions: (botId) => call("crane_bot_view_permissions_refresh", { botId: String(botId || "") }),
      openSignInExternally: (botId) => call("crane_bot_view_open_signin_external", { botId: String(botId || "") }),
      importSession: (botId, value) => call("crane_bot_view_import_session", { botId: String(botId || ""), value: String(value ?? "") }),
      pin: (botId, ttlMs) => call("crane_bot_view_pin", { botId: String(botId || ""), ttlMs: Number(ttlMs) || 300000 }),
      hibernate: (botId) => call("crane_bot_view_hibernate", { botId: String(botId || "") }),
    }),
    // Same calls as the Electron shell; Tauri serves them from Core's own terminal API (/api/terminals, /api/ports).
    pty: Object.freeze({
      ensure: (id, opts) => call("crane_pty_ensure", { id: String(id || ""), opts: opts || {} }),
      write: (id, data) => call("crane_pty_write", { id: String(id || ""), data: String(data ?? "") }),
      read: (id, sinceSeq) => call("crane_pty_read", { id: String(id || ""), sinceSeq: Number(sinceSeq) || 0 }),
      kill: (id) => call("crane_pty_kill", { id: String(id || "") }),
      ports: () => call("crane_pty_ports"),
    }),
  });

  // Electron's before-input-event shortcuts: zoom in / out / reset, F11 full screen, reload.
  window.addEventListener("keydown", (event) => {
    const mod = platform === "darwin" ? event.metaKey : event.ctrlKey;
    let action = "";
    if (event.key === "F11") action = "fullscreen";
    else if (mod && !event.altKey && (event.key === "=" || event.key === "+")) action = "in";
    else if (mod && !event.altKey && event.key === "-") action = "out";
    else if (mod && !event.altKey && event.key === "0") action = "reset";
    if (!action) return;
    event.preventDefault();
    void call(action === "fullscreen" ? "crane_toggle_fullscreen" : "crane_zoom", action === "fullscreen" ? {} : { action }).catch(() => {});
  }, true);

  // macOS draws the traffic lights over the page (overlay title bar): elements marked .crane-drag move the window.
  if (platform === "darwin") {
    window.addEventListener("mousedown", (event) => {
      if (event.button !== 0 || event.detail > 1) return;
      const target = event.target instanceof Element ? event.target : null;
      if (!target || !target.closest(".crane-drag") || target.closest(".crane-no-drag, button, a, input, textarea, select, [role='button']")) return;
      void call("plugin:window|start_dragging", { label: "main" }).catch(() => {});
    });
  }
})();
