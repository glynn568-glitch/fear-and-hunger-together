use std::env;
use std::fs;
use std::path::{Path, PathBuf};

/// Return directory containing the running executable.
pub fn exe_dir() -> PathBuf {
    env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()))
        .unwrap_or_else(|| env::current_dir().unwrap_or_else(|_| PathBuf::from(".")))
}

/// Resolve the application root directory.
/// When running in dev (`native/target/.../fh-together.exe` or `tools/...`), find the folder containing
/// `package.json` or `client/`. In a packaged zip, `app/` may sit beside the exe or data sits next to exe.
pub fn app_root() -> PathBuf {
    if let Ok(explicit) = env::var("FH_APP_ROOT") {
        let p = PathBuf::from(explicit);
        if p.exists() {
            return p;
        }
    }
    let dir = exe_dir();
    if dir.join("app").join("client").is_dir() {
        return dir.join("app");
    }
    if dir.join("client").is_dir() && dir.join("settings.json").is_file() {
        return dir;
    }
    // Check ancestors (for `native/target/{debug,release}/fh-together.exe`)
    let mut cur = dir.as_path();
    for _ in 0..5 {
        if cur.join("client").is_dir() && cur.join("package.json").is_file() {
            return cur.to_path_buf();
        }
        if let Some(parent) = cur.parent() {
            cur = parent;
        } else {
            break;
        }
    }
    if let Ok(cwd) = env::current_dir() {
        if cwd.join("client").is_dir() && cwd.join("package.json").is_file() {
            return cwd;
        }
    }
    dir
}

pub fn is_portable() -> bool {
    if env::var("FH_PORTABLE").ok().as_deref() == Some("1") {
        return true;
    }
    exe_dir().join(".portable").exists() || app_root().join(".portable").exists()
}

pub fn data_dir() -> PathBuf {
    if let Ok(v) = env::var("FH_DATA") {
        if !v.trim().is_empty() {
            return resolve_abs(&v);
        }
    }
    if is_portable() {
        return app_root().join("data");
    }
    #[cfg(target_os = "windows")]
    {
        if let Ok(appdata) = env::var("APPDATA") {
            if !appdata.is_empty() {
                return PathBuf::from(appdata).join("FearAndHungerTogether");
            }
        }
        if let Ok(profile) = env::var("USERPROFILE") {
            return PathBuf::from(profile)
                .join("AppData")
                .join("Roaming")
                .join("FearAndHungerTogether");
        }
        return app_root().join("data");
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(home) = env::var("HOME") {
            return PathBuf::from(home)
                .join("Library")
                .join("Application Support")
                .join("FearAndHungerTogether");
        }
        return app_root().join("data");
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Ok(xdg) = env::var("XDG_DATA_HOME") {
            if !xdg.trim().is_empty() {
                return PathBuf::from(xdg).join("fh-together");
            }
        }
        if let Ok(home) = env::var("HOME") {
            return PathBuf::from(home).join(".local").join("share").join("fh-together");
        }
        app_root().join("data")
    }
}

pub fn saves_dir() -> PathBuf {
    if let Ok(v) = env::var("FH_SAVES") {
        if !v.trim().is_empty() {
            return resolve_abs(&v);
        }
    }
    data_dir().join("saves")
}

pub fn settings_file() -> PathBuf {
    if let Ok(v) = env::var("FH_SETTINGS") {
        if !v.trim().is_empty() {
            return resolve_abs(&v);
        }
    }
    data_dir().join("settings.json")
}

pub fn mind_file() -> PathBuf {
    if let Ok(v) = env::var("FH_MIND_FILE") {
        if !v.trim().is_empty() {
            return resolve_abs(&v);
        }
    }
    data_dir().join("partner-mind.json")
}

pub fn partners_dir() -> PathBuf {
    if let Ok(v) = env::var("FH_HERMES_DIR") {
        if !v.trim().is_empty() {
            return resolve_abs(&v);
        }
    }
    data_dir().join("partners")
}

pub fn resolve_abs(raw: &str) -> PathBuf {
    let p = Path::new(raw);
    if p.is_absolute() {
        p.to_path_buf()
    } else {
        env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(p)
    }
}

fn copy_dir_if_missing(src: &Path, dst: &Path) {
    let Ok(entries) = fs::read_dir(src) else { return };
    let _ = fs::create_dir_all(dst);
    for entry in entries.flatten() {
        let from = entry.path();
        let to = dst.join(entry.file_name());
        if let Ok(ft) = entry.file_type() {
            if ft.is_dir() {
                copy_dir_if_missing(&from, &to);
            } else if ft.is_file() && !to.exists() {
                let _ = fs::copy(&from, &to);
            }
        }
    }
}

fn has_non_empty_settings(file: &Path) -> bool {
    let Ok(bytes) = fs::read(file) else { return false };
    let text = crate::find_game::decode_text(&bytes);
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) else { return false };
    if v.get("game").and_then(|x| x.as_str()).map(|s| !s.is_empty()).unwrap_or(false) {
        return true;
    }
    if v.get("relay").and_then(|x| x.as_str()).map(|s| !s.is_empty()).unwrap_or(false) {
        return true;
    }
    if let Some(p) = v.get("partner").and_then(|x| x.as_object()) {
        for k in ["brain", "key", "url", "character", "follow"] {
            if p.get(k).and_then(|x| x.as_str()).map(|s| !s.is_empty()).unwrap_or(false) {
                return true;
            }
        }
        if let Some(n) = p.get("name").and_then(|x| x.as_str()) {
            if !n.is_empty() && n != "Claude" {
                return true;
            }
        }
    }
    false
}

/// One-time non-destructive copy of saves / partner-mind / non-empty settings
/// from a previous in-folder `data/` directory into `dst_data`.
pub fn migrate_legacy(legacy_data: &Path, dst_data: &Path) -> bool {
    let src_norm = legacy_data.to_string_lossy().to_lowercase();
    let dst_norm = dst_data.to_string_lossy().to_lowercase();
    if src_norm == dst_norm {
        return false;
    }
    let mut migrated = false;
    let legacy_saves = legacy_data.join("saves");
    let target_saves = dst_data.join("saves");
    if legacy_saves.exists() && !target_saves.exists() {
        copy_dir_if_missing(&legacy_saves, &target_saves);
        migrated = true;
    }
    let legacy_mind = legacy_data.join("partner-mind.json");
    let target_mind = dst_data.join("partner-mind.json");
    if legacy_mind.exists() && !target_mind.exists() {
        let _ = fs::create_dir_all(dst_data);
        if fs::copy(&legacy_mind, &target_mind).is_ok() {
            migrated = true;
        }
    }
    let legacy_settings = app_root().join("settings.json");
    let target_settings = dst_data.join("settings.json");
    if has_non_empty_settings(&legacy_settings) && !target_settings.exists() {
        let _ = fs::create_dir_all(dst_data);
        if fs::copy(&legacy_settings, &target_settings).is_ok() {
            migrated = true;
        }
    }
    migrated
}
