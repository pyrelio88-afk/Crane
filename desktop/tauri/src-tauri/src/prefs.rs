//! Shell preferences (`desktop-preferences.json`): today only the phone-access switch.
//!
//! One-time migration from the retired Electron app: it kept the same file under its own app-data
//! folder (`<config dir>/Crane/`), while Tauri uses `<config dir>/ai.crane.desktop/`. On the first start
//! without a Tauri file the Electron one is read (never changed or deleted) and its phone-access switch is
//! carried over, then written to the Tauri file so the migration never runs again. Core data (config,
//! vault, state) lives in `~/.crane` for both apps and needs no migration.

use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

/// Folder names the Electron app used under the OS config dir (packaged build, then `electron .`).
const LEGACY_DIRS: [&str; 2] = ["Crane", "crane-desktop"];
pub const FILE: &str = "desktop-preferences.json";

/// What a previous Electron preferences file means for Tauri. `phoneTls` was an Electron-only option
/// (Tauri cannot load the Core over HTTPS, README); a user who had it on is NOT silently moved to plain
/// HTTP on the LAN, so phone access stays off until they turn it on again and see the HTTP warning.
pub fn phone_access_from_legacy(text: &str) -> Option<bool> {
    let v: Value = serde_json::from_str(text).ok()?;
    let access = v.get("phoneAccess").and_then(Value::as_bool).unwrap_or(false);
    let tls = v.get("phoneTls").and_then(Value::as_bool).unwrap_or(false);
    Some(access && !tls)
}

pub fn phone_access_from(text: &str) -> Option<bool> {
    serde_json::from_str::<Value>(text).ok()?.get("phoneAccess").and_then(Value::as_bool)
}

pub fn legacy_paths(tauri_config_dir: &Path) -> Vec<PathBuf> {
    match tauri_config_dir.parent() {
        Some(base) => LEGACY_DIRS.iter().map(|d| base.join(d).join(FILE)).collect(),
        None => vec![],
    }
}

pub fn write(path: &Path, phone: bool) {
    if let Some(dir) = path.parent() {
        let _ = fs::create_dir_all(dir);
    }
    let _ = fs::write(path, json!({ "phoneAccess": phone, "phoneTls": false }).to_string());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
}

/// Read the Tauri preferences, migrating once from the Electron file when there is none.
/// Returns (phone access, a note for the log when a migration happened).
pub fn load(tauri_config_dir: &Path) -> (bool, Option<String>) {
    let path = tauri_config_dir.join(FILE);
    if let Ok(text) = fs::read_to_string(&path) {
        return (phone_access_from(&text).unwrap_or(false), None);
    }
    for legacy in legacy_paths(tauri_config_dir) {
        let Ok(text) = fs::read_to_string(&legacy) else { continue };
        let Some(phone) = phone_access_from_legacy(&text) else { continue };
        write(&path, phone);
        let had_tls = phone_access_from(&text).unwrap_or(false) && !phone;
        let note = if had_tls {
            "desktop preferences migrated from the Electron app; phone access with HTTPS is not supported here, left off"
        } else {
            "desktop preferences migrated from the Electron app"
        };
        return (phone, Some(note.into()));
    }
    (false, None)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("crane-prefs-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn legacy_rules() {
        assert_eq!(phone_access_from_legacy(r#"{"phoneAccess":true,"phoneTls":false}"#), Some(true));
        assert_eq!(phone_access_from_legacy(r#"{"phoneAccess":true}"#), Some(true));
        assert_eq!(phone_access_from_legacy(r#"{"phoneAccess":true,"phoneTls":true}"#), Some(false), "never downgrades HTTPS to HTTP");
        assert_eq!(phone_access_from_legacy(r#"{"phoneAccess":false,"phoneTls":true}"#), Some(false));
        assert_eq!(phone_access_from_legacy("not json"), None);
    }

    #[test]
    fn migrates_once_and_leaves_the_electron_file_alone() {
        let base = scratch("once");
        let tauri = base.join("ai.crane.desktop");
        let electron = base.join("Crane").join(FILE);
        fs::create_dir_all(electron.parent().unwrap()).unwrap();
        let original = r#"{"phoneAccess":true,"phoneTls":false}"#;
        fs::write(&electron, original).unwrap();

        let (phone, note) = load(&tauri);
        assert!(phone);
        assert!(note.is_some());
        assert_eq!(fs::read_to_string(&electron).unwrap(), original, "Electron file is never changed");
        assert_eq!(phone_access_from(&fs::read_to_string(tauri.join(FILE)).unwrap()), Some(true));

        // The Tauri file now wins, even if the Electron one changes later.
        fs::write(&electron, r#"{"phoneAccess":false}"#).unwrap();
        let (phone, note) = load(&tauri);
        assert!(phone);
        assert!(note.is_none());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn tls_users_start_with_phone_access_off() {
        let base = scratch("tls");
        let tauri = base.join("ai.crane.desktop");
        let electron = base.join("Crane").join(FILE);
        fs::create_dir_all(electron.parent().unwrap()).unwrap();
        fs::write(&electron, r#"{"phoneAccess":true,"phoneTls":true}"#).unwrap();
        let (phone, note) = load(&tauri);
        assert!(!phone);
        assert!(note.unwrap().contains("HTTPS"));
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn nothing_to_migrate() {
        let base = scratch("none");
        let (phone, note) = load(&base.join("ai.crane.desktop"));
        assert!(!phone);
        assert!(note.is_none());
        assert!(!base.join("ai.crane.desktop").join(FILE).exists(), "no file is created when there was nothing");
        let _ = fs::remove_dir_all(&base);
    }
}
