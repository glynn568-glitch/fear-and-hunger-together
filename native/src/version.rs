use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use crate::find_game::{decode_text, read_game_json};

pub const PROTOCOL_VERSION: u32 = 2;
pub const MOD_VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Fingerprint {
    pub fp: String,
    pub build: String,
}

pub fn mod_print() -> (&'static str, u32, &'static str) {
    ("p2", PROTOCOL_VERSION, MOD_VERSION)
}

/// Read a game `data/<name>` file identically to JS `version.js` `dataText`:
/// UTF-16 is decoded to UTF-8, UTF-8 BOM removed, CRLF normalized to LF,
/// and System.json strips encryption keys while preserving exact key order.
pub fn data_text(data_dir: &Path, name: &str) -> Result<Vec<u8>, String> {
    let raw = fs::read(data_dir.join(name)).map_err(|e| e.to_string())?;
    let utf16 = raw.len() >= 2 && ((raw[0] == 0xff && raw[1] == 0xfe) || (raw[0] == 0xfe && raw[1] == 0xff));
    if !utf16 && name != "System.json" {
        let mut slice = raw.as_slice();
        while slice.starts_with(&[0xEF, 0xBB, 0xBF]) {
            slice = &slice[3..];
        }
        let mut out = Vec::with_capacity(slice.len());
        let mut i = 0;
        while i < slice.len() {
            if slice[i] == b'\r' && i + 1 < slice.len() && slice[i + 1] == b'\n' {
                i += 1;
                continue;
            }
            out.push(slice[i]);
            i += 1;
        }
        return Ok(out);
    }
    let mut text = if utf16 {
        decode_text(&raw)
    } else {
        // Interpret bytes as Latin-1 identically to Buffer.toString('latin1')
        raw.iter().map(|&b| b as char).collect::<String>()
    };
    if text.starts_with("\u{EF}\u{BB}\u{BF}") {
        text = text.trim_start_matches("\u{EF}\u{BB}\u{BF}").to_string();
    } else if text.starts_with('\u{feff}') {
        text = text.trim_start_matches('\u{feff}').to_string();
    }
    text = text.replace("\r\n", "\n");
    if name == "System.json" {
        if let Ok(mut sys) = serde_json::from_str::<Value>(&text) {
            if let Some(map) = sys.as_object_mut() {
                map.shift_remove("hasEncryptedImages");
                map.shift_remove("hasEncryptedAudio");
                map.shift_remove("encryptionKey");
            }
            if let Ok(s) = serde_json::to_string(&sys) {
                text = s;
            }
        }
    }
    if utf16 {
        Ok(text.into_bytes())
    } else {
        Ok(text.chars().map(|c| c as u8).collect())
    }
}

pub fn fingerprint_and_hashes(game_dir: &Path) -> (Fingerprint, BTreeMap<String, String>) {
    let data = game_dir.join("data");
    let mut hasher = Sha256::new();
    let mut hashes = BTreeMap::new();
    if let Ok(entries) = fs::read_dir(&data) {
        let mut names: Vec<String> = entries
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n.ends_with(".json"))
            .collect();
        names.sort();
        for name in names {
            if let Ok(bytes) = data_text(&data, &name) {
                hasher.update(name.as_bytes());
                hasher.update(b"\0");
                hasher.update(&bytes);
                let digest = Sha256::digest(&bytes);
                hashes.insert(name, hex::encode(digest)[..10].to_string());
            }
        }
    }
    let fp = hex::encode(hasher.finalize())[..16].to_string();
    let build = read_game_json(&data.join("System.json"))
        .ok()
        .and_then(|sys| sys.get("versionId").and_then(|v| {
            v.as_i64().map(|n| n.to_string()).or_else(|| v.as_str().map(|s| s.to_string()))
        }))
        .unwrap_or_default();
    (Fingerprint { fp, build }, hashes)
}

pub fn file_hashes(game_dir: &Path) -> BTreeMap<String, String> {
    let data = game_dir.join("data");
    let mut out = BTreeMap::new();
    let Ok(entries) = fs::read_dir(&data) else { return out };
    let mut names: Vec<String> = entries
        .flatten()
        .map(|e| e.file_name().to_string_lossy().to_string())
        .filter(|n| n.ends_with(".json"))
        .collect();
    names.sort();
    for name in names {
        if let Ok(bytes) = data_text(&data, &name) {
            let digest = Sha256::digest(&bytes);
            out.insert(name, hex::encode(digest)[..10].to_string());
        }
    }
    out
}

pub fn fingerprint(game_dir: &Path) -> Fingerprint {
    let data = game_dir.join("data");
    let mut hasher = Sha256::new();
    if let Ok(entries) = fs::read_dir(&data) {
        let mut names: Vec<String> = entries
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n.ends_with(".json"))
            .collect();
        names.sort();
        for name in names {
            if let Ok(bytes) = data_text(&data, &name) {
                hasher.update(name.as_bytes());
                hasher.update(b"\0");
                hasher.update(&bytes);
            }
        }
    }
    let fp = hex::encode(hasher.finalize())[..16].to_string();
    let build = read_game_json(&data.join("System.json"))
        .ok()
        .and_then(|sys| sys.get("versionId").and_then(|v| {
            v.as_i64().map(|n| n.to_string()).or_else(|| v.as_str().map(|s| s.to_string()))
        }))
        .unwrap_or_default();
    Fingerprint { fp, build }
}

/// Build `mapnames.json` dynamically from this copy's `www/data/Map*.json` (`displayName` field).
pub fn build_mapnames(game_dir: &Path) -> String {
    let data = game_dir.join("data");
    let mut out: BTreeMap<String, String> = BTreeMap::new();
    if let Ok(entries) = fs::read_dir(&data) {
        let mut pairs: Vec<(u32, String)> = Vec::new();
        for entry in entries.flatten() {
            let fname = entry.file_name().to_string_lossy().to_string();
            if let Some(rest) = fname.strip_prefix("Map").and_then(|s| s.strip_suffix(".json")) {
                if let Ok(id) = rest.parse::<u32>() {
                    if id > 0 {
                        pairs.push((id, fname));
                    }
                }
            }
        }
        pairs.sort_by_key(|p| p.0);
        for (id, fname) in pairs {
            if let Ok(val) = read_game_json(&data.join(fname)) {
                if let Some(dn) = val.get("displayName").and_then(|v| v.as_str()) {
                    if !dn.is_empty() {
                        out.insert(id.to_string(), dn.to_string());
                    }
                }
            }
        }
    }
    serde_json::to_string(&out).unwrap_or_else(|_| "{}".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::env;

    #[test]
    fn system_json_strips_encryption_preserving_order_and_crlf() {
        let dir = env::temp_dir().join(format!("fh-ver-test-{}", std::process::id()));
        let data = dir.join("data");
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&data).unwrap();
        fs::write(
            data.join("System.json"),
            "{\"gameTitle\":\"Fear & Hunger\",\"hasEncryptedImages\":true,\"versionId\":42,\"encryptionKey\":\"abc\",\"hasEncryptedAudio\":true}\r\n",
        )
        .unwrap();
        fs::write(data.join("Actors.json"), "[null]\r\n").unwrap();

        let bytes = data_text(&data, "System.json").unwrap();
        let s = String::from_utf8(bytes).unwrap();
        assert_eq!(s, "{\"gameTitle\":\"Fear & Hunger\",\"versionId\":42}");

        let fp = fingerprint(&dir);
        assert_eq!(fp.build, "42");
        assert_eq!(fp.fp.len(), 16);

        let hashes = file_hashes(&dir);
        assert!(hashes.contains_key("System.json"));
        assert!(hashes.contains_key("Actors.json"));

        fs::write(data.join("Map001.json"), b"\xEF\xBB\xBF{\"a\":\x80,\xFF:\"x\"}\r\n").unwrap();
        let (fp2, hashes2) = fingerprint_and_hashes(&dir);
        let fp_old = fingerprint(&dir);
        let hashes_old = file_hashes(&dir);
        assert_eq!(fp2.fp, fp_old.fp);
        assert_eq!(fp2.build, fp_old.build);
        assert_eq!(hashes2, hashes_old);
        assert_eq!(data_text(&data, "Map001.json").unwrap(), b"{\"a\":\x80,\xFF:\"x\"}\n");
        let _ = fs::remove_dir_all(&dir);
    }
}
