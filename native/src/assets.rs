use std::env;
use std::fs;
use std::path::{Path, PathBuf};

use crate::paths::{exe_dir, has_dist_component};

pub const BOT_PAGE_JS: &str = include_str!("../../tools/bot-page.js");

macro_rules! embedded_assets {
    ($($name:literal),* $(,)?) => {
        pub fn get_embedded(name: &str) -> Option<&'static [u8]> {
            match name {
                $($name => Some(include_bytes!(concat!("../../client/", $name))),)*
                _ => None,
            }
        }
    };
}

embedded_assets!(
    "battle.js",
    "boot.js",
    "census.json",
    "chat.js",
    "common.js",
    "coop.css",
    "death.js",
    "events.js",
    "fixes.js",
    "icon.png",
    "light.js",
    "lobby.js",
    "meter.js",
    "net.js",
    "pad.js",
    "party.js",
    "pointer.js",
    "presence.js",
    "recover.js",
    "rules.js",
    "save.js",
    "setup.js",
    "sheet.js",
    "shim.js",
    "skill-motion.js",
    "state.js",
    "stream.js",
    "talk.js",
    "together.js",
    "trade.js",
    "ui.js",
);

pub const COOP_SCRIPTS: &[&str] = &[
    "net", "common", "pad", "fixes", "state", "presence", "events", "stream",
    "battle", "death", "save", "recover", "trade", "party", "pointer", "talk",
    "chat", "setup", "together", "lobby", "sheet", "light", "rules", "ui", "meter",
];

/// Resolve an on-disk `client/` directory for local development or explicit overrides.
/// Never falls back to `exe_dir/app/client`, so an in-place upgrade over a 0.1.x install
/// (which leaves an old `app/client/` beside the exe) always serves the embedded 0.2.x assets.
pub fn resolve_disk_client_dir(
    exe_dir: &Path,
    fh_client_dir: Option<&str>,
    fh_app_root: Option<&str>,
) -> Option<PathBuf> {
    if let Some(s) = fh_client_dir {
        if !s.trim().is_empty() {
            let p = PathBuf::from(s);
            return p.is_dir().then_some(p);
        }
    }
    if let Some(s) = fh_app_root {
        if !s.trim().is_empty() {
            let p = PathBuf::from(s).join("client");
            return p.is_dir().then_some(p);
        }
        return None;
    }
    if has_dist_component(exe_dir) {
        return None;
    }
    let mut cur = exe_dir;
    for _ in 0..5 {
        if cur.join("client").is_dir() && cur.join("native").join("Cargo.toml").is_file() {
            return Some(cur.join("client"));
        }
        let Some(parent) = cur.parent() else { break };
        cur = parent;
    }
    None
}

pub fn disk_client_dir() -> Option<PathBuf> {
    resolve_disk_client_dir(
        &exe_dir(),
        env::var("FH_CLIENT_DIR").ok().as_deref(),
        env::var("FH_APP_ROOT").ok().as_deref(),
    )
}

/// Look up a `coop/<name>` client asset: checks `disk_client_dir()` for local development
/// or explicit overrides, else returns the embedded bytes.
pub fn get_client_asset(name: &str) -> Option<Vec<u8>> {
    if name.contains("..") || name.contains('/') || name.contains('\\') {
        return None;
    }
    if let Some(dir) = disk_client_dir() {
        let p = dir.join(name);
        if p.is_file() {
            if let Ok(b) = fs::read(&p) {
                return Some(b);
            }
        }
    }
    get_embedded(name).map(|b| b.to_vec())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_temp(name: &str) -> PathBuf {
        let dir = env::temp_dir().join(format!("fh-assets-{}-{}", name, std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn itch_upgrade_ignores_stale_app_client_and_embeds_hexen() {
        let root = mk_temp("itch");
        let stale_client = root.join("app").join("client");
        fs::create_dir_all(&stale_client).unwrap();
        fs::write(stale_client.join("together.js"), "STALE_0122").unwrap();

        assert_eq!(resolve_disk_client_dir(&root, None, None), None);
        let embedded = std::str::from_utf8(get_embedded("together.js").unwrap()).unwrap();
        assert!(embedded.contains("data-rule=\"hexen\""));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn dev_checkout_uses_repo_client_unless_app_root_isolated() {
        let root = mk_temp("dev");
        let client = root.join("client");
        let native = root.join("native");
        let release_dir = native.join("target").join("release");
        let empty_root = root.join("empty-root");
        let override_client = root.join("override-client");
        fs::create_dir_all(&client).unwrap();
        fs::create_dir_all(&release_dir).unwrap();
        fs::create_dir_all(&empty_root).unwrap();
        fs::create_dir_all(&override_client).unwrap();
        fs::write(native.join("Cargo.toml"), "[package]\nname = \"test\"\n").unwrap();

        assert_eq!(
            resolve_disk_client_dir(&release_dir, None, None),
            Some(client.clone())
        );
        assert_eq!(
            resolve_disk_client_dir(&release_dir, None, Some(empty_root.to_str().unwrap())),
            None
        );
        assert_eq!(
            resolve_disk_client_dir(&release_dir, Some(override_client.to_str().unwrap()), None),
            Some(override_client)
        );

        let dist_dir = root.join("dist").join("FearAndHunger-Together");
        let upper_dist_dir = root.join("Dist").join("FearAndHunger-Together");
        fs::create_dir_all(&dist_dir).unwrap();
        fs::create_dir_all(&upper_dist_dir).unwrap();
        assert_eq!(resolve_disk_client_dir(&dist_dir, None, None), None);
        assert_eq!(resolve_disk_client_dir(&upper_dist_dir, None, None), None);

        let _ = fs::remove_dir_all(&root);
    }
}
