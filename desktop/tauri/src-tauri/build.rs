const COMMANDS: &[&str] = &[
    "crane_get_phone_access",
    "crane_set_phone_access",
    "crane_set_theme",
    "crane_get_window_env",
    "crane_zoom",
    "crane_toggle_fullscreen",
    "crane_quit_app",
    "crane_pty_ensure",
    "crane_pty_write",
    "crane_pty_read",
    "crane_pty_kill",
    "crane_pty_ports",
    "crane_set_overlay_count",
    "crane_bot_view_mount",
    "crane_bot_view_bounds",
    "crane_bot_view_hide",
    "crane_bot_view_navigate",
    "crane_bot_view_reload",
    "crane_bot_view_history",
    "crane_bot_view_pin",
    "crane_bot_view_hibernate",
    "crane_bot_view_show_download",
    "crane_bot_view_permission_pending",
    "crane_bot_view_permission_respond",
    "crane_bot_view_permissions_refresh",
    "crane_bot_view_open_signin_external",
    "crane_bot_view_import_session",
    "crane_bot_account_import_session",
    "crane_bot_account_login",
    "crane_heartbeat",
    "crane_smoke_report",
];

fn main() {
    // An app manifest makes every command opt-in: only capabilities/main.json grants them,
    // and only to the main window while it shows the loopback Core page.
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(COMMANDS)))
        .expect("failed to run tauri-build");
}
