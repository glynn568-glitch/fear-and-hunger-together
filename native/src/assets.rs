use std::env;
use std::fs;
use std::path::Path;

use crate::paths::app_root;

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

/// Look up a `coop/<name>` client asset: checks `FH_CLIENT_DIR` or disk `client/` override
/// if present (useful during local development), else returns the embedded bytes.
pub fn get_client_asset(name: &str) -> Option<Vec<u8>> {
    if name.contains("..") || name.contains('/') || name.contains('\\') {
        return None;
    }
    if let Ok(dir) = env::var("FH_CLIENT_DIR") {
        let p = Path::new(&dir).join(name);
        if p.is_file() {
            if let Ok(b) = fs::read(&p) {
                return Some(b);
            }
        }
    }
    let disk = app_root().join("client").join(name);
    if disk.is_file() {
        if let Ok(b) = fs::read(&disk) {
            return Some(b);
        }
    }
    get_embedded(name).map(|b| b.to_vec())
}
