use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeSet;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};

use crate::paths::{app_root, normalize_path_key, settings_file};

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct PartnerSettings {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub brain: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub effort: String,
    #[serde(default)]
    pub character: String,
    #[serde(default)]
    pub follow: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub key: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Settings {
    #[serde(default)]
    pub game: String,
    #[serde(default)]
    pub relay: String,
    #[serde(default)]
    pub partner: PartnerSettings,
}

/// Decode UTF-8 (optional BOM), UTF-16 LE, or UTF-16 BE text identically to `tools/find-game.js`.
pub fn decode_text(buf: &[u8]) -> String {
    if buf.len() >= 2 && buf[0] == 0xff && buf[1] == 0xfe {
        let mut u16s = Vec::with_capacity((buf.len() - 2) / 2);
        for chunk in buf[2..].chunks_exact(2) {
            u16s.push(u16::from_le_bytes([chunk[0], chunk[1]]));
        }
        return String::from_utf16_lossy(&u16s);
    }
    if buf.len() >= 2 && buf[0] == 0xfe && buf[1] == 0xff {
        let mut u16s = Vec::with_capacity((buf.len() - 2) / 2);
        for chunk in buf[2..].chunks_exact(2) {
            u16s.push(u16::from_be_bytes([chunk[0], chunk[1]]));
        }
        return String::from_utf16_lossy(&u16s);
    }
    let s = String::from_utf8_lossy(buf);
    s.strip_prefix('\u{feff}').unwrap_or(&s).to_string()
}

pub fn read_game_json(file: &Path) -> Result<Value, String> {
    let bytes = fs::read(file).map_err(|e| format!("{}: {}", file.display(), e))?;
    let text = decode_text(&bytes);
    serde_json::from_str(&text).map_err(|e| format!("{}: {}", file.display(), e))
}

fn read_settings_value(file: &Path) -> Option<Value> {
    let bytes = fs::read(file).ok()?;
    let text = decode_text(&bytes);
    match serde_json::from_str::<Value>(&text) {
        Ok(v) => Some(v),
        Err(e) => {
            eprintln!(
                "{} could not be read, so it is ignored: {}\n(Backslashes in paths must be doubled: D:\\\\Games, not D:\\Games.)",
                file.file_name().unwrap_or_default().to_string_lossy(),
                e
            );
            None
        }
    }
}

fn merge_settings_values(local: &Value, user: &Value) -> Settings {
    let mut merged = serde_json::Map::new();
    if let Some(m) = local.as_object() {
        for (k, v) in m {
            merged.insert(k.clone(), v.clone());
        }
    }
    if let Some(m) = user.as_object() {
        for (k, v) in m {
            merged.insert(k.clone(), v.clone());
        }
    }
    let user_game = user
        .get("game")
        .and_then(|x| x.as_str())
        .filter(|s| !s.trim().is_empty());
    let local_game = local
        .get("game")
        .and_then(|x| x.as_str())
        .filter(|s| !s.trim().is_empty());
    if let Some(g) = user_game.or(local_game) {
        merged.insert("game".to_string(), Value::String(g.to_string()));
    }
    let mut partner_map = serde_json::Map::new();
    if let Some(p) = local.get("partner").and_then(|x| x.as_object()) {
        for (k, v) in p {
            partner_map.insert(k.clone(), v.clone());
        }
    }
    if let Some(p) = user.get("partner").and_then(|x| x.as_object()) {
        for (k, v) in p {
            partner_map.insert(k.clone(), v.clone());
        }
    }
    if !partner_map.is_empty() {
        merged.insert("partner".to_string(), Value::Object(partner_map));
    }

    serde_json::from_value(Value::Object(merged)).unwrap_or_default()
}

pub fn load_settings() -> Settings {
    let root_settings = app_root().join("settings.json");
    let user_settings = settings_file();
    let local = read_settings_value(&root_settings).unwrap_or_else(|| Value::Object(Default::default()));
    let user = if normalize_path_key(&root_settings) == normalize_path_key(&user_settings) {
        Value::Object(Default::default())
    } else {
        read_settings_value(&user_settings).unwrap_or_else(|| Value::Object(Default::default()))
    };

    merge_settings_values(&local, &user)
}

fn www_of(dir: &Path) -> Option<PathBuf> {
    if dir.join("www").join("index.html").is_file() {
        return Some(dir.join("www"));
    }
    if dir.join("index.html").is_file() {
        return Some(dir.to_path_buf());
    }
    None
}

#[cfg(windows)]
fn steam_registry_path() -> Option<String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, KEY_READ, REG_SZ,
    };

    let subkey: Vec<u16> = OsStr::new("Software\\Valve\\Steam\0").encode_wide().collect();
    let val_name: Vec<u16> = OsStr::new("SteamPath\0").encode_wide().collect();
    let mut hkey: HKEY = std::ptr::null_mut();
    let status = unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, subkey.as_ptr(), 0, KEY_READ, &mut hkey) };
    if status != 0 {
        return None;
    }
    let mut ty: u32 = 0;
    let mut size: u32 = 0;
    let q1 = unsafe {
        RegQueryValueExW(
            hkey,
            val_name.as_ptr(),
            std::ptr::null_mut(),
            &mut ty,
            std::ptr::null_mut(),
            &mut size,
        )
    };
    if q1 != 0 || ty != REG_SZ || size < 2 {
        unsafe { RegCloseKey(hkey) };
        return None;
    }
    let mut buf = vec![0u16; (size as usize / 2) + 1];
    let q2 = unsafe {
        RegQueryValueExW(
            hkey,
            val_name.as_ptr(),
            std::ptr::null_mut(),
            &mut ty,
            buf.as_mut_ptr() as *mut u8,
            &mut size,
        )
    };
    unsafe { RegCloseKey(hkey) };
    if q2 != 0 {
        return None;
    }
    let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    Some(String::from_utf16_lossy(&buf[..len]).trim().to_string())
}

pub fn find_game() -> PathBuf {
    let settings = load_settings();
    if let Ok(given) = env::var("FH_GAME") {
        if !given.trim().is_empty() {
            let p = PathBuf::from(&given);
            return www_of(&p).unwrap_or(p);
        }
    }
    if !settings.game.trim().is_empty() {
        let p = PathBuf::from(&settings.game);
        return www_of(&p).unwrap_or(p);
    }

    let mut steams: Vec<PathBuf> = Vec::new();
    #[cfg(windows)]
    {
        if let Some(p) = steam_registry_path() {
            steams.push(PathBuf::from(p));
        }
        steams.push(PathBuf::from(r"C:\Program Files (x86)\Steam"));
        steams.push(PathBuf::from(r"C:\Program Files\Steam"));
    }
    #[cfg(not(windows))]
    {
        if let Ok(home) = env::var("HOME") {
            let h = PathBuf::from(home);
            steams.push(h.join(".steam").join("steam"));
            steams.push(h.join(".local/share/Steam"));
            steams.push(h.join("Library/Application Support/Steam"));
            steams.push(h.join(".var/app/com.valvesoftware.Steam/.local/share/Steam"));
        }
    }

    let vdf_re = Regex::new(r#""path"\s+"([^"]+)""#).unwrap();
    let mut libraries = BTreeSet::new();
    for steam in steams {
        libraries.insert(steam.clone());
        let vdf_path = steam.join("steamapps").join("libraryfolders.vdf");
        if let Ok(vdf) = fs::read_to_string(&vdf_path) {
            for cap in vdf_re.captures_iter(&vdf) {
                let raw = cap[1].replace("\\\\", "\\");
                libraries.insert(PathBuf::from(raw));
            }
        }
    }

    for lib in &libraries {
        if let Some(found) = www_of(&lib.join("steamapps").join("common").join("Fear & Hunger")) {
            return found;
        }
    }

    let is_one = Regex::new(r"(?i)fear.*hunger").unwrap();
    let is_other = Regex::new(r"(?i)termina|\b2\b").unwrap();
    let itch = if cfg!(windows) {
        PathBuf::from(env::var("APPDATA").unwrap_or_default()).join("itch").join("apps")
    } else {
        PathBuf::from(env::var("HOME").unwrap_or_default()).join(".config").join("itch").join("apps")
    };
    if let Ok(entries) = fs::read_dir(&itch) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if !is_one.is_match(&name) || is_other.is_match(&name) {
                continue;
            }
            let dir = entry.path();
            if let Some(found) = www_of(&dir) {
                return found;
            }
            if let Ok(inner) = fs::read_dir(&dir) {
                for sub in inner.flatten() {
                    if sub.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                        if let Some(deeper) = www_of(&sub.path()) {
                            return deeper;
                        }
                    }
                }
            }
        }
    }

    PathBuf::new()
}

pub fn validate_game(game: &Path) -> Result<(), String> {
    let mut game_title = String::new();
    if let Ok(sys) = read_game_json(&game.join("data").join("System.json")) {
        if let Some(t) = sys.get("gameTitle").and_then(|v| v.as_str()) {
            game_title = t.to_string();
        }
    }
    let fh_re = Regex::new(r"(?i)fear\s*&?\s*hunger").unwrap();
    let other_re = Regex::new(r"(?i)termina|\b2\b").unwrap();
    let other_game = !game_title.is_empty() && (!fh_re.is_match(&game_title) || other_re.is_match(&game_title));
    if game.as_os_str().is_empty() || !game.join("index.html").is_file() || other_game {
        let mut msg = format!(
            "Fear & Hunger was not found{}{}.\nPut its folder in settings.json, for example:  \"game\": \"D:\\\\SteamLibrary\\\\steamapps\\\\common\\\\Fear & Hunger\"",
            if game.as_os_str().is_empty() { String::new() } else { format!(" at {}", game.display()) },
            if other_game { format!(" (that folder holds \"{}\")", game_title) } else { String::new() }
        );
        if game_title.is_empty() && other_game {
            msg.shrink_to_fit();
        }
        return Err(msg);
    }
    Ok(())
}

pub fn set_game(dir: &Path) -> Result<PathBuf, String> {
    let resolved = crate::paths::resolve_abs(&dir.to_string_lossy());
    let target = settings_file();
    let mut obj = read_settings_value(&target)
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default();
    obj.insert("game".to_string(), Value::String(resolved.to_string_lossy().to_string()));
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let out = serde_json::to_string_pretty(&Value::Object(obj)).map_err(|e| e.to_string())? + "\n";
    fs::write(&target, out).map_err(|e| e.to_string())?;
    Ok(target)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decode_utf8_and_utf16() {
        let bom_utf8 = b"\xEF\xBB\xBFhello";
        assert_eq!(decode_text(bom_utf8), "hello");

        let mut u16le = vec![0xFF, 0xFE];
        for cu in "hi!".encode_utf16() {
            u16le.extend_from_slice(&cu.to_le_bytes());
        }
        assert_eq!(decode_text(&u16le), "hi!");

        let mut u16be = vec![0xFE, 0xFF];
        for cu in "ok".encode_utf16() {
            u16be.extend_from_slice(&cu.to_be_bytes());
        }
        assert_eq!(decode_text(&u16be), "ok");
    }

    #[test]
    fn validate_rejects_termina_and_missing() {
        assert!(validate_game(Path::new("")).is_err());
        let dir = env::temp_dir().join(format!("fh-val-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("data")).unwrap();
        fs::write(dir.join("index.html"), "<html></html>").unwrap();
        fs::write(
            dir.join("data").join("System.json"),
            r#"{"gameTitle":"Fear & Hunger 2: Termina"}"#,
        )
        .unwrap();
        let err = validate_game(&dir).unwrap_err();
        assert!(err.contains("was not found at"));
        assert!(err.contains("holds \"Fear & Hunger 2: Termina\""));

        fs::write(
            dir.join("data").join("System.json"),
            r#"{"gameTitle":"Fear & Hunger","versionId":123}"#,
        )
        .unwrap();
        assert!(validate_game(&dir).is_ok());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn user_settings_precede_local_settings_with_fallback_when_empty() {
        let local: Value = serde_json::from_str(r#"{"game":"D:\\Old\\Game","relay":"wss://local"}"#).unwrap();
        let user_override: Value = serde_json::from_str(r#"{"game":"E:\\New\\Game"}"#).unwrap();
        let merged1 = merge_settings_values(&local, &user_override);
        assert_eq!(merged1.game, r"E:\New\Game");
        assert_eq!(merged1.relay, "wss://local");

        let user_empty_game: Value = serde_json::from_str(r#"{"game":""}"#).unwrap();
        let merged2 = merge_settings_values(&local, &user_empty_game);
        assert_eq!(merged2.game, r"D:\Old\Game");
    }

    #[test]
    fn set_game_writes_settings_file_so_reload_wins_over_root_settings() {
        let tmp = env::temp_dir().join(format!("fh-setgame-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();
        let local_file = tmp.join("root-settings.json");
        let user_file = tmp.join("user-settings.json");
        fs::write(&local_file, r#"{"game":"D:\\Old\\RootGame"}"#).unwrap();
        fs::write(&user_file, r#"{"game":"D:\\Old\\UserGame"}"#).unwrap();

        let prev_settings = env::var_os("FH_SETTINGS");
        unsafe { env::set_var("FH_SETTINGS", &user_file); }
        let picked = tmp.join("PickedGame");
        let written = set_game(&picked).unwrap();
        if let Some(prev) = prev_settings {
            unsafe { env::set_var("FH_SETTINGS", prev); }
        } else {
            unsafe { env::remove_var("FH_SETTINGS"); }
        }

        assert_eq!(normalize_path_key(&written), normalize_path_key(&user_file));
        let local_val = read_settings_value(&local_file).unwrap();
        let user_val = read_settings_value(&user_file).unwrap();
        let merged = merge_settings_values(&local_val, &user_val);
        assert_eq!(normalize_path_key(Path::new(&merged.game)), normalize_path_key(&picked));
        let _ = fs::remove_dir_all(&tmp);
    }
}
