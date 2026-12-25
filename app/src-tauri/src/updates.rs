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
    let updater = app.updater().map_err(|e| {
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
