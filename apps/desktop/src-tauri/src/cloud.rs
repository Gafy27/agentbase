// Cloud mode: browser sign-in with PKCE, and the session it leaves. The refresh token is kept in the OS keychain; the access token is kept
// in memory here and refreshed before it expires. Nothing returned to the webview holds a token: it gets CloudState (the mode, the
// account's e-mail, why the last sign-in failed). Local mode sends no request to the cloud: nothing here runs until the person signs in.

use crate::config::{self, CloudConfig};
use base64::Engine as _;
use keyring::Entry;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_opener::OpenerExt;
use tauri::async_runtime::Mutex;

/// The event the shell emits with the new CloudState whenever it changes.
pub const EVENT: &str = "cloud-state";
const KEYCHAIN_SERVICE: &str = "dev.agentbase.desktop";
const KEYCHAIN_ACCOUNT: &str = "cloud-refresh-token";
/// The path the browser returns to, after the scheme: `<scheme>://auth/callback`.
const CALLBACK: &str = "auth/callback";
/// The access token is refreshed this long before it expires, so a request does not go out with one about to lapse.
const REFRESH_MARGIN: Duration = Duration::from_secs(60);
/// The sign-in providers the Supabase project has turned on.
const PROVIDERS: [&str; 2] = ["github", "google"];

#[derive(Default)]
pub struct Cloud(Mutex<Inner>);

#[derive(Default)]
struct Inner {
    /// The PKCE verifier of the sign-in the browser is doing. The callback takes it, and it works once.
    verifier: Option<String>,
    /// The signed-in session. None is local mode.
    session: Option<Session>,
    /// Why the last sign-in or refresh failed, shown to the person. The next attempt clears it.
    error: Option<String>,
}

struct Session {
    access: String,
    expires_at: Instant,
    email: Option<String>,
}

/// What the webview may see of cloud mode. No token is in it.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct CloudState {
    mode: &'static str,
    configured: bool,
    pending: bool,
    email: Option<String>,
    error: Option<String>,
}

#[derive(Deserialize)]
struct TokenReply {
    access_token: String,
    refresh_token: String,
    expires_in: u64,
    user: Option<User>,
}

#[derive(Deserialize)]
struct User {
    email: Option<String>,
}

/// Why a token request failed. A refused one ends the sign-in; an unreachable one may succeed later, so the session is kept.
enum Failure {
    Refused(String),
    Unreachable(String),
}

impl Failure {
    fn message(&self) -> &str {
        match self {
            Failure::Refused(m) | Failure::Unreachable(m) => m,
        }
    }
}

fn b64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

/// A PKCE verifier: 64 random bytes in base64url (86 characters; RFC 7636 allows 43 to 128).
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

async fn token(cfg: &CloudConfig, grant: &str, body: serde_json::Value) -> Result<TokenReply, Failure> {
    let res = reqwest::Client::new()
        .post(format!("{}/auth/v1/token", cfg.supabase_url))
        .query(&[("grant_type", grant)])
        .header("apikey", &cfg.publishable_key)
        .json(&body)
        .send()
        .await
        .map_err(|e| Failure::Unreachable(format!("the sign-in service is not reachable: {e}")))?;
    let status = res.status();
    if status.is_client_error() {
        return Err(Failure::Refused(format!("the sign-in service refused it (HTTP {})", status.as_u16())));
    }
    if !status.is_success() {
        return Err(Failure::Unreachable(format!("the sign-in service failed (HTTP {})", status.as_u16())));
    }
    res.json().await.map_err(|_| Failure::Unreachable("the sign-in service sent a reply the app does not understand".into()))
}

fn session_from(reply: &TokenReply) -> Session {
    Session {
        access: reply.access_token.clone(),
        expires_at: Instant::now() + Duration::from_secs(reply.expires_in),
        email: reply.user.as_ref().and_then(|u| u.email.clone()),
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
        pending: inner.verifier.is_some(),
        email: inner.session.as_ref().and_then(|s| s.email.clone()),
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

/// Starts a sign-in: the browser opens on the provider's page, and comes back through the link scheme (see `on_link`).
#[tauri::command]
pub async fn cloud_sign_in(app: AppHandle, provider: String) -> Result<(), String> {
    if !PROVIDERS.contains(&provider.as_str()) {
        return Err(format!("{provider} is not a sign-in provider"));
    }
    let cfg = config::cloud()?.ok_or("cloud is not set up: add a cloud block to desktop.json")?;
    let verifier = new_verifier()?;
    let mut url = reqwest::Url::parse(&format!("{}/auth/v1/authorize", cfg.supabase_url)).map_err(|e| e.to_string())?;
    url.query_pairs_mut()
        .append_pair("provider", &provider)
        .append_pair("redirect_to", &redirect(&cfg))
        .append_pair("code_challenge", &challenge(&verifier))
        .append_pair("code_challenge_method", "s256");
    {
        let cloud = app.state::<Cloud>();
        let mut inner = cloud.0.lock().await;
        inner.verifier = Some(verifier);
        inner.error = None;
    }
    app.opener().open_url(url.as_str(), None::<&str>).map_err(|e| e.to_string())?;
    publish(&app).await;
    Ok(())
}

/// Forgets the session: the keychain item goes, the access token is dropped, and the app is in local mode again.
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
    let url = reqwest::Url::parse(link).map_err(|e| e.to_string())?;
    if link.split(['?', '#']).next() != Some(redirect(&cfg).as_str()) {
        return Ok(());
    }
    let query = |key: &str| url.query_pairs().find(|(k, _)| k == key).map(|(_, v)| v.into_owned());
    if let Some(reason) = query("error_description").or_else(|| query("error")) {
        return Err(format!("sign-in was not completed: {reason}"));
    }
    let code = query("code").ok_or("the sign-in link has no code")?;
    let verifier = app.state::<Cloud>().0.lock().await.verifier.take().ok_or("no sign-in is waiting: start it again from the app")?;
    let reply = token(&cfg, "pkce", serde_json::json!({ "auth_code": code, "code_verifier": verifier })).await.map_err(|f| f.message().to_string())?;
    store_refresh(&reply.refresh_token)?;
    app.state::<Cloud>().0.lock().await.session = Some(session_from(&reply));
    publish(app).await;
    Ok(())
}

/// The server address and access token for an API call in cloud mode, refreshed first when it is near expiry. None in local mode, where the
/// caller uses the local server. A refresh the sign-in service refuses ends the session.
pub async fn bearer(app: &AppHandle) -> Result<Option<(String, String)>, String> {
    let cloud = app.state::<Cloud>();
    let mut inner = cloud.0.lock().await;
    let Some(session) = inner.session.as_ref() else { return Ok(None) };
    let cfg = config::cloud()?.ok_or("cloud is not set up: add a cloud block to desktop.json")?;
    if session.expires_at.saturating_duration_since(Instant::now()) > REFRESH_MARGIN {
        return Ok(Some((cfg.server_url, session.access.clone())));
    }
    // Held across the refresh, so two calls near expiry do not both spend the same single-use refresh token.
    let refresh = keychain()?.get_password().map_err(|_| "the cloud sign-in is missing: sign in again".to_string())?;
    match token(&cfg, "refresh_token", serde_json::json!({ "refresh_token": refresh })).await {
        Ok(reply) => {
            store_refresh(&reply.refresh_token)?;
            let access = reply.access_token.clone();
            inner.session = Some(session_from(&reply));
            drop(inner);
            publish(app).await;
            Ok(Some((cfg.server_url, access)))
        }
        Err(Failure::Refused(message)) => {
            *inner = Inner { error: Some("your cloud sign-in ended: sign in again".into()), ..Inner::default() };
            forget_refresh()?;
            drop(inner);
            publish(app).await;
            Err(message)
        }
        Err(Failure::Unreachable(message)) => Err(message),
    }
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
