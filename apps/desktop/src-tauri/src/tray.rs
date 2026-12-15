// The menu-bar (tray) icon and its menu. The webview sends the API state and each machine's state (tray_status), and the menu is rebuilt
// from it. Picking a machine shows the window and tells the webview which machine it was.

use serde::Deserialize;
use tauri::menu::{Menu, MenuBuilder, MenuItem};
use tauri::tray::{TrayIcon, TrayIconBuilder};
use tauri::{AppHandle, Emitter, Manager, Result};

pub const TRAY_ID: &str = "main";
pub const SELECT_EVENT: &str = "select-machine";
const MACHINE_PREFIX: &str = "machine:";
const SHOW_ID: &str = "show";
const QUIT_ID: &str = "quit";
const WINDOW_LABEL: &str = "main";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayMachine {
    name: String,
    state: String,
}

#[derive(Deserialize)]
pub struct TrayStatus {
    api: String,
    machines: Vec<TrayMachine>,
}

fn build_menu(app: &AppHandle, status: &TrayStatus) -> Result<Menu<tauri::Wry>> {
    let mut menu = MenuBuilder::new(app).item(&MenuItem::with_id(app, "api", format!("API: {}", status.api), false, None::<&str>)?);
    if status.machines.is_empty() {
        menu = menu.item(&MenuItem::with_id(app, "none", "No machines", false, None::<&str>)?);
    }
    for m in &status.machines {
        let label = format!("{} · {}", m.name, m.state);
        menu = menu.item(&MenuItem::with_id(app, format!("{MACHINE_PREFIX}{}", m.name), label, true, None::<&str>)?);
    }
    menu = menu.separator().item(&MenuItem::with_id(app, SHOW_ID, "Show agentbase", true, None::<&str>)?);
    menu = menu.item(&MenuItem::with_id(app, QUIT_ID, "Quit", true, None::<&str>)?);
    menu.build()
}

fn show_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(WINDOW_LABEL) {
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn on_menu_event(app: &AppHandle, id: &str) {
    match id {
        QUIT_ID => app.exit(0),
        SHOW_ID => show_window(app),
        other => {
            if let Some(name) = other.strip_prefix(MACHINE_PREFIX) {
                show_window(app);
                let _ = app.emit(SELECT_EVENT, name.to_string());
            }
        }
    }
}

pub fn install(app: &AppHandle) -> Result<()> {
    let empty = TrayStatus { api: "checking".into(), machines: Vec::new() };
    let menu = build_menu(app, &empty)?;
    let icon = app.default_window_icon().cloned().ok_or_else(|| tauri::Error::AssetNotFound("default window icon".into()))?;
    TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon)
        .tooltip("agentbase")
        .menu(&menu)
        .on_menu_event(|app, event| on_menu_event(app, event.id().as_ref()))
        .build(app)?;
    Ok(())
}

#[tauri::command]
pub fn tray_status(app: AppHandle, status: TrayStatus) -> std::result::Result<(), String> {
    let tray: TrayIcon = app.tray_by_id(TRAY_ID).ok_or_else(|| "no menu-bar icon".to_string())?;
    let menu = build_menu(&app, &status).map_err(|e| e.to_string())?;
    tray.set_menu(Some(menu)).map_err(|e| e.to_string())
}
