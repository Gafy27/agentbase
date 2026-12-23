// Keeps the agentbase server installed for this user. The app carries the server package as a resource. When the installed
// server is missing or is a different version from the one this app carries, the app runs that package's install.sh: it puts
// the CLI in ~/.local/share/agentbase and starts the server at each login: a systemd user service on Linux, a launchd agent on
// macOS (packaging/macos/install.sh). Without it a fresh Mac had no server and no config, so the app showed "unreachable".
// The Windows installer comes next.
#![cfg(any(target_os = "linux", target_os = "macos"))]

use std::path::{Path, PathBuf};
use std::process::Command;
use tauri::{AppHandle, Manager};

/// Checks the install in the background, so the window does not wait for it.
pub fn ensure_installed(app: &AppHandle) {
    let bundled = match app.path().resource_dir() {
        Ok(dir) => dir.join("agentbase"),
        Err(err) => {
            eprintln!("agentbase: no resource folder, the server is not installed: {err}");
            return;
        }
    };
    std::thread::spawn(move || {
        if let Err(err) = install_if_needed(&bundled) {
            eprintln!("agentbase: the server is not installed: {err}");
        }
    });
}

fn install_if_needed(bundled: &Path) -> Result<(), String> {
    let installer = bundled.join("install.sh");
    // A build without the staged server package (a development build) has nothing to install.
    if !installer.is_file() {
        return Ok(());
    }
    let want = package_version(&bundled.join("package.json"))?;
    // A server installed before the ADE source was packaged has the same version but no apps/ade: install again so its
    // install.sh writes desktop.json, which the ADEs need.
    if installed_version()?.as_deref() == Some(want.as_str()) && installed_has_ade()? {
        return Ok(());
    }
    let status = Command::new("sh")
        .arg(&installer)
        .current_dir(bundled)
        .status()
        .map_err(|err| err.to_string())?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("install.sh exited with {status}"))
    }
}

fn package_version(path: &Path) -> Result<String, String> {
    let text = std::fs::read_to_string(path).map_err(|err| err.to_string())?;
    let json: serde_json::Value = serde_json::from_str(&text).map_err(|err| err.to_string())?;
    json["version"]
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| format!("{} has no version", path.display()))
}

/// Whether the installed server carries the ADE source (apps/ade), which an older install does not.
fn installed_has_ade() -> Result<bool, String> {
    let home = std::env::var("HOME").map_err(|err| err.to_string())?;
    let source: PathBuf = [home.as_str(), ".local/share/agentbase/apps/ade/cli.ts"].iter().collect();
    Ok(source.is_file())
}

/// The version of the installed command, or None when it is not installed or does not run.
fn installed_version() -> Result<Option<String>, String> {
    let home = std::env::var("HOME").map_err(|err| err.to_string())?;
    let command: PathBuf = [home.as_str(), ".local/share/agentbase/bin/agentbase"].iter().collect();
    if !command.is_file() {
        return Ok(None);
    }
    let out = Command::new(&command)
        .arg("--version")
        .output()
        .map_err(|err| err.to_string())?;
    if !out.status.success() {
        return Ok(None);
    }
    Ok(Some(String::from_utf8_lossy(&out.stdout).trim().to_owned()))
}

/// Stops a desktop app left running from an older install. The app is found by its program name, and an older one is one whose
/// program is not this one: a different path, or a file the install has since replaced ("(deleted)"). Another copy at this same path
/// is left alone, so the single-instance check still hands a second launch over to it. Runs before the app starts, so the new app
/// is not handed over to the old one. Linux only: it reads /proc.
#[cfg(target_os = "linux")]
pub fn stop_old_desktops() {
    let Ok(me) = std::env::current_exe() else { return };
    let Some(name) = me.file_name().map(|n| n.to_owned()) else { return };
    let my_pid = std::process::id();
    let mut old: Vec<u32> = Vec::new();
    let Ok(procs) = std::fs::read_dir("/proc") else { return };
    for entry in procs.flatten() {
        let Some(pid) = entry.file_name().to_str().and_then(|s| s.parse::<u32>().ok()) else { continue };
        if pid == my_pid {
            continue;
        }
        let Ok(exe) = std::fs::read_link(entry.path().join("exe")) else { continue };
        if exe.file_name() != Some(name.as_os_str()) {
            continue;
        }
        let exe_text = exe.to_string_lossy();
        if exe != me || exe_text.ends_with(" (deleted)") {
            old.push(pid);
        }
    }
    if old.is_empty() {
        return;
    }
    eprintln!("agentbase: stopping an older desktop app: {old:?}");
    for pid in &old {
        let _ = Command::new("kill").args(["-TERM", &pid.to_string()]).status();
    }
    for _ in 0..10 {
        if old.iter().all(|pid| !Path::new(&format!("/proc/{pid}")).exists()) {
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(500));
    }
    for pid in &old {
        let _ = Command::new("kill").args(["-KILL", &pid.to_string()]).status();
    }
}
