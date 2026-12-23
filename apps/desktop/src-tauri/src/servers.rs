// The servers the app talks to (P3.2), read from the servers.json the CLI keeps in the data folder (src/cli/servers.ts). `local` is the
// server config.json describes and always exists. A cloud server is an address and a sign-in. The sign-in's tokens stay here: the
// webview gets ConnectionState, which names each server and whether it is signed in, and nothing else.
// Every read-modify-write of servers.json holds servers.json.lock, so a refresh here and one in the CLI cannot overwrite each other.

use crate::{cloud, config, pty};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use tauri::async_runtime::Mutex;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_opener::OpenerExt;
use time::format_description::well_known::Rfc3339;
use time::OffsetDateTime;

pub const LOCAL: &str = "local";
/// The event the shell emits with the new ConnectionState whenever it changes.
pub const EVENT: &str = "connections";
const FILE: &str = "servers.json";
const LOCK: &str = "servers.json.lock";
/// The link scheme in tauri.conf.json. A browser sign-in returns to `<scheme>://auth/callback`.
const SCHEME: &str = "agentbase";

/// A sign-in: the session the API calls carry, and the refresh token that renews it. Written by the CLI and by this app.
#[derive(Deserialize, Serialize, Clone)]
pub struct SignIn {
    pub session: String,
    pub refresh: String,
    pub session_expires_at: String,
}

#[derive(Deserialize, Serialize, Clone)]
struct Entry {
    url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sign_in: Option<SignIn>,
}

/// servers.json: the server in use, and the cloud servers by name.
#[derive(Deserialize, Serialize, Clone)]
struct File {
    #[serde(default = "local_name")]
    current: String,
    #[serde(default)]
    servers: BTreeMap<String, Entry>,
}

fn local_name() -> String {
    LOCAL.into()
}

impl File {
    fn empty() -> Self {
        File { current: LOCAL.into(), servers: BTreeMap::new() }
    }

    /// The same rules the CLI applies on read: names are lowercase, addresses are https (or loopback http), and `current` names a server.
    fn check(&self, path: &PathBuf) -> Result<(), String> {
        for (name, entry) in &self.servers {
            if name == LOCAL || !valid_name(name) {
                return Err(format!("{}: {name} is not a server name (lowercase letters, digits and dashes; not {LOCAL})", path.display()));
            }
            valid_url(&entry.url).map_err(|e| format!("{}: {name}: {e}", path.display()))?;
        }
        if self.current != LOCAL && !self.servers.contains_key(&self.current) {
            return Err(format!("{}: the current server {} is not in the list", path.display(), self.current));
        }
        Ok(())
    }
}

fn valid_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 40
        && (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && bytes.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
}

/// An address without a trailing slash. Only a loopback address may be plain http: a sign-in and a token must not travel in clear text.
fn valid_url(raw: &str) -> Result<String, String> {
    let url = reqwest::Url::parse(raw).map_err(|e| format!("{raw} is not an address: {e}"))?;
    let loopback = matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
    if url.scheme() == "https" || (url.scheme() == "http" && loopback) {
        Ok(raw.trim_end_matches('/').to_string())
    } else {
        Err(format!("{raw} must be https, or http on a loopback address"))
    }
}

fn checked_name(name: &str) -> Result<String, String> {
    if valid_name(name) {
        Ok(name.to_string())
    } else {
        Err(format!("{name} is not a server name"))
    }
}

fn path() -> PathBuf {
    config::data_dir().join(FILE)
}

fn read() -> Result<File, String> {
    let path = path();
    let file = match fs::read_to_string(&path) {
        Ok(text) => serde_json::from_str::<File>(&text).map_err(|e| format!("{} is not valid: {e}", path.display()))?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => File::empty(),
        Err(e) => return Err(format!("cannot read {}: {e}", path.display())),
    };
    file.check(&path)?;
    Ok(file)
}

/// Writes the file to a temporary file with mode 0600, then renames it over the old one, so a reader never sees half a file.
fn write(file: &File) -> Result<(), String> {
    let path = path();
    let dir = path.parent().map(PathBuf::from).unwrap_or_default();
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    file.check(&path)?;
    let json = serde_json::to_string_pretty(file).map_err(|e| e.to_string())?;
    let tmp = dir.join(format!("{FILE}.tmp"));
    let mut options = OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut out = options.open(&tmp).map_err(|e| e.to_string())?;
    out.write_all(format!("{json}\n").as_bytes()).and_then(|_| out.sync_all()).map_err(|e| e.to_string())?;
    drop(out);
    fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

/// Runs `f` while holding the lock on servers.json. The lock is released when the file handle goes.
fn locked<T>(f: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    let dir = config::data_dir();
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let lock = OpenOptions::new().create(true).write(true).truncate(false).open(dir.join(LOCK)).map_err(|e| e.to_string())?;
    lock.lock().map_err(|e| format!("cannot lock {LOCK}: {e}"))?;
    f()
}

/// Reads, changes and writes servers.json under the lock.
fn update(change: impl FnOnce(&mut File) -> Result<(), String>) -> Result<File, String> {
    locked(|| {
        let mut file = read()?;
        change(&mut file)?;
        write(&file)?;
        Ok(file)
    })
}

/// Whether a session has passed its end, or its end cannot be read (then it is renewed).
pub fn expired(sign_in: &SignIn) -> bool {
    match OffsetDateTime::parse(&sign_in.session_expires_at, &Rfc3339) {
        Ok(end) => end <= OffsetDateTime::now_utc(),
        Err(_) => true,
    }
}

fn redirect() -> String {
    format!("{SCHEME}://auth/callback")
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ServerInfo {
    name: String,
    /// What the menu shows for it: this computer's name for the local server, the server's name otherwise.
    label: String,
    url: String,
    /// This computer's server. It needs no sign-in, so `signed_in` is true for it.
    local: bool,
    signed_in: bool,
}

/// What the webview may see of the servers: the list, the one in use, and why the last sign-in failed. No token is in it.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionState {
    current: String,
    servers: Vec<ServerInfo>,
    pending: bool,
    error: Option<String>,
}

#[derive(Default)]
struct Inner {
    /// The browser sign-in that is waiting: the server, the PKCE verifier, and the state its callback must carry.
    pending: Option<Pending>,
    error: Option<String>,
}

struct Pending {
    name: String,
    verifier: String,
    state: String,
}

#[derive(Default)]
pub struct Connections {
    inner: Mutex<Inner>,
    /// Held across a session refresh, so two calls near expiry do not both spend the same refresh token.
    refreshing: Mutex<()>,
}

/// This computer's name, as the OS reports it (`hostname`). Read once; the local server shows it instead of a fixed word.
fn computer_name() -> String {
    static NAME: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    NAME.get_or_init(|| {
        std::process::Command::new("hostname")
            .output()
            .ok()
            .and_then(|out| String::from_utf8(out.stdout).ok())
            .map(|name| name.trim().to_string())
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| LOCAL.into())
    })
    .clone()
}

fn servers_of(file: &File) -> Vec<ServerInfo> {
    let mut out = vec![ServerInfo { name: LOCAL.into(), label: computer_name(), url: config::local_address(), local: true, signed_in: true }];
    out.extend(file.servers.iter().map(|(name, entry)| ServerInfo {
        name: name.clone(),
        label: name.clone(),
        url: entry.url.clone(),
        local: false,
        signed_in: entry.sign_in.is_some(),
    }));
    out
}

async fn snapshot(app: &AppHandle) -> ConnectionState {
    let (current, servers, file_error) = match read() {
        Ok(file) => (file.current.clone(), servers_of(&file), None),
        Err(e) => (LOCAL.into(), servers_of(&File::empty()), Some(e)),
    };
    let connections = app.state::<Connections>();
    let inner = connections.inner.lock().await;
    ConnectionState {
        current,
        servers,
        pending: inner.pending.is_some(),
        error: inner.error.clone().or(file_error),
    }
}

/// Emits the current state to the webview. Call it with no lock held.
async fn publish(app: &AppHandle) {
    let _ = app.emit(EVENT, snapshot(app).await);
}

#[tauri::command]
pub async fn connection_state(app: AppHandle) -> ConnectionState {
    snapshot(&app).await
}

/// Adds a named server, as `agentbase server add` does. Only https, or plain http on a loopback address, is accepted.
#[tauri::command]
pub async fn connection_add(app: AppHandle, name: String, url: String) -> Result<(), String> {
    let name = checked_name(&name)?;
    if name == LOCAL {
        return Err(format!("{LOCAL} is the server config.json describes: it always exists"));
    }
    let parsed = reqwest::Url::parse(url.trim()).map_err(|_| "the address is not a valid URL".to_string())?;
    let loopback = matches!(parsed.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if !(parsed.scheme() == "https" || (parsed.scheme() == "http" && loopback)) {
        return Err("the address must be https, or http on a loopback address".into());
    }
    let url = parsed.as_str().trim_end_matches('/').to_string();
    locked(|| {
        let mut file = read()?;
        if file.servers.contains_key(&name) {
            return Err(format!("server {name} exists"));
        }
        file.servers.insert(name.clone(), Entry { url: url.clone(), sign_in: None });
        write(&file)
    })?;
    publish(&app).await;
    Ok(())
}

/// Makes a server the one in use. The terminals open on the old one are closed, and the webview reloads the machine list.
#[tauri::command]
pub async fn connection_use(app: AppHandle, name: String) -> Result<(), String> {
    let name = if name == LOCAL { name } else { checked_name(&name)? };
    locked(|| {
        let mut file = read()?;
        if name != LOCAL && !file.servers.contains_key(&name) {
            return Err(format!("no server named {name}: agentbase server list"));
        }
        file.current = name.clone();
        write(&file)
    })?;
    app.state::<Connections>().inner.lock().await.error = None;
    app.state::<pty::Terminals>().close_all();
    publish(&app).await;
    Ok(())
}

/// Opens the browser at the server's sign-in. It returns through the app's link (see `on_link`).
#[tauri::command]
pub async fn connection_sign_in(app: AppHandle, name: String) -> Result<(), String> {
    let name = checked_name(&name)?;
    let file = read()?;
    let entry = file.servers.get(&name).ok_or(format!("no server named {name}: agentbase server list"))?;
    let verifier = cloud::new_verifier()?;
    let state = cloud::new_verifier()?;
    let mut url = reqwest::Url::parse(&format!("{}/auth/cli", entry.url)).map_err(|e| e.to_string())?;
    url.query_pairs_mut()
        .append_pair("redirect_uri", &redirect())
        .append_pair("code_challenge", &cloud::challenge(&verifier))
        .append_pair("code_challenge_method", "S256")
        .append_pair("state", &state);
    {
        let connections = app.state::<Connections>();
        let mut inner = connections.inner.lock().await;
        inner.pending = Some(Pending { name, verifier, state });
        inner.error = None;
    }
    app.opener().open_url(url.as_str(), None::<&str>).map_err(|e| e.to_string())?;
    publish(&app).await;
    Ok(())
}

/// Called for each link the app is opened with. A link returns a sign-in started here when one is waiting; otherwise it is the
/// cloud sign-in's link (cloud.rs), which has the same callback path.
pub fn on_link(app: &AppHandle, link: &str) {
    let app = app.clone();
    let link = link.to_string();
    tauri::async_runtime::spawn(async move {
        let waiting = app.state::<Connections>().inner.lock().await.pending.is_some();
        if !waiting {
            return cloud::on_link(&app, &link);
        }
        if let Err(message) = complete(&app, &link).await {
            app.state::<Connections>().inner.lock().await.error = Some(message);
            publish(&app).await;
        }
    });
}

async fn complete(app: &AppHandle, link: &str) -> Result<(), String> {
    let url = reqwest::Url::parse(link).map_err(|e| e.to_string())?;
    if link.split(['?', '#']).next() != Some(redirect().as_str()) {
        return Ok(());
    }
    let query = |key: &str| url.query_pairs().find(|(k, _)| k == key).map(|(_, v)| v.into_owned());
    // The waiting sign-in is spent by this link, whatever it says: a sign-in works once.
    let pending = app.state::<Connections>().inner.lock().await.pending.take().ok_or("no sign-in is waiting: start it again from the app")?;
    if let Some(reason) = query("error_description").or_else(|| query("error")) {
        return Err(format!("sign-in was not completed: {reason}"));
    }
    if query("state").as_deref() != Some(pending.state.as_str()) {
        return Err("this sign-in was not started by this app".into());
    }
    let code = query("code").ok_or("the sign-in link has no code")?;
    let base = read()?.servers.get(&pending.name).map(|e| e.url.clone()).ok_or("the server was removed during sign-in")?;
    let body = serde_json::json!({ "code": code, "code_verifier": pending.verifier, "redirect_uri": redirect() });
    let sign_in = post_json::<SignIn>(&format!("{base}/auth/token"), &body, None).await?;
    update(|file| {
        let entry = file.servers.get_mut(&pending.name).ok_or("the server was removed during sign-in")?;
        entry.sign_in = Some(sign_in);
        Ok(())
    })?;
    publish(app).await;
    Ok(())
}

async fn post_json<T: for<'de> Deserialize<'de>>(url: &str, body: &serde_json::Value, bearer: Option<&str>) -> Result<T, String> {
    let mut req = reqwest::Client::new().post(url).json(body);
    if let Some(token) = bearer {
        req = req.bearer_auth(token);
    }
    let res = req.send().await.map_err(|_| format!("cannot reach {url} to finish the sign-in"))?;
    let status = res.status();
    if !status.is_success() {
        return Err(format!("sign-in was refused by the server (HTTP {})", status.as_u16()));
    }
    res.json().await.map_err(|_| "the server sent a sign-in the app does not understand".to_string())
}

/// The address and session of the server in use, for an API call. None when the local server is in use (the caller uses config.json).
/// An expired session is renewed first, and the new pair is written back under the lock.
pub async fn bearer(app: &AppHandle) -> Result<Option<(String, String)>, String> {
    let file = read()?;
    if file.current == LOCAL {
        return Ok(None);
    }
    let name = file.current.clone();
    let entry = file.servers.get(&name).ok_or(format!("no server named {name}"))?;
    let Some(sign_in) = entry.sign_in.clone() else {
        return Err(format!("not signed in to {name}: sign in from the app"));
    };
    if !expired(&sign_in) {
        return Ok(Some((entry.url.clone(), sign_in.session)));
    }
    let connections = app.state::<Connections>();
    let _gate = connections.refreshing.lock().await;
    // A call that waited may have renewed the session already.
    let current = read()?.servers.get(&name).and_then(|e| e.sign_in.clone());
    if let Some(current) = current.filter(|s| !expired(s)) {
        return Ok(Some((entry.url.clone(), current.session)));
    }
    let res = reqwest::Client::new()
        .post(format!("{}/auth/refresh", entry.url))
        .bearer_auth(&sign_in.refresh)
        .send()
        .await
        .map_err(|_| format!("cannot reach {} to renew the sign-in: check the address with agentbase server list", entry.url))?;
    if res.status() == reqwest::StatusCode::UNAUTHORIZED {
        // The session is over: forget it, so the app shows its "Sign in" notice for this server. A kept session would read as
        // signed in and fail on every call.
        update(|file| {
            if let Some(entry) = file.servers.get_mut(&name) {
                entry.sign_in = None;
            }
            Ok(())
        })?;
        publish(app).await;
        return Err(format!("the sign-in to {name} has ended: sign in again"));
    }
    if !res.status().is_success() {
        return Err(format!("renewing the sign-in to {name} failed (HTTP {})", res.status().as_u16()));
    }
    let renewed: SignIn = res.json().await.map_err(|_| "the server sent a sign-in the app does not understand".to_string())?;
    let url = entry.url.clone();
    let session = renewed.session.clone();
    update(|file| {
        let entry = file.servers.get_mut(&name).ok_or("the server was removed during the renewal")?;
        entry.sign_in = Some(renewed);
        Ok(())
    })?;
    Ok(Some((url, session)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_lowercase_letters_digits_and_dashes() {
        assert!(valid_name("cloud"));
        assert!(valid_name("staging-2"));
        assert!(!valid_name(""));
        assert!(!valid_name("-cloud"));
        assert!(!valid_name("Cloud"));
        assert!(!valid_name(&"a".repeat(41)));
    }

    #[test]
    fn addresses_are_https_or_loopback_http() {
        assert_eq!(valid_url("https://staging.example.com/").unwrap(), "https://staging.example.com");
        assert!(valid_url("http://127.0.0.1:3000").is_ok());
        assert!(valid_url("http://[::1]:3000").is_ok());
        assert!(valid_url("http://example.com").is_err());
        assert!(valid_url("not a url").is_err());
    }

    #[test]
    fn a_file_names_only_servers_it_lists() {
        let raw = r#"{"current":"cloud","servers":{"cloud":{"url":"https://staging.example.com"}}}"#;
        let file: File = serde_json::from_str(raw).unwrap();
        assert!(file.check(&PathBuf::from("servers.json")).is_ok());
        let missing: File = serde_json::from_str(r#"{"current":"other","servers":{}}"#).unwrap();
        assert!(missing.check(&PathBuf::from("servers.json")).is_err());
    }

    #[test]
    fn a_file_with_no_current_uses_local() {
        let file: File = serde_json::from_str("{}").unwrap();
        assert_eq!(file.current, LOCAL);
        assert!(file.servers.is_empty());
    }

    #[test]
    fn a_session_is_expired_when_its_end_has_passed_or_cannot_be_read() {
        let at = |end: &str| SignIn { session: "s".into(), refresh: "r".into(), session_expires_at: end.into() };
        assert!(expired(&at("2000-01-01T00:00:00Z")));
        assert!(!expired(&at("2999-01-01T00:00:00Z")));
        assert!(expired(&at("tomorrow")));
    }
}
