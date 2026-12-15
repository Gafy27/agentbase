// Reads the two files the shell needs from the data folder the CLI uses (config.json, where `agentbase init` writes the API address and
// the owner's token, and desktop.json, this app's own settings). The token is read here and is never returned to the webview: only the
// summary in ConnectionInfo is.

use serde::{Deserialize, Serialize};
use std::path::PathBuf;

// Defaults for the values the server's config schema (src/config.ts) fills in when config.json leaves them out.
const DEFAULT_HOST: &str = "127.0.0.1";
const DEFAULT_PORT: u16 = 3000;
// The CLI reads config.json from here (src/cli/config.ts: configPath), so the shell does too.
const DATA_DIR: &str = ".agentbase";
const SERVER_FILE: &str = "config.json";
const DESKTOP_FILE: &str = "desktop.json";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ServerFile {
    token: Option<String>,
    host: Option<String>,
    port: Option<u16>,
}

/// What the webview may know about the connection: where the API is and whether a token exists. The token itself is not in it.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionInfo {
    pub url: String,
    pub config_path: String,
    pub token_found: bool,
}

fn data_dir() -> PathBuf {
    std::env::home_dir().unwrap_or_default().join(DATA_DIR)
}

fn read_server_file() -> Result<ServerFile, String> {
    let path = data_dir().join(SERVER_FILE);
    let text = std::fs::read_to_string(&path).map_err(|_| format!("no config at {}: run agentbase init", path.display()))?;
    serde_json::from_str(&text).map_err(|e| format!("{} is not valid JSON: {e}", path.display()))
}

fn address(file: &ServerFile) -> String {
    let host = file.host.clone().unwrap_or_else(|| DEFAULT_HOST.to_string());
    format!("http://{host}:{}", file.port.unwrap_or(DEFAULT_PORT))
}

/// The address and token the API client uses. Read on each call, so a new `agentbase init` is picked up without a restart.
pub struct Server {
    pub url: String,
    pub token: String,
}

pub fn server() -> Result<Server, String> {
    let file = read_server_file()?;
    let token = file.token.clone().filter(|t| !t.is_empty()).ok_or_else(|| format!("{} has no token: run agentbase init", data_dir().join(SERVER_FILE).display()))?;
    Ok(Server { url: address(&file), token })
}

#[tauri::command]
pub fn connection_info() -> ConnectionInfo {
    let config_path = data_dir().join(SERVER_FILE).display().to_string();
    match read_server_file() {
        Ok(file) => ConnectionInfo { url: address(&file), config_path, token_found: file.token.as_deref().is_some_and(|t| !t.is_empty()) },
        Err(_) => ConnectionInfo { url: address(&ServerFile { token: None, host: None, port: None }), config_path, token_found: false },
    }
}

/// This app's own settings: the text of desktop.json, or None when there is no file. The webview checks it with zod.
#[tauri::command]
pub fn read_desktop_settings() -> Result<Option<String>, String> {
    match std::fs::read_to_string(data_dir().join(DESKTOP_FILE)) {
        Ok(text) => Ok(Some(text)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}
