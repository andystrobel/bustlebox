//! Self-update (tauri-plugin-updater): the whole app (window and service) is
//! replaced in place; the restart is left to the UI so running agents are
//! not cut off.

use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_updater::UpdaterExt;

/// Version that is installed on disk and waits for a restart.
#[derive(Default)]
pub struct PendingUpdate(pub Mutex<Option<String>>);

/// Only one check at a time (timer and window focus can overlap).
static CHECKING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Ok(Some(version)): installed and waiting for a restart; Ok(None): up to date;
/// Err("busy"): another check is running; Err(message): check or install failed.
pub async fn check_and_install(app: &AppHandle) -> Result<Option<String>, String> {
    if cfg!(debug_assertions) {
        return Ok(None);
    }
    let state = app.state::<PendingUpdate>();
    if let Some(version) = state.0.lock().ok().and_then(|p| p.clone()) {
        return Ok(Some(version));
    }
    if CHECKING.swap(true, std::sync::atomic::Ordering::SeqCst) {
        return Err("busy".into());
    }
    let result = check_inner(app, &state).await;
    CHECKING.store(false, std::sync::atomic::Ordering::SeqCst);
    result
}

async fn check_inner(app: &AppHandle, state: &PendingUpdate) -> Result<Option<String>, String> {
    let mut builder = app.updater_builder();
    if let Some(extra) = extra_endpoint() {
        let mut endpoints = vec![extra];
        endpoints.extend(configured_endpoints(app));
        builder = builder.endpoints(endpoints).map_err(|e| e.to_string())?;
    }
    let updater = builder.build().map_err(|e| {
        log::warn!("updater: {e}");
        e.to_string()
    })?;
    let update = match updater.check().await {
        Ok(Some(update)) => update,
        Ok(None) => return Ok(None),
        // Offline or the update address unreachable: try again next time.
        Err(e) => {
            log::info!("update check failed: {e}");
            return Err(e.to_string());
        }
    };
    let version = update.version.clone();
    match update.download_and_install(|_, _| {}, || {}).await {
        Ok(()) => {
            if let Ok(mut pending) = state.0.lock() {
                *pending = Some(version.clone());
            }
            let _ = app.emit("update-ready", version.clone());
            Ok(Some(version))
        }
        Err(e) => {
            log::warn!("update install failed: {e}");
            Err(e.to_string())
        }
    }
}

/// Optional own update address, e.g. a test channel for your own Macs: the first
/// line of `update-endpoint.txt` in the data folder. It is asked first; the
/// addresses from tauri.conf.json follow as fallback. Updates stay signed, so
/// only packages signed with the app's updater key are installed.
fn extra_endpoint() -> Option<tauri::Url> {
    let path = crate::service::data_dir().ok()?.join("update-endpoint.txt");
    let text = std::fs::read_to_string(path).ok()?;
    let line = text.lines().map(str::trim).find(|l| !l.is_empty() && !l.starts_with('#'))?;
    match tauri::Url::parse(line) {
        Ok(url) if url.scheme() == "https" => Some(url),
        _ => {
            log::warn!("update-endpoint.txt: not an https address, ignored");
            None
        }
    }
}

fn configured_endpoints(app: &AppHandle) -> Vec<tauri::Url> {
    app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|u| u.get("endpoints"))
        .and_then(|e| e.as_array())
        .map(|list| list.iter().filter_map(|v| v.as_str()).filter_map(|s| tauri::Url::parse(s).ok()).collect())
        .unwrap_or_default()
}

/// Checks now (window comes to the front, or "Check for updates" in the settings).
#[tauri::command]
pub async fn check_for_update(app: AppHandle) -> Result<Option<String>, String> {
    check_and_install(&app).await
}

/// The version waiting for a restart, if any (the UI asks on start).
#[tauri::command]
pub fn pending_update(state: tauri::State<PendingUpdate>) -> Option<String> {
    state.0.lock().ok().and_then(|p| p.clone())
}

/// Restarts into the installed update (the service follows on start).
#[tauri::command]
pub fn restart_for_update(app: AppHandle) {
    app.restart();
}
