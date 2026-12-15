// The desktop shell: a window, a menu-bar icon, and the commands the webview calls. No agentbase logic lives here. See the README.

mod api;
mod config;
mod pty;
mod tray;

use tauri::WindowEvent;

pub fn run() {
    tauri::Builder::default()
        .manage(api::Streams::default())
        .manage(pty::Terminals::default())
        .setup(|app| {
            tray::install(app.handle())?;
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
            config::connection_info,
            config::read_desktop_settings,
            api::api_call,
            api::api_stream_start,
            api::api_stream_stop,
            tray::tray_status,
            pty::pty_open,
            pty::pty_write,
            pty::pty_resize,
            pty::pty_close,
        ])
        .run(tauri::generate_context!())
        .expect("the agentbase desktop app failed to start");
}
