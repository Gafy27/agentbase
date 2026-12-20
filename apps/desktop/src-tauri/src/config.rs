// Reads the two files the shell needs from the data folder the CLI uses (config.json, where `agentbase init` writes the API address and
// the owner's token, and desktop.json, this app's own settings). The token is read here and is never returned to the webview: only the
// summary in ConnectionInfo is.

use serde::Deserialize;
use std::path::PathBuf;

// Defaults for the values the server's config schema (src/config.ts) fills in when config.json leaves them out.
const DEFAULT_HOST: &str = "127.0.0.1";
const DEFAULT_PORT: u16 = 3000;
// The CLI reads config.json from AGENTBASE_HOME, else ~/.agentbase (src/config.ts: dataDir), so the shell does too.
const HOME_ENV: &str = "AGENTBASE_HOME";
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

/// The data folder the CLI uses. The shell's log is kept there too (log.rs).
pub fn data_dir() -> PathBuf {
    match std::env::var_os(HOME_ENV) {
        Some(dir) if !dir.is_empty() => PathBuf::from(dir),
        _ => std::env::home_dir().unwrap_or_default().join(DATA_DIR),
    }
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

/// The address of the local server, for the server list: config.json's host and port, or the defaults when `init` has not run.
pub fn local_address() -> String {
    match read_server_file() {
        Ok(file) => address(&file),
        Err(_) => format!("http://{DEFAULT_HOST}:{DEFAULT_PORT}"),
    }
}

pub fn server() -> Result<Server, String> {
    let file = read_server_file()?;
    let token = file.token.clone().filter(|t| !t.is_empty()).ok_or_else(|| format!("{} has no token: run agentbase init", data_dir().join(SERVER_FILE).display()))?;
    Ok(Server { url: address(&file), token })
}

fn read_optional(name: &str) -> Result<Option<String>, String> {
    match std::fs::read_to_string(data_dir().join(name)) {
        Ok(text) => Ok(Some(text)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

/// This app's own settings: the text of desktop.json, or None when there is no file. The webview checks it with zod.
#[tauri::command]
pub fn read_desktop_settings() -> Result<Option<String>, String> {
    read_optional(DESKTOP_FILE)
}

/// Cloud mode's settings, from the `cloud` block of desktop.json. None when the block is absent: cloud is not set up, and Upgrade says so.
/// Nothing here is a secret. The publishable key ships with every Supabase app; the refresh token is never in a file.
#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CloudConfig {
    /// The agentbase server in the cloud, once signed in. Its address is the only one cloud mode sends API calls to.
    pub server_url: String,
    /// The Supabase project that issues the sign-in and the tokens.
    pub supabase_url: String,
    pub publishable_key: String,
    /// The link scheme the browser returns to after sign-in: `<scheme>://auth/callback`. It must match the deep-link scheme in tauri.conf.json.
    pub scheme: String,
}

#[derive(Deserialize)]
struct DesktopFile {
    cloud: Option<CloudConfig>,
}

pub fn cloud() -> Result<Option<CloudConfig>, String> {
    let Some(text) = read_optional(DESKTOP_FILE)? else { return Ok(None) };
    let file: DesktopFile = serde_json::from_str(&text).map_err(|e| format!("{DESKTOP_FILE} is not valid: {e}"))?;
    let Some(mut cloud) = file.cloud else { return Ok(None) };
    if !cloud.server_url.starts_with("https://") || !cloud.supabase_url.starts_with("https://") {
        return Err(format!("the cloud block in {DESKTOP_FILE} needs https:// addresses"));
    }
    if cloud.scheme.is_empty() || !cloud.scheme.chars().all(|c| c.is_ascii_alphanumeric()) {
        return Err(format!("the cloud scheme in {DESKTOP_FILE} is letters and digits only"));
    }
    cloud.server_url = cloud.server_url.trim_end_matches('/').into();
    cloud.supabase_url = cloud.supabase_url.trim_end_matches('/').into();
    Ok(Some(cloud))
}
