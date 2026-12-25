// Cloud mode: sign-in with the owner's password, through the cloud server's /auth/token route, and the session it leaves. The session is
// kept in memory here and renewed before it expires; the refresh token is kept in the OS keychain. Nothing returned to the webview holds
// a token: it gets CloudState (the mode, and why the last sign-in failed). Local mode sends no request to the cloud: nothing here runs
// until the person signs in.

use crate::config;
use crate::servers::{self, SignIn};
use keyring::Entry;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use tauri::async_runtime::Mutex;

/// The event the shell emits with the new CloudState whenever it changes.
pub const EVENT: &str = "cloud-state";
const KEYCHAIN_SERVICE: &str = "dev.agentbase.desktop";
const KEYCHAIN_ACCOUNT: &str = "cloud-refresh-token";

#[derive(Default)]
pub struct Cloud(Mutex<Inner>);

#[derive(Default)]
struct Inner {
    /// The signed-in session, with the server it belongs to. None is local mode.
    session: Option<Session>,
    /// Why the last sign-in or refresh failed, shown to the person. The next attempt clears it.
    error: Option<String>,
}

struct Session {
    sign_in: SignIn,
}

/// What the webview may see of cloud mode. No token is in it.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CloudState {
    mode: &'static str,
    configured: bool,
    error: Option<String>,
}

fn keychain() -> Result<Entry, String> {
    Entry::new(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT).map_err(|e| e.to_string())
}

fn store_refresh(token: &str) -> Result<(), String> {
    keychain()?.set_password(token).map_err(|e| e.to_string())
}

/// Removes the stored refresh token. A missing one is not an error: there is nothing to remove.
fn forget_refresh() -> Result<(), String> {
    match keychain()?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

async fn current(app: &AppHandle) -> CloudState {
    let cloud = app.state::<Cloud>();
    let inner = cloud.0.lock().await;
    // A broken cloud block is shown as the error, so the person sees why Upgrade is off.
    let (configured, setup_error) = match config::cloud() {
        Ok(cfg) => (cfg.is_some(), None),
        Err(e) => (false, Some(e)),
    };
    CloudState {
        mode: if inner.session.is_some() { "cloud" } else { "local" },
        configured,
        error: inner.error.clone().or(setup_error),
    }
}

/// Emits the current state to the webview. Call it with no lock held.
async fn publish(app: &AppHandle) {
    let _ = app.emit(EVENT, current(app).await);
}

#[tauri::command]
pub async fn cloud_state(app: AppHandle) -> CloudState {
    current(&app).await
}

/// Signs in with the owner's password. The server checks it and returns a session and a refresh token. A wrong password is refused,
/// and nothing is kept. The password is sent once and not stored.
#[tauri::command]
pub async fn cloud_sign_in(app: AppHandle, password: String) -> Result<(), String> {
    let cfg = config::cloud()?.ok_or("cloud is not set up: add a cloud block to desktop.json")?;
    let res = reqwest::Client::new()
        .post(format!("{}/auth/token", cfg.server_url))
        .json(&serde_json::json!({ "password": password }))
        .send()
        .await
        .map_err(|_| format!("cannot reach {} to finish the sign-in", cfg.server_url))?;
    if res.status() == reqwest::StatusCode::UNAUTHORIZED {
        return Err("the password is not right".into());
    }
    if !res.status().is_success() {
        return Err(format!("sign-in was refused by the server (HTTP {})", res.status().as_u16()));
    }
    let sign_in: SignIn = res.json().await.map_err(|_| "the server sent a sign-in the app does not understand".to_string())?;
    store_refresh(&sign_in.refresh)?;
    {
        let cloud = app.state::<Cloud>();
        let mut inner = cloud.0.lock().await;
        inner.session = Some(Session { sign_in });
        inner.error = None;
    }
    publish(&app).await;
    Ok(())
}

/// Forgets the session: the keychain item goes, the session is dropped, and the app is in local mode again.
#[tauri::command]
pub async fn cloud_sign_out(app: AppHandle) -> Result<(), String> {
    *app.state::<Cloud>().0.lock().await = Inner::default();
    forget_refresh()?;
    publish(&app).await;
    Ok(())
}

/// The server address and session for an API call in cloud mode, renewed first when it is near expiry. None in local mode, where the
/// caller uses the local server. A renewal the server refuses ends the session.
pub async fn bearer(app: &AppHandle) -> Result<Option<(String, String)>, String> {
    let cloud = app.state::<Cloud>();
    let mut inner = cloud.0.lock().await;
    let Some(session) = inner.session.as_ref() else { return Ok(None) };
    let cfg = config::cloud()?.ok_or("cloud is not set up: add a cloud block to desktop.json")?;
    if !servers::expired(&session.sign_in) {
        return Ok(Some((cfg.server_url, session.sign_in.session.clone())));
    }
    // Held across the renewal, so two calls near expiry do not both spend the same single-use refresh token.
    let refresh = keychain()?.get_password().map_err(|_| "the cloud sign-in is missing: sign in again".to_string())?;
    let res = reqwest::Client::new()
        .post(format!("{}/auth/refresh", cfg.server_url))
        .bearer_auth(&refresh)
        .send()
        .await
        .map_err(|_| format!("cannot reach {} to renew the sign-in", cfg.server_url))?;
    if res.status() == reqwest::StatusCode::UNAUTHORIZED {
        *inner = Inner { error: Some("your cloud sign-in ended: sign in again".into()), ..Inner::default() };
        forget_refresh()?;
        drop(inner);
        publish(app).await;
        return Err("the cloud sign-in has ended".into());
    }
    if !res.status().is_success() {
        return Err(format!("renewing the cloud sign-in failed (HTTP {})", res.status().as_u16()));
    }
    let renewed: SignIn = res.json().await.map_err(|_| "the server sent a sign-in the app does not understand".to_string())?;
    store_refresh(&renewed.refresh)?;
    let session = renewed.session.clone();
    inner.session = Some(Session { sign_in: renewed });
    drop(inner);
    publish(app).await;
    Ok(Some((cfg.server_url, session)))
}
