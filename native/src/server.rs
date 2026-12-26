use crate::assets::{get_client_asset, COOP_SCRIPTS};
use crate::brain::own_hermes;
use crate::find_game::{find_game, load_settings, validate_game};
use crate::partners::Partners;
use crate::paths::{data_dir, migrate_all_legacy, saves_dir};
use crate::relay::{
    parse_target, JoinTarget, OnRelayClient, RelayHost, VirtualMsg, VirtualSocket,
};
use crate::room::{OutMsg, Room};
use crate::tunnel::Tunnel;
use crate::version::{build_mapnames, fingerprint_and_hashes, mod_print, PROTOCOL_VERSION};
use axum::body::Body;
use axum::extract::ws::{
    rejection::WebSocketUpgradeRejection, CloseFrame, Message as AxumWsMsg, WebSocket,
    WebSocketUpgrade,
};
use axum::extract::{ConnectInfo, OriginalUri, Request, State};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::any;
use axum::Router;
use chrono::Local;
use flate2::write::GzEncoder;
use flate2::Compression;
use futures_util::{SinkExt, StreamExt};
use rand::RngCore;
use regex::Regex;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::env;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::net::SocketAddr;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::sync::{mpsc, watch};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::tungstenite::Message as TungMsg;

const DOWNLOAD_URL: &str =
    "https://github.com/glynn568-glitch/fear-and-hunger-together/releases/latest";
const BEHIND_LIMIT: usize = 512_000;
const MAX_WS_PAYLOAD: usize = 32 * 1024 * 1024;
const MAX_STORE_BODY: usize = 64 * 1024 * 1024;
const PING_EVERY_MS: u64 = 3000;
const DEAD_AFTER_MS: u64 = 10_000;

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn mime_for(ext: &str) -> &'static str {
    match ext {
        ".html" => "text/html; charset=utf-8",
        ".js" => "text/javascript; charset=utf-8",
        ".json" => "application/json; charset=utf-8",
        ".css" => "text/css; charset=utf-8",
        ".png" => "image/png",
        ".jpg" | ".jpeg" => "image/jpeg",
        ".ogg" => "audio/ogg",
        ".m4a" => "audio/mp4",
        ".webm" => "video/webm",
        ".mp4" => "video/mp4",
        ".ttf" => "font/ttf",
        ".otf" => "font/otf",
        ".woff" => "font/woff",
        ".txt" | ".rpgsave" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

fn is_compressible(ext: &str) -> bool {
    matches!(ext, ".html" | ".js" | ".json" | ".css" | ".txt")
}

// --- Logging & rotation ------------------------------------------------------

struct Logger {
    log_path: Mutex<Option<PathBuf>>,
    file: Mutex<Option<File>>,
    early: Mutex<Vec<String>>,
}

impl Logger {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            log_path: Mutex::new(None),
            file: Mutex::new(None),
            early: Mutex::new(Vec::new()),
        })
    }

    fn open_log(&self, path: PathBuf) {
        let mut fg = self.file.lock().unwrap();
        if fg.is_some() {
            return;
        }
        *self.log_path.lock().unwrap() = Some(path.clone());
        let older = |n: u32| -> PathBuf {
            let s = path.to_string_lossy();
            if let Some(stem) = s.strip_suffix(".log") {
                PathBuf::from(format!("{}.{}.log", stem, n))
            } else {
                PathBuf::from(format!("{}.{}", s, n))
            }
        };
        for n in (0..=3).rev() {
            let src = if n == 0 { path.clone() } else { older(n) };
            let dst = older(n + 1);
            let _ = fs::rename(src, dst);
        }
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let mut f = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&path)
            .ok();
        let early_lines: Vec<String> = self.early.lock().unwrap().drain(..).collect();
        if let Some(ref mut file) = f {
            for line in early_lines {
                let _ = file.write_all(line.as_bytes());
            }
            let _ = file.flush();
        }
        *fg = f;
    }

    fn log(&self, msg: &str) {
        println!("{}", msg);
        let stamp = Local::now().format("%H:%M:%S");
        let line = format!("{} {}\n", stamp, msg);
        let mut fg = self.file.lock().unwrap();
        if let Some(ref mut file) = *fg {
            let _ = file.write_all(line.as_bytes());
            let _ = file.flush();
        } else {
            let mut eg = self.early.lock().unwrap();
            if eg.len() < 1000 {
                eg.push(line);
            }
        }
    }

    fn err(&self, msg: &str) {
        eprintln!("{}", msg);
        let stamp = Local::now().format("%H:%M:%S");
        let line = format!("{} {}\n", stamp, msg);
        let mut fg = self.file.lock().unwrap();
        if let Some(ref mut file) = *fg {
            let _ = file.write_all(line.as_bytes());
            let _ = file.flush();
        } else {
            let mut eg = self.early.lock().unwrap();
            if eg.len() < 1000 {
                eg.push(line);
            }
        }
    }

    fn path(&self) -> Option<PathBuf> {
        self.log_path.lock().unwrap().clone()
    }
}

// --- Security & path helpers -------------------------------------------------

fn is_loopback_host(host: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$").unwrap())
        .is_match(host.trim())
}

fn header_str<'a>(headers: &'a HeaderMap, name: &str) -> &'a str {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
}

fn is_host_req(remote: &SocketAddr, headers: &HeaderMap) -> bool {
    if !header_str(headers, "x-fh-join").is_empty() {
        return false;
    }
    if !header_str(headers, "cf-connecting-ip").is_empty()
        || !header_str(headers, "x-forwarded-for").is_empty()
    {
        return false;
    }
    if !is_loopback_host(header_str(headers, "host")) {
        return false;
    }
    remote.ip().is_loopback()
}

fn same_origin(headers: &HeaderMap) -> bool {
    let origin = header_str(headers, "origin");
    if origin.is_empty() {
        return true;
    }
    let Ok(u) = url::Url::parse(origin) else {
        return false;
    };
    let ohost = match (u.host_str(), u.port()) {
        (Some(h), Some(p)) => format!("{}:{}", h, p),
        (Some(h), None) => h.to_string(),
        _ => return false,
    };
    ohost.eq_ignore_ascii_case(header_str(headers, "host"))
}

fn normalize_lexical(p: &Path) -> Option<PathBuf> {
    let mut clean = PathBuf::new();
    for comp in p.components() {
        match comp {
            Component::ParentDir => return None,
            Component::CurDir => {}
            other => clean.push(other.as_os_str()),
        }
    }
    Some(clean)
}

/// Resolve a URL relative path strictly within `root`, rejecting traversal (`..`, null bytes,
/// drive letters, or backslashes) while permitting junctions inside `root`.
fn resolve_in(root: &Path, rel: &str) -> Option<PathBuf> {
    if rel.contains('\0') || rel.contains('\\') {
        return None;
    }
    let mut joined = root.to_path_buf();
    for seg in rel.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." || seg.contains(':') {
            return None;
        }
        joined.push(seg);
    }
    let root_clean = normalize_lexical(root)?;
    let clean = normalize_lexical(&joined)?;
    if !clean.starts_with(&root_clean) {
        return None;
    }
    Some(clean)
}

fn html_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn percent_encode(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect()
}

fn rand_key_hex() -> String {
    let mut buf = [0u8; 8];
    rand::rng().fill_bytes(&mut buf);
    hex::encode(buf)
}

fn parse_query_params(uri: &axum::http::Uri) -> HashMap<String, String> {
    let mut out = HashMap::new();
    if let Some(q) = uri.query() {
        for (k, v) in url::form_urlencoded::parse(q.as_bytes()) {
            out.insert(k.into_owned(), v.into_owned());
        }
    }
    out
}

fn url_decode_path(path: &str) -> Result<String, ()> {
    // Decode percent-escapes strictly; fail on malformed sequences or embedded nulls.
    let bytes = path.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err(());
            }
            let hi = (bytes[i + 1] as char).to_digit(16).ok_or(())? as u8;
            let lo = (bytes[i + 2] as char).to_digit(16).ok_or(())? as u8;
            let val = (hi << 4) | lo;
            if val == 0 {
                return Err(());
            }
            out.push(val);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| ())
}

// --- Server shared state -----------------------------------------------------

struct GzEntry {
    mtime_ns: u128,
    size: u64,
    bytes: Vec<u8>,
}

struct NotesKept {
    at: u64,
    n: usize,
    name: String,
}

#[derive(Clone)]
struct LocalSocketHandle {
    tx: mpsc::UnboundedSender<LocalSockCmd>,
}

#[derive(Default)]
struct LocalSockets {
    handles: HashMap<u64, LocalSocketHandle>,
    empty_since: Option<Instant>,
}

/// How long no page may be connected before an FH_APP_FALLBACK=1 server stops by itself.
const APP_FALLBACK_IDLE: Duration = Duration::from_secs(30);

impl LocalSockets {
    /// No page from this PC connected, without a break, for at least `idle`.
    fn idle_for(&self, idle: Duration) -> bool {
        self.handles.is_empty() && self.empty_since.is_some_and(|t| t.elapsed() >= idle)
    }
}

struct LocalConnection {
    state: Arc<ServerState>,
    id: u64,
}

impl Drop for LocalConnection {
    fn drop(&mut self) {
        let mut sockets = self.state.local_sockets.lock().unwrap();
        sockets.handles.remove(&self.id);
        if sockets.handles.is_empty() {
            sockets.empty_since = Some(Instant::now());
        }
    }
}

enum LocalSockCmd {
    Text(String),
    Close(u16, String),
}

#[derive(PartialEq, Eq)]
enum HostMode {
    DefaultRelay,
    CustomRelay,
    Cloudflare,
}

fn relay_config(setting: &str) -> (String, HostMode) {
    let read = |name| env::var(name).unwrap_or_default().trim().to_string();
    let override_url = read("FH_RELAY_URL");
    let test_url = read("FH_TEST_DEFAULT_RELAY");
    let setting = if override_url.is_empty() { setting.trim() } else { &override_url };
    let cloudflare = setting.eq_ignore_ascii_case("cloudflare");
    let test_tunnel = override_url.is_empty()
        && test_url.is_empty()
        && (!read("FH_TUNNEL_FAKE").is_empty() || !read("FH_QUICK_SERVICE").is_empty());
    // Choosing Cloudflare for hosting does not disable joining a friend's code.
    let (url, mode) = if setting.is_empty() || cloudflare {
        let default = if test_url.is_empty() {
            include_str!("../../relay/default.txt").trim()
        } else {
            &test_url
        };
        (default, HostMode::DefaultRelay)
    } else {
        (setting, HostMode::CustomRelay)
    };
    let mode = if cloudflare || test_tunnel { HostMode::Cloudflare } else { mode };
    (url.trim_end_matches('/').to_string(), mode)
}

enum Hosting {
    Relay(RelayHost),
    Cloudflare { fallback: bool },
}

struct DynamicState {
    key: String,
    join: Option<JoinTarget>,
    hosting: Option<Hosting>,
    host_stop: watch::Sender<()>,
    offer: String,
    offer_at: u64,
    dropped_at: u64,
}

struct ServerState {
    game: PathBuf,
    data_dir: PathBuf,
    saves_dir: PathBuf,
    relay_url: String,
    host_mode: HostMode,
    host_start: tokio::sync::Mutex<()>,
    env_key: String,
    fp: String,
    build_id: String,
    mod_id: String,
    version: String,
    census_stale: bool,
    file_hashes_json: String,
    mapnames_json: String,
    room: Room,
    partners: Arc<Partners>,
    tunnel: Arc<Tunnel>,
    logger: Arc<Logger>,
    dyn_state: Mutex<DynamicState>,
    local_sockets: Mutex<LocalSockets>,
    had_local_socket: AtomicBool,
    next_local_id: AtomicU64,
    gz_cache: Mutex<HashMap<PathBuf, GzEntry>>,
    notes_kept: Mutex<NotesKept>,
}

fn is_player_slot_file(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    let Some(stem) = lower.strip_suffix(".rpgsave") else { return false };
    if let Some(n) = stem.strip_prefix("file") {
        return !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit());
    }
    if let Some(n) = stem.strip_prefix("previous") {
        return !n.is_empty() && !n.starts_with('0') && n.bytes().all(|b| b.is_ascii_digit());
    }
    false
}

fn list_saved_players(saves_dir: &Path) -> Vec<String> {
    let Ok(players) = fs::read_dir(saves_dir.join("players")) else { return Vec::new() };
    let mut names = Vec::new();
    for player in players.flatten() {
        if !player.file_type().is_ok_and(|t| t.is_dir()) { continue; }
        let Ok(mut slots) = fs::read_dir(player.path()) else { continue };
        if slots.any(|slot| {
            let Ok(slot) = slot else { return false };
            is_player_slot_file(&slot.file_name().to_string_lossy())
                && slot.file_type().is_ok_and(|t| t.is_file())
        }) {
            if let Ok(name) = player.file_name().into_string() { names.push(name); }
        }
    }
    names.sort();
    names
}

impl ServerState {
    fn allowed(&self, remote: &SocketAddr, headers: &HeaderMap, query_k: Option<&str>) -> bool {
        let key = self.dyn_state.lock().unwrap().key.clone();
        if key.is_empty() {
            return is_loopback_host(header_str(headers, "host"));
        }
        if is_host_req(remote, headers) {
            return true;
        }
        if query_k == Some(key.as_str()) {
            return true;
        }
        let cookie = header_str(headers, "cookie");
        let want = format!("fhk={}", key);
        cookie.split(';').any(|p| p.trim() == want)
    }

    fn stop_host(&self, ds: &mut DynamicState) {
        // Invalidate pending starts and their callbacks before closing either transport.
        ds.host_stop = watch::channel(()).0;
        ds.hosting = None;
        ds.key = self.env_key.clone();
        self.tunnel.stop();
    }

    fn host_dropped(&self, stopped: &watch::Receiver<()>, transport: &str) {
        {
            let mut ds = self.dyn_state.lock().unwrap();
            if stopped.has_changed().unwrap_or(true) {
                return;
            }
            self.stop_host(&mut ds);
            ds.dropped_at = now_ms();
        }
        self.logger.log(&format!("the {} dropped; not online any more", transport));
        self.broadcast_app_state();
    }

    async fn start_host(
        self: &Arc<Self>,
        mut stopped: watch::Receiver<()>,
        cloudflare: bool,
        private: bool,
    ) -> Result<(), String> {
        // Wait for a cancelled attempt to finish cleaning up the shared tunnel.
        let _starting = self.host_start.lock().await;
        if stopped.has_changed().unwrap_or(true) {
            return Ok(());
        }
        let suffix = if private { " (private)" } else { "" };
        let try_relay = !cloudflare && self.host_mode != HostMode::Cloudflare;
        if try_relay {
            let st_client = self.clone();
            let client_stop = stopped.clone();
            let on_client: OnRelayClient = Arc::new(move |vs, rx, q| {
                if !client_stop.has_changed().unwrap_or(true) {
                    accept_virtual_socket(st_client.clone(), vs, rx, q);
                }
            });
            let st_drop = self.clone();
            let drop_stop = stopped.clone();
            let on_drop = Arc::new(move || st_drop.host_dropped(&drop_stop, "relay"));
            let result = tokio::select! {
                biased;
                _ = stopped.changed() => return Ok(()),
                result = RelayHost::connect(&self.relay_url, on_client, on_drop) => result,
            };
            match result {
                Ok(host) => {
                    let mut ds = self.dyn_state.lock().unwrap();
                    if !stopped.has_changed().unwrap_or(true) {
                        ds.hosting = Some(Hosting::Relay(host));
                        self.logger.log(&format!("online with room code{}", suffix));
                    }
                    return Ok(());
                }
                Err(e) if self.host_mode == HostMode::CustomRelay => {
                    return Err(format!("Could not go online: {}", e));
                }
                Err(_) => self.logger.log("could not create a room code; trying Cloudflare"),
            }
        }

        {
            let mut ds = self.dyn_state.lock().unwrap();
            if stopped.has_changed().unwrap_or(true) {
                return Ok(());
            }
            ds.key = rand_key_hex();
        }
        let st_ready = self.clone();
        let st_drop = self.clone();
        let st_log = self.clone();
        let drop_stop = stopped.clone();
        let result = tokio::select! {
            biased;
            _ = stopped.changed() => {
                self.tunnel.stop();
                return Ok(());
            }
            result = self.tunnel.start(
                Arc::new(move |l| st_log.logger.log(&l)),
                Arc::new(move || st_ready.broadcast_app_state()),
                Arc::new(move || st_drop.host_dropped(&drop_stop, "tunnel")),
            ) => result,
        };
        {
            let mut ds = self.dyn_state.lock().unwrap();
            if stopped.has_changed().unwrap_or(true) {
                self.tunnel.stop();
                return Ok(());
            }
            match result {
                Ok(_) => {
                    ds.hosting = Some(Hosting::Cloudflare { fallback: try_relay });
                    self.logger.log(&format!("online through Cloudflare{}", suffix));
                }
                Err(e) => {
                    self.stop_host(&mut ds);
                    return Err(if try_relay {
                        format!("Could not create a room code or start Cloudflare. {}", e)
                    } else {
                        format!("Could not go online: {}", e)
                    });
                }
            }
        }
        if !self.tunnel.when_ready(8000).await && !stopped.has_changed().unwrap_or(true) {
            self.logger.log("the link is not published yet; waiting for Cloudflare");
        }
        Ok(())
    }

    fn app_state(&self) -> Value {
        let saved_players = list_saved_players(&self.saves_dir);
        let ds = self.dyn_state.lock().unwrap();
        let (link, code, ready, fallback) = match &ds.hosting {
            Some(Hosting::Relay(host)) => (host.formatted.clone(), host.formatted.as_str(), true, false),
            Some(Hosting::Cloudflare { fallback }) => {
                let url = self.tunnel.get_url();
                let link = if url.is_empty() { String::new() } else { format!("{}/?k={}", url, ds.key) };
                (link, "", self.tunnel.is_ready(), *fallback)
            }
            None => (String::new(), "", false, false),
        };
        let mode = if ds.join.is_some() {
            "joined"
        } else if ds.hosting.is_some() {
            "online"
        } else {
            "local"
        };
        let joined = ds
            .join
            .as_ref()
            .map(|j| j.link().to_string())
            .unwrap_or_default();
        json!({
            "mode": mode,
            "link": link,
            "code": code,
            "relay": !code.is_empty(),
            "cloudflareDefault": self.host_mode == HostMode::Cloudflare,
            "cloudflareFallback": fallback,
            "ready": ready,
            "joined": joined,
            "private": self.room.is_relay_only(),
            "offer": ds.offer,
            "offerAt": ds.offer_at,
            "droppedAt": ds.dropped_at,
            "savedPlayers": saved_players,
        })
    }

    fn broadcast_app_state(&self) {
        let payload = json!({ "t": "appstate", "state": self.app_state() }).to_string();
        let handles: Vec<LocalSocketHandle> =
            self.local_sockets.lock().unwrap().handles.values().cloned().collect();
        for h in handles {
            let _ = h.tx.send(LocalSockCmd::Text(payload.clone()));
        }
    }

    fn reconnect_pages(&self) {
        let handles: Vec<LocalSocketHandle> =
            self.local_sockets.lock().unwrap().handles.values().cloned().collect();
        for h in handles {
            let _ = h.tx.send(LocalSockCmd::Close(4003, "mode".to_string()));
        }
    }

    fn bug_report(&self) -> String {
        let read_lines = |p: &Path| -> Option<Vec<String>> {
            fs::read_to_string(p)
                .ok()
                .map(|s| s.lines().map(|l| l.to_string()).collect())
        };
        let tail = |p: &Path, n: usize| -> String {
            match read_lines(p) {
                Some(lines) => {
                    let start = lines.len().saturating_sub(n);
                    lines[start..].join("\n")
                }
                None => "(none)".to_string(),
            }
        };
        let is_meter = |l: &str| {
            Regex::new(r"^\S+ meter ").unwrap().is_match(l)
        };
        let is_note = |l: &str| {
            Regex::new(r"^\S+ note ").unwrap().is_match(l)
        };
        let log_lines = self.logger.path().and_then(|p| read_lines(&p));
        let server_log = match &log_lines {
            Some(lines) => {
                let filtered: Vec<&str> = lines
                    .iter()
                    .filter(|l| !is_meter(l) && !is_note(l))
                    .map(|s| s.as_str())
                    .collect();
                let start = filtered.len().saturating_sub(300);
                filtered[start..].join("\n")
            }
            None => "(none)".to_string(),
        };
        let meters = match &log_lines {
            Some(lines) => {
                let filtered: Vec<&str> = lines
                    .iter()
                    .filter(|l| is_meter(l))
                    .map(|s| s.as_str())
                    .collect();
                let start = filtered.len().saturating_sub(8);
                let joined = filtered[start..].join("\n");
                if joined.is_empty() {
                    "(none yet)".to_string()
                } else {
                    joined
                }
            }
            None => "(none)".to_string(),
        };
        let notes = match &log_lines {
            Some(lines) => {
                let filtered: Vec<&str> = lines
                    .iter()
                    .filter(|l| is_note(l))
                    .map(|s| s.as_str())
                    .collect();
                let start = filtered.len().saturating_sub(150);
                let joined = filtered[start..].join("\n");
                if joined.is_empty() {
                    "(none yet)".to_string()
                } else {
                    joined
                }
            }
            None => "(none)".to_string(),
        };
        let base_data = if env::var("FH_SAVES").is_ok() {
            self.saves_dir
                .parent()
                .map(|p| p.to_path_buf())
                .unwrap_or_else(|| self.data_dir.clone())
        } else {
            self.data_dir.clone()
        };
        // A previous launcher's log can contain displayed or compact room codes.
        let launcher_log = tail(&base_data.join("launcher.log"), 40);
        let launcher_log = Regex::new(r"\b(online with room code |(?:joined|left) (?:room )?|could not join )[A-Z2-9]{3}-?[A-Z2-9]{3}\b")
            .unwrap()
            .replace_all(&launcher_log, "${1}(code)")
            .into_owned();
        let st = self.app_state();
        let mode = st.get("mode").and_then(|x| x.as_str()).unwrap_or("local");
        let priv_s = if self.room.is_relay_only() {
            ", private"
        } else {
            ""
        };
        let iso = Local::now().to_rfc3339();
        let mut text = vec![
            format!(
                "Fear & Hunger Together {} (mod {}), game build {} ({})",
                self.version, self.mod_id, self.build_id, self.fp
            ),
            format!(
                "mode: {}{}; players here: {}",
                mode,
                priv_s,
                self.room.peer_count()
            ),
            format!("Native {} {}, {}", env::consts::OS, env::consts::ARCH, iso),
            String::new(),
            "--- server log (end) ---".to_string(),
            server_log,
            String::new(),
            "--- meters (latest) ---".to_string(),
            meters,
            String::new(),
            "--- players' notes (end) ---".to_string(),
            notes,
            String::new(),
            "--- launcher log (end) ---".to_string(),
            launcher_log,
        ]
        .join("\n");

        if let Some(home) = env::var_os("USERPROFILE").or_else(|| env::var_os("HOME")) {
            let h = home.to_string_lossy();
            if !h.is_empty() {
                text = text.replace(h.as_ref(), "~");
            }
        }
        text = Regex::new(r"([?&]k=)[0-9a-zA-Z]+")
            .unwrap()
            .replace_all(&text, "${1}(key)")
            .into_owned();
        text = Regex::new(r"fhk=[0-9a-zA-Z]+")
            .unwrap()
            .replace_all(&text, "fhk=(key)")
            .into_owned();
        text = Regex::new(r"\b(sk-[A-Za-z0-9_-]{8})[A-Za-z0-9_-]+")
            .unwrap()
            .replace_all(&text, "${1}(rest of key)")
            .into_owned();
        text = Regex::new(r"\bxai-[A-Za-z0-9_-]+")
            .unwrap()
            .replace_all(&text, "xai-(key)")
            .into_owned();
        text = Regex::new(r"\bAIza[A-Za-z0-9_-]{20,}")
            .unwrap()
            .replace_all(&text, "AIza(key)")
            .into_owned();
        text
    }

    fn link_card(&self, headers: &HeaderMap, q_k: Option<&str>) -> String {
        let host_raw = header_str(headers, "host");
        let host = if Regex::new(r"^[\w.\-:\[\]]+$").unwrap().is_match(host_raw) {
            host_raw
        } else {
            "localhost"
        };
        let proto = if header_str(headers, "x-forwarded-proto") == "https"
            || !header_str(headers, "cf-connecting-ip").is_empty()
        {
            "https"
        } else {
            "http"
        };
        let key = self.dyn_state.lock().unwrap().key.clone();
        let k = if !key.is_empty() && q_k == Some(key.as_str()) {
            format!("?k={}", key)
        } else {
            String::new()
        };
        [
            "<meta property=\"og:type\" content=\"website\">".to_string(),
            "<meta property=\"og:title\" content=\"Fear &amp; Hunger co-op\">".to_string(),
            "<meta property=\"og:description\" content=\"A friend's Fear &amp; Hunger game. Each player plays from their own copy.\">".to_string(),
            format!("<meta property=\"og:image\" content=\"{}://{}/coop/icon.png{}\">", proto, host, k),
            "<link rel=\"icon\" href=\"coop/icon.png\">".to_string(),
            "<meta name=\"theme-color\" content=\"#7a1f17\">".to_string(),
        ]
        .join("\n        ")
    }

    fn join_page(&self, headers: &HeaderMap, q_k: Option<&str>) -> String {
        let host_raw = header_str(headers, "host");
        let host = if Regex::new(r"^[\w.\-:\[\]]+$").unwrap().is_match(host_raw) {
            host_raw
        } else {
            "localhost"
        };
        let proto = if header_str(headers, "x-forwarded-proto") == "https"
            || !header_str(headers, "cf-connecting-ip").is_empty()
        {
            "https"
        } else {
            "http"
        };
        let key = self.dyn_state.lock().unwrap().key.clone();
        let link = format!(
            "{}://{}/{}",
            proto,
            host,
            if key.is_empty() {
                String::new()
            } else {
                format!("?k={}", key)
            }
        );
        let card = self.link_card(headers, q_k);
        let esc_link = html_escape(&link);
        let enc_link = percent_encode(&link);
        format!(
            "<!doctype html><html><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">\
            <title>Fear &amp; Hunger co-op</title>\n\
            {card}\n\
            <style>\n\
            body {{ background: #120c0b; color: #d9cbb8; font: 17px/1.5 Georgia, serif; margin: 0; padding: 48px 16px; }}\n\
            main {{ max-width: 34em; margin: 0 auto; }}\n\
            h1 {{ color: #c9442f; font-weight: normal; font-size: 26px; margin: 0 0 18px; }}\n\
            ol {{ padding-left: 1.3em; }} li {{ margin: 6px 0; }}\n\
            input {{ width: 100%; box-sizing: border-box; background: #1e1513; color: #f0e4d2; border: 1px solid #5a2a20; padding: 10px; font: 15px monospace; }}\n\
            </style></head><body><main>\n\
            <h1>A friend is hosting Fear &amp; Hunger</h1>\n\
            <p>You play from your own copy of the game (Steam or itch).</p>\n\
            <ol>\n\
            <li>Get <a href=\"{DOWNLOAD_URL}\" style=\"color:#e0a27a\">Fear &amp; Hunger Together</a> (free) and run it once.</li>\n\
            <li>Press the button below, or pick <b>Together</b> on the title screen and paste this link:</li>\n\
            </ol>\n\
            <input readonly value=\"{esc_link}\" onclick=\"this.select()\">\n\
            <p style=\"margin-top:22px\"><a id=\"open\" href=\"fhtogether://join?link={enc_link}\" style=\"display:inline-block;background:#5a2018;border:1px solid #a0533c;color:#f0e4d2;padding:10px 18px;text-decoration:none\">Open in Fear &amp; Hunger Together</a></p>\n\
            <p style=\"color:#9d8f7a;font-size:15px\">Already have it? The button opens it and offers to join.</p>\n\
            <p id=\"hint\" style=\"display:none;color:#e0a27a;font-size:15px\">Nothing opened, or Windows asked which app to use? Then Fear &amp; Hunger Together isn't installed yet: <a href=\"{DOWNLOAD_URL}\" style=\"color:#e0a27a\">get it here</a> (free), start it once, then press the button again.</p>\n\
            <script>document.getElementById('open').addEventListener('click', function () {{ setTimeout(function () {{ document.getElementById('hint').style.display = 'block'; }}, 3000); }});</script>\n\
            </main></body></html>"
        )
    }

    fn index_html(&self, headers: &HeaderMap, q_k: Option<&str>) -> Result<String, String> {
        let mut html = fs::read_to_string(self.game.join("index.html")).map_err(|e| e.to_string())?;
        let re_script = Regex::new(r#"(?is)<script\b[^>]*>[\s\S]*?</script>\s*"#).unwrap();
        let re_src = Regex::new(r#"(?i)\bsrc\s*=\s*["']([^"']+)["']"#).unwrap();
        let re_keep =
            Regex::new(r#"^js/(libs/[\w.\-]+|rpg_\w+|plugins|main)\.js$"#).unwrap();
        html = re_script
            .replace_all(&html, |caps: &regex::Captures| {
                let tag = &caps[0];
                if let Some(m) = re_src.captures(tag) {
                    if re_keep.is_match(&m[1]) {
                        return tag.to_string();
                    }
                }
                String::new()
            })
            .into_owned();

        let re_icon = Regex::new(
            r#"(?is)<link\b[^>]*\brel\s*=\s*["'](icon|apple-touch-icon)["'][^>]*>\s*"#,
        )
        .unwrap();
        html = re_icon.replace_all(&html, "").into_owned();

        let card = self.link_card(headers, q_k);
        let joined = self.dyn_state.lock().unwrap().join.is_some();
        let build_obj = json!({
            "fp": self.fp,
            "build": self.build_id,
            "mod": self.mod_id,
            "version": self.version,
            "joined": joined,
            "stale": self.census_stale,
        });
        let head_inject = format!(
            "{}\n        <link rel=\"stylesheet\" href=\"coop/coop.css\">\n        <script>window.COOP_BUILD = {};</script>\n        <title>",
            card, build_obj
        );
        html = html.replacen("<title>", &head_inject, 1);

        let shim = "<script type=\"text/javascript\" src=\"coop/shim.js\"></script>\n        ";
        let pixi_tag = "<script type=\"text/javascript\" src=\"js/libs/pixi.js\">";
        if html.contains(pixi_tag) {
            html = html.replacen(pixi_tag, &format!("{}{}", shim, pixi_tag), 1);
        } else {
            let re_pixi = Regex::new(r#"(?i)<script\b[^>]*\bsrc\s*=\s*["']js/libs/pixi\.js["'][^>]*>"#).unwrap();
            if let Some(m) = re_pixi.find(&html) {
                let matched = m.as_str().to_string();
                html = html.replacen(&matched, &format!("{}{}", shim, matched), 1);
            }
        }

        let boot = "<script type=\"text/javascript\" src=\"coop/boot.js\"></script>\n        ";
        let main_tag = "<script type=\"text/javascript\" src=\"js/main.js\">";
        if html.contains(main_tag) {
            html = html.replacen(main_tag, &format!("{}{}", boot, main_tag), 1);
        } else {
            let re_main = Regex::new(r#"(?i)<script\b[^>]*\bsrc\s*=\s*["']js/main\.js["'][^>]*>"#).unwrap();
            if let Some(m) = re_main.find(&html) {
                let matched = m.as_str().to_string();
                html = html.replacen(&matched, &format!("{}{}", boot, matched), 1);
            }
        }
        Ok(html)
    }

    fn keep_notes(&self, text: &str) {
        if text.len() < 12 {
            return;
        }
        let head = &text[..12];
        if head != "{\"t\":\"notes\"" && head != "{\"t\":\"name\"," {
            return;
        }
        let Ok(msg) = serde_json::from_str::<Value>(text) else {
            return;
        };
        let t = msg.get("t").and_then(|x| x.as_str()).unwrap_or("");
        let mut nk = self.notes_kept.lock().unwrap();
        if t == "name" {
            nk.name = msg
                .get("name")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .chars()
                .take(16)
                .collect();
            return;
        }
        let Some(lines) = msg.get("lines").and_then(|x| x.as_array()) else {
            return;
        };
        let now = now_ms();
        if now.saturating_sub(nk.at) >= 60_000 {
            nk.at = now;
            nk.n = 0;
        }
        let who = if nk.name.is_empty() {
            "this PC".to_string()
        } else {
            nk.name.clone()
        };
        for l in lines.iter().take(50) {
            let Some(s) = l.as_str() else { continue };
            nk.n += 1;
            if nk.n > 120 {
                continue;
            }
            let truncated: String = s.chars().take(500).collect();
            self.logger.log(&format!("note {}: {}", who, truncated));
        }
    }

    fn keep_world(&self, text: &str) {
        let Ok(msg) = serde_json::from_str::<Value>(text) else {
            return;
        };
        let run_raw = msg.get("runId").and_then(|x| x.as_str()).unwrap_or("");
        let run: String = run_raw
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
            .collect();
        let stamp = msg.get("stamp").and_then(|x| x.as_i64()).unwrap_or(0);
        let Some(world) = msg.get("world") else {
            return;
        };
        if run.is_empty() || stamp <= 0 || !world.is_object() {
            return;
        }
        let dir = self.saves_dir.join("runs").join(&run);
        let _ = fs::create_dir_all(&dir);
        let file = dir.join(format!("world@{}.json", stamp));
        let tmp = dir.join(format!("world@{}.json.tmp", stamp));
        if let Ok(bytes) = serde_json::to_vec(world) {
            if fs::write(&tmp, bytes).is_ok() {
                let _ = fs::rename(&tmp, &file);
            }
        }
        if let Ok(rd) = fs::read_dir(&dir) {
            let mut stamps: Vec<i64> = Vec::new();
            for ent in rd.flatten() {
                let name = ent.file_name().to_string_lossy().to_string();
                if let Some(rest) = name.strip_prefix("world@").and_then(|s| s.strip_suffix(".json"))
                {
                    if let Ok(n) = rest.parse::<i64>() {
                        stamps.push(n);
                    }
                }
            }
            stamps.sort_by(|a, b| b.cmp(a));
            for old in stamps.into_iter().skip(20) {
                let _ = fs::remove_file(dir.join(format!("world@{}.json", old)));
            }
        }
    }
}

fn with_cookie(mut resp: Response, set_cookie: Option<String>) -> Response {
    if let Some(c) = set_cookie {
        if let Ok(hv) = HeaderValue::from_str(&c) {
            resp.headers_mut().append(header::SET_COOKIE, hv);
        }
    }
    resp
}

fn text_resp(status: StatusCode, body: impl Into<String>, content_type: &str, cache: &str) -> Response {
    let s: String = body.into();
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CACHE_CONTROL, cache)
        .body(Body::from(s))
        .unwrap()
}

fn send_bytes(
    method: &Method,
    req_headers: &HeaderMap,
    bytes: Vec<u8>,
    ext: &str,
    etag: Option<String>,
    cache: bool,
) -> Response {
    let ct = mime_for(ext);
    let cc = if cache {
        "public, max-age=604800"
    } else {
        "no-cache"
    };
    if let Some(ref et) = etag {
        if header_str(req_headers, "if-none-match") == et {
            return Response::builder()
                .status(StatusCode::NOT_MODIFIED)
                .header(header::CONTENT_TYPE, ct)
                .header(header::CACHE_CONTROL, cc)
                .header(header::ETAG, et)
                .body(Body::empty())
                .unwrap();
        }
    }
    let accepts_gzip = header_str(req_headers, "accept-encoding").contains("gzip");
    if is_compressible(ext) && accepts_gzip {
        let mut enc = GzEncoder::new(Vec::new(), Compression::new(6));
        if enc.write_all(&bytes).is_ok() {
            if let Ok(gz) = enc.finish() {
                let mut b = Response::builder()
                    .status(StatusCode::OK)
                    .header(header::CONTENT_TYPE, ct)
                    .header(header::CACHE_CONTROL, cc)
                    .header(header::CONTENT_ENCODING, "gzip")
                    .header(header::CONTENT_LENGTH, gz.len().to_string())
                    .header(header::VARY, "Accept-Encoding");
                if let Some(et) = etag {
                    b = b.header(header::ETAG, et);
                }
                return b
                    .body(if *method == Method::HEAD {
                        Body::empty()
                    } else {
                        Body::from(gz)
                    })
                    .unwrap();
            }
        }
    }

    let len = bytes.len();
    if let Some((start, end)) = parse_range(header_str(req_headers, "range"), len as u64) {
        let s = start as usize;
        let e = end as usize;
        if s > e || s >= len {
            return Response::builder()
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(header::CONTENT_RANGE, format!("bytes */{}", len))
                .body(Body::empty())
                .unwrap();
        }
        let slice = if *method == Method::HEAD {
            Vec::new()
        } else {
            bytes[s..=e].to_vec()
        };
        let mut b = Response::builder()
            .status(StatusCode::PARTIAL_CONTENT)
            .header(header::CONTENT_TYPE, ct)
            .header(header::CACHE_CONTROL, cc)
            .header(header::ACCEPT_RANGES, "bytes")
            .header(header::CONTENT_RANGE, format!("bytes {}-{}/{}", s, e, len))
            .header(header::CONTENT_LENGTH, (e - s + 1).to_string());
        if let Some(et) = etag {
            b = b.header(header::ETAG, et);
        }
        return b.body(Body::from(slice)).unwrap();
    }

    let mut b = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, ct)
        .header(header::CACHE_CONTROL, cc)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, len.to_string());
    if let Some(et) = etag {
        b = b.header(header::ETAG, et);
    }
    b.body(if *method == Method::HEAD {
        Body::empty()
    } else {
        Body::from(bytes)
    })
    .unwrap()
}

fn parse_range(raw: &str, total: u64) -> Option<(u64, u64)> {
    let re = Regex::new(r"^bytes=(\d*)-(\d*)$").unwrap();
    let caps = re.captures(raw.trim())?;
    let a = caps.get(1).map(|m| m.as_str()).unwrap_or("");
    let b = caps.get(2).map(|m| m.as_str()).unwrap_or("");
    if a.is_empty() && b.is_empty() {
        return None;
    }
    if a.is_empty() {
        let suffix: u64 = b.parse().ok()?;
        let start = total.saturating_sub(suffix);
        return Some((start, total.saturating_sub(1)));
    }
    let start: u64 = a.parse().ok()?;
    let end = if b.is_empty() {
        total.saturating_sub(1)
    } else {
        b.parse::<u64>().ok()?.min(total.saturating_sub(1))
    };
    Some((start, end))
}

fn send_disk_file(
    st: &ServerState,
    method: &Method,
    req_headers: &HeaderMap,
    path: &Path,
    cache: bool,
) -> Response {
    let Ok(meta) = fs::metadata(path) else {
        return text_resp(StatusCode::NOT_FOUND, "not found", "text/plain", "no-cache");
    };
    if !meta.is_file() {
        return text_resp(StatusCode::NOT_FOUND, "not found", "text/plain", "no-cache");
    }
    let size = meta.len();
    let mtime_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let ext_owned = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| format!(".{}", e.to_ascii_lowercase()))
        .unwrap_or_default();
    let ext = ext_owned.as_str();
    let ct = mime_for(ext);
    let cc = if cache {
        "public, max-age=604800"
    } else {
        "no-cache"
    };
    let etag = format!("\"{}-{}\"", size, mtime_ms);

    if header_str(req_headers, "if-none-match") == etag {
        return Response::builder()
            .status(StatusCode::NOT_MODIFIED)
            .header(header::CONTENT_TYPE, ct)
            .header(header::CACHE_CONTROL, cc)
            .header(header::ETAG, &etag)
            .header(header::ACCEPT_RANGES, "bytes")
            .body(Body::empty())
            .unwrap();
    }

    let accepts_gzip = header_str(req_headers, "accept-encoding").contains("gzip");
    if is_compressible(ext) && accepts_gzip {
        let gz = {
            let map = st.gz_cache.lock().unwrap();
            if let Some(hit) = map.get(path) {
                if hit.mtime_ns == mtime_ns && hit.size == size {
                    Some(hit.bytes.clone())
                } else {
                    None
                }
            } else {
                None
            }
        }
        .or_else(|| {
            let raw = fs::read(path).ok()?;
            let mut enc = GzEncoder::new(Vec::new(), Compression::new(6));
            enc.write_all(&raw).ok()?;
            let out = enc.finish().ok()?;
            st.gz_cache.lock().unwrap().insert(
                path.to_path_buf(),
                GzEntry {
                    mtime_ns,
                    size,
                    bytes: out.clone(),
                },
            );
            Some(out)
        });

        if let Some(buf) = gz {
            return Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, ct)
                .header(header::CACHE_CONTROL, cc)
                .header(header::ETAG, &etag)
                .header(header::ACCEPT_RANGES, "bytes")
                .header(header::CONTENT_ENCODING, "gzip")
                .header(header::CONTENT_LENGTH, buf.len().to_string())
                .header(header::VARY, "Accept-Encoding")
                .body(if *method == Method::HEAD {
                    Body::empty()
                } else {
                    Body::from(buf)
                })
                .unwrap();
        }
    }

    let range_hdr = header_str(req_headers, "range");
    if !range_hdr.is_empty() {
        if let Some((start, end)) = parse_range(range_hdr, size) {
            if start > end || start >= size {
                return Response::builder()
                    .status(StatusCode::RANGE_NOT_SATISFIABLE)
                    .header(header::CONTENT_RANGE, format!("bytes */{}", size))
                    .body(Body::empty())
                    .unwrap();
            }
            let slice_len = (end - start + 1) as usize;
            let body = if *method == Method::HEAD {
                Body::empty()
            } else {
                let mut f = match File::open(path) {
                    Ok(f) => f,
                    Err(_) => return StatusCode::NOT_FOUND.into_response(),
                };
                if f.seek(SeekFrom::Start(start)).is_err() {
                    return StatusCode::INTERNAL_SERVER_ERROR.into_response();
                }
                let mut buf = vec![0u8; slice_len];
                let mut read = 0;
                while read < slice_len {
                    match f.read(&mut buf[read..]) {
                        Ok(0) => break,
                        Ok(n) => read += n,
                        Err(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
                    }
                }
                buf.truncate(read);
                Body::from(buf)
            };
            return Response::builder()
                .status(StatusCode::PARTIAL_CONTENT)
                .header(header::CONTENT_TYPE, ct)
                .header(header::CACHE_CONTROL, cc)
                .header(header::ETAG, &etag)
                .header(header::ACCEPT_RANGES, "bytes")
                .header(header::CONTENT_RANGE, format!("bytes {}-{}/{}", start, end, size))
                .header(header::CONTENT_LENGTH, slice_len.to_string())
                .body(body)
                .unwrap();
        }
    }

    let body = if *method == Method::HEAD {
        Body::empty()
    } else {
        match fs::read(path) {
            Ok(b) => Body::from(b),
            Err(_) => return StatusCode::NOT_FOUND.into_response(),
        }
    };
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, ct)
        .header(header::CACHE_CONTROL, cc)
        .header(header::ETAG, &etag)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, size.to_string())
        .body(body)
        .unwrap()
}

fn store_file_path(saves_dir: &Path, pathname: &str) -> Option<PathBuf> {
    let re = Regex::new(r"^/coop/store/([A-Za-z0-9_ \-']{1,16})/(global|(?:file|previous)\d{1,3})$").unwrap();
    let caps = re.captures(pathname)?;
    let who = caps[1].trim().to_ascii_lowercase();
    let slot = &caps[2];
    Some(saves_dir.join("players").join(who).join(format!("{}.rpgsave", slot)))
}

fn store_index_dir(saves_dir: &Path, pathname: &str) -> Option<(String, PathBuf)> {
    let re = Regex::new(r"^/coop/store/([A-Za-z0-9_ \-']{1,16})/index$").unwrap();
    let caps = re.captures(pathname)?;
    let raw_name = caps[1].to_string();
    let who = raw_name.trim().to_ascii_lowercase();
    Some((raw_name, saves_dir.join("players").join(who)))
}

async fn handle_store(method: Method, file: PathBuf, body: Body, logger: &Logger) -> Response {
    match method {
        Method::GET => match fs::read_to_string(&file) {
            Ok(txt) => text_resp(StatusCode::OK, txt, mime_for(".txt"), "no-store"),
            Err(_) => StatusCode::NOT_FOUND.into_response(),
        },
        Method::PUT => {
            let Ok(bytes) = axum::body::to_bytes(body, MAX_STORE_BODY).await else {
                return StatusCode::PAYLOAD_TOO_LARGE.into_response();
            };
            if let Some(parent) = file.parent() {
                if let Err(e) = fs::create_dir_all(parent) {
                    logger.err(&format!("could not write a save: {}", e));
                    return text_resp(
                        StatusCode::INTERNAL_SERVER_ERROR,
                        crate::room::write_why(&e),
                        "text/plain; charset=utf-8",
                        "no-store",
                    );
                }
            }
            let tmp = PathBuf::from(format!("{}.tmp", file.display()));
            let write_res = (|| -> std::io::Result<()> {
                let mut out = File::create(&tmp)?;
                out.write_all(&bytes)?;
                out.sync_all()?;
                drop(out);
                fs::rename(&tmp, &file)
            })();
            if let Err(e) = write_res {
                let _ = fs::remove_file(&tmp);
                logger.err(&format!("could not write a save: {}", e));
                return text_resp(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    crate::room::write_why(&e),
                    "text/plain; charset=utf-8",
                    "no-store",
                );
            }
            StatusCode::NO_CONTENT.into_response()
        }
        Method::DELETE => {
            let _ = fs::remove_file(&file);
            StatusCode::NO_CONTENT.into_response()
        }
        _ => StatusCode::METHOD_NOT_ALLOWED.into_response(),
    }
}

fn join_log_target(target: &JoinTarget) -> &str {
    match target {
        JoinTarget::Code { .. } => "relay room",
        JoinTarget::Url { .. } => target.display_target(),
    }
}

fn join_headers_map(j: &JoinTarget) -> Vec<(&'static str, String)> {
    let mut out = vec![("x-fh-join", "1".to_string())];
    if let JoinTarget::Url { key, .. } = j {
        if !key.is_empty() {
            out.push(("cookie", format!("fhk={}", key)));
        }
    }
    out
}

// A refused certificate is not a dead line: say what it is. Same words as server.js tlsWhy.
fn tls_why(cause: &str) -> &'static str {
    let c = cause.to_ascii_lowercase();
    if !(c.contains("certificate") || c.contains("unknownissuer") || c.contains("notvalidforname")) {
        return "";
    }
    if c.contains("notvalidyet") || c.contains("expired") {
        return "The relay's certificate looks out of date to this PC. Check that this PC's date and time are right.";
    }
    "Something on this PC or network (often antivirus web protection or a school or office filter) is intercepting the secure connection to the relay. Allow Fear & Hunger Together in it, or ask the host for a Cloudflare link."
}

async fn probe_host(st: &ServerState, target: &JoinTarget) -> String {
    let mut builder = crate::tls::http().timeout(Duration::from_secs(10));
    if matches!(target, JoinTarget::Code { .. }) {
        builder = builder.redirect(reqwest::redirect::Policy::none());
    }
    let Ok(client) = builder.build() else {
        return "Cannot connect. Check your internet connection.".to_string();
    };

    match target {
        JoinTarget::Code {
            http_origin, code, ..
        } => {
            let url = format!("{}/probe/{}", http_origin, code);
            let resp = match client.get(&url).send().await {
                Ok(r) => r,
                Err(e) => {
                    let cause = format!("{:?}", e.without_url()).replace(code.as_str(), "(code)");
                    st.logger.log(&format!("relay probe failed: {}", cause.chars().take(400).collect::<String>()));
                    let why = tls_why(&cause);
                    return if why.is_empty() {
                        "Cannot reach the relay server. Check your internet connection.".to_string()
                    } else {
                        why.to_string()
                    };
                }
            };
            if resp.status().as_u16() == 404 {
                return "Nobody is hosting with that code. Check the code or ask your friend."
                    .to_string();
            }
            let probe = if resp.status().is_success() {
                resp.json::<Value>().await.ok()
            } else {
                None
            };
            if !probe.is_some_and(|p| p["ok"] == true && p["code"] == code.as_str()) {
                return "Cannot reach that room code right now.".to_string();
            }
            String::new()
        }
        JoinTarget::Url { origin, .. } => {
            let url = format!("{}/coop/hello", origin);
            let mut req = client.get(&url);
            for (k, v) in join_headers_map(target) {
                req = req.header(k, v);
            }
            let resp = match req.send().await {
                Ok(r) => r,
                Err(e) => {
                    let s = format!("{:?}", e).to_ascii_lowercase();
                    if s.contains("dns")
                        || s.contains("resolve")
                        || s.contains("failed to lookup")
                        || s.contains("no such host")
                        || s.contains("enotfound")
                        || s.contains("eai_again")
                    {
                        return "That link is not live yet or has expired. Try again in a minute. If it still fails, ask the host for a room code.".to_string();
                    }
                    return "Cannot reach that link. Is your friend still hosting?".to_string();
                }
            };
            let code = resp.status().as_u16();
            if code == 401 || code == 403 {
                return "That link is old or cut short. Ask your friend to copy it again."
                    .to_string();
            }
            if code == 404 || code == 530 || code == 502 {
                return "Nobody is hosting at that link any more. Ask the host for a room code or a new link.".to_string();
            }
            let Ok(hello) = resp.json::<Value>().await else {
                return "That link is not a Fear & Hunger Together game.".to_string();
            };
            if hello.get("fh").and_then(|x| x.as_str()) != Some("together") {
                return "That link is not a Fear & Hunger Together game.".to_string();
            }
            if hello.get("hosting").and_then(|x| x.as_bool()) != Some(true) {
                return "That player is not hosting; they joined someone else.".to_string();
            }
            let theirs_build = hello.get("build").and_then(|x| x.as_str()).unwrap_or("");
            if theirs_build != st.build_id {
                return format!(
                    "Your copy of Fear & Hunger is a different version from your friend's (yours {}, theirs {}). Update both to the newest.",
                    st.build_id, theirs_build
                );
            }
            let theirs_mod = hello.get("mod").and_then(|x| x.as_str()).unwrap_or("");
            if theirs_mod != st.mod_id {
                let theirs_ver = hello.get("version").and_then(|x| x.as_str()).unwrap_or("?");
                return format!(
                    "Your Fear & Hunger Together is not the same version as your friend's (yours {}, theirs {}). Use the same download.",
                    st.version, theirs_ver
                );
            }
            String::new()
        }
    }
}

fn accept_virtual_socket(
    st: Arc<ServerState>,
    vs: VirtualSocket,
    mut rx: mpsc::UnboundedReceiver<VirtualMsg>,
    query: String,
) {
    let q = parse_query_params_from_str(&query);
    let theirs_fp = q.get("fp").cloned().unwrap_or_default();
    let theirs_build = q.get("build").cloned().unwrap_or_else(|| "?".to_string());
    let theirs_mod = q.get("mod").cloned().unwrap_or_default();
    let theirs_ver = q.get("v").cloned().unwrap_or_else(|| "?".to_string());
    let theirs_stale = q.get("stale").map(|x| x == "1").unwrap_or(false);

    if theirs_build != st.build_id || theirs_mod != st.mod_id {
        let raw_name = q.get("name").cloned().unwrap_or_default();
        let who: String = raw_name
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | ' ' | '-' | '\''))
            .collect::<String>()
            .trim()
            .chars()
            .take(16)
            .collect();
        let game_off = theirs_build != st.build_id;
        let text = format!(
            "{} was turned away: {}",
            if who.is_empty() { "A player" } else { &who },
            if game_off {
                format!(
                    "they have Fear & Hunger {}, you have {}. Update both to the newest.",
                    theirs_build, st.build_id
                )
            } else {
                format!(
                    "they have Together {}, you have {}. Use the same download.",
                    theirs_ver, st.version
                )
            }
        );
        st.logger.log(&format!(
            "{} (game {}/{}, mod {}/{})",
            text, theirs_build, theirs_fp, theirs_ver, theirs_mod
        ));
        let vmsg = json!({
            "t": "version",
            "game": game_off,
            "mine": { "build": st.build_id, "version": st.version },
            "yours": { "build": theirs_build, "version": theirs_ver }
        })
        .to_string();
        vs.send_text(&vmsg);
        st.room.broadcast_turned(&text);
        vs.close(4001, "version");
        return;
    }

    let differs = theirs_fp != st.fp || theirs_stale || st.census_stale;
    if differs {
        st.logger.log(&format!(
            "a player whose game files or census differ from this one's joined (theirs {}, ours {}); they share by this census",
            theirs_fp, st.fp
        ));
    }

    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<OutMsg>();
    let buffered = Arc::new(AtomicUsize::new(0));
    let binary_buffered = Arc::new(AtomicUsize::new(0));
    let Some(peer_id) = st.room.accept(out_tx, buffered.clone(), binary_buffered.clone(), false) else {
        vs.close(4005, "full");
        return;
    };

    if differs {
        if let Some(bytes) = get_client_asset("census.json") {
            if let Ok(census) = serde_json::from_slice::<Value>(&bytes) {
                vs.send_text(&json!({ "t": "census", "census": census }).to_string());
            }
        }
    }

    let vs_send = vs.clone();
    let room_pong = st.room.clone();
    let buffered_out = buffered.clone();
    let binary_buffered_out = binary_buffered.clone();
    tokio::spawn(async move {
        while let Some(msg) = out_rx.recv().await {
            match msg {
                OutMsg::Text(s) => {
                    let sz = s.len();
                    vs_send.send_text(&s);
                    buffered_out.fetch_sub(sz, Ordering::Relaxed);
                }
                OutMsg::Binary(b) => {
                    let sz = b.len();
                    vs_send.send_binary(&b);
                    buffered_out.fetch_sub(sz, Ordering::Relaxed);
                    binary_buffered_out.fetch_sub(sz, Ordering::Relaxed);
                }
                OutMsg::Ping => {
                    if !vs_send.closed.load(Ordering::Relaxed) {
                        room_pong.on_pong(peer_id);
                    }
                }
                OutMsg::Close(c, r) => {
                    vs_send.close(c, &r);
                    break;
                }
                OutMsg::Terminate => {
                    vs_send.close(1001, "terminated");
                    break;
                }
            }
        }
    });

    let room = st.room.clone();
    tokio::spawn(async move {
        let mut reason = "relay close".to_string();
        while let Some(msg) = rx.recv().await {
            match msg {
                VirtualMsg::Text(t) => room.on_text(peer_id, &t),
                VirtualMsg::Binary(b) => room.on_binary(peer_id, b),
                VirtualMsg::Closed(_, r) => {
                    reason = if r.is_empty() { "closed".to_string() } else { r };
                    break;
                }
            }
        }
        room.drop_peer(peer_id, &reason);
    });
}

fn parse_query_params_from_str(s: &str) -> HashMap<String, String> {
    let q = s.strip_prefix('?').unwrap_or(s);
    let mut out = HashMap::new();
    for (k, v) in url::form_urlencoded::parse(q.as_bytes()) {
        out.insert(k.into_owned(), v.into_owned());
    }
    out
}

async fn handle_app(
    st: Arc<ServerState>,
    method: Method,
    headers: &HeaderMap,
    remote: &SocketAddr,
    pathname: &str,
    body: Body,
) -> Response {
    if !is_host_req(remote, headers) || header_str(headers, "x-fh-app") != "1" {
        return text_resp(
            StatusCode::FORBIDDEN,
            json!({"error": "only from this PC"}).to_string(),
            mime_for(".json"),
            "no-store",
        );
    }
    if method == Method::GET && pathname == "/coop/app" {
        return text_resp(
            StatusCode::OK,
            st.app_state().to_string(),
            mime_for(".json"),
            "no-store",
        );
    }
    if method == Method::GET && pathname == "/coop/app/report" {
        return text_resp(
            StatusCode::OK,
            st.bug_report(),
            mime_for(".txt"),
            "no-store",
        );
    }
    if method != Method::POST {
        return text_resp(StatusCode::METHOD_NOT_ALLOWED, "{}", mime_for(".json"), "no-store");
    }
    let bytes = axum::body::to_bytes(body, 64 * 1024).await.unwrap_or_default();
    let msg: Value = serde_json::from_slice(&bytes).unwrap_or_else(|_| json!({}));

    if pathname == "/coop/app/online" {
        let on = msg.get("on").and_then(Value::as_bool).unwrap_or(false);
        let start = {
            let mut ds = st.dyn_state.lock().unwrap();
            let pending = on && ds.hosting.is_none();
            let error = if ds.join.is_some() {
                Some("You are in a friend's game. Leave it first.")
            } else if pending && ds.host_stop.receiver_count() != 0 {
                Some("Already connecting. Please wait.")
            } else {
                None
            };
            if let Some(error) = error {
                return text_resp(
                    StatusCode::OK,
                    json!({"error": error}).to_string(),
                    mime_for(".json"),
                    "no-store",
                );
            }
            if !on {
                st.stop_host(&mut ds);
            }
            pending.then(|| ds.host_stop.subscribe())
        };
        let priv_mode = msg.get("private").and_then(|x| x.as_bool()).unwrap_or(false);
        st.room.set_relay_only(priv_mode);
        st.room.broadcast_raw(&json!({"t": "relay", "on": priv_mode}));

        if let Some(stopped) = start {
            let cloudflare = msg.get("cloudflare").and_then(Value::as_bool) == Some(true);
            if let Err(e) = st.start_host(stopped, cloudflare, priv_mode).await {
                return text_resp(
                    StatusCode::OK,
                    json!({"error": e}).to_string(),
                    mime_for(".json"),
                    "no-store",
                );
            }
        }
        st.broadcast_app_state();
        return text_resp(
            StatusCode::OK,
            st.app_state().to_string(),
            mime_for(".json"),
            "no-store",
        );
    }

    if pathname == "/coop/app/join" {
        if msg.get("fromTitle").and_then(|x| x.as_bool()) != Some(true) {
            return text_resp(
                StatusCode::OK,
                json!({"error": "Go back to the title screen first."}).to_string(),
                mime_for(".json"),
                "no-store",
            );
        }
        let link = msg.get("link").and_then(|x| x.as_str()).unwrap_or("");
        let target = match parse_target(link, &st.relay_url) {
            Ok(t) => t,
            Err(e) => {
                return text_resp(
                    StatusCode::OK,
                    json!({"error": e}).to_string(),
                    mime_for(".json"),
                    "no-store",
                );
            }
        };
        let why = probe_host(&st, &target).await;
        if !why.is_empty() {
            st.logger
                .log(&format!("could not join {}: {}", join_log_target(&target), why));
            return text_resp(
                StatusCode::OK,
                json!({"error": why}).to_string(),
                mime_for(".json"),
                "no-store",
            );
        }
        {
            let mut ds = st.dyn_state.lock().unwrap();
            st.stop_host(&mut ds);
            ds.offer.clear();
            ds.join = Some(target.clone());
        }
        st.logger
            .log(&format!("joined {}", join_log_target(&target)));
        st.reconnect_pages();
        st.broadcast_app_state();
        return text_resp(
            StatusCode::OK,
            st.app_state().to_string(),
            mime_for(".json"),
            "no-store",
        );
    }

    if pathname == "/coop/app/quit" {
        st.logger.log("the game window was closed; stopping");
        let st_exit = st.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(100)).await;
            shutdown_all(&st_exit);
            std::process::exit(0);
        });
        return text_resp(StatusCode::OK, "{}", mime_for(".json"), "no-store");
    }

    if pathname == "/coop/app/offer" {
        let link = msg.get("link").and_then(|x| x.as_str()).unwrap_or("");
        match parse_target(link, &st.relay_url) {
            Ok(t) => {
                {
                    let mut ds = st.dyn_state.lock().unwrap();
                    ds.offer = t.link().to_string();
                    ds.offer_at = now_ms();
                }
                st.broadcast_app_state();
                return text_resp(
                    StatusCode::OK,
                    st.app_state().to_string(),
                    mime_for(".json"),
                    "no-store",
                );
            }
            Err(_) => {
                return text_resp(
                    StatusCode::OK,
                    json!({"error": "not a link"}).to_string(),
                    mime_for(".json"),
                    "no-store",
                );
            }
        }
    }

    if pathname == "/coop/app/leave" {
        if msg.get("fromTitle").and_then(|x| x.as_bool()) != Some(true) {
            return text_resp(
                StatusCode::OK,
                json!({"error": "Go back to the title screen first."}).to_string(),
                mime_for(".json"),
                "no-store",
            );
        }
        let had = st.dyn_state.lock().unwrap().join.take();
        if let Some(j) = had {
            st.logger.log(&format!("left {}", join_log_target(&j)));
            st.reconnect_pages();
        }
        st.broadcast_app_state();
        return text_resp(
            StatusCode::OK,
            st.app_state().to_string(),
            mime_for(".json"),
            "no-store",
        );
    }

    text_resp(StatusCode::NOT_FOUND, "{}", mime_for(".json"), "no-store")
}

async fn http_handler(
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    OriginalUri(orig_uri): OriginalUri,
    State(st): State<Arc<ServerState>>,
    req: Request,
) -> Response {
    let raw_path = orig_uri.path();
    let Ok(pathname) = url_decode_path(raw_path) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let q = parse_query_params(&orig_uri);
    let q_k = q.get("k").map(|s| s.as_str());

    if !st.allowed(&remote, &headers, q_k) {
        return text_resp(
            StatusCode::FORBIDDEN,
            "Ask the host for the full link.",
            mime_for(".txt"),
            "no-cache",
        );
    }

    let is_host = is_host_req(&remote, &headers);
    let (joined, key) = {
        let ds = st.dyn_state.lock().unwrap();
        (ds.join.is_some(), ds.key.clone())
    };
    if joined && !is_host {
        return text_resp(
            StatusCode::FORBIDDEN,
            "This PC is playing in a friend's game.",
            mime_for(".txt"),
            "no-cache",
        );
    }

    let cookie_to_set = if !key.is_empty() && q_k == Some(key.as_str()) {
        Some(format!("fhk={}; Path=/; Max-Age=2592000; SameSite=Lax", key))
    } else {
        None
    };

    if pathname == "/coop/hello" {
        let hello = json!({
            "fh": "together",
            "fp": st.fp,
            "build": st.build_id,
            "mod": st.mod_id,
            "version": st.version,
            "hosting": !joined,
        });
        return with_cookie(
            text_resp(StatusCode::OK, hello.to_string(), mime_for(".json"), "no-store"),
            cookie_to_set,
        );
    }

    if pathname == "/coop/app" || pathname.starts_with("/coop/app/") {
        let (parts, body) = req.into_parts();
        let resp = handle_app(st, parts.method, &parts.headers, &remote, &pathname, body).await;
        return with_cookie(resp, cookie_to_set);
    }

    let method = req.method().clone();
    if joined && pathname.starts_with("/coop/store/") {
        if let Some((_, dir)) = store_index_dir(&st.saves_dir, &pathname) {
            let mut mine = Vec::new();
            if let Ok(rd) = fs::read_dir(&dir) {
                for ent in rd.flatten() {
                    let n = ent.file_name().to_string_lossy().to_string();
                    if let Some(stem) = n.strip_suffix(".rpgsave") {
                        mine.push(stem.to_string());
                    }
                }
            }
            return with_cookie(
                text_resp(
                    StatusCode::OK,
                    serde_json::to_string(&mine).unwrap(),
                    mime_for(".json"),
                    "no-store",
                ),
                cookie_to_set,
            );
        }
        if let Some(file) = store_file_path(&st.saves_dir, &pathname) {
            let resp = handle_store(method, file, req.into_body(), &st.logger).await;
            return with_cookie(resp, cookie_to_set);
        }
        return StatusCode::NOT_FOUND.into_response();
    }

    if !joined && !is_host && !pathname.starts_with("/coop/store/") {
        if pathname == "/coop/icon.png" {
            if let Some(bytes) = get_client_asset("icon.png") {
                return with_cookie(
                    send_bytes(&method, &headers, bytes, ".png", None, true),
                    cookie_to_set,
                );
            }
        }
        let status = if pathname == "/" || pathname == "/index.html" {
            StatusCode::OK
        } else {
            StatusCode::FORBIDDEN
        };
        return with_cookie(
            text_resp(status, st.join_page(&headers, q_k), mime_for(".html"), "no-cache"),
            cookie_to_set,
        );
    }

    if pathname.starts_with("/coop/store/") {
        static RE_WHO: OnceLock<Regex> = OnceLock::new();
        let re_who = RE_WHO.get_or_init(|| Regex::new(r"^/coop/store/([A-Za-z0-9_ \-']{1,16})/").unwrap());
        if let Some(caps) = re_who.captures(&pathname) {
            let token = header_str(&headers, "x-fh-token");
            if !is_host && !st.room.owns_name(&caps[1], token) {
                return with_cookie(
                    text_resp(StatusCode::FORBIDDEN, "not your saves", mime_for(".txt"), "no-cache"),
                    cookie_to_set,
                );
            }
        }
        if let Some((_, dir)) = store_index_dir(&st.saves_dir, &pathname) {
            let mut keys = Vec::new();
            if let Ok(rd) = fs::read_dir(&dir) {
                for ent in rd.flatten() {
                    let n = ent.file_name().to_string_lossy().to_string();
                    if let Some(stem) = n.strip_suffix(".rpgsave") {
                        keys.push(stem.to_string());
                    }
                }
            }
            return with_cookie(
                text_resp(
                    StatusCode::OK,
                    serde_json::to_string(&keys).unwrap(),
                    mime_for(".json"),
                    "no-store",
                ),
                cookie_to_set,
            );
        }
        if let Some(file) = store_file_path(&st.saves_dir, &pathname) {
            let resp = handle_store(method, file, req.into_body(), &st.logger).await;
            return with_cookie(resp, cookie_to_set);
        }
    }

    if method != Method::GET && method != Method::HEAD {
        return StatusCode::METHOD_NOT_ALLOWED.into_response();
    }

    if pathname == "/" || pathname == "/index.html" {
        return match st.index_html(&headers, q_k) {
            Ok(html) => with_cookie(
                text_resp(StatusCode::OK, html, mime_for(".html"), "no-cache"),
                cookie_to_set,
            ),
            Err(_) => StatusCode::NOT_FOUND.into_response(),
        };
    }

    if pathname == "/coop/files.json" {
        return with_cookie(
            text_resp(
                StatusCode::OK,
                st.file_hashes_json.clone(),
                mime_for(".json"),
                "no-cache",
            ),
            cookie_to_set,
        );
    }

    if pathname == "/coop/scripts.json" {
        return with_cookie(
            text_resp(
                StatusCode::OK,
                serde_json::to_string(COOP_SCRIPTS).unwrap(),
                mime_for(".json"),
                "no-cache",
            ),
            cookie_to_set,
        );
    }

    if pathname == "/coop/mapnames.json" {
        let bytes = get_client_asset("mapnames.json")
            .unwrap_or_else(|| st.mapnames_json.as_bytes().to_vec());
        return with_cookie(
            send_bytes(&method, &headers, bytes, ".json", None, false),
            cookie_to_set,
        );
    }

    static RE_SOLO: OnceLock<Regex> = OnceLock::new();
    let re_solo = RE_SOLO.get_or_init(|| Regex::new(r"^/coop/solo/(global|file\d{1,3})$").unwrap());
    if let Some(caps) = re_solo.captures(&pathname) {
        if !is_host {
            return StatusCode::FORBIDDEN.into_response();
        }
        let p = st.game.join("save").join(format!("{}.rpgsave", &caps[1]));
        return match fs::read_to_string(&p) {
            Ok(txt) => with_cookie(
                text_resp(StatusCode::OK, txt, mime_for(".txt"), "no-store"),
                cookie_to_set,
            ),
            Err(_) => StatusCode::NOT_FOUND.into_response(),
        };
    }

    if let Some(rel) = pathname.strip_prefix("/coop/") {
        if rel.contains("..") || rel.contains('\\') || rel.contains('\0') {
            return StatusCode::FORBIDDEN.into_response();
        }
        if let Some(bytes) = get_client_asset(rel) {
            let ext = Path::new(rel)
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| format!(".{}", e.to_ascii_lowercase()))
                .unwrap_or_default();
            return with_cookie(
                send_bytes(&method, &headers, bytes, &ext, None, false),
                cookie_to_set,
            );
        }
        return StatusCode::NOT_FOUND.into_response();
    }

    let rel = pathname.strip_prefix('/').unwrap_or(&pathname);
    let Some(file) = resolve_in(&st.game, rel) else {
        return StatusCode::FORBIDDEN.into_response();
    };
    let own_saves = st.game.join("save");
    let file_l = file.to_string_lossy().to_ascii_lowercase();
    let saves_l = own_saves.to_string_lossy().to_ascii_lowercase();
    if file_l == saves_l
        || file_l.starts_with(&format!("{}\\", saves_l))
        || file_l.starts_with(&format!("{}/", saves_l))
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let top = pathname.split('/').nth(1).unwrap_or("");
    let cache = matches!(top, "img" | "audio" | "movies" | "fonts");
    with_cookie(send_disk_file(&st, &method, &headers, &file, cache), cookie_to_set)
}

async fn ws_handler(
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    OriginalUri(orig_uri): OriginalUri,
    State(st): State<Arc<ServerState>>,
    ws: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
) -> Response {
    let q = parse_query_params(&orig_uri);
    let q_k = q.get("k").map(|s| s.as_str());
    if !same_origin(&headers) || !st.allowed(&remote, &headers, q_k) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Ok(ws) = ws else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let host_conn = is_host_req(&remote, &headers);
    let search = orig_uri
        .query()
        .map(|s| format!("?{}", s))
        .unwrap_or_default();
    ws.max_message_size(MAX_WS_PAYLOAD)
        .max_frame_size(MAX_WS_PAYLOAD)
        .on_upgrade(move |socket| handle_ws_socket(st, socket, host_conn, q, search))
}

async fn handle_ws_socket(
    st: Arc<ServerState>,
    mut socket: WebSocket,
    host_conn: bool,
    q: HashMap<String, String>,
    search: String,
) {
    let (local_tx, mut local_rx) = mpsc::unbounded_channel::<LocalSockCmd>();
    let _connection = host_conn.then(|| {
        let mut sockets = st.local_sockets.lock().unwrap();
        let id = st.next_local_id.fetch_add(1, Ordering::Relaxed);
        sockets.handles.insert(id, LocalSocketHandle { tx: local_tx });
        sockets.empty_since = None;
        st.had_local_socket.store(true, Ordering::Relaxed);
        LocalConnection { state: st.clone(), id }
    });

    let theirs_fp = q.get("fp").cloned().unwrap_or_default();
    let theirs_build = q.get("build").cloned().unwrap_or_else(|| "?".to_string());
    let theirs_mod = q.get("mod").cloned().unwrap_or_default();
    let theirs_ver = q.get("v").cloned().unwrap_or_else(|| "?".to_string());
    let theirs_stale = q.get("stale").map(|x| x == "1").unwrap_or(false);

    if theirs_build != st.build_id || theirs_mod != st.mod_id {
        let raw_name = q.get("name").cloned().unwrap_or_default();
        let who: String = raw_name
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | ' ' | '-' | '\''))
            .collect::<String>()
            .trim()
            .chars()
            .take(16)
            .collect();
        let game_off = theirs_build != st.build_id;
        let text = format!(
            "{} was turned away: {}",
            if who.is_empty() { "A player" } else { &who },
            if game_off {
                format!(
                    "they have Fear & Hunger {}, you have {}. Update both to the newest.",
                    theirs_build, st.build_id
                )
            } else {
                format!(
                    "they have Together {}, you have {}. Use the same download.",
                    theirs_ver, st.version
                )
            }
        );
        st.logger.log(&format!(
            "{} (game {}/{}, mod {}/{})",
            text, theirs_build, theirs_fp, theirs_ver, theirs_mod
        ));
        let vmsg = json!({
            "t": "version",
            "game": game_off,
            "mine": { "build": st.build_id, "version": st.version },
            "yours": { "build": theirs_build, "version": theirs_ver }
        })
        .to_string();
        let _ = socket.send(axum::extract::ws::Message::Text(vmsg.into())).await;
        st.room.broadcast_turned(&text);
        let _ = socket
            .send(axum::extract::ws::Message::Close(Some(CloseFrame {
                code: 4001,
                reason: "version".into(),
            })))
            .await;
        return;
    }

    let differs = theirs_fp != st.fp || ((theirs_stale || st.census_stale) && !host_conn);
    if differs {
        st.logger.log(&format!(
            "a player whose game files or census differ from this one's joined (theirs {}, ours {}); they share by this census",
            theirs_fp, st.fp
        ));
    }

    let join_opt = st.dyn_state.lock().unwrap().join.clone();
    if host_conn {
        let init_app = json!({ "t": "appstate", "state": st.app_state() }).to_string();
        let _ = socket.send(AxumWsMsg::Text(init_app.into())).await;
    }

    if let Some(join) = join_opt {
        if !host_conn {
            let _ = socket
                .send(AxumWsMsg::Close(Some(CloseFrame {
                    code: 4004,
                    reason: "not from this PC".into(),
                })))
                .await;
            return;
        }
        run_pass_on(st, socket, join, local_rx, search).await;
        return;
    }

    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<OutMsg>();
    let buffered = Arc::new(AtomicUsize::new(0));
    let binary_buffered = Arc::new(AtomicUsize::new(0));
    let Some(peer_id) = st.room.accept(out_tx, buffered.clone(), binary_buffered.clone(), host_conn) else {
        let _ = socket
            .send(AxumWsMsg::Close(Some(CloseFrame {
                code: 4005,
                reason: "full".into(),
            })))
            .await;
        return;
    };

    if differs {
        if let Some(bytes) = get_client_asset("census.json") {
            if let Ok(census) = serde_json::from_slice::<Value>(&bytes) {
                let cmsg = json!({ "t": "census", "census": census }).to_string();
                let _ = socket.send(AxumWsMsg::Text(cmsg.into())).await;
            }
        }
    }

    let (mut ws_tx, mut ws_rx) = socket.split();
    // Dedicated writer task so TCP send backpressure on a slow/congested guest download
    // never blocks reading that guest's battle keys, ACKs, or pongs; control/text frames
    // also jump ahead of queued video frames.
    let (pong_tx, mut pong_rx) = mpsc::unbounded_channel::<axum::body::Bytes>();
    let (writer_done_tx, mut writer_done_rx) = tokio::sync::oneshot::channel::<String>();
    let writer_buffered = buffered.clone();
    let writer_bin_buffered = binary_buffered.clone();
    let writer_task = tokio::spawn(async move {
        let mut bin_backlog: VecDeque<Arc<[u8]>> = VecDeque::new();
        let mut ctrl_backlog: VecDeque<OutMsg> = VecDeque::new();
        let mut out_closed = false;
        let mut local_closed = false;
        let exit_reason = loop {
            while !out_closed {
                match out_rx.try_recv() {
                    Ok(OutMsg::Binary(b)) => bin_backlog.push_back(b),
                    Ok(other) => ctrl_backlog.push_back(other),
                    Err(mpsc::error::TryRecvError::Empty) => break,
                    Err(mpsc::error::TryRecvError::Disconnected) => {
                        out_closed = true;
                        break;
                    }
                }
            }
            match pong_rx.try_recv() {
                Ok(p) => {
                    if ws_tx.send(AxumWsMsg::Pong(p)).await.is_err() {
                        break "send error".to_string();
                    }
                    continue;
                }
                Err(mpsc::error::TryRecvError::Disconnected) => break "closed".to_string(),
                Err(mpsc::error::TryRecvError::Empty) => {}
            }
            if !local_closed {
                match local_rx.try_recv() {
                    Ok(LocalSockCmd::Text(t)) => {
                        if ws_tx.send(AxumWsMsg::Text(t.into())).await.is_err() {
                            break "send error".to_string();
                        }
                        continue;
                    }
                    Ok(LocalSockCmd::Close(code, why)) => {
                        let _ = ws_tx
                            .send(AxumWsMsg::Close(Some(CloseFrame {
                                code,
                                reason: why.clone().into(),
                            })))
                            .await;
                        break why;
                    }
                    Err(mpsc::error::TryRecvError::Disconnected) => {
                        local_closed = true;
                    }
                    Err(mpsc::error::TryRecvError::Empty) => {}
                }
            }
            if let Some(cmd) = ctrl_backlog.pop_front() {
                match cmd {
                    OutMsg::Text(t) => {
                        let sz = t.len();
                        let res = ws_tx.send(AxumWsMsg::Text(t.as_ref().into())).await;
                        writer_buffered.fetch_sub(sz, Ordering::Relaxed);
                        if res.is_err() {
                            break "send error".to_string();
                        }
                    }
                    OutMsg::Ping => {
                        if ws_tx.send(AxumWsMsg::Ping(Vec::new().into())).await.is_err() {
                            break "ping error".to_string();
                        }
                    }
                    OutMsg::Close(code, why) => {
                        let _ = ws_tx
                            .send(AxumWsMsg::Close(Some(CloseFrame {
                                code,
                                reason: why.clone().into(),
                            })))
                            .await;
                        break why;
                    }
                    OutMsg::Terminate => {
                        break "terminated".to_string();
                    }
                    OutMsg::Binary(b) => bin_backlog.push_back(b),
                }
                continue;
            }
            if let Some(b) = bin_backlog.pop_front() {
                let sz = b.len();
                let res = ws_tx.send(AxumWsMsg::Binary(b.as_ref().to_vec().into())).await;
                writer_buffered.fetch_sub(sz, Ordering::Relaxed);
                writer_bin_buffered.fetch_sub(sz, Ordering::Relaxed);
                if res.is_err() {
                    break "send error".to_string();
                }
                continue;
            }
            if out_closed {
                break "room closed".to_string();
            }
            tokio::select! {
                biased;
                p = pong_rx.recv() => {
                    match p {
                        Some(payload) => {
                            if ws_tx.send(AxumWsMsg::Pong(payload)).await.is_err() {
                                break "send error".to_string();
                            }
                        }
                        None => break "closed".to_string(),
                    }
                }
                lcmd = local_rx.recv(), if !local_closed => {
                    match lcmd {
                        Some(LocalSockCmd::Text(t)) => {
                            if ws_tx.send(AxumWsMsg::Text(t.into())).await.is_err() {
                                break "send error".to_string();
                            }
                        }
                        Some(LocalSockCmd::Close(code, why)) => {
                            let _ = ws_tx
                                .send(AxumWsMsg::Close(Some(CloseFrame {
                                    code,
                                    reason: why.clone().into(),
                                })))
                                .await;
                            break why;
                        }
                        None => { local_closed = true; }
                    }
                }
                cmd = out_rx.recv() => {
                    match cmd {
                        Some(OutMsg::Binary(b)) => bin_backlog.push_back(b),
                        Some(other) => ctrl_backlog.push_back(other),
                        None => { out_closed = true; }
                    }
                }
            }
        };
        let _ = writer_done_tx.send(exit_reason);
    });

    let reason = loop {
        tokio::select! {
            res = &mut writer_done_rx => {
                break res.unwrap_or_else(|_| "send error".to_string());
            }
            incoming = ws_rx.next() => {
                match incoming {
                    Some(Ok(AxumWsMsg::Text(t))) => {
                        st.room.on_text(peer_id, &t);
                    }
                    Some(Ok(AxumWsMsg::Binary(b))) => {
                        st.room.on_binary(peer_id, b.to_vec());
                    }
                    Some(Ok(AxumWsMsg::Pong(_))) => {
                        st.room.on_pong(peer_id);
                    }
                    Some(Ok(AxumWsMsg::Ping(p))) => {
                        st.room.on_pong(peer_id);
                        let _ = pong_tx.send(p);
                    }
                    Some(Ok(AxumWsMsg::Close(frame))) => {
                        let r = frame.map(|f| f.reason.to_string()).unwrap_or_default();
                        break if r.is_empty() { "closed".to_string() } else { r };
                    }
                    Some(Err(e)) => break e.to_string(),
                    None => break "eof".to_string(),
                }
            }
        }
    };

    drop(pong_tx);
    st.room.drop_peer(peer_id, &reason);
    let writer_abort = writer_task.abort_handle();
    if tokio::time::timeout(Duration::from_secs(2), writer_task).await.is_err() {
        writer_abort.abort();
    }
}

async fn run_pass_on(
    st: Arc<ServerState>,
    mut local: WebSocket,
    join: JoinTarget,
    mut local_rx: mpsc::UnboundedReceiver<LocalSockCmd>,
    search: String,
) {
    // Inject kept player name if omitted on reconnect.
    let mut final_search = search;
    let kept_name = st.notes_kept.lock().unwrap().name.clone();
    if !kept_name.is_empty() && !final_search.contains("name=") {
        if final_search.is_empty() {
            final_search = format!("?name={}", percent_encode(&kept_name));
        } else {
            final_search = format!("{}&name={}", final_search, percent_encode(&kept_name));
        }
    }

    let target_url = match &join {
        JoinTarget::Code { ws_origin, code, .. } => format!("{}/join/{}{}", ws_origin, code, final_search),
        JoinTarget::Url { origin, .. } => {
            let ws_base = if let Some(rest) = origin.strip_prefix("https://") {
                format!("wss://{}", rest)
            } else if let Some(rest) = origin.strip_prefix("http://") {
                format!("ws://{}", rest)
            } else {
                origin.clone()
            };
            format!("{}/coop/ws{}", ws_base, final_search)
        }
    };

    let Ok(mut req) = target_url.into_client_request() else {
        return;
    };
    if matches!(join, JoinTarget::Url { .. }) {
        for (k, v) in join_headers_map(&join) {
            if let (Ok(hn), Ok(hv)) = (HeaderName::from_bytes(k.as_bytes()), HeaderValue::from_str(&v)) {
                req.headers_mut().insert(hn, hv);
            }
        }
    }

    let mut cfg = WebSocketConfig::default();
    cfg.max_message_size = Some(MAX_WS_PAYLOAD);
    cfg.max_frame_size = Some(MAX_WS_PAYLOAD);

    let up_conn = tokio::time::timeout(
        Duration::from_secs(10),
        tokio_tungstenite::connect_async_tls_with_config(req, Some(cfg), false, Some(crate::tls::ws_connector())),
    )
    .await;

    let up_stream = match up_conn {
        Ok(Ok((ws, _))) => ws,
        Ok(Err(tokio_tungstenite::tungstenite::Error::Http(resp)))
            if resp.status().as_u16() == 401 || resp.status().as_u16() == 403 =>
        {
            let why = "The host turned the link away: the key in it is wrong or old. Ask for the link again.";
            st.logger.log(&format!("joining failed: {}", why));
            let _ = local
                .send(AxumWsMsg::Text(json!({"t": "joinfail", "why": why}).to_string().into()))
                .await;
            let _ = local
                .send(AxumWsMsg::Close(Some(CloseFrame {
                    code: 4002,
                    reason: "joinfail".into(),
                })))
                .await;
            return;
        }
        Ok(Err(tokio_tungstenite::tungstenite::Error::Http(resp))) => {
            st.logger
                .log(&format!("the host answered {}; trying again", resp.status().as_u16()));
            let _ = local
                .send(AxumWsMsg::Text(json!({"t": "hostdown"}).to_string().into()))
                .await;
            let _ = local
                .send(AxumWsMsg::Close(Some(CloseFrame {
                    code: 1011,
                    reason: "host unavailable".into(),
                })))
                .await;
            return;
        }
        Ok(Err(e)) => {
            st.logger
                .log(&format!("the host could not be reached: {}", e));
            let _ = local
                .send(AxumWsMsg::Text(json!({"t": "hostdown"}).to_string().into()))
                .await;
            let _ = local
                .send(AxumWsMsg::Close(Some(CloseFrame {
                    code: 1011,
                    reason: "host unreachable".into(),
                })))
                .await;
            return;
        }
        Err(_) => {
            st.logger
                .log("the host could not be reached: handshake timeout");
            let _ = local
                .send(AxumWsMsg::Text(json!({"t": "hostdown"}).to_string().into()))
                .await;
            let _ = local
                .send(AxumWsMsg::Close(Some(CloseFrame {
                    code: 1011,
                    reason: "host unreachable".into(),
                })))
                .await;
            return;
        }
    };

    let (up_sink, mut up_rx) = up_stream.split();
    let (lo_sink, mut lo_rx) = local.split();
    // Each side is written by its own task, so a stalled reader never holds up this loop: control
    // (text, pings, close) is never dropped and goes ahead of queued video, and video beyond the
    // queue is dropped here instead of waiting.
    let (up_tx, up_task) = spawn_proxy_writer(up_sink);
    let (lo_tx, lo_task) = spawn_proxy_writer(lo_sink);

    let mut beat = tokio::time::interval(Duration::from_millis(PING_EVERY_MS));
    beat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    beat.tick().await;
    let mut heard = Instant::now();

    loop {
        tokio::select! {
            _ = beat.tick() => {
                let elapsed = heard.elapsed().as_millis() as u64;
                if elapsed > DEAD_AFTER_MS {
                    st.logger.log(&format!(
                        "nothing from the host for {} s; the line is dead, reconnecting",
                        elapsed / 1000
                    ));
                    lo_tx.control(AxumWsMsg::Text(json!({"t": "hostdown"}).to_string().into()));
                    break;
                }
                if !up_tx.control(TungMsg::Ping(Vec::new().into())) {
                    break;
                }
            }
            Some(lcmd) = local_rx.recv() => {
                match lcmd {
                    LocalSockCmd::Text(t) => {
                        if !lo_tx.control(AxumWsMsg::Text(t.into())) {
                            break;
                        }
                    }
                    LocalSockCmd::Close(code, why) => {
                        lo_tx.control(AxumWsMsg::Close(Some(CloseFrame { code, reason: why.into() })));
                        break;
                    }
                }
            }
            lo_in = lo_rx.next() => {
                match lo_in {
                    Some(Ok(AxumWsMsg::Text(t))) => {
                        st.keep_notes(&t);
                        if !up_tx.control(TungMsg::Text(t.to_string().into())) {
                            break;
                        }
                    }
                    Some(Ok(AxumWsMsg::Binary(b))) => {
                        let sz = b.len();
                        if !up_tx.binary(TungMsg::Binary(b), sz) {
                            break;
                        }
                    }
                    Some(Ok(AxumWsMsg::Close(_))) | Some(Err(_)) | None => {
                        break;
                    }
                    Some(Ok(_)) => {}
                }
            }
            up_in = up_rx.next() => {
                match up_in {
                    Some(Ok(TungMsg::Text(t))) => {
                        heard = Instant::now();
                        let s = t.as_str();
                        if s.len() > 16 && s.starts_with("{\"t\":\"worldcopy\"") {
                            if s.len() <= 8 * 1024 * 1024 {
                                st.keep_world(s);
                            }
                            continue;
                        }
                        if !lo_tx.control(AxumWsMsg::Text(s.to_string().into())) {
                            break;
                        }
                    }
                    Some(Ok(TungMsg::Binary(b))) => {
                        heard = Instant::now();
                        let sz = b.len();
                        if !lo_tx.binary(AxumWsMsg::Binary(b), sz) {
                            break;
                        }
                    }
                    Some(Ok(TungMsg::Pong(_))) | Some(Ok(TungMsg::Ping(_))) | Some(Ok(TungMsg::Frame(_))) => {
                        heard = Instant::now();
                    }
                    Some(Ok(TungMsg::Close(cf))) => {
                        let code = cf.as_ref().map(|c| c.code.into()).unwrap_or(1011u16);
                        let reason = cf.map(|c| c.reason.to_string()).unwrap_or_default();
                        if code == 4404 || code == 4403 {
                            let why = if code == 4404 {
                                "Nobody is hosting with that room code any more."
                            } else {
                                "That room is full."
                            };
                            lo_tx.control(AxumWsMsg::Text(json!({"t": "joinfail", "why": why}).to_string().into()));
                            lo_tx.control(AxumWsMsg::Close(Some(CloseFrame { code: 4002, reason: "joinfail".into() })));
                        } else {
                            let c = if (4000..5000).contains(&code) { code } else { 1011 };
                            let r: String = reason.chars().take(100).collect();
                            lo_tx.control(AxumWsMsg::Close(Some(CloseFrame { code: c, reason: r.into() })));
                        }
                        break;
                    }
                    Some(Err(_)) | None => {
                        lo_tx.control(AxumWsMsg::Text(json!({"t": "hostdown"}).to_string().into()));
                        lo_tx.control(AxumWsMsg::Close(Some(CloseFrame { code: 1011, reason: "host disconnected".into() })));
                        break;
                    }
                }
            }
        }
    }

    // Dropping the writers lets each task send what control is still queued, then close its side.
    // A side whose reader has stopped for good does not keep its task (and socket) for ever.
    drop(up_tx);
    drop(lo_tx);
    let (up_abort, lo_abort) = (up_task.abort_handle(), lo_task.abort_handle());
    if tokio::time::timeout(Duration::from_secs(5), async {
        let _ = up_task.await;
        let _ = lo_task.await;
    })
    .await
    .is_err()
    {
        up_abort.abort();
        lo_abort.abort();
    }
}

/// Video frames queued per side of a join proxy before more are dropped.
/// Sized well above BEHIND_LIMIT / typical frame size so the 512 KB byte cap
/// (not an 8-frame slot ceiling) governs bursts on 200-450 ms RTT lines.
const PROXY_BINARY_QUEUE: usize = 1024;

/// The sending half of a join-proxy side, written by its own task (spawn_proxy_writer).
struct ProxyWriter<M> {
    control: mpsc::UnboundedSender<M>,
    binary: mpsc::Sender<(M, usize)>,
    behind: Arc<AtomicUsize>,
}

impl<M> ProxyWriter<M> {
    /// Text, pings and close: never dropped, sent ahead of queued video. False once the side is gone.
    fn control(&self, msg: M) -> bool {
        self.control.send(msg).is_ok()
    }

    /// A video frame: dropped (still true) when the side is behind. False once the side is gone.
    fn binary(&self, msg: M, size: usize) -> bool {
        if self.behind.load(Ordering::Relaxed) > BEHIND_LIMIT {
            return !self.binary.is_closed();
        }
        self.behind.fetch_add(size, Ordering::Relaxed);
        match self.binary.try_send((msg, size)) {
            Ok(()) => true,
            Err(mpsc::error::TrySendError::Full(_)) => {
                self.behind.fetch_sub(size, Ordering::Relaxed);
                true
            }
            Err(mpsc::error::TrySendError::Closed(_)) => {
                self.behind.fetch_sub(size, Ordering::Relaxed);
                false
            }
        }
    }
}

fn spawn_proxy_writer<S, M>(mut sink: S) -> (ProxyWriter<M>, tokio::task::JoinHandle<()>)
where
    S: futures_util::Sink<M> + Unpin + Send + 'static,
    M: Send + 'static,
{
    let (control_tx, mut control_rx) = mpsc::unbounded_channel::<M>();
    let (binary_tx, mut binary_rx) = mpsc::channel::<(M, usize)>(PROXY_BINARY_QUEUE);
    let behind = Arc::new(AtomicUsize::new(0));
    let behind_w = behind.clone();
    let task = tokio::spawn(async move {
        loop {
            let (msg, size) = tokio::select! {
                biased;
                m = control_rx.recv() => match m {
                    Some(m) => (m, 0),
                    None => break, // the proxy is done: what control was queued has gone out
                },
                Some(b) = binary_rx.recv() => b,
            };
            let sent = sink.send(msg).await.is_ok();
            if size > 0 {
                behind_w.fetch_sub(size, Ordering::Relaxed);
            }
            if !sent {
                break;
            }
        }
        let _ = sink.close().await;
    });
    (ProxyWriter { control: control_tx, binary: binary_tx, behind }, task)
}

fn say_already_running(port: u16) {
    println!("The co-op server is already running on this PC (port {}).", port);
    println!(
        "Nothing more to start: open http://localhost:{}/ in Chrome.",
        port
    );
    if env::var("FH_PARTNER")
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false)
    {
        println!("To bring in an AI partner, press F8 in the game.");
    }
    let _ = std::io::stdout().flush();
}

fn shutdown_all(st: &ServerState) {
    st.partners.stop_all();
    st.stop_host(&mut st.dyn_state.lock().unwrap());
    st.room.persist_now();
}

pub async fn run_server() -> i32 {
    let data_dir = data_dir();
    if env::var("FH_SAVES").is_err() && env::var("FH_DATA").is_err() {
        migrate_all_legacy(&data_dir);
    }
    let settings = load_settings();
    let game = find_game();
    if let Err(err) = validate_game(&game) {
        eprintln!("{}", err);
        return 1;
    }

    let (fp_info, hashes) = fingerprint_and_hashes(&game);
    let (raw_mod_id, _proto, raw_version) = mod_print();
    let (mod_id, version) = if env::var("FH_OLDER_MOD").as_deref() == Ok("hook") {
        (
            format!("old{}", raw_mod_id).chars().take(12).collect::<String>(),
            "0.1.22".to_string(),
        )
    } else {
        (raw_mod_id.to_string(), raw_version.to_string())
    };
    let file_hashes_json = serde_json::to_string(&hashes).unwrap_or_else(|_| "{}".into());
    let mapnames_json = if get_client_asset("mapnames.json").is_some() {
        String::new()
    } else {
        build_mapnames(&game)
    };

    let census_fp = get_client_asset("census.json")
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .and_then(|v| v.get("fp").and_then(|s| s.as_str()).map(|s| s.to_string()))
        .unwrap_or_default();
    let census_stale = census_fp != fp_info.fp;

    let (relay_url, host_mode) = relay_config(&settings.relay);

    let join_initial = match env::var("FH_JOIN") {
        Ok(raw) if !raw.trim().is_empty() => match parse_target(&raw, &relay_url) {
            Ok(j) => Some(j),
            Err(e) => {
                eprintln!("That is not a room code or link from a host ({}).", e);
                return 1;
            }
        },
        _ => None,
    };

    let port: u16 = env::var("PORT")
        .ok()
        .and_then(|s| s.trim().parse::<u16>().ok())
        .unwrap_or(8420);

    let saves_dir = saves_dir();
    if let Some(p) = saves_dir.parent() {
        let _ = fs::create_dir_all(p);
    }
    let _ = fs::create_dir_all(&data_dir);

    let logger = Logger::new();
    let log_cb: Arc<dyn Fn(String) + Send + Sync> = {
        let l = logger.clone();
        Arc::new(move |m| l.log(&m))
    };

    let partners = Partners::new(port, settings.clone(), log_cb.clone());
    let room = Room::new(saves_dir.clone(), Some(partners.clone()), log_cb.clone());
    {
        let saves_dir_p = saves_dir.clone();
        partners.set_parked_fn(Arc::new(move |name| crate::room::has_parked_in(&saves_dir_p, name, true)));
    }
    {
        let r = room.clone();
        partners.set_on_fail(Arc::new(move |name, why| {
            let short: String = why.chars().take(160).collect();
            r.broadcast_host_note(&format!("{} could not stay: {}", name, short));
        }));
    }

    let env_key = env::var("FH_KEY").unwrap_or_default();
    let tunnel = Arc::new(Tunnel::new(port));

    let state = Arc::new(ServerState {
        game: game.clone(),
        data_dir: data_dir.clone(),
        saves_dir: saves_dir.clone(),
        relay_url,
        host_mode,
        host_start: tokio::sync::Mutex::new(()),
        env_key: env_key.clone(),
        fp: fp_info.fp,
        build_id: fp_info.build,
        mod_id: mod_id.to_string(),
        version: version.to_string(),
        census_stale,
        file_hashes_json,
        mapnames_json,
        room,
        partners: partners.clone(),
        tunnel: tunnel.clone(),
        logger: logger.clone(),
        dyn_state: Mutex::new(DynamicState {
            key: env_key,
            join: join_initial,
            hosting: None,
            host_stop: watch::channel(()).0,
            offer: String::new(),
            offer_at: 0,
            dropped_at: 0,
        }),
        local_sockets: Mutex::new(LocalSockets::default()),
        had_local_socket: AtomicBool::new(false),
        next_local_id: AtomicU64::new(0),
        gz_cache: Mutex::new(HashMap::new()),
        notes_kept: Mutex::new(NotesKept {
            at: 0,
            n: 0,
            name: String::new(),
        }),
    });

    let app = Router::new()
        .route("/coop/ws", any(ws_handler))
        .fallback(any(http_handler))
        .with_state(state.clone());

    let v4_listener = match tokio::net::TcpListener::bind(("127.0.0.1", port)).await {
        Ok(l) => l,
        Err(e) if e.kind() == std::io::ErrorKind::AddrInUse => {
            say_already_running(port);
            return 0;
        }
        Err(e) => {
            logger.err(&format!("failed to bind 127.0.0.1:{}: {}", port, e));
            return 1;
        }
    };
    let actual_port = v4_listener.local_addr().map(|a| a.port()).unwrap_or(port);

    // localhost may resolve to [::1] first: a server already there (one holding only IPv6) is a
    // server already running, while a PC without IPv6 just serves on 127.0.0.1.
    match tokio::net::TcpListener::bind(("::1", actual_port)).await {
        Ok(v6_listener) => {
            let app_v6 = app.clone();
            tokio::spawn(async move {
                let _ = axum::serve(
                    v6_listener,
                    app_v6.into_make_service_with_connect_info::<SocketAddr>(),
                )
                .await;
            });
        }
        Err(e) if e.kind() == std::io::ErrorKind::AddrInUse => {
            say_already_running(actual_port);
            return 0;
        }
        Err(_) => {}
    }

    partners.set_port(actual_port);
    tunnel.port.store(actual_port as u32, Ordering::Relaxed);

    let log_base_dir = if env::var("FH_SAVES").is_ok() {
        saves_dir
            .parent()
            .map(|p| p.to_path_buf())
            .unwrap_or_else(|| data_dir.clone())
    } else {
        data_dir.clone()
    };
    logger.open_log(log_base_dir.join(format!("server-{}.log", actual_port)));
    own_hermes(actual_port);

    logger.log(&format!("fh-coop serving {}", game.display()));
    logger.log(&format!("open http://localhost:{}/", actual_port));
    let _ = std::io::stdout().flush();

    if env::var("FH_PARTNER")
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false)
    {
        let _ = partners.start(&HashSet::new(), &[]);
    }

    // Shutdown handler + protocol version marker
    let _ = PROTOCOL_VERSION;
    let shutdown_flag = Arc::new(AtomicBool::new(false));
    let st_sig = state.clone();
    let sf_sig = shutdown_flag.clone();
    tokio::spawn(async move {
        let _ = tokio::signal::ctrl_c().await;
        if !sf_sig.swap(true, Ordering::Relaxed) {
            shutdown_all(&st_sig);
            std::process::exit(0);
        }
    });

    // Opened in a browser instead of the app's own window (FH_APP_FALLBACK=1), nothing tells the
    // server the game was closed: once a page has been here and none has been for a while, stop.
    if env::var("FH_APP_FALLBACK").as_deref() == Ok("1") {
        let st_idle = state.clone();
        let sf_idle = shutdown_flag.clone();
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_secs(1));
            loop {
                tick.tick().await;
                let idle = st_idle.had_local_socket.load(Ordering::Relaxed)
                    && st_idle.local_sockets.lock().unwrap().idle_for(APP_FALLBACK_IDLE);
                if idle && !sf_idle.swap(true, Ordering::Relaxed) {
                    st_idle.logger.log("the game page has been closed for 30 s; stopping");
                    shutdown_all(&st_idle);
                    std::process::exit(0);
                }
            }
        });
    }

    if let Err(e) = axum::serve(
        v4_listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await
    {
        logger.err(&format!("server error: {}", e));
        shutdown_all(&state);
        return 1;
    }
    shutdown_all(&state);
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn security_helpers_block_traversal_and_rebinding() {
        assert!(is_loopback_host("localhost:8472"));
        assert!(is_loopback_host("127.0.0.1:8420"));
        assert!(is_loopback_host("[::1]:8420"));
        assert!(!is_loopback_host("evil.example:8472"));
        assert!(!is_loopback_host("localhost.evil.example:8472"));

        assert!(url_decode_path("/foo/bar%20baz.json").is_ok());
        assert!(url_decode_path("/foo%00bar").is_err());

        let root = env::temp_dir().join(format!("fh-srv-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        assert!(resolve_in(&root, "index.html").is_some());
        assert!(resolve_in(&root, "../secret.txt").is_none());
        assert!(resolve_in(&root, "a\\b").is_none());
        assert!(resolve_in(&root, "bad\0name").is_none());
        let _ = fs::remove_dir_all(&root);

        assert_eq!(parse_range("bytes=0-10", 100), Some((0, 10)));
        assert_eq!(parse_range("bytes=90-", 100), Some((90, 99)));
        assert_eq!(parse_range("bytes=-10", 100), Some((90, 99)));
    }

    #[test]
    fn saved_players_are_folders_holding_a_save_slot() {
        let saves = env::temp_dir().join(format!("fh-srv-players-{}", std::process::id()));
        let _ = fs::remove_dir_all(&saves);
        let players = saves.join("players");
        for (who, file) in [
            ("Bo", "file1.rpgsave"),
            ("ann", "File12.RPGSAVE"),
            ("Pat", "previous1.rpgsave"),
            ("Zero", "previous0.rpgsave"),
            ("Cy", "global.rpgsave"),
            ("Dee", "file.rpgsave"),
            ("Eve", "file2.rpgsave.bak"),
        ] {
            fs::create_dir_all(players.join(who)).unwrap();
            fs::write(players.join(who).join(file), b"x").unwrap();
        }
        fs::create_dir_all(players.join("Fay").join("file3.rpgsave")).unwrap(); // a folder, not a save
        fs::write(players.join("file4.rpgsave"), b"x").unwrap(); // a save, not a player
        assert_eq!(list_saved_players(&saves), vec!["Bo".to_string(), "Pat".to_string(), "ann".to_string()]);
        assert!(list_saved_players(&saves.join("nowhere")).is_empty());
        let _ = fs::remove_dir_all(&saves);
    }

    #[tokio::test]
    async fn handle_store_stages_atomically_and_cleans_up_on_failure() {
        let dir = env::temp_dir().join(format!("fh-srv-store-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("file1.rpgsave");
        let logger = Logger::new();

        let ok = handle_store(Method::PUT, file.clone(), Body::from("good-bytes"), &logger).await;
        assert_eq!(ok.status(), StatusCode::NO_CONTENT);
        assert_eq!(fs::read_to_string(&file).unwrap(), "good-bytes");
        assert!(!dir.join("file1.rpgsave.tmp").exists());

        // Block rename target directory with a non-empty folder at .tmp so create fails cleanly
        fs::create_dir_all(dir.join("file1.rpgsave.tmp")).unwrap();
        let fail = handle_store(Method::PUT, file.clone(), Body::from("bad-bytes"), &logger).await;
        assert_eq!(fail.status(), StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(fs::read_to_string(&file).unwrap(), "good-bytes");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn app_fallback_waits_for_a_continuous_empty_spell() {
        let mut socks = LocalSockets::default();
        assert!(!socks.idle_for(Duration::ZERO), "never connected is not idle");
        socks.empty_since = Some(Instant::now() - Duration::from_secs(31));
        assert!(socks.idle_for(APP_FALLBACK_IDLE));
        let (tx, _rx) = mpsc::unbounded_channel();
        socks.handles.insert(1, LocalSocketHandle { tx });
        assert!(!socks.idle_for(APP_FALLBACK_IDLE), "a page is connected");
        socks.handles.clear();
        socks.empty_since = Some(Instant::now());
        assert!(!socks.idle_for(APP_FALLBACK_IDLE), "the empty spell starts over");
    }

    /// A sink that takes nothing until `open` is set, and logs what it took.
    struct GateSink {
        open: Arc<AtomicBool>,
        waker: Arc<Mutex<Option<std::task::Waker>>>,
        took: Arc<Mutex<Vec<String>>>,
    }

    impl futures_util::Sink<String> for GateSink {
        type Error = ();
        fn poll_ready(self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<Result<(), ()>> {
            if self.open.load(Ordering::SeqCst) {
                return std::task::Poll::Ready(Ok(()));
            }
            *self.waker.lock().unwrap() = Some(cx.waker().clone());
            std::task::Poll::Pending
        }
        fn start_send(self: std::pin::Pin<&mut Self>, item: String) -> Result<(), ()> {
            self.took.lock().unwrap().push(item);
            Ok(())
        }
        fn poll_flush(self: std::pin::Pin<&mut Self>, _: &mut std::task::Context<'_>) -> std::task::Poll<Result<(), ()>> {
            std::task::Poll::Ready(Ok(()))
        }
        fn poll_close(self: std::pin::Pin<&mut Self>, _: &mut std::task::Context<'_>) -> std::task::Poll<Result<(), ()>> {
            std::task::Poll::Ready(Ok(()))
        }
    }

    #[tokio::test]
    async fn stalled_proxy_side_drops_video_but_never_control() {
        let open = Arc::new(AtomicBool::new(false));
        let waker = Arc::new(Mutex::new(None));
        let took = Arc::new(Mutex::new(Vec::new()));
        let sink = GateSink { open: open.clone(), waker: waker.clone(), took: took.clone() };
        let (w, task) = spawn_proxy_writer::<_, String>(sink);

        // The first frame is taken by the writer, which then waits on the stalled reader.
        assert!(w.binary("b0".into(), 10));
        tokio::time::sleep(Duration::from_millis(20)).await;
        // None of these may wait: a full queue drops the frame instead.
        for i in 1..(PROXY_BINARY_QUEUE + 12) {
            assert!(w.binary(format!("b{i}"), 10));
        }
        assert_eq!(w.behind.load(Ordering::SeqCst), 10 * (1 + PROXY_BINARY_QUEUE));
        assert!(w.control("ping".into()));
        assert!(w.control("close".into()));

        open.store(true, Ordering::SeqCst);
        if let Some(wk) = waker.lock().unwrap().take() {
            wk.wake();
        }
        tokio::time::sleep(Duration::from_millis(50)).await;

        // Control went ahead of the frames still queued; the frames past the queue were dropped.
        let mut want = vec!["b0".to_string(), "ping".into(), "close".into()];
        want.extend((1..=PROXY_BINARY_QUEUE).map(|i| format!("b{i}")));
        assert_eq!(*took.lock().unwrap(), want);
        assert_eq!(w.behind.load(Ordering::SeqCst), 0, "sent frames are counted back");
        drop(w);
        tokio::time::timeout(Duration::from_secs(3), task).await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn proxy_writer_accepts_full_bdp_burst_before_byte_limit() {
        let open = Arc::new(AtomicBool::new(false));
        let waker = Arc::new(Mutex::new(None));
        let took = Arc::new(Mutex::new(Vec::new()));
        let sink = GateSink { open: open.clone(), waker: waker.clone(), took: took.clone() };
        let (w, task) = spawn_proxy_writer::<_, String>(sink);

        // 100 small 2.5 KB video frames (~250 KB < 512 KB BEHIND_LIMIT) must all queue
        // without dropping on slot count, matching JS byte-only capping on 200-450 ms RTT lines.
        assert!(w.binary("b0".into(), 2_500));
        tokio::time::sleep(Duration::from_millis(20)).await;
        for i in 1..100 {
            assert!(w.binary(format!("b{i}"), 2_500));
        }
        assert_eq!(w.behind.load(Ordering::SeqCst), 100 * 2_500);
        open.store(true, Ordering::SeqCst);
        if let Some(wk) = waker.lock().unwrap().take() {
            wk.wake();
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(took.lock().unwrap().len(), 100);
        assert_eq!(w.behind.load(Ordering::SeqCst), 0);
        drop(w);
        tokio::time::timeout(Duration::from_secs(3), task).await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn video_past_behind_limit_is_dropped_and_counted_back() {
        let open = Arc::new(AtomicBool::new(true));
        let took = Arc::new(Mutex::new(Vec::new()));
        let sink = GateSink { open, waker: Arc::new(Mutex::new(None)), took: took.clone() };
        let (w, task) = spawn_proxy_writer::<_, String>(sink);
        w.behind.store(BEHIND_LIMIT + 1, Ordering::SeqCst);
        assert!(w.binary("late".into(), 10), "dropped, not an error");
        w.behind.store(0, Ordering::SeqCst);
        assert!(w.binary("fresh".into(), 10));
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(*took.lock().unwrap(), vec!["fresh".to_string()]);
        assert_eq!(w.behind.load(Ordering::SeqCst), 0, "sent frames are counted back");
        drop(w);
        tokio::time::timeout(Duration::from_secs(3), task).await.unwrap().unwrap();
    }

    #[test]
    fn tls_why_distinguishes_clock_interception_and_network() {
        assert!(tls_why("...InvalidCertificate(UnknownIssuer)...").contains("intercepting the secure connection"));
        assert!(tls_why("...InvalidCertificate(NotValidYet)...").contains("date and time"));
        assert!(tls_why("...InvalidCertificate(Expired)...").contains("date and time"));
        assert_eq!(tls_why("connection refused"), "");
        assert_eq!(tls_why("timed out"), "");
    }
}
