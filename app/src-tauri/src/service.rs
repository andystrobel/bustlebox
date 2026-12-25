//! Installs and supervises the Bustlebox server as a per-user LaunchAgent.
//!
//! The app bundle ships `server/Bustlebox Service.app` (the official Node.js
//! build in a small signed app bundle, so macOS lists the service as
//! "Bustlebox" with its icon for screen recording and accessibility) and
//! `server/server.mjs`. Development builds ship a bare `server/node` instead.
//! They are copied into the data directory so the
//! LaunchAgent does not depend on where the app lives (App Translocation,
//! moving the app). The server keeps running when the app is closed.

use std::fs;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::thread::sleep;
use std::time::{Duration, Instant};
use tauri::Manager;

const LABEL: &str = "app.bustlebox.server";
/// The service's app bundle and the executable inside it.
const SERVICE_APP: &str = "Bustlebox Service.app";
const SERVICE_EXE: &str = "Contents/MacOS/Bustlebox Service";
const DEFAULT_PORT: u16 = 47800;
/// Keychain item of this device's hub token (concept 3.18); the host process reads it too.
const KEYCHAIN_SERVICE: &str = "app.bustlebox.device";
const KEYCHAIN_ACCOUNT: &str = "hub";

/// How this machine takes part (concept 3.1): its own hub, or connected to one.
#[derive(serde::Serialize, serde::Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionFile {
    /// "hub" (default) or "remote".
    #[serde(default)]
    pub mode: String,
    #[serde(default)]
    pub hub_url: Option<String>,
}

impl ConnectionFile {
    fn remote_hub(&self) -> Option<&str> {
        if self.mode == "remote" { self.hub_url.as_deref() } else { None }
    }
}

pub fn read_connection() -> ConnectionFile {
    data_dir()
        .ok()
        .and_then(|d| fs::read_to_string(d.join("connection.json")).ok())
        .and_then(|c| serde_json::from_str(&c).ok())
        .unwrap_or_default()
}

fn write_connection(conn: &ConnectionFile) -> Result<(), String> {
    let data = data_dir()?;
    fs::create_dir_all(&data).map_err(|e| e.to_string())?;
    let json = serde_json::to_string_pretty(conn).map_err(|e| e.to_string())?;
    fs::write(data.join("connection.json"), json).map_err(|e| format!("write connection: {e}"))
}

fn keychain_get() -> Result<String, String> {
    let out = Command::new("/usr/bin/security")
        .args(["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT, "-w"])
        .output()
        .map_err(|e| e.to_string())?;
    let token = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if out.status.success() && !token.is_empty() { Ok(token) } else { Err("device token missing in the Keychain".into()) }
}

fn keychain_set(token: &str) -> Result<(), String> {
    run("/usr/bin/security", &["add-generic-password", "-U", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT, "-w", token])
}

fn keychain_delete() {
    let _ = Command::new("/usr/bin/security")
        .args(["delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT])
        .output();
}

pub fn read_host_id() -> Option<String> {
    let file = data_dir().ok()?.join("host.json");
    let value: serde_json::Value = serde_json::from_str(&fs::read_to_string(file).ok()?).ok()?;
    value.get("hostId")?.as_str().map(str::to_string)
}

/// host.json tells the host process where the hub is and which host it is.
fn write_host_file(data: &Path, hub_url: &str, host_id: &str) -> Result<(), String> {
    let file = data.join("host.json");
    let mut value: serde_json::Value = fs::read_to_string(&file)
        .ok()
        .and_then(|c| serde_json::from_str(&c).ok())
        .unwrap_or_else(|| serde_json::json!({}));
    value["hubUrl"] = serde_json::Value::String(hub_url.to_string());
    if value.get("hostId").and_then(|v| v.as_str()).is_none() {
        value["hostId"] = serde_json::Value::String(host_id.to_string());
    }
    fs::write(&file, serde_json::to_string_pretty(&value).unwrap()).map_err(|e| format!("write host.json: {e}"))
}

/// Switches this machine to a hub elsewhere: token into the Keychain, the
/// background service restarts as a host (it keeps running this machine's agents).
pub fn connect_hub(app: &tauri::AppHandle, hub_url: &str, token: &str, host_id: &str) -> Result<(String, String), String> {
    let data = data_dir()?;
    keychain_set(token)?;
    write_host_file(&data, hub_url, host_id)?;
    write_connection(&ConnectionFile { mode: "remote".into(), hub_url: Some(hub_url.to_string()) })?;
    if !dev_mode() {
        install_or_update(app, &data)?;
    }
    Ok((hub_url.to_string(), token.to_string()))
}

/// Back to a stand-alone hub on this machine.
pub fn disconnect_hub(app: &tauri::AppHandle) -> Result<(String, String), String> {
    write_connection(&ConnectionFile { mode: "hub".into(), hub_url: None })?;
    keychain_delete();
    ensure_running(app)
}

fn home() -> Result<PathBuf, String> {
    std::env::var("HOME").map(PathBuf::from).map_err(|_| "HOME not set".to_string())
}

pub(crate) fn data_dir() -> Result<PathBuf, String> {
    if let Ok(dir) = std::env::var("BUSTLEBOX_DATA_DIR") {
        return Ok(PathBuf::from(dir));
    }
    Ok(home()?.join("Library/Application Support/Bustlebox"))
}

fn port() -> u16 {
    std::env::var("BUSTLEBOX_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(DEFAULT_PORT)
}

fn uid() -> Result<String, String> {
    let out = Command::new("/usr/bin/id").arg("-u").output().map_err(|e| e.to_string())?;
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

fn plist_path() -> Result<PathBuf, String> {
    Ok(home()?.join(format!("Library/LaunchAgents/{LABEL}.plist")))
}

/// Development: a server started by hand (`pnpm --filter server dev`).
fn dev_mode() -> bool {
    cfg!(debug_assertions) || std::env::var("BUSTLEBOX_EXTERNAL_SERVER").is_ok()
}

pub fn ensure_running(app: &tauri::AppHandle) -> Result<(String, String), String> {
    let data = data_dir()?;
    let port = port();
    let conn = read_connection();
    if let Some(hub) = conn.remote_hub() {
        // The window talks to the hub; the local service only runs agents.
        if !dev_mode() {
            install_or_update(app, &data)?;
        }
        return Ok((hub.to_string(), keychain_get()?));
    }
    if !dev_mode() {
        install_or_update(app, &data)?;
    }
    wait_healthy(port, Duration::from_secs(45))?;
    let token = read_token(&data, Duration::from_secs(10))?;
    Ok((format!("http://127.0.0.1:{port}"), token))
}

/// What the start screen should say while `ensure_running` works:
/// "update" (a new server version gets installed), "hub" (connecting to a remote hub) or "start".
pub fn startup_state(app: &tauri::AppHandle) -> String {
    if !dev_mode() {
        if let (Ok(resources), Ok(data)) = (app.path().resource_dir(), data_dir()) {
            let (src, dst) = (resources.join("server"), data.join("runtime"));
            let script_same = same_file_contents(&src.join("server.mjs"), &dst.join("server.mjs")).unwrap_or(true);
            let node_same = if src.join(SERVICE_APP).exists() {
                same_file_contents(&src.join(SERVICE_APP).join("Contents/Info.plist"), &dst.join(SERVICE_APP).join("Contents/Info.plist")).unwrap_or(false)
            } else {
                match (fs::metadata(src.join("node")), fs::metadata(dst.join("node"))) {
                    (Ok(a), Ok(b)) => a.len() == b.len(),
                    (Ok(_), Err(_)) => false,
                    _ => true,
                }
            };
            if !script_same || !node_same {
                return "update".into();
            }
        }
    }
    if read_connection().remote_hub().is_some() { "hub".into() } else { "start".into() }
}

pub fn restart(_app: &tauri::AppHandle) -> Result<(), String> {
    if dev_mode() {
        return Err("server is managed externally in development".into());
    }
    let target = format!("gui/{}/{LABEL}", uid()?);
    run("/bin/launchctl", &["kickstart", "-k", &target])?;
    if read_connection().remote_hub().is_some() {
        return Ok(());
    }
    wait_healthy(port(), Duration::from_secs(45))
}

fn install_or_update(app: &tauri::AppHandle, data: &Path) -> Result<(), String> {
    let resources = app.path().resource_dir().map_err(|e| e.to_string())?.join("server");
    let runtime = data.join("runtime");
    let logs = data.join("logs");
    fs::create_dir_all(&runtime).map_err(|e| format!("create runtime dir: {e}"))?;
    fs::create_dir_all(&logs).map_err(|e| format!("create logs dir: {e}"))?;

    let mut changed = false;
    // The service bundle (release builds): replaced as a whole when its version or binary differs.
    let bundled_app = resources.join(SERVICE_APP);
    let use_app = bundled_app.exists();
    if use_app {
        let installed = runtime.join(SERVICE_APP);
        let same = same_file_contents(&bundled_app.join("Contents/Info.plist"), &installed.join("Contents/Info.plist")).unwrap_or(false)
            && same_file_contents(&bundled_app.join(SERVICE_EXE), &installed.join(SERVICE_EXE)).unwrap_or(false);
        if !same {
            let tmp = runtime.join(".service.tmp.app");
            let _ = fs::remove_dir_all(&tmp);
            // ditto keeps the code signature intact.
            run("/usr/bin/ditto", &[bundled_app.to_str().unwrap(), tmp.to_str().unwrap()])?;
            let _ = fs::remove_dir_all(&installed);
            fs::rename(&tmp, &installed).map_err(|e| format!("install service app: {e}"))?;
            changed = true;
        }
        // The bare node of older versions is not needed any more.
        let _ = fs::remove_file(runtime.join("node"));
    }
    for name in if use_app { vec!["server.mjs"] } else { vec!["node", "server.mjs"] } {
        let src = resources.join(name);
        let dst = runtime.join(name);
        if !same_file_contents(&src, &dst)? {
            // Copy to a temp name and rename, so a running server never sees a half file.
            let tmp = runtime.join(format!(".{name}.tmp"));
            fs::copy(&src, &tmp).map_err(|e| format!("copy {name}: {e}"))?;
            fs::rename(&tmp, &dst).map_err(|e| format!("install {name}: {e}"))?;
            changed = true;
        }
    }
    // The web app for phone and browser, served by the hub next to server.mjs.
    let bundled_web = resources.join("web");
    if bundled_web.join("index.html").exists() {
        let installed = runtime.join("web");
        // Compare every file, not just index.html: a change to public/ (service worker,
        // icons) leaves index.html untouched.
        if !same_tree(&bundled_web, &installed).unwrap_or(false) {
            let tmp = runtime.join(".web.tmp");
            let _ = fs::remove_dir_all(&tmp);
            run("/usr/bin/ditto", &[bundled_web.to_str().unwrap(), tmp.to_str().unwrap()])?;
            let _ = fs::remove_dir_all(&installed);
            fs::rename(&tmp, &installed).map_err(|e| format!("install web app: {e}"))?;
            changed = true;
        }
    }
    // Downloaded apps carry a quarantine flag that would block the copied binary.
    let _ = Command::new("/usr/bin/xattr").args(["-dr", "com.apple.quarantine"]).arg(&runtime).status();

    let program = if use_app { runtime.join(SERVICE_APP).join(SERVICE_EXE) } else { runtime.join("node") };
    let plist = render_plist(&program, &runtime, &logs, data, read_connection().remote_hub().is_some());
    let plist_file = plist_path()?;
    let plist_changed = fs::read_to_string(&plist_file).map(|c| c != plist).unwrap_or(true);
    if plist_changed {
        fs::create_dir_all(plist_file.parent().unwrap()).map_err(|e| e.to_string())?;
        fs::write(&plist_file, &plist).map_err(|e| format!("write plist: {e}"))?;
        changed = true;
    }

    let domain = format!("gui/{}", uid()?);
    let target = format!("{domain}/{LABEL}");
    let loaded = Command::new("/bin/launchctl")
        .args(["print", &target])
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false);
    if changed && loaded {
        let _ = Command::new("/bin/launchctl").args(["bootout", &target]).status();
        // bootout is asynchronous; give launchd a moment.
        sleep(Duration::from_millis(800));
    }
    if changed || !loaded {
        run("/bin/launchctl", &["bootstrap", &domain, plist_file.to_str().unwrap()])?;
    } else if read_connection().remote_hub().is_none() && !healthy(port()) {
        let _ = Command::new("/bin/launchctl").args(["kickstart", &target]).status();
    }
    Ok(())
}

fn render_plist(program: &Path, runtime: &Path, logs: &Path, data: &Path, host_mode: bool) -> String {
    let esc = |p: &Path| {
        p.to_string_lossy().replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
    };
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>{LABEL}</string>
  <key>AssociatedBundleIdentifiers</key>
  <array><string>app.bustlebox.desktop</string></array>
  <key>ProgramArguments</key>
  <array>
    <string>{node}</string>
    <string>{server}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>BUSTLEBOX_DATA_DIR</key><string>{data}</string>{mode}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>5</integer>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key><string>{log}</string>
  <key>StandardErrorPath</key><string>{log}</string>
</dict>
</plist>
"#,
        node = esc(program),
        server = esc(&runtime.join("server.mjs")),
        data = esc(data),
        log = esc(&logs.join("server.log")),
        mode = if host_mode { "\n    <key>BUSTLEBOX_MODE</key><string>host</string>" } else { "" },
    )
}

/// True when every file under `bundled` exists with the same contents under `installed`.
/// Extra files in `installed` are ignored.
fn same_tree(bundled: &Path, installed: &Path) -> Result<bool, String> {
    for entry in fs::read_dir(bundled).map_err(|e| format!("read {}: {e}", bundled.display()))? {
        let entry = entry.map_err(|e| e.to_string())?;
        let (src, dst) = (entry.path(), installed.join(entry.file_name()));
        let same = if entry.file_type().map_err(|e| e.to_string())?.is_dir() {
            same_tree(&src, &dst)?
        } else {
            same_file_contents(&src, &dst)?
        };
        if !same {
            return Ok(false);
        }
    }
    Ok(true)
}

fn same_file_contents(a: &Path, b: &Path) -> Result<bool, String> {
    let meta_a = fs::metadata(a).map_err(|e| format!("bundled file missing ({}): {e}", a.display()))?;
    let Ok(meta_b) = fs::metadata(b) else { return Ok(false) };
    if meta_a.len() != meta_b.len() {
        return Ok(false);
    }
    let (mut fa, mut fb) = (fs::File::open(a).map_err(|e| e.to_string())?, fs::File::open(b).map_err(|e| e.to_string())?);
    let (mut ba, mut bb) = (vec![0u8; 1 << 20], vec![0u8; 1 << 20]);
    loop {
        let na = fa.read(&mut ba).map_err(|e| e.to_string())?;
        let nb = fb.read(&mut bb).map_err(|e| e.to_string())?;
        if na != nb || ba[..na] != bb[..nb] {
            return Ok(false);
        }
        if na == 0 {
            return Ok(true);
        }
    }
}

fn healthy(port: u16) -> bool {
    let Ok(mut stream) = TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), Duration::from_millis(500)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
    let request = format!("GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }
    let mut response = String::new();
    let _ = stream.read_to_string(&mut response);
    // Only accept our own server, not anything else on the port.
    response.starts_with("HTTP/1.1 200") && response.contains("\"service\":\"bustlebox\"")
}

fn wait_healthy(port: u16, timeout: Duration) -> Result<(), String> {
    let start = Instant::now();
    while start.elapsed() < timeout {
        if healthy(port) {
            return Ok(());
        }
        sleep(Duration::from_millis(300));
    }
    Err(format!("server did not start on port {port}"))
}

fn read_token(data: &Path, timeout: Duration) -> Result<String, String> {
    let start = Instant::now();
    loop {
        if let Ok(token) = fs::read_to_string(data.join("token")) {
            let token = token.trim().to_string();
            if !token.is_empty() {
                return Ok(token);
            }
        }
        if start.elapsed() > timeout {
            return Err("server token not found".into());
        }
        sleep(Duration::from_millis(200));
    }
}

fn run(program: &str, args: &[&str]) -> Result<(), String> {
    let out = Command::new(program).args(args).output().map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(())
    } else {
        Err(format!(
            "{program} {} failed: {}",
            args.join(" "),
            String::from_utf8_lossy(&out.stderr).trim()
        ))
    }
}
