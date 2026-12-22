// Cloud mode: browser sign-in with PKCE through the cloud server's own /auth routes (the owner's sign-in form, the same flow the CLI uses), and the
// session it leaves. The refresh token is kept in the OS keychain; the session is kept in memory here and renewed before it expires.
// Nothing returned to the webview holds a token: it gets CloudState (the mode, why the last sign-in failed). Local mode sends no request
// to the cloud: nothing here runs until the person signs in.

use crate::config::{self, CloudConfig};
use crate::servers::{self, SignIn};
use base64::Engine as _;
use keyring::Entry;
use serde::Serialize;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_opener::OpenerExt;
use tauri::async_runtime::Mutex;

/// The event the shell emits with the new CloudState whenever it changes.
pub const EVENT: &str = "cloud-state";
const KEYCHAIN_SERVICE: &str = "dev.agentbase.desktop";
const KEYCHAIN_ACCOUNT: &str = "cloud-refresh-token";
/// The path the browser returns to, after the scheme: `<scheme>://auth/callback`.
const CALLBACK: &str = "auth/callback";

#[derive(Default)]
pub struct Cloud(Mutex<Inner>);

#[derive(Default)]
struct Inner {
    /// The sign-in the browser is doing: its PKCE verifier and state. The callback takes them, and it works once.
    pending: Option<Pending>,
    /// The signed-in session, with the server it belongs to. None is local mode.
    session: Option<Session>,
    /// Why the last sign-in or refresh failed, shown to the person. The next attempt clears it.
    error: Option<String>,
}

struct Pending {
    verifier: String,
    state: String,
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
    pending: bool,
    error: Option<String>,
}

fn b64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

/// A PKCE verifier or state: 64 random bytes in base64url (86 characters; RFC 7636 allows 43 to 128).
pub(crate) fn new_verifier() -> Result<String, String> {
    let mut bytes = [0u8; 64];
    getrandom::fill(&mut bytes).map_err(|e| e.to_string())?;
    Ok(b64(&bytes))
}

/// The S256 challenge of a verifier.
pub(crate) fn challenge(verifier: &str) -> String {
    b64(&Sha256::digest(verifier.as_bytes()))
}

fn redirect(cfg: &CloudConfig) -> String {
    format!("{}://{CALLBACK}", cfg.scheme)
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
        pending: inner.pending.is_some(),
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

/// Starts a sign-in: the browser opens on the cloud server's sign-in page and comes back through the link scheme (see `on_link`).
#[tauri::command]
pub async fn cloud_sign_in(app: AppHandle) -> Result<(), String> {
    let cfg = config::cloud()?.ok_or("cloud is not set up: add a cloud block to desktop.json")?;
    let verifier = new_verifier()?;
    let state = new_verifier()?;
    let mut url = reqwest::Url::parse(&format!("{}/auth/cli", cfg.server_url)).map_err(|e| e.to_string())?;
    url.query_pairs_mut()
        .append_pair("redirect_uri", &redirect(&cfg))
        .append_pair("code_challenge", &challenge(&verifier))
        .append_pair("code_challenge_method", "S256")
        .append_pair("state", &state);
    {
        let cloud = app.state::<Cloud>();
        let mut inner = cloud.0.lock().await;
        inner.pending = Some(Pending { verifier, state });
        inner.error = None;
    }
    app.opener().open_url(url.as_str(), None::<&str>).map_err(|e| e.to_string())?;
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

/// Called for each link the app is opened with. Only the sign-in's own callback link is acted on; any other link is ignored.
pub fn on_link(app: &AppHandle, link: &str) {
    let app = app.clone();
    let link = link.to_string();
    tauri::async_runtime::spawn(async move {
        if let Err(message) = complete(&app, &link).await {
            app.state::<Cloud>().0.lock().await.error = Some(message);
            publish(&app).await;
        }
    });
}

async fn complete(app: &AppHandle, link: &str) -> Result<(), String> {
    let Some(cfg) = config::cloud()? else { return Ok(()) };
    if link.split(['?', '#']).next() != Some(redirect(&cfg).as_str()) {
        return Ok(());
    }
    let url = reqwest::Url::parse(link).map_err(|e| e.to_string())?;
    let query = |key: &str| url.query_pairs().find(|(k, _)| k == key).map(|(_, v)| v.into_owned());
    // The waiting sign-in is spent by this link, whatever it says: a sign-in works once.
    let pending = app.state::<Cloud>().0.lock().await.pending.take().ok_or("no sign-in is waiting: start it again from the app")?;
    if let Some(reason) = query("error_description").or_else(|| query("error")) {
        return Err(format!("sign-in was not completed: {reason}"));
    }
    if query("state").as_deref() != Some(pending.state.as_str()) {
        return Err("this sign-in was not started by this app".into());
    }
    let code = query("code").ok_or("the sign-in link has no code")?;
    let body = serde_json::json!({ "code": code, "code_verifier": pending.verifier, "redirect_uri": redirect(&cfg) });
    let res = reqwest::Client::new()
        .post(format!("{}/auth/token", cfg.server_url))
        .json(&body)
        .send()
        .await
        .map_err(|_| format!("cannot reach {} to finish the sign-in", cfg.server_url))?;
    if !res.status().is_success() {
        return Err(format!("sign-in was refused by the server (HTTP {})", res.status().as_u16()));
    }
    let sign_in: SignIn = res.json().await.map_err(|_| "the server sent a sign-in the app does not understand".to_string())?;
    store_refresh(&sign_in.refresh)?;
    app.state::<Cloud>().0.lock().await.session = Some(Session { sign_in });
    publish(app).await;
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn challenge_matches_the_rfc_7636_example() {
        assert_eq!(challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
    }

    #[test]
    fn a_new_verifier_is_long_enough_and_unique() {
        let (a, b) = (new_verifier().unwrap(), new_verifier().unwrap());
        assert!((43..=128).contains(&a.len()));
        assert_ne!(a, b);
    }
}
