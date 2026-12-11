//! Byte progress of a Bot view's downloads (Electron's `download` events carried `receivedBytes` /
//! `totalBytes` while the file came in; Tauri only reports the start and the end). Windows: the WebView2
//! download operation's `BytesReceivedChanged`. Linux: the WebKitGTK download's `received-data`, total
//! from the response's Content-Length; also starts a download from Response policy when the MIME type
//! cannot be displayed (otherwise WebKitGTK ignores the body and no download event fires). macOS:
//! WKDownload is owned by wry's delegate, so the file Crane chose as the destination is measured instead
//! (no total). Every report goes to `Bots::download_progress`, which sends at most a few per second to the
//! main page.

use tauri::{AppHandle, Manager, Webview};

#[cfg_attr(target_os = "macos", allow(dead_code))]
fn report(app: &AppHandle, label: &str, url: &str, received: u64, total: u64) {
    app.state::<crate::bots::Bots>().download_progress(app, label, url, received, total);
}

/// Watch a just-created Bot view's downloads. Any thread; the registration runs on the main thread.
pub fn watch(app: &AppHandle, view: &Webview) {
    let (app, label) = (app.clone(), view.label().to_string());
    let _ = view.with_webview(move |pw| platform::watch(pw, app, label));
}

#[cfg(windows)]
mod platform {
    use super::*;
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2_4;
    use webview2_com::{take_pwstr, BytesReceivedChangedEventHandler, DownloadStartingEventHandler};
    use windows::core::{Interface, PWSTR};

    pub fn watch(pw: tauri::webview::PlatformWebview, app: AppHandle, label: String) {
        let result = unsafe {
            pw.controller().CoreWebView2().and_then(|core| {
                let core4: ICoreWebView2_4 = core.cast()?;
                // Runs beside wry's own DownloadStarting handler (which asks Tauri for the destination).
                let handler = DownloadStartingEventHandler::create(Box::new(move |_sender, args| {
                    let Some(args) = args else { return Ok(()) };
                    let op = args.DownloadOperation()?;
                    let mut uri = PWSTR::null();
                    op.Uri(&mut uri)?;
                    let uri = take_pwstr(uri);
                    let (app, label) = (app.clone(), label.clone());
                    let bytes = BytesReceivedChangedEventHandler::create(Box::new(move |sender, _| {
                        let Some(op) = sender else { return Ok(()) };
                        let (mut got, mut total) = (0i64, 0i64);
                        op.BytesReceived(&mut got)?;
                        op.TotalBytesToReceive(&mut total)?;
                        report(&app, &label, &uri, got.max(0) as u64, total.max(0) as u64);
                        Ok(())
                    }));
                    let mut token = 0i64;
                    op.add_BytesReceivedChanged(&bytes, &mut token)?;
                    Ok(())
                }));
                let mut token = 0i64;
                core4.add_DownloadStarting(&handler, &mut token)
            })
        };
        if let Err(e) = result {
            crate::core::log_line(&format!("bot view download progress watch: {e}"));
        }
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use super::*;

    // macOS: measured from the destination file (Bots::download).
    pub fn watch(_pw: tauri::webview::PlatformWebview, _app: AppHandle, _label: String) {}
}

#[cfg(not(any(windows, target_os = "macos")))]
mod platform {
    use super::*;
    use webkit2gtk::glib::object::Cast;
    use webkit2gtk::glib::prelude::*;
    use webkit2gtk::{
        DownloadExt, PolicyDecisionExt, PolicyDecisionType, ResponsePolicyDecision, ResponsePolicyDecisionExt,
        URIRequestExt, URIResponseExt, WebContextExt, WebViewExt,
    };

    pub fn watch(pw: tauri::webview::PlatformWebview, app: AppHandle, label: String) {
        let view = pw.inner();
        let Some(context) = view.context() else { return };
        // WebKitGTK's class default for Response is: attachment → download, supported MIME → use,
        // otherwise ignore (cancel). In Bot views (wry navigation decide-policy + per-partition
        // context), unsupported bodies such as the smoke test's application/octet-stream produced
        // zero download events. When this view cannot display the MIME type, start a download.
        view.connect_decide_policy(move |_view, decision, policy_type| {
            if policy_type != PolicyDecisionType::Response {
                return false;
            }
            let Some(response) = decision.dynamic_cast_ref::<ResponsePolicyDecision>() else {
                return false;
            };
            if response.is_mime_type_supported() {
                return false;
            }
            decision.download();
            true
        });
        // The context belongs to the Bot's partition (its popups share it): only this view's downloads.
        let me = view.downgrade();
        context.connect_download_started(move |_context, download| {
            let Some(me) = me.upgrade() else { return };
            if download.web_view().as_ref() != Some(&me) {
                return;
            }
            let (app, label) = (app.clone(), label.clone());
            download.connect_received_data(move |d, _len| {
                let total = d.response().map(|r| r.content_length()).unwrap_or(0);
                let url = d.request().and_then(|r| r.uri()).map(|u| u.to_string()).unwrap_or_default();
                report(&app, &label, &url, d.received_data_length(), total);
            });
        });
    }
}
