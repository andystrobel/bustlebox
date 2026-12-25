mod service;
mod updates;

async fn tokio_sleep(duration: std::time::Duration) {
    // tauri's async runtime is tokio; avoid a direct tokio dependency for one sleep.
    let _ = tauri::async_runtime::spawn_blocking(move || std::thread::sleep(duration)).await;
}

use serde::Serialize;
use std::process::Command;
use std::sync::Mutex;
#[cfg(target_os = "macos")]
use tauri::{Emitter, Manager};

/// bustlebox:// links macOS handed to the app before the UI could take them
/// (e.g. a click in another app started Bustlebox). The UI drains this once ready.
#[derive(Default)]
struct PendingLinks(Mutex<Vec<String>>);

/// Returns and clears the links that arrived before the UI listened.
#[tauri::command]
fn take_pending_links(pending: tauri::State<PendingLinks>) -> Vec<String> {
    std::mem::take(&mut *pending.0.lock().unwrap_or_else(|e| e.into_inner()))
}

#[derive(Serialize)]
struct Connection {
    url: String,
    token: String,
}

/// Ensures the background server runs (installs/updates the LaunchAgent in
/// release builds) and returns how to reach it.
#[tauri::command]
async fn server_connection(app: tauri::AppHandle) -> Result<Connection, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (url, token) = service::ensure_running(&app)?;
        Ok(Connection { url, token })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Which text the start screen shows (see `service::startup_state`).
#[tauri::command]
async fn startup_state(app: tauri::AppHandle) -> String {
    tauri::async_runtime::spawn_blocking(move || service::startup_state(&app)).await.unwrap_or_else(|_| "start".into())
}

/// This machine joins a hub (concept 3.18): called after pairing and the optional data move.
#[tauri::command]
async fn connect_hub(app: tauri::AppHandle, hub_url: String, token: String, host_id: String) -> Result<Connection, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (url, token) = service::connect_hub(&app, &hub_url, &token, &host_id)?;
        Ok(Connection { url, token })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Leaves the hub: this machine is its own hub again.
#[tauri::command]
async fn disconnect_hub(app: tauri::AppHandle) -> Result<Connection, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (url, token) = service::disconnect_hub(&app)?;
        Ok(Connection { url, token })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ConnectionMode {
    mode: String,
    hub_url: Option<String>,
    /// This machine's host id when connected to a hub (from host.json).
    host_id: Option<String>,
}

/// "hub" or "remote", the hub address and this machine's host id when connected.
#[tauri::command]
fn connection_mode() -> ConnectionMode {
    let conn = service::read_connection();
    ConnectionMode { mode: conn.mode, hub_url: conn.hub_url, host_id: service::read_host_id() }
}

/// Native folder picker via AppleScript (no extra plugin needed).
#[tauri::command]
async fn pick_folder(prompt: String) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let script = format!(
            "POSIX path of (choose folder with prompt \"{}\")",
            prompt.replace('\\', "").replace('"', "")
        );
        let output = Command::new("/usr/bin/osascript")
            .args(["-e", &script])
            .output()
            .map_err(|e| e.to_string())?;
        if !output.status.success() {
            // User cancelled.
            return Ok(None);
        }
        let path = String::from_utf8_lossy(&output.stdout).trim().trim_end_matches('/').to_string();
        Ok(if path.is_empty() { None } else { Some(path) })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Shows a file or app in the Finder (e.g. the service app, to drag it into a privacy list).
#[tauri::command]
fn reveal_in_finder(path: String) -> Result<(), String> {
    if !path.starts_with('/') || !std::path::Path::new(&path).exists() {
        return Err("path not found".into());
    }
    Command::new("/usr/bin/open").arg("-R").arg(&path).spawn().map_err(|e| e.to_string())?;
    Ok(())
}

/// Opens http(s) links in the default browser, folders in Finder.
#[tauri::command]
fn open_external(target: String) -> Result<(), String> {
    let allowed = target.starts_with("https://")
        || target.starts_with("http://")
        // Privacy panes of System Settings (Computer Use rights).
        || target.starts_with("x-apple.systempreferences:com.apple.preference.security?Privacy_")
        || (target.starts_with('/') && std::path::Path::new(&target).exists());
    if !allowed {
        return Err("target not allowed".into());
    }
    Command::new("/usr/bin/open").arg(&target).spawn().map_err(|e| e.to_string())?;
    Ok(())
}

/// Restarts the background server (e.g. after updating CLIs).
#[tauri::command]
async fn restart_server(app: tauri::AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || service::restart(&app))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .manage(PendingLinks::default())
        .manage(updates::PendingUpdate::default())
        // Reopens the window where and as large as it was when closed (e.g. half of a second screen).
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .setup(|app| {
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }
            // Updates: check now and every 15 minutes (a small JSON); the UI also checks when
            // the window comes to the front. A found update is installed in
            // place and the UI offers the restart (it waits while agents work).
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    let _ = updates::check_and_install(&handle).await;
                    tokio_sleep(std::time::Duration::from_secs(15 * 60)).await;
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            server_connection,
            startup_state,
            connect_hub,
            disconnect_hub,
            connection_mode,
            pick_folder,
            open_external,
            reveal_in_finder,
            restart_server,
            take_pending_links,
            updates::pending_update,
            updates::check_for_update,
            updates::restart_for_update
        ])
        .build(tauri::generate_context!())
        .expect("error while running Bustlebox");

    app.run(|_app, _event| {
        // A click on a bustlebox:// link anywhere in macOS (concept 3.12): queue it
        // for a UI that is still starting, tell a running UI, bring the window up.
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Opened { urls } = &_event {
            let links: Vec<String> =
                urls.iter().filter(|u| u.scheme() == "bustlebox").map(|u| u.to_string()).collect();
            if links.is_empty() {
                return;
            }
            if let Some(pending) = _app.try_state::<PendingLinks>() {
                pending.0.lock().unwrap_or_else(|e| e.into_inner()).extend(links);
            }
            let _ = _app.emit("open-link", ());
            if let Some(window) = _app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }
    });
}
