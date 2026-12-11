//! Crane Core connection layer for the native Linux client (GTK4 + libadwaita lives in `crane-app`).
//!
//! Everything here is UI-free and unit tested without a display:
//! - [`http`]: loopback HTTP/1.1 (JSON + streaming bodies). Never sends `Origin` or `Sec-Fetch-*`, so Core
//!   treats the app like a CLI client (Bearer token required) and accepts the desktop bootstrap.
//! - [`sse`]: `text/event-stream` parsing with the same rules as `ui/src/lib/api.ts`.
//! - [`host`]: the desktop handshake shared with the Tauri shell (`desktop/tauri/src-tauri/src/core.rs`):
//!   `~/.crane/state/desktop.json`, one-time `CRANE_DESKTOP_SECRET`, `/api/desktop/bootstrap`, stdin lifeline,
//!   leftover-Core rules, graceful shutdown. Only one Core per home, whichever shell started it.
//! - [`timeline`] + [`sync`]: session events → rows; 409 `cursor_reset` paging.
//! - [`bus`]: `/api/events` global event bus with back-off reconnect.
//! - [`redact`]: log redaction (port of `src/security/redact.ts` via the Tauri shell's `redact.rs`).
//! - [`pool`]: the account-pool purpose rule (pick Code or Bot on create, locked afterwards).
//! - [`proxy`]: a web Bot's dedicated proxy for its own WebKitGTK network session (no relay, no fallback).

pub mod bus;
pub mod client;
pub mod host;
pub mod http;
pub mod models;
pub mod pool;
pub mod proxy;
pub mod redact;
pub mod sse;
pub mod sync;
pub mod timeline;

pub use client::CoreClient;
pub use http::ApiError;
