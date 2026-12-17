// The desktop shell: a window, a menu-bar icon, and the commands the webview calls. No agentbase logic lives here. See the README.

mod api;
mod cloud;
mod config;
mod pty;
mod server;
mod tray;

use tauri::WindowEvent;
use tauri_plugin_deep_link::DeepLinkExt;

pub fn run() {
    tauri::Builder::default()
        // Windows and Linux start a second process for a link. This one hands the link to the running app and exits.
        .plugin(tauri_plugin_single_instance::init(|_, _, _| {}))
        // The browser returns from a cloud sign-in through the app's link scheme (cloud.rs).
        .plugin(tauri_plugin_deep_link::init())
        // Opens a URL in the person's own browser (the Tools tab's Connect links, and the cloud sign-in). The webview cannot open one itself.
        .plugin(tauri_plugin_opener::init())
        .manage(pty::Terminals::default())
        .manage(cloud::Cloud::default())
        .setup(|app| {
            tray::install(app.handle())?;
            server::ensure_installed(app.handle());
            // In a debug build the scheme is registered with the OS at run time; an installed build registers it from its bundle.
            #[cfg(all(debug_assertions, any(windows, target_os = "linux")))]
            app.deep_link().register_all()?;
            let handle = app.handle().clone();
            app.deep_link().on_open_url(move |event| {
                for link in event.urls() {
                    cloud::on_link(&handle, link.as_str());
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
            cloud::cloud_state,
            cloud::cloud_sign_in,
            cloud::cloud_sign_out,
            tray::tray_status,
            pty::pty_open,
            pty::pty_write,
            pty::pty_resize,
            pty::pty_close,
        ])
        .run(tauri::generate_context!())
        .expect("the agentbase desktop app failed to start");
}
