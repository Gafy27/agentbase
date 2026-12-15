// Terminals for the ADE and login views: a program run in a pseudo-terminal, with its output sent to the webview as events. The shell
// only moves bytes; what runs (and where it comes from) is decided by the webview's constants and settings.

use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, State};

pub const DATA_EVENT: &str = "pty-data";
pub const EXIT_EVENT: &str = "pty-exit";

struct Session {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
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
    data: Vec<u8>,
}

#[derive(Serialize, Clone)]
struct Exit {
    id: u32,
    code: Option<u32>,
}

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

#[tauri::command]
pub fn pty_open(app: AppHandle, terminals: State<Terminals>, id: u32, program: String, args: Vec<String>, cwd: Option<String>, cols: u16, rows: u16) -> Result<(), String> {
    if terminals.sessions.lock().map_err(err)?.contains_key(&id) {
        return Err(format!("terminal {id} is already open"));
    }
    let pair = native_pty_system().openpty(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 }).map_err(err)?;
    let mut cmd = CommandBuilder::new(program);
    cmd.args(args);
    if let Some(dir) = cwd {
        cmd.cwd(dir);
    }
    let child = pair.slave.spawn_command(cmd).map_err(err)?;
    drop(pair.slave);
    let mut reader = pair.master.try_clone_reader().map_err(err)?;
    let writer = pair.master.take_writer().map_err(err)?;
    terminals.sessions.lock().map_err(err)?.insert(id, Session { master: pair.master, writer, child });

    let sessions = Arc::clone(&terminals.sessions);
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    let _ = app.emit(DATA_EVENT, Data { id, data: buf[..n].to_vec() });
                }
            }
        }
        // The program's output ended: it has exited (or was closed). Its status is sent once.
        let taken = sessions.lock().ok().and_then(|mut m| m.remove(&id));
        if let Some(mut session) = taken {
            let code = session.child.wait().ok().map(|status| status.exit_code());
            let _ = app.emit(EXIT_EVENT, Exit { id, code });
        }
    });
    Ok(())
}

#[tauri::command]
pub fn pty_write(terminals: State<Terminals>, id: u32, data: Vec<u8>) -> Result<(), String> {
    let mut sessions = terminals.sessions.lock().map_err(err)?;
    let session = sessions.get_mut(&id).ok_or_else(|| format!("no terminal {id}"))?;
    session.writer.write_all(&data).map_err(err)?;
    session.writer.flush().map_err(err)
}

#[tauri::command]
pub fn pty_resize(terminals: State<Terminals>, id: u32, cols: u16, rows: u16) -> Result<(), String> {
    let sessions = terminals.sessions.lock().map_err(err)?;
    let session = sessions.get(&id).ok_or_else(|| format!("no terminal {id}"))?;
    session.master.resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 }).map_err(err)
}

/// Ends the program. Its last output and its exit status still arrive as events, unless the terminal was already gone.
#[tauri::command]
pub fn pty_close(terminals: State<Terminals>, id: u32) -> Result<(), String> {
    if let Some(session) = terminals.sessions.lock().map_err(err)?.get_mut(&id) {
        session.child.kill().map_err(err)?;
    }
    Ok(())
}
