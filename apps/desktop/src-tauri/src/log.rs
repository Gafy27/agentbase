// The shell's log: one file, desktop.log in the data folder (config.rs), so a crash leaves a record the person can find and send. It holds
// panics in the shell, crashes of the page's own process and the page's uncaught errors. Nothing in it is a token or a request body.

use crate::config;
use std::fs::OpenOptions;
use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

const FILE: &str = "desktop.log";
const OLD_FILE: &str = "desktop.log.1";
/// Past this size the file moves to desktop.log.1 (replacing the older one), so the log never grows without end.
const MAX_BYTES: u64 = 1024 * 1024;
/// A line the page sends is cut to this many characters, so a runaway message cannot fill the file.
const MAX_LINE: usize = 4000;

static WRITE: Mutex<()> = Mutex::new(());

pub fn path() -> PathBuf {
    config::data_dir().join(FILE)
}

/// Adds one line, with the time in seconds since 1970 (UTC). A log that cannot be written is skipped: logging never stops the app.
pub fn line(source: &str, message: &str) {
    let _guard = WRITE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let file = path();
    if let Some(dir) = file.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if std::fs::metadata(&file).map(|m| m.len() > MAX_BYTES).unwrap_or(false) {
        let _ = std::fs::rename(&file, config::data_dir().join(OLD_FILE));
    }
    let secs = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let text: String = message.chars().take(MAX_LINE).collect::<String>().replace('\n', "\n    ");
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(&file) {
        let _ = writeln!(f, "{secs} [{source}] {text}");
    }
    eprintln!("agentbase desktop [{source}] {text}");
}

/// Logs every panic in the shell, then lets the default hook print it as before.
pub fn install_panic_hook() {
    let default = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let thread = std::thread::current().name().unwrap_or("unnamed").to_string();
        line("panic", &format!("thread {thread}: {info}"));
        default(info);
    }));
}

/// The page reports an error it did not handle: a render error, an uncaught exception or a rejected promise.
#[tauri::command]
pub fn log_error(message: String) {
    line("page", &message);
}
