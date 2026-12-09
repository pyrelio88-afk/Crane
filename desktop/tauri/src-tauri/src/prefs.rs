//! Shell preferences (`desktop-preferences.json`): the phone-access switch and its HTTPS option.
//!
//! One-time migration from the retired Electron app: it kept the same file under its own app-data
//! folder (`<config dir>/Crane/`), while Tauri uses `<config dir>/ai.crane.desktop/`. On the first start
//! without a Tauri file the Electron one is read (never changed or deleted) and both switches are carried
//! over as they were (phone access, and HTTPS for it), then written to the Tauri file so the migration
//! never runs again. Core data (config, vault, state) lives in `~/.crane` for both apps and needs no migration.

use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

/// Folder names the Electron app used under the OS config dir (packaged build, then `electron .`).
const LEGACY_DIRS: [&str; 2] = ["Crane", "crane-desktop"];
pub const FILE: &str = "desktop-preferences.json";

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Prefs {
    /// Core also listens on the LAN (`--lan`) so a phone can connect.
    pub phone_access: bool,
    /// The phone connects over HTTPS (`--tls`, Crane's self-signed certificate). Kept while phone access is
    /// off, so turning it back on keeps the user's choice.
    pub phone_tls: bool,
}

/// Both apps write the same shape: `{"phoneAccess": bool, "phoneTls": bool}`; a missing key is off.
pub fn parse(text: &str) -> Option<Prefs> {
    let v: Value = serde_json::from_str(text).ok()?;
    if !v.is_object() {
        return None;
    }
    let flag = |k: &str| v.get(k).and_then(Value::as_bool).unwrap_or(false);
    Some(Prefs { phone_access: flag("phoneAccess"), phone_tls: flag("phoneTls") })
}

pub fn legacy_paths(tauri_config_dir: &Path) -> Vec<PathBuf> {
    match tauri_config_dir.parent() {
        Some(base) => LEGACY_DIRS.iter().map(|d| base.join(d).join(FILE)).collect(),
        None => vec![],
    }
}

pub fn write(path: &Path, p: Prefs) {
    if let Some(dir) = path.parent() {
        let _ = fs::create_dir_all(dir);
    }
    let _ = fs::write(path, json!({ "phoneAccess": p.phone_access, "phoneTls": p.phone_tls }).to_string());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
    }
}

/// Read the Tauri preferences, migrating once from the Electron file when there is none.
/// Returns the preferences and a note for the log when a migration happened.
pub fn load(tauri_config_dir: &Path) -> (Prefs, Option<String>) {
    let path = tauri_config_dir.join(FILE);
    if let Ok(text) = fs::read_to_string(&path) {
        return (parse(&text).unwrap_or_default(), None);
    }
    for legacy in legacy_paths(tauri_config_dir) {
        let Ok(text) = fs::read_to_string(&legacy) else { continue };
        let Some(p) = parse(&text) else { continue };
        write(&path, p);
        return (p, Some(format!("desktop preferences migrated from the Electron app (phone access {}, HTTPS {})", on(p.phone_access), on(p.phone_tls))));
    }
    (Prefs::default(), None)
}

fn on(b: bool) -> &'static str {
    if b {
        "on"
    } else {
        "off"
    }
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

    const fn p(phone_access: bool, phone_tls: bool) -> Prefs {
        Prefs { phone_access, phone_tls }
    }

    #[test]
    fn parse_rules() {
        assert_eq!(parse(r#"{"phoneAccess":true,"phoneTls":false}"#), Some(p(true, false)));
        assert_eq!(parse(r#"{"phoneAccess":true}"#), Some(p(true, false)));
        assert_eq!(parse(r#"{"phoneAccess":true,"phoneTls":true}"#), Some(p(true, true)), "HTTPS is kept, never downgraded to HTTP");
        assert_eq!(parse(r#"{"phoneAccess":false,"phoneTls":true}"#), Some(p(false, true)), "the HTTPS choice survives phone access being off");
        assert_eq!(parse(r#"{"phoneAccess":"yes","phoneTls":1}"#), Some(p(false, false)), "only real booleans count");
        assert_eq!(parse("not json"), None);
        assert_eq!(parse("[]"), None);
    }

    #[test]
    fn migrates_once_and_leaves_the_electron_file_alone() {
        let base = scratch("once");
        let tauri = base.join("ai.crane.desktop");
        let electron = base.join("Crane").join(FILE);
        fs::create_dir_all(electron.parent().unwrap()).unwrap();
        let original = r#"{"phoneAccess":true,"phoneTls":false}"#;
        fs::write(&electron, original).unwrap();

        let (prefs, note) = load(&tauri);
        assert_eq!(prefs, p(true, false));
        assert!(note.is_some());
        assert_eq!(fs::read_to_string(&electron).unwrap(), original, "Electron file is never changed");
        assert_eq!(parse(&fs::read_to_string(tauri.join(FILE)).unwrap()), Some(p(true, false)));

        // The Tauri file now wins, even if the Electron one changes later.
        fs::write(&electron, r#"{"phoneAccess":false}"#).unwrap();
        let (prefs, note) = load(&tauri);
        assert_eq!(prefs, p(true, false));
        assert!(note.is_none());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn https_phone_access_is_carried_over() {
        let base = scratch("tls");
        let tauri = base.join("ai.crane.desktop");
        let electron = base.join("Crane").join(FILE);
        fs::create_dir_all(electron.parent().unwrap()).unwrap();
        fs::write(&electron, r#"{"phoneAccess":true,"phoneTls":true}"#).unwrap();
        let (prefs, note) = load(&tauri);
        assert_eq!(prefs, p(true, true), "phone access stays on, over HTTPS");
        assert!(note.unwrap().contains("HTTPS on"));
        assert_eq!(parse(&fs::read_to_string(tauri.join(FILE)).unwrap()), Some(p(true, true)));
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn nothing_to_migrate() {
        let base = scratch("none");
        let (prefs, note) = load(&base.join("ai.crane.desktop"));
        assert_eq!(prefs, Prefs::default());
        assert!(note.is_none());
        assert!(!base.join("ai.crane.desktop").join(FILE).exists(), "no file is created when there was nothing");
        let _ = fs::remove_dir_all(&base);
    }
}
