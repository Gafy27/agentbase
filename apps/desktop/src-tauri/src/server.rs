// Keeps the agentbase server installed for this user. The app carries the server package as a resource. When the installed
// server is missing or is a different version from the one this app carries, the app runs that package's install.sh: it puts
// the CLI in ~/.local/share/agentbase and starts the server as a systemd user service, which starts at each login.
// Linux only for now; the macOS and Windows installers come next.
#![cfg(target_os = "linux")]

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
    if installed_version()?.as_deref() == Some(want.as_str()) {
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
