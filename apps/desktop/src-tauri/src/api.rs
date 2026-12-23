// The webview's only way to the API: a proxy that adds the token. The token stays here. The webview sends a method and a path, and gets
// back the status and the JSON body. Each reply is checked with zod on the webview side. The request goes to the server in use
// (servers.rs), else the cloud sign-in (cloud.rs), else the local server with the owner's token (config.rs).

use crate::{cloud, config, servers};
use serde::Serialize;
use serde_json::Value;
use tauri::AppHandle;

/// The methods the API uses. Anything else is refused before a request is made.
const METHODS: [&str; 3] = ["GET", "POST", "DELETE"];

#[derive(Serialize)]
pub struct ApiReply {
    status: u16,
    body: Value,
}

fn check_path(path: &str) -> Result<(), String> {
    if !path.starts_with('/') || path.contains("://") {
        return Err("a request path starts with / and names no other host".into());
    }
    Ok(())
}

fn request(method: &str, url: &str, token: &str) -> Result<reqwest::RequestBuilder, String> {
    if !METHODS.contains(&method) {
        return Err(format!("method {method} is not used by the API"));
    }
    let method = reqwest::Method::from_bytes(method.as_bytes()).map_err(|e| e.to_string())?;
    Ok(reqwest::Client::new().request(method, url).bearer_auth(token))
}

#[tauri::command]
pub async fn api_call(app: AppHandle, method: String, path: String, body: Option<Value>) -> Result<ApiReply, String> {
    check_path(&path)?;
    // The server in use (servers.json) first; then the cloud sign-in (cloud.rs); else the local server (config.json).
    let (base, token) = match servers::bearer(&app).await? {
        Some(target) => target,
        None => match cloud::bearer(&app).await? {
            Some(target) => target,
            None => {
                let server = config::server()?;
                (server.url, server.token)
            }
        },
    };
    send(&base, &token, &method, &path, body).await
}

/// The local server's API, whatever server is in use. The desktop app reads the versions of its own paired apps here (GET /ades) and sends
/// one with an install to the cloud, which cannot see this computer.
#[tauri::command]
pub async fn local_api_call(method: String, path: String, body: Option<Value>) -> Result<ApiReply, String> {
    check_path(&path)?;
    let server = config::server()?;
    send(&server.url, &server.token, &method, &path, body).await
}

async fn send(base: &str, token: &str, method: &str, path: &str, body: Option<Value>) -> Result<ApiReply, String> {
    let mut req = request(method, &format!("{base}{path}"), token)?;
    if let Some(body) = body {
        req = req.json(&body);
    }
    let res = req.send().await.map_err(|e| format!("the agentbase API is not reachable at {base}: {e}"))?;
    let status = res.status().as_u16();
    let text = res.text().await.map_err(|e| e.to_string())?;
    let body = serde_json::from_str(&text).unwrap_or(Value::Null);
    Ok(ApiReply { status, body })
}
