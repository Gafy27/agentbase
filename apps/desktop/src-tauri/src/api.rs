// The webview's only way to the API: a proxy that adds the owner's token. The token stays here. The webview sends a method and a path,
// and gets back the status and the JSON body. Each reply is checked with zod on the webview side.
//
// Chat events are a server-sent stream. `api_stream_start` reads it chunk by chunk and emits each chunk as an event, so the webview
// parses the frames. The chunks are bytes, because a multi-byte character can be split across two of them.

use crate::config;
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, State};

/// The methods the API uses. Anything else is refused before a request is made.
const METHODS: [&str; 3] = ["GET", "POST", "DELETE"];
pub const STREAM_EVENT: &str = "api-stream";
pub const STREAM_END_EVENT: &str = "api-stream-end";

#[derive(Serialize)]
pub struct ApiReply {
    status: u16,
    body: Value,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct StreamChunk {
    stream_id: String,
    chunk: Vec<u8>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct StreamEnd {
    stream_id: String,
    status: Option<u16>,
    error: Option<String>,
}

/// The open streams, by the id the webview gave them.
#[derive(Default)]
pub struct Streams(Mutex<HashMap<String, tauri::async_runtime::JoinHandle<()>>>);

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
pub async fn api_call(method: String, path: String, body: Option<Value>) -> Result<ApiReply, String> {
    check_path(&path)?;
    let server = config::server()?;
    let mut req = request(&method, &format!("{}{path}", server.url), &server.token)?;
    if let Some(body) = body {
        req = req.json(&body);
    }
    let res = req.send().await.map_err(|e| format!("the agentbase API is not reachable at {}: {e}", server.url))?;
    let status = res.status().as_u16();
    let text = res.text().await.map_err(|e| e.to_string())?;
    let body = serde_json::from_str(&text).unwrap_or(Value::Null);
    Ok(ApiReply { status, body })
}

#[tauri::command]
pub async fn api_stream_start(app: AppHandle, stream_id: String, path: String) -> Result<(), String> {
    check_path(&path)?;
    let server = config::server()?;
    let url = format!("{}{path}", server.url);
    let mut res = request("GET", &url, &server.token)?.header("accept", "text/event-stream").send().await.map_err(|e| e.to_string())?;
    let status = res.status().as_u16();
    let id = stream_id.clone();
    let task_app = app.clone();
    let handle = tauri::async_runtime::spawn(async move {
        let app = task_app;
        let mut error = None;
        loop {
            match res.chunk().await {
                Ok(Some(bytes)) => {
                    let _ = app.emit(STREAM_EVENT, StreamChunk { stream_id: id.clone(), chunk: bytes.to_vec() });
                }
                Ok(None) => break,
                Err(e) => {
                    error = Some(e.to_string());
                    break;
                }
            }
        }
        let _ = app.emit(STREAM_END_EVENT, StreamEnd { stream_id: id.clone(), status: Some(status), error });
        app.state::<Streams>().0.lock().map(|mut m| m.remove(&id)).ok();
    });
    let streams: State<Streams> = app.state();
    streams.0.lock().map_err(|e| e.to_string())?.insert(stream_id, handle);
    Ok(())
}

#[tauri::command]
pub fn api_stream_stop(streams: State<Streams>, stream_id: String) -> Result<(), String> {
    if let Some(handle) = streams.0.lock().map_err(|e| e.to_string())?.remove(&stream_id) {
        handle.abort();
    }
    Ok(())
}
