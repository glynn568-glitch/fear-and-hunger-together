use std::env;
use std::fs;
use std::path::{Component, Path, PathBuf};

/// Return directory containing the running executable.
pub fn exe_dir() -> PathBuf {
    env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()))
        .unwrap_or_else(|| env::current_dir().unwrap_or_else(|_| PathBuf::from(".")))
}

pub(crate) fn has_dist_component(path: &Path) -> bool {
    path.components().any(|c| {
        matches!(
            c,
            Component::Normal(os) if os.to_string_lossy().eq_ignore_ascii_case("dist")
        )
    })
}

pub(crate) fn resolve_app_root(dir: &Path, fh_app_root: Option<&str>) -> PathBuf {
    if let Some(explicit) = fh_app_root {
        if !explicit.trim().is_empty() {
            let p = PathBuf::from(explicit);
            if p.exists() {
                return p;
            }
        } else {
            return dir.to_path_buf();
        }
    }
    if !has_dist_component(dir) {
        let mut cur = dir;
        for _ in 0..5 {
            if cur.join("client").is_dir() && cur.join("native").join("Cargo.toml").is_file() {
                return cur.to_path_buf();
            }
            if let Some(parent) = cur.parent() {
                cur = parent;
            } else {
                break;
            }
        }
    }
    dir.to_path_buf()
}

/// Resolve the application root directory.
/// When running in a dev checkout (`native/target/.../fh-together.exe`), returns the repo root
/// unless running inside a `dist/` build directory. Otherwise returns `exe_dir()`.
pub fn app_root() -> PathBuf {
    resolve_app_root(&exe_dir(), env::var("FH_APP_ROOT").ok().as_deref())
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

pub(crate) fn normalize_path_key(p: &Path) -> String {
    let abs = if p.is_absolute() {
        p.to_path_buf()
    } else {
        resolve_abs(&p.to_string_lossy())
    };
    let resolved = fs::canonicalize(&abs).unwrap_or(abs);
    let s = resolved.to_string_lossy();
    let stripped = s.strip_prefix(r"\\?\").unwrap_or(&s);
    #[cfg(windows)]
    let norm = stripped.replace('/', "\\");
    #[cfg(not(windows))]
    let norm = stripped.to_string();
    norm.trim_end_matches(['\\', '/']).to_lowercase()
}

fn copy_dir_if_missing(src: &Path, dst: &Path) -> bool {
    let Ok(entries) = fs::read_dir(src) else {
        return false;
    };
    let _ = fs::create_dir_all(dst);
    let mut copied = false;
    for entry in entries.flatten() {
        let from = entry.path();
        let to = dst.join(entry.file_name());
        if let Ok(ft) = entry.file_type() {
            if ft.is_dir() {
                if copy_dir_if_missing(&from, &to) {
                    copied = true;
                }
            } else if ft.is_file() && !to.exists() && fs::copy(&from, &to).is_ok() {
                copied = true;
            }
        }
    }
    copied
}

fn has_non_empty_settings(file: &Path) -> bool {
    let Ok(bytes) = fs::read(file) else {
        return false;
    };
    let text = crate::find_game::decode_text(&bytes);
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) else {
        return false;
    };
    if v.get("game")
        .and_then(|x| x.as_str())
        .map(|s| !s.is_empty())
        .unwrap_or(false)
    {
        return true;
    }
    if v.get("relay")
        .and_then(|x| x.as_str())
        .map(|s| !s.is_empty())
        .unwrap_or(false)
    {
        return true;
    }
    if let Some(p) = v.get("partner").and_then(|x| x.as_object()) {
        for k in ["brain", "key", "url", "character", "follow"] {
            if p.get(k)
                .and_then(|x| x.as_str())
                .map(|s| !s.is_empty())
                .unwrap_or(false)
            {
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

fn read_migrated_sources(file: &Path) -> Vec<String> {
    let Ok(raw) = fs::read_to_string(file) else {
        return Vec::new();
    };
    serde_json::from_str::<Vec<String>>(&raw)
        .unwrap_or_default()
        .into_iter()
        .map(|s| s.to_lowercase())
        .collect()
}

fn write_migrated_sources(file: &Path, sources: &[String]) {
    if let Some(parent) = file.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(json_text) = serde_json::to_string_pretty(sources) {
        let _ = fs::write(file, json_text + "\n");
    }
}

/// Candidate `(legacy_root, legacy_data)` pairs from previous packaged layouts:
/// 1. `(exe_dir/app, exe_dir/app/data)` (0.1.x Windows/itch layout)
/// 2. `(exe_dir, exe_dir/data)` (in-folder data layout)
pub fn legacy_candidates() -> Vec<(PathBuf, PathBuf)> {
    let ed = exe_dir();
    let cur_data_key = normalize_path_key(&data_dir());
    let raw = [
        (ed.join("app"), ed.join("app").join("data")),
        (ed.clone(), ed.join("data")),
    ];
    let mut seen = Vec::<String>::new();
    let mut out = Vec::new();
    for (root, d) in raw {
        let key = normalize_path_key(&d);
        if key == cur_data_key || seen.contains(&key) {
            continue;
        }
        seen.push(key);
        out.push((root, d));
    }
    out
}

/// Non-destructive migration of missing saves, partner-mind, non-empty settings, and
/// browser `Local Storage` from `(legacy_root, legacy_data)` into `dst_data`, tracked
/// per-source in `dst_data/.migrated-sources.json` so consumed or deleted files never return.
pub fn migrate_legacy_from(legacy_root: &Path, legacy_data: &Path, dst_data: &Path) -> bool {
    let src_key = normalize_path_key(legacy_data);
    let dst_key = normalize_path_key(dst_data);
    if src_key == dst_key {
        return false;
    }

    let sources_file = dst_data.join(".migrated-sources.json");
    let mut recorded = read_migrated_sources(&sources_file);
    if recorded.iter().any(|s| s == &src_key) {
        return false;
    }

    let data_exists = legacy_data.exists();
    let legacy_settings = legacy_root.join("settings.json");
    let settings_exists = legacy_settings.is_file();
    if !data_exists && !settings_exists {
        return false;
    }

    let mut migrated = false;

    let legacy_saves = legacy_data.join("saves");
    let target_saves = dst_data.join("saves");
    if legacy_saves.exists() {
        for sub in ["players", "runs"] {
            let src_sub = legacy_saves.join(sub);
            if src_sub.exists() && copy_dir_if_missing(&src_sub, &target_saves.join(sub)) {
                migrated = true;
            }
        }
        let legacy_parked = legacy_saves.join("parked");
        let target_parked = target_saves.join("parked");
        if legacy_parked.exists() && !target_parked.exists() {
            if copy_dir_if_missing(&legacy_parked, &target_parked) {
                migrated = true;
            }
        }
    }

    let legacy_mind = legacy_data.join("partner-mind.json");
    let target_mind = dst_data.join("partner-mind.json");
    if legacy_mind.is_file() && !target_mind.exists() {
        let _ = fs::create_dir_all(dst_data);
        if fs::copy(&legacy_mind, &target_mind).is_ok() {
            migrated = true;
        }
    }

    let target_settings = dst_data.join("settings.json");
    if has_non_empty_settings(&legacy_settings) && !target_settings.exists() {
        let _ = fs::create_dir_all(dst_data);
        if fs::copy(&legacy_settings, &target_settings).is_ok() {
            migrated = true;
        }
    }

    for win_dir in ["window", "game-window"] {
        let legacy_ls = legacy_data
            .join(win_dir)
            .join("Default")
            .join("Local Storage");
        let target_ls = dst_data
            .join(win_dir)
            .join("Default")
            .join("Local Storage");
        if legacy_ls.exists() && !target_ls.exists() {
            if copy_dir_if_missing(&legacy_ls, &target_ls) {
                migrated = true;
            }
        }
    }

    if data_exists {
        let recorded_key = normalize_path_key(legacy_data);
        if !recorded.iter().any(|s| s == &recorded_key) {
            recorded.push(recorded_key);
        }
        write_migrated_sources(&sources_file, &recorded);
    }

    migrated
}

pub fn migrate_all_legacy(dst_data: &Path) -> bool {
    let mut any = false;
    for (legacy_root, legacy_data) in legacy_candidates() {
        if migrate_legacy_from(&legacy_root, &legacy_data, dst_data) {
            any = true;
        }
    }
    any
}

/// Backwards-compatible wrapper around `migrate_legacy_from(&app_root(), legacy_data, dst_data)`.
#[allow(dead_code)]
pub fn migrate_legacy(legacy_data: &Path, dst_data: &Path) -> bool {
    migrate_legacy_from(&app_root(), legacy_data, dst_data)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_temp(name: &str) -> PathBuf {
        let dir = env::temp_dir().join(format!("fh-paths-{}-{}", name, std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn preexisting_target_saves_migrates_missing_once_without_overwriting_or_resurrecting_parked() {
        let tmp = mk_temp("preexisting");
        let legacy_root = tmp.join("legacy-app");
        let legacy_data = legacy_root.join("data");
        let dst_data = tmp.join("appdata");

        fs::create_dir_all(legacy_data.join("saves").join("players").join("ann")).unwrap();
        fs::create_dir_all(legacy_data.join("saves").join("players").join("bo")).unwrap();
        fs::create_dir_all(legacy_data.join("saves").join("runs").join("run1")).unwrap();
        fs::create_dir_all(legacy_data.join("saves").join("parked")).unwrap();
        fs::write(
            legacy_data.join("saves").join("players").join("ann").join("file1.rpgsave"),
            "old-ann",
        )
        .unwrap();
        fs::write(
            legacy_data.join("saves").join("players").join("bo").join("file2.rpgsave"),
            "legacy-bo",
        )
        .unwrap();
        fs::write(
            legacy_data.join("saves").join("runs").join("run1").join("world@10.json"),
            r#"{"map":1}"#,
        )
        .unwrap();
        fs::write(
            legacy_data.join("saves").join("parked").join("tok.json"),
            r#"{"blob":"parked1"}"#,
        )
        .unwrap();

        // Pre-existing target saves directory with newer ann save (no parked yet).
        fs::create_dir_all(dst_data.join("saves").join("players").join("ann")).unwrap();
        fs::write(
            dst_data.join("saves").join("players").join("ann").join("file1.rpgsave"),
            "new-ann",
        )
        .unwrap();

        assert!(migrate_legacy_from(&legacy_root, &legacy_data, &dst_data));
        assert_eq!(
            fs::read_to_string(
                dst_data.join("saves").join("players").join("ann").join("file1.rpgsave")
            )
            .unwrap(),
            "new-ann"
        );
        assert_eq!(
            fs::read_to_string(
                dst_data.join("saves").join("players").join("bo").join("file2.rpgsave")
            )
            .unwrap(),
            "legacy-bo"
        );
        assert_eq!(
            fs::read_to_string(
                dst_data.join("saves").join("runs").join("run1").join("world@10.json")
            )
            .unwrap(),
            r#"{"map":1}"#
        );
        assert!(dst_data.join("saves").join("parked").join("tok.json").is_file());

        // Simulate consuming parked/ and deleting bo's save; second migration must not resurrect them.
        fs::remove_dir_all(dst_data.join("saves").join("parked")).unwrap();
        fs::remove_file(
            dst_data.join("saves").join("players").join("bo").join("file2.rpgsave"),
        )
        .unwrap();

        assert!(!migrate_legacy_from(&legacy_root, &legacy_data, &dst_data));
        assert!(!dst_data.join("saves").join("parked").exists());
        assert!(!dst_data
            .join("saves")
            .join("players")
            .join("bo")
            .join("file2.rpgsave")
            .exists());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn app_data_and_local_storage_migrate_when_app_client_is_absent() {
        let tmp = mk_temp("app-data");
        let app_dir = tmp.join("install").join("app");
        let app_data = app_dir.join("data");
        let dst_data = tmp.join("user-data");

        // No app/client directory present, only app/settings.json, saves, and Local Storage.
        fs::create_dir_all(app_data.join("saves").join("players").join("enki")).unwrap();
        fs::write(
            app_data.join("saves").join("players").join("enki").join("file1.rpgsave"),
            "enki-save",
        )
        .unwrap();
        fs::write(
            app_dir.join("settings.json"),
            r#"{"game":"D:\\Games\\Fear & Hunger"}"#,
        )
        .unwrap();
        let src_ls = app_data
            .join("window")
            .join("Default")
            .join("Local Storage")
            .join("leveldb");
        fs::create_dir_all(&src_ls).unwrap();
        fs::write(src_ls.join("000003.log"), b"token-bytes").unwrap();

        assert!(migrate_legacy_from(&app_dir, &app_data, &dst_data));
        assert_eq!(
            fs::read_to_string(
                dst_data.join("saves").join("players").join("enki").join("file1.rpgsave")
            )
            .unwrap(),
            "enki-save"
        );
        assert!(dst_data.join("settings.json").is_file());
        assert_eq!(
            fs::read(
                dst_data
                    .join("window")
                    .join("Default")
                    .join("Local Storage")
                    .join("leveldb")
                    .join("000003.log")
            )
            .unwrap(),
            b"token-bytes"
        );

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn app_root_under_dist_does_not_return_repo_and_ignores_app_client() {
        let repo = mk_temp("repo");
        fs::create_dir_all(repo.join("client")).unwrap();
        fs::create_dir_all(repo.join("native").join("target").join("release")).unwrap();
        fs::write(repo.join("native").join("Cargo.toml"), "[package]\nname = \"t\"\n").unwrap();

        // Dev binary under native/target/release resolves to repo root.
        assert_eq!(
            resolve_app_root(&repo.join("native").join("target").join("release"), None),
            repo
        );

        // Packaged binary under <repo>/dist/FearAndHunger-Together resolves to its own exe_dir.
        let dist_exe_dir = repo.join("dist").join("FearAndHunger-Together");
        fs::create_dir_all(&dist_exe_dir).unwrap();
        assert_eq!(resolve_app_root(&dist_exe_dir, None), dist_exe_dir);

        let upper_dist = repo.join("DIST").join("FearAndHunger-Together");
        fs::create_dir_all(&upper_dist).unwrap();
        assert_eq!(resolve_app_root(&upper_dist, None), upper_dist);

        // Upgraded itch folder with leftover app/client resolves to exe_dir, not exe_dir/app.
        let itch_dir = mk_temp("itch-root");
        fs::create_dir_all(itch_dir.join("app").join("client")).unwrap();
        assert_eq!(resolve_app_root(&itch_dir, None), itch_dir);

        let _ = fs::remove_dir_all(&repo);
        let _ = fs::remove_dir_all(&itch_dir);
    }
}
