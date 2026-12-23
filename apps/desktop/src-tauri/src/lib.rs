// The desktop shell: a window, a menu-bar icon, and the commands the webview calls. No agentbase logic lives here. See the README.

mod api;
mod cloud;
mod config;
mod log;
mod pty;
mod servers;
#[cfg(any(target_os = "linux", target_os = "macos"))]
mod server;
mod tray;

use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, WindowEvent};
use tauri_plugin_deep_link::DeepLinkExt;

/// After this many crashes of the page's process in CRASH_WINDOW, the page is no longer reloaded: something in it crashes every time,
/// and the log (log.rs) says what.
const MAX_RELOADS: usize = 3;
const CRASH_WINDOW: Duration = Duration::from_secs(60);

/// The times of the page's recent crashes.
#[derive(Default)]
struct Crashes(Mutex<Vec<Instant>>);

/// The page's own process ended (it crashed, or the system ended it for memory). The window would stay blank, so the page is loaded
/// again, after the terminals it had open are ended. A page that keeps crashing is left as it is, so the app does not loop.
fn recover_page(app: &AppHandle, reason: &str) {
    let recent = {
        let crashes = app.state::<Crashes>();
        let mut times = crashes.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        times.retain(|t| t.elapsed() < CRASH_WINDOW);
        times.push(Instant::now());
        times.len()
    };
    if recent > MAX_RELOADS {
        log::line("page", &format!("the page's process ended ({reason}) {recent} times in a minute; it is not reloaded again"));
        return;
    }
    log::line("page", &format!("the page's process ended ({reason}); reloading it"));
    app.state::<pty::Terminals>().close_all();
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.reload();
    }
}

pub fn run() {
    log::install_panic_hook();
    // An older desktop app from a previous install is stopped first, so this launch is not handed over to it.
    #[cfg(target_os = "linux")]
    server::stop_old_desktops();
    let builder = tauri::Builder::default();
    // macOS reports the end of the page's process here; Linux reports it on the webview itself (see setup).
    #[cfg(target_os = "macos")]
    let builder = builder.on_web_content_process_terminate(|webview| recover_page(webview.app_handle(), "WebKit content process ended"));
    builder
        // Windows and Linux start a second process for a link, and every system starts one when the app is opened again while it runs.
        // That process hands its link to this one and exits, so here the window comes back: opening the app again always shows it.
        .plugin(tauri_plugin_single_instance::init(|app, _, _| tray::show_window(app)))
        // The browser returns from a cloud sign-in through the app's link scheme (cloud.rs).
        .plugin(tauri_plugin_deep_link::init())
        // Opens a URL in the person's own browser (the Tools tab's Connect links, and the cloud sign-in). The webview cannot open one itself.
        .plugin(tauri_plugin_opener::init())
        .manage(pty::Terminals::default())
        .manage(cloud::Cloud::default())
        .manage(servers::Connections::default())
        .manage(tray::Shown::default())
        .manage(Crashes::default())
        .setup(|app| {
            tray::install(app.handle())?;
            // Installs or upgrades the server in the background (server.rs), so the window does not wait for it.
            #[cfg(any(target_os = "linux", target_os = "macos"))]
            server::ensure_installed(app.handle());
            #[cfg(target_os = "linux")]
            watch_page_process(app.handle())?;
            // In a debug build the scheme is registered with the OS at run time; an installed build registers it from its bundle.
            #[cfg(all(debug_assertions, any(windows, target_os = "linux")))]
            app.deep_link().register_all()?;
            let handle = app.handle().clone();
            app.deep_link().on_open_url(move |event| {
                for link in event.urls() {
                    servers::on_link(&handle, link.as_str());
                }
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            // The app lives in the menu bar: closing the window hides it, and Quit in the menu ends the app.
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .invoke_handler(tauri::generate_handler![
            config::read_desktop_settings,
            api::api_call,
            api::local_api_call,
            cloud::cloud_state,
            cloud::cloud_sign_in,
            cloud::cloud_sign_out,
            servers::connection_state,
            servers::connection_use,
            servers::connection_add,
            servers::connection_sign_in,
            tray::tray_status,
            log::log_error,
            pty::pty_open,
            pty::pty_write,
            pty::pty_resize,
            pty::pty_close,
        ])
        .run(tauri::generate_context!())
        .expect("the agentbase desktop app failed to start");
}

/// On Linux the page runs in a WebKitGTK web process. When it ends, WebKitGTK leaves the window grey and says so only on this signal.
#[cfg(target_os = "linux")]
fn watch_page_process(app: &AppHandle) -> tauri::Result<()> {
    use webkit2gtk::{WebProcessTerminationReason, WebViewExt};
    let Some(window) = app.get_webview_window("main") else { return Ok(()) };
    let handle = app.clone();
    window.with_webview(move |webview| {
        webview.inner().connect_web_process_terminated(move |_, reason| {
            let reason = match reason {
                WebProcessTerminationReason::Crashed => "it crashed",
                WebProcessTerminationReason::ExceededMemoryLimit => "it used too much memory",
                WebProcessTerminationReason::TerminatedByApi => return,
                _ => "unknown reason",
            };
            recover_page(&handle, reason);
        });
    })
}
