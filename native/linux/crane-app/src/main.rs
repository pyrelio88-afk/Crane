//! Crane native Linux client (GTK4 + libadwaita).
//!
//! Starts its own desktop Core with the same handshake as the Tauri app (one Core per `~/.crane`), then shows the
//! conversation list and the conversation. All network work runs on worker threads; results come back to the GTK
//! main loop over an async channel.
//!
//! `CRANE_NATIVE_BENCH=<out.json>` runs the performance gate script instead of waiting for the user
//! (see `bench.rs`; native/linux/bench/run-bench.mjs drives it next to the Tauri app).

mod app;
mod bench;
mod conversation;
mod markup;
mod procstat;
mod sidebar;
#[cfg(feature = "webkit")]
mod webbot;

use adw::prelude::*;

pub const APP_ID: &str = "ai.crane.CraneNative";

fn main() -> gtk::glib::ExitCode {
    let started = std::time::Instant::now();
    let app = adw::Application::builder().application_id(APP_ID).build();
    app.connect_activate(move |a| app::App::start(a, started));
    // SIGTERM / SIGINT (logout, `kill`, Ctrl+C) take the normal quit path, so Core is stopped gracefully.
    for sig in [15, 2] {
        let a = app.clone();
        gtk::glib::unix_signal_add_local(sig, move || {
            a.quit();
            gtk::glib::ControlFlow::Break
        });
    }
    // GTK must not parse our arguments.
    app.run_with_args::<&str>(&[])
}
