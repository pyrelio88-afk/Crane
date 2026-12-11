//! Crane desktop shell on Tauri v2 (system WebView). Core runs as a Node sidecar; the main window loads
//! the Core page at http://127.0.0.1:<port>/ and gets window.CraneDesktop from crane-desktop.js.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod bots;
mod cookies;
mod core;
mod crash;
mod dlprogress;
mod job;
mod nav;
mod permwait;
mod popup;
mod prefs;
mod proxy;
mod redact;
mod shell;
mod smoke;
mod watchdog;

use std::time::Duration;

use tauri::{Manager, RunEvent};

fn main() {
    let builder = tauri::Builder::default();
    // macOS reports a dead web content process: reload the main page, or show the crash state on a Bot view.
    #[cfg(target_os = "macos")]
    let builder = builder.on_web_content_process_terminate(|webview| {
        let app = webview.app_handle().clone();
        let label = webview.label().to_string();
        std::thread::spawn(move || {
            if label == shell::MAIN {
                watchdog::recover_main(&app, "web content process ended");
            } else {
                app.state::<bots::Bots>().view_crashed(&app, &label, false);
            }
        });
    });
    let app = builder
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| shell::show_main(app)))
        .plugin(tauri_plugin_opener::init())
        .manage(core::Core::default())
        .manage(shell::ShellState::default())
        .manage(bots::Bots::default())
        .manage(watchdog::Watchdog::default())
        .invoke_handler(tauri::generate_handler![
            shell::crane_get_phone_access,
            shell::crane_set_phone_access,
            shell::crane_set_theme,
            shell::crane_get_window_env,
            shell::crane_zoom,
            shell::crane_toggle_fullscreen,
            shell::crane_quit_app,
            shell::crane_pty_ensure,
            shell::crane_pty_write,
            shell::crane_pty_read,
            shell::crane_pty_kill,
            shell::crane_pty_ports,
            bots::crane_set_overlay_count,
            bots::crane_bot_view_mount,
            bots::crane_bot_view_bounds,
            bots::crane_bot_view_hide,
            bots::crane_bot_view_navigate,
            bots::crane_bot_view_reload,
            bots::crane_bot_view_history,
            bots::crane_bot_view_pin,
            bots::crane_bot_view_hibernate,
            bots::crane_bot_view_show_download,
            bots::crane_bot_view_permission_pending,
            bots::crane_bot_view_permission_respond,
            bots::crane_bot_view_permissions_refresh,
            bots::crane_bot_view_open_signin_external,
            bots::crane_bot_view_import_session,
            bots::crane_bot_account_import_session,
            bots::crane_bot_account_login,
            watchdog::crane_heartbeat,
            smoke::crane_smoke_report,
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            shell::load_preferences(&handle);
            shell::create_main_window(&handle)?;
            shell::create_tray(&handle);
            let boot = handle.clone();
            std::thread::spawn(move || shell::boot(&boot));
            watchdog::run(handle.clone());
            // The shown Bot's back / forward history, for in-page navigation that fires no load event (nav.rs).
            let nav = handle.clone();
            std::thread::spawn(move || loop {
                std::thread::sleep(Duration::from_secs(1));
                nav.state::<bots::Bots>().poll_nav(&nav);
            });
            let sweeper = handle.clone();
            std::thread::spawn(move || loop {
                std::thread::sleep(Duration::from_secs(15));
                sweeper.state::<bots::Bots>().sweep(&sweeper);
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building the Crane desktop shell");

    app.run(|handle, event| {
        if let RunEvent::Exit = event {
            // Quit, window close, tray "退出": close Bot views, then stop Core (graceful, kill after 5 s).
            handle.state::<shell::ShellState>().set_quitting();
            handle.state::<bots::Bots>().dispose_all(handle);
            handle.state::<core::Core>().stop();
        }
    });
}
