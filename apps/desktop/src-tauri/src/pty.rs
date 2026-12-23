// Terminals for the ADE and login views: a program run in a pseudo-terminal, with its output sent to the webview as events. The shell
// only moves bytes; what runs (and where it comes from) is decided by the webview's constants and settings.
//
// The commands run on the app's main thread, so none of them may wait on the program. Keys go to a writer thread per terminal: a program
// that stops reading its input fills the terminal's buffer, and a write made here would then block the whole app until it was killed.
// Output goes to the webview as base64, which is a third of the size of a JSON list of numbers and is checked in one step.

use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::collections::HashMap;
use base64::Engine as _;
use std::io::{Read, Write};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex, MutexGuard};
use tauri::{AppHandle, Emitter, State};

pub const DATA_EVENT: &str = "pty-data";
pub const EXIT_EVENT: &str = "pty-exit";

struct Session {
    master: Box<dyn MasterPty + Send>,
    /// The keys for the writer thread. Dropping it (when the session goes) ends that thread.
    input: Sender<Vec<u8>>,
    child: Box<dyn Child + Send + Sync>,
}

/// The open terminals, by the id the webview chose for each.
#[derive(Default)]
pub struct Terminals {
    sessions: Arc<Mutex<HashMap<u32, Session>>>,
}

#[derive(Serialize, Clone)]
struct Data {
    id: u32,
    /// The bytes, in standard base64.
    data: String,
}

#[derive(Serialize, Clone)]
struct Exit {
    id: u32,
    code: Option<u32>,
}

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

/// The open terminals. A lock poisoned by a panic elsewhere still holds a usable map, so it is taken anyway rather than failing every call.
fn open(sessions: &Mutex<HashMap<u32, Session>>) -> MutexGuard<'_, HashMap<u32, Session>> {
    sessions.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl Terminals {
    /// Ends every program. Called when the page is reloaded after its process crashed: the new page knows none of the old terminals.
    pub fn close_all(&self) {
        for session in open(&self.sessions).values_mut() {
            let _ = session.child.kill();
        }
    }
}

/// The PATH a terminal runs with: the user's `~/.local/bin` first, then `current`. None when there is no home folder or the folder is
/// already on `current`, so the terminal keeps the PATH it has.
fn path_with_local_bin(home: Option<&str>, current: &str) -> Option<String> {
    let local = format!("{}/.local/bin", home?.trim_end_matches('/'));
    if current.split(':').any(|dir| dir == local) {
        return None;
    }
    Some(if current.is_empty() { local } else { format!("{local}:{current}") })
}

#[cfg(test)]
mod tests {
    use super::path_with_local_bin;

    #[test]
    fn adds_the_user_bin_in_front_when_missing() {
        assert_eq!(path_with_local_bin(Some("/home/boxd"), "/usr/bin:/bin").as_deref(), Some("/home/boxd/.local/bin:/usr/bin:/bin"));
    }

    #[test]
    fn keeps_the_path_when_the_user_bin_is_already_there() {
        assert_eq!(path_with_local_bin(Some("/home/boxd"), "/usr/bin:/home/boxd/.local/bin"), None);
    }

    #[test]
    fn uses_only_the_user_bin_when_the_path_is_empty_and_nothing_when_there_is_no_home() {
        assert_eq!(path_with_local_bin(Some("/home/boxd/"), "").as_deref(), Some("/home/boxd/.local/bin"));
        assert_eq!(path_with_local_bin(None, "/usr/bin"), None);
    }
}

#[tauri::command]
pub fn pty_open(app: AppHandle, terminals: State<Terminals>, id: u32, program: String, args: Vec<String>, cwd: Option<String>, cols: u16, rows: u16) -> Result<(), String> {
    if open(&terminals.sessions).contains_key(&id) {
        return Err(format!("terminal {id} is already open"));
    }
    let pair = native_pty_system().openpty(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 }).map_err(err)?;
    let mut cmd = CommandBuilder::new(program);
    cmd.args(args);
    // The agentbase command is installed in ~/.local/bin, which a desktop session's PATH may not include: the terminal searches it too.
    if let Some(path) = path_with_local_bin(std::env::var("HOME").ok().as_deref(), &std::env::var("PATH").unwrap_or_default()) {
        cmd.env("PATH", path);
    }
    if let Some(dir) = cwd {
        cmd.cwd(dir);
    }
    let child = pair.slave.spawn_command(cmd).map_err(err)?;
    drop(pair.slave);
    let mut reader = pair.master.try_clone_reader().map_err(err)?;
    let mut writer = pair.master.take_writer().map_err(err)?;
    let (input, keys) = mpsc::channel::<Vec<u8>>();
    std::thread::spawn(move || {
        // Ends when the session is dropped (the channel closes) or the program is gone (the write fails).
        for data in keys {
            if writer.write_all(&data).and_then(|()| writer.flush()).is_err() {
                break;
            }
        }
    });
    open(&terminals.sessions).insert(id, Session { master: pair.master, input, child });

    let sessions = Arc::clone(&terminals.sessions);
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let data = base64::engine::general_purpose::STANDARD.encode(&buf[..n]);
                    let _ = app.emit(DATA_EVENT, Data { id, data });
                }
            }
        }
        // The program's output ended: it has exited (or was closed). Its status is sent once.
        let taken = open(&sessions).remove(&id);
        if let Some(mut session) = taken {
            let code = session.child.wait().ok().map(|status| status.exit_code());
            let _ = app.emit(EXIT_EVENT, Exit { id, code });
        }
    });
    Ok(())
}

#[tauri::command]
pub fn pty_write(terminals: State<Terminals>, id: u32, data: Vec<u8>) -> Result<(), String> {
    let sessions = open(&terminals.sessions);
    let session = sessions.get(&id).ok_or_else(|| format!("no terminal {id}"))?;
    session.input.send(data).map_err(|_| format!("terminal {id} has ended"))
}

#[tauri::command]
pub fn pty_resize(terminals: State<Terminals>, id: u32, cols: u16, rows: u16) -> Result<(), String> {
    let sessions = open(&terminals.sessions);
    let session = sessions.get(&id).ok_or_else(|| format!("no terminal {id}"))?;
    session.master.resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 }).map_err(err)
}

/// Ends the program. Its last output and its exit status still arrive as events, unless the terminal was already gone.
#[tauri::command]
pub fn pty_close(terminals: State<Terminals>, id: u32) -> Result<(), String> {
    if let Some(session) = open(&terminals.sessions).get_mut(&id) {
        session.child.kill().map_err(err)?;
    }
    Ok(())
}
