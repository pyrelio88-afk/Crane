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
mod chunk;
mod conversation;
mod glyph;
mod glyph_paths;
mod markup;
mod procstat;
mod rowwrap;
mod sidebar;
#[cfg(feature = "webkit")]
mod webbot;

use adw::prelude::*;

pub const APP_ID: &str = "ai.crane.CraneNative";

fn main() -> gtk::glib::ExitCode {
    let started = std::time::Instant::now();
    let app = adw::Application::builder().application_id(APP_ID).build();
    app.connect_activate(move |a| app::App::start(a, started));
    quit_on_signals(&app);
    // GTK must not parse our arguments.
    app.run_with_args::<&str>(&[])
}

static SIGNAL_PIPE_W: std::sync::atomic::AtomicI32 = std::sync::atomic::AtomicI32::new(-1);

extern "C" fn on_quit_signal(_: libc::c_int) {
    let fd = SIGNAL_PIPE_W.load(std::sync::atomic::Ordering::Relaxed);
    if fd >= 0 {
        // write(2) is async-signal-safe; the reader thread does the rest.
        unsafe { libc::write(fd, b"q".as_ptr().cast(), 1) };
    }
}

/// SIGTERM / SIGINT (logout, `kill`, Ctrl+C) take the normal quit path, so Core is stopped gracefully.
/// glib 0.22 no longer ships `unix_signal_add_local`, so this is a close-on-exec self-pipe: the handler writes a byte,
/// a thread reads it and hands it to the main loop. The signal mask is left alone, so Core (a child) still gets
/// its own SIGTERM normally.
fn quit_on_signals(app: &adw::Application) {
    let mut fds = [0 as libc::c_int; 2];
    if unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC) } != 0 {
        return;
    }
    SIGNAL_PIPE_W.store(fds[1], std::sync::atomic::Ordering::Relaxed);
    let (tx, rx) = async_channel::bounded::<()>(1);
    std::thread::spawn(move || {
        let mut b = [0u8; 1];
        loop {
            let n = unsafe { libc::read(fds[0], b.as_mut_ptr().cast(), 1) };
            if n > 0 {
                let _ = tx.try_send(());
            } else if n < 0 && std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted {
                continue;
            } else {
                break;
            }
        }
    });
    for sig in [libc::SIGTERM, libc::SIGINT] {
        unsafe { libc::signal(sig, on_quit_signal as extern "C" fn(libc::c_int) as libc::sighandler_t) };
    }
    let app = app.clone();
    gtk::glib::spawn_future_local(async move {
        while rx.recv().await.is_ok() {
            app.quit();
        }
    });
}
