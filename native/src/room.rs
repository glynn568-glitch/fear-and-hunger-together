use chrono::Utc;
use rand::{Rng, RngCore};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::env;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc, Mutex, Weak,
};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::mpsc;

use crate::assets::get_client_asset;
use crate::brain;
use crate::partners::Partners;

pub const CHARACTERS: [i64; 4] = [661, 662, 663, 664];
const NOTES_PER_MIN: usize = 120;

fn truthy(v: Option<&Value>) -> bool {
    match v {
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().map(|f| f != 0.0 && !f.is_nan()).unwrap_or(false),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(_)) | Some(Value::Object(_)) => true,
        _ => false,
    }
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn env_ms(key: &str, default: i64) -> i64 {
    env::var(key)
        .ok()
        .and_then(|s| s.parse::<i64>().ok())
        .filter(|&v| v != 0)
        .unwrap_or(default)
}

pub fn character_id(val: Option<&Value>) -> i64 {
    match val.and_then(|v| v.as_i64()) {
        Some(n) if CHARACTERS.contains(&n) => n,
        _ => 0,
    }
}

pub fn character_name(id: i64) -> &'static str {
    match id {
        661 => "Cahara",
        662 => "D'arce",
        663 => "Enki",
        664 => "Ragnvaldr",
        _ => "That character",
    }
}

pub fn write_why(err: &std::io::Error) -> &'static str {
    #[cfg(unix)]
    {
        if let Some(code) = err.raw_os_error() {
            if code == 28 { return "the disk is full"; }
            if code == 13 || code == 1 || code == 30 { return "the save folder cannot be written"; }
            if code == 17 || code == 20 || code == 21 { return "the save folder could not be made"; }
        }
    }
    #[cfg(windows)]
    {
        if let Some(code) = err.raw_os_error() {
            if code == 112 || code == 39 { return "the disk is full"; }
            if code == 5 || code == 19 { return "the save folder cannot be written"; }
            if code == 80 || code == 183 { return "the save folder could not be made"; }
        }
    }
    match err.kind() {
        std::io::ErrorKind::PermissionDenied => "the save folder cannot be written",
        std::io::ErrorKind::AlreadyExists => "the save folder could not be made",
        _ => "the save could not be written",
    }
}

fn park_file_in(save_dir: &Path, name: &str) -> PathBuf {
    let clean: String = name
        .to_ascii_lowercase()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, ' ' | '_' | '\'' | '-'))
        .collect();
    save_dir.join("parked").join(format!("{}.json", clean))
}

fn home_file_in(save_dir: &Path, name: &str) -> PathBuf {
    let pf = park_file_in(save_dir, name);
    let base = pf.file_name().unwrap_or_default().to_os_string();
    save_dir.join("parked").join("home").join(base)
}

// Match room.js. JsonEx can encode a game object by reference.
fn valid_checkpoint(blob: &str, run_id: &str) -> bool {
    if run_id.is_empty() { return false; }
    let Ok(c) = serde_json::from_str::<Value>(blob) else { return false };
    c["coop"]["runId"].as_str() == Some(run_id)
        && c["map"]["_mapId"].as_u64().unwrap_or(0) > 0
        && ["system", "screen", "timer", "switches", "variables", "selfSwitches", "actors", "party", "map", "player"]
            .iter().all(|k| c[*k]["@"].is_string() || c[*k]["@r"].is_i64())
}

// Match room.js parkBlob: the plain blob, or (guests of a host that says parkGz) the blob
// gzipped in base64, a tenth of the size, so a far player's moves no longer wait seconds
// behind it (12/18, test/farfriend.js). Inflated with a bound.
const PARK_MAX: usize = 24 * 1024 * 1024;
const PARK_PART: usize = 12 * 1024;

enum ParkPart {
    More(usize),
    Complete(String),
}

// See room.js parkPart. Take the unfinished upload first so a mismatched
// continuation cannot later be spliced into another checkpoint.
fn park_part(slot: &mut Option<(i64, String)>, msg: &Value) -> Option<ParkPart> {
    let pending = slot.take();
    let n = msg["n"].as_i64()?;
    let part = usize::try_from(msg["part"].as_u64()?).ok()?;
    let more = msg["more"].as_bool()?;
    let gz = msg["gz"].as_str()?;
    if n <= 0 || n > i32::MAX as i64 || gz.is_empty() || gz.len() > PARK_PART
        || (more && (gz.len() != PARK_PART || gz.ends_with('='))) || part > PARK_MAX - gz.len()
        || gz.len() % 4 != 0
    {
        return None;
    }
    let data = gz.trim_end_matches('=');
    if data.is_empty() || gz.len() - data.len() > 2
        || !data.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/')
    {
        return None;
    }
    let mut all = if part == 0 {
        String::new()
    } else {
        let (seq, prefix) = pending?;
        if seq != n || prefix.len() != part { return None; }
        prefix
    };
    all.push_str(gz);
    if more {
        let next = all.len();
        *slot = Some((n, all));
        Some(ParkPart::More(next))
    } else {
        Some(ParkPart::Complete(all))
    }
}

fn park_blob(msg: &Value) -> Option<String> {
    if let Some(blob) = msg.get("blob").and_then(|x| x.as_str()) {
        return (blob.len() <= PARK_MAX).then(|| blob.to_string());
    }
    inflate_park(msg.get("gz")?.as_str()?)
}

fn inflate_park(gz: &str) -> Option<String> {
    if gz.len() > PARK_MAX {
        return None;
    }
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD.decode(gz).ok()?;
    let mut out = Vec::new();
    use std::io::Read;
    flate2::read::GzDecoder::new(&bytes[..]).take(PARK_MAX as u64 + 1).read_to_end(&mut out).ok()?;
    if out.len() > PARK_MAX {
        return None;
    }
    String::from_utf8(out).ok()
}

fn write_json_atomic(file: &Path, text: &str) -> std::io::Result<()> {
    if let Some(dir) = file.parent() {
        fs::create_dir_all(dir)?;
    }
    let tmp = PathBuf::from(format!("{}.tmp", file.display()));
    let result = (|| {
        let mut out = fs::File::create(&tmp)?;
        out.write_all(text.as_bytes())?;
        out.sync_all()?;
        drop(out);
        fs::rename(&tmp, file)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

fn write_checkpoint(file: &Path, parked: &Value) -> std::io::Result<()> {
    write_json_atomic(file, &parked.to_string())
}

pub fn read_parked_in(save_dir: &Path, name: &str, partner: bool) -> Option<Value> {
    if partner {
        if let Ok(bytes) = fs::read(home_file_in(save_dir, name)) {
            if let Ok(mut v) = serde_json::from_slice::<Value>(&bytes) {
                if let Some(m) = v.as_object_mut() {
                    m.insert("home".to_string(), Value::Bool(true));
                }
                return Some(v);
            }
        }
    }
    let pf = park_file_in(save_dir, name);
    let bytes = fs::read(&pf).ok()?;
    let v: Value = serde_json::from_slice(&bytes).ok()?;
    let at = v.get("at").and_then(|x| x.as_i64()).unwrap_or(0);
    if now_ms() - at > 20 * 60 * 1000 {
        let _ = fs::remove_file(&pf);
        return None;
    }
    Some(v)
}

pub fn has_parked_in(save_dir: &Path, name: &str, partner: bool) -> bool {
    read_parked_in(save_dir, name, partner).is_some()
}

#[derive(Debug, Clone)]
pub enum OutMsg {
    Text(Arc<str>),
    Binary(Arc<[u8]>),
    Ping,
    Close(u16, String),
    Terminate,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Rules {
    pub balance: bool,
    pub loot: bool,
    pub hexen: bool,
}

impl Default for Rules {
    fn default() -> Self {
        Self {
            balance: true,
            loot: false,
            hexen: false,
        }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct WorldState {
    pub sw: Map<String, Value>,
    pub va: Map<String, Value>,
    pub ss: Map<String, Value>,
    pub el: Map<String, Value>,
    pub fs: Map<String, Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rules: Option<Rules>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct LobbyRow {
    pub ready: bool,
    pub pick: i64,
    pub has: i64,
    pub away: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct LobbyRun {
    pub kind: String,
    #[serde(rename = "runId", skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stamp: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub map: Option<i64>,
}

struct HeldCall {
    name: String,
    token: String,
    char_id: i64,
    pick: i64,
    has: i64,
    gen: u64,
}

struct GoneTab {
    id: u8,
    name: String,
    at: i64,
}

struct OwedResult {
    fight: String,
    actors: Value,
    inv: Value,
    at: i64,
}

struct SentHomeInfo {
    at: i64,
    fight: String,
}

#[derive(Clone)]
struct WritesTrace {
    file: PathBuf,
    kind: String,
    key: String,
}

enum LagPayload {
    Text(Arc<str>),
    Binary(Arc<[u8]>),
}

impl LagPayload {
    fn len(&self) -> usize {
        match self {
            LagPayload::Text(s) => s.len(),
            LagPayload::Binary(b) => b.len(),
        }
    }
}

pub struct LagItem {
    payload: LagPayload,
    due: i64,
}

pub struct Peer {
    park_upload: Option<(i64, String)>,
    pub id: u8,
    pub name: String,
    pub named: bool,
    pub token: String,
    pub map_id: i64,
    pub live: bool,
    pub can_own: bool,
    pub host: bool,
    pub at: i64,
    pub heard: i64,
    pub last: Option<Value>,
    pub ini: Vec<i64>,
    pub has_ini: bool,
    pub dead_wait: bool,
    pub called_off: bool,
    pub lob: LobbyRow,
    pub lobby_sent: String,
    pub trace_as: String,
    pub host_wait_since: i64,
    pub host_wait_last: i64,
    pub title_since: i64,
    pub line_since: i64,
    pub stats_at: i64,
    pub notes_at: i64,
    pub notes_n: usize,
    pub wire: i64,
    pub last_due: i64,
    pub lag_q: VecDeque<LagItem>,
    pub lag_scheduled: bool,
    pub is_alive: bool,
    pub tx: mpsc::UnboundedSender<OutMsg>,
    pub buffered: Arc<AtomicUsize>,
    pub binary_buffered: Arc<AtomicUsize>,
}

struct Inner {
    save_dir: PathBuf,
    once: HashSet<i64>,
    writes_trace: Option<WritesTrace>,
    peers: HashMap<u8, Peer>,
    next_id: u8,
    freed_at: HashMap<u8, i64>,
    gone_tabs: HashMap<String, GoneTab>,
    decider: Option<u8>,
    run_id: String,
    world: WorldState,
    rules: Rules,
    founded: bool,
    entered: HashSet<String>,
    base_stamp: i64,
    base_by: String,
    owed: HashMap<String, Vec<OwedResult>>,
    sent_home: HashMap<String, SentHomeInfo>,
    chat_seen: VecDeque<String>,
    chat_set: HashSet<String>,
    map_owners: HashMap<i64, u8>,
    dirty: bool,
    recall_names: Option<Vec<String>>,
    recall_run_id: String,
    lobby_run: Option<LobbyRun>,
    lobby_line: HashSet<String>,
    lobby_held: HashMap<String, HeldCall>,
    hold_gen: u64,
    trace_names: HashMap<String, String>,
    relay_only: bool,
    partners: Option<Arc<Partners>>,
    log: Arc<dyn Fn(String) + Send + Sync>,
    recall_pending: bool,
    lag: i64,
    rate: i64,
    jitter: i64,
    self_weak: Weak<Mutex<Inner>>,
}

#[derive(Clone)]
pub struct Room {
    inner: Arc<Mutex<Inner>>,
}

impl Room {
    pub fn new(
        save_dir: PathBuf,
        partners: Option<Arc<Partners>>,
        log: Arc<dyn Fn(String) + Send + Sync>,
    ) -> Self {
        let mut once = HashSet::new();
        if let Some(bytes) = get_client_asset("census.json") {
            if let Ok(v) = serde_json::from_slice::<Value>(&bytes) {
                if let Some(arr) = v.get("once").and_then(|x| x.as_array()) {
                    for x in arr {
                        if let Some(n) = x.as_i64() {
                            once.insert(n);
                        }
                    }
                }
            }
        }
        let writes_trace = env::var("FH_WRITES_TRACE").ok().and_then(|raw| {
            let mut parts = raw.rsplitn(2, '|');
            let rhs = parts.next()?;
            let lhs = parts.next()?;
            for kind in ["sw", "va", "ss", "el", "fs"] {
                if let Some(key) = rhs.strip_prefix(kind) {
                    if !key.is_empty() {
                        return Some(WritesTrace {
                            file: PathBuf::from(lhs),
                            kind: kind.to_string(),
                            key: key.to_string(),
                        });
                    }
                }
            }
            None
        });
        let relay_only = env::var("FH_RELAY").ok().as_deref() != Some("0");

        let room = Self {
            inner: Arc::new_cyclic(|weak| {
                Mutex::new(Inner {
                    save_dir,
                    once,
                    writes_trace,
                    peers: HashMap::new(),
                    next_id: 1,
                    freed_at: HashMap::new(),
                    gone_tabs: HashMap::new(),
                    decider: None,
                    run_id: String::new(),
                    world: WorldState::default(),
                    rules: Rules::default(),
                    founded: false,
                    entered: HashSet::new(),
                    base_stamp: 0,
                    base_by: String::new(),
                    owed: HashMap::new(),
                    sent_home: HashMap::new(),
                    chat_seen: VecDeque::new(),
                    chat_set: HashSet::new(),
                    map_owners: HashMap::new(),
                    dirty: false,
                    recall_names: None,
                    recall_run_id: String::new(),
                    lobby_run: None,
                    lobby_line: HashSet::new(),
                    lobby_held: HashMap::new(),
                    hold_gen: 0,
                    trace_names: HashMap::new(),
                    relay_only,
                    partners,
                    log,
                    recall_pending: false,
                    lag: env_ms("FH_LAG", 0),
                    rate: env_ms("FH_RATE", 0),
                    jitter: env_ms("FH_JITTER", 0),
                    self_weak: weak.clone(),
                })
            }),
        };
        {
            let guard = room.inner.lock().unwrap();
            guard.trace("Init", None, None);
        }
        room.start_background_tasks();
        room
    }

    fn start_background_tasks(&self) {
        if tokio::runtime::Handle::try_current().is_err() {
            return;
        }
        let persist_room = self.clone();
        tokio::spawn(async move {
            let mut iv = tokio::time::interval(Duration::from_secs(5));
            iv.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            iv.tick().await;
            loop {
                iv.tick().await;
                persist_room.inner.lock().unwrap().persist();
            }
        });

        let ping_room = self.clone();
        tokio::spawn(async move {
            let mut iv = tokio::time::interval(Duration::from_secs(15));
            iv.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            iv.tick().await;
            loop {
                iv.tick().await;
                let mut dead = Vec::new();
                {
                    let mut guard = ping_room.inner.lock().unwrap();
                    let ids: Vec<u8> = guard.peers.keys().copied().collect();
                    for id in ids {
                        if let Some(p) = guard.peers.get_mut(&id) {
                            if !p.is_alive {
                                let _ = p.tx.send(OutMsg::Terminate);
                                dead.push(id);
                            } else {
                                p.is_alive = false;
                                let _ = p.tx.send(OutMsg::Ping);
                            }
                        }
                    }
                }
                for id in dead {
                    ping_room.drop_peer(id, "no answer to a ping");
                }
            }
        });
    }

    pub fn set_relay_only(&self, on: bool) {
        let mut g = self.inner.lock().unwrap();
        g.relay_only = on;
        g.broadcast(&json!({ "t": "relay", "on": on }), 0);
    }

    pub fn is_relay_only(&self) -> bool {
        self.inner.lock().unwrap().relay_only
    }

    pub fn peer_count(&self) -> usize {
        self.inner.lock().unwrap().peers.len()
    }

    pub fn persist_now(&self) {
        self.inner.lock().unwrap().persist();
    }

    pub fn owns_name(&self, name: &str, token: &str) -> bool {
        let want = name.trim().to_ascii_lowercase();
        if want.is_empty() || token.is_empty() {
            return false;
        }
        let g = self.inner.lock().unwrap();
        g.peers
            .values()
            .any(|p| p.named && p.token == token && p.name.to_ascii_lowercase() == want)
    }

    pub fn accept(
        &self,
        tx: mpsc::UnboundedSender<OutMsg>,
        buffered: Arc<AtomicUsize>,
        binary_buffered: Arc<AtomicUsize>,
        host: bool,
    ) -> Option<u8> {
        let mut g = self.inner.lock().unwrap();
        let id = g.fresh_id();
        if id == 0 {
            g.log("turned away a connection: no free player number".to_string());
            let _ = tx.send(OutMsg::Close(1013, "full".to_string()));
            return None;
        }
        let now = now_ms();
        let peer_name = format!("Player {}", id);
        let peer = Peer {
            park_upload: None,
            id,
            name: peer_name.clone(),
            named: false,
            token: String::new(),
            map_id: 0,
            live: false,
            can_own: false,
            host,
            at: now,
            heard: 0,
            last: None,
            ini: Vec::new(),
            has_ini: false,
            dead_wait: false,
            called_off: false,
            lob: LobbyRow::default(),
            lobby_sent: String::new(),
            trace_as: String::new(),
            host_wait_since: 0,
            host_wait_last: 0,
            title_since: 0,
            line_since: 0,
            stats_at: 0,
            notes_at: 0,
            notes_n: 0,
            wire: 0,
            last_due: 0,
            lag_q: VecDeque::new(),
            lag_scheduled: false,
            is_alive: true,
            tx,
            buffered,
            binary_buffered,
        };
        g.peers.insert(id, peer);
        g.log(format!("player {} connected{}", id, if host { " (this PC)" } else { "" }));
        let roster = g.roster();
        let relay_only = g.relay_only;
        let rules = g.rules.clone();
        let may_decide = host && g.host_person_id().is_none();
        g.send_id(
            id,
            &json!({
                "t": "hello",
                "id": id,
                "peers": roster,
                "relayOnly": relay_only,
                "rules": rules,
                "now": now,
                "mayDecide": may_decide,
                "mcast": true,
                "parkGz": true,
                "parkParts": true,
            }),
        );
        g.broadcast(
            &json!({ "t": "join", "id": id, "name": peer_name, "host": host }),
            id,
        );
        Some(id)
    }

    pub fn on_pong(&self, peer_id: u8) {
        if let Some(p) = self.inner.lock().unwrap().peers.get_mut(&peer_id) {
            p.is_alive = true;
        }
    }

    pub fn on_binary(&self, peer_id: u8, mut raw: Vec<u8>) {
        let mut g = self.inner.lock().unwrap();
        if let Some(p) = g.peers.get_mut(&peer_id) {
            p.heard = now_ms();
            p.is_alive = true;
        } else {
            return;
        }
        if raw.len() < 2 {
            return;
        }
        if raw[0] == 3 {
            let count = raw[1] as usize;
            if raw.len() < 4 || count < 1 || count > 8 || raw.len() <= 2 + count {
                return;
            }
            let mut out = Vec::with_capacity(2 + raw.len() - 2 - count);
            out.push(2);
            out.push(peer_id);
            out.extend_from_slice(&raw[2 + count..]);
            let shared: Arc<[u8]> = out.into();
            let mut seen = [0u8; 8];
            let mut seen_len = 0usize;
            for i in 0..count {
                let target_id = raw[2 + i];
                if target_id == peer_id || seen[..seen_len].contains(&target_id) {
                    continue;
                }
                seen[seen_len] = target_id;
                seen_len += 1;
                let Some(target) = g.peers.get(&target_id) else { continue };
                if target.binary_buffered.load(Ordering::Relaxed) > 512_000 {
                    continue;
                }
                g.deliver_id(target_id, LagPayload::Binary(Arc::clone(&shared)), &self.inner);
            }
            return;
        }
        let target_id = raw[1];
        let Some(target) = g.peers.get(&target_id) else { return };
        if target.binary_buffered.load(Ordering::Relaxed) > 512_000 {
            return;
        }
        raw[1] = peer_id;
        g.deliver_id(target_id, LagPayload::Binary(raw.into()), &self.inner);
    }

    pub fn on_text(&self, peer_id: u8, raw: &str) {
        let Ok(mut val) = serde_json::from_str::<Value>(raw) else { return };
        let Some(obj) = val.as_object_mut() else { return };
        obj.insert("from".to_string(), json!(peer_id));
        let t = obj.get("t").and_then(|x| x.as_str()).unwrap_or("").to_string();

        if t == "world?" && env::var("FH_TEST_BOOM").is_ok() && obj.get("how").and_then(|x| x.as_str()) == Some("boom") {
            let mut g = self.inner.lock().unwrap();
            g.log(format!("bad message from player {} boom", peer_id));
            g.send_id(peer_id, &json!({ "t": "worldfail", "why": "boom" }));
            return;
        }

        let mut g = self.inner.lock().unwrap();
        if let Some(p) = g.peers.get_mut(&peer_id) {
            p.heard = now_ms();
            p.is_alive = true;
        } else {
            return;
        }
        g.on_message(peer_id, &t, val, &self.inner);
        g.tell_decider();
    }

    pub fn drop_peer(&self, peer_id: u8, why: &str) {
        let mut g = self.inner.lock().unwrap();
        g.drop_inner(peer_id, why);
    }

    pub fn broadcast_raw(&self, msg: &Value) {
        self.inner.lock().unwrap().broadcast(msg, 0);
    }

    pub fn broadcast_host_note(&self, text: &str) {
        let mut g = self.inner.lock().unwrap();
        let ids: Vec<u8> = g
            .peers
            .values()
            .filter(|p| p.host)
            .map(|p| p.id)
            .collect();
        let msg = json!({ "t": "partnernote", "text": text });
        for id in ids {
            g.send_id(id, &msg);
        }
    }

    pub fn broadcast_turned(&self, text: &str) {
        let mut g = self.inner.lock().unwrap();
        let ids: Vec<u8> = g
            .peers
            .values()
            .filter(|p| p.host && !g.is_bot(p))
            .map(|p| p.id)
            .collect();
        let msg = json!({ "t": "turned", "text": text });
        for id in ids {
            g.send_id(id, &msg);
        }
    }
}

impl Inner {
    fn log(&self, line: String) {
        (self.log)(line);
    }

    fn run_dir(&self, run_id: &str) -> PathBuf {
        let clean: String = run_id
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
            .collect();
        self.save_dir.join("runs").join(clean)
    }

    fn persist(&mut self) {
        if !self.dirty || self.run_id.is_empty() {
            return;
        }
        let dir = self.run_dir(&self.run_id);
        let file = dir.join("world.json");
        let tmp = dir.join("world.json.tmp");
        let res = (|| -> std::io::Result<()> {
            fs::create_dir_all(&dir)?;
            let text = serde_json::to_string(&self.world).unwrap_or_else(|_| "{}".to_string());
            fs::write(&tmp, text)?;
            fs::rename(&tmp, &file)?;
            Ok(())
        })();
        match res {
            Ok(()) => self.dirty = false,
            Err(e) => self.log(format!("could not save the world: {}", e)),
        }
    }

    fn read_world(&self, run_id: &str, stamp: i64) -> Option<WorldState> {
        let dir = self.run_dir(run_id);
        let name = if stamp > 0 {
            format!("world@{}.json", stamp)
        } else {
            "world.json".to_string()
        };
        let bytes = fs::read(dir.join(name)).ok()?;
        serde_json::from_slice(&bytes).ok()
    }

    fn fresh_id(&mut self) -> u8 {
        let mut best = 0u8;
        let mut oldest = i64::MAX;
        let now = now_ms();
        for _ in 0..250 {
            if self.next_id > 250 || self.next_id == 0 {
                self.next_id = 1;
            }
            let n = self.next_id;
            self.next_id = self.next_id.wrapping_add(1);
            if self.peers.contains_key(&n) {
                continue;
            }
            let freed = self.freed_at.get(&n).copied().unwrap_or(0);
            if now - freed > 600_000 {
                return n;
            }
            if freed < oldest {
                oldest = freed;
                best = n;
            }
        }
        best
    }

    fn roster(&self) -> Vec<Value> {
        self.peers
            .values()
            .map(|p| {
                json!({
                    "id": p.id,
                    "name": p.name,
                    "mapId": p.map_id,
                    "last": p.last.clone().unwrap_or(Value::Null),
                    "host": p.host,
                })
            })
            .collect()
    }

    fn deliver(&mut self, id: u8, payload: LagPayload) {
        if let Some(arc) = self.self_weak.upgrade() {
            self.deliver_id(id, payload, &arc);
        } else {
            self.deliver_direct(id, payload);
        }
    }

    fn send_id(&mut self, id: u8, msg: &Value) {
        let s: Arc<str> = serde_json::to_string(msg).unwrap_or_default().into();
        self.deliver(id, LagPayload::Text(s));
    }

    fn deliver_direct(&mut self, id: u8, payload: LagPayload) {
        if let Some(p) = self.peers.get(&id) {
            match payload {
                LagPayload::Binary(data) => {
                    let n = data.len();
                    p.buffered.fetch_add(n, Ordering::Relaxed);
                    p.binary_buffered.fetch_add(n, Ordering::Relaxed);
                    if p.tx.send(OutMsg::Binary(data)).is_err() {
                        p.buffered.fetch_sub(n, Ordering::Relaxed);
                        p.binary_buffered.fetch_sub(n, Ordering::Relaxed);
                    }
                }
                LagPayload::Text(s) => {
                    let n = s.len();
                    p.buffered.fetch_add(n, Ordering::Relaxed);
                    if p.tx.send(OutMsg::Text(s)).is_err() {
                        p.buffered.fetch_sub(n, Ordering::Relaxed);
                    }
                }
            }
        }
    }

    fn deliver_id(&mut self, id: u8, payload: LagPayload, inner_arc: &Arc<Mutex<Inner>>) {
        let lag = self.lag;
        let rate = self.rate;
        let jitter = self.jitter;
        if lag == 0 && rate == 0 && jitter == 0 {
            self.deliver_direct(id, payload);
            return;
        }
        let len = payload.len() as i64;
        let now = now_ms();
        let (schedule, first_due) = {
            let Some(p) = self.peers.get_mut(&id) else { return };
            let mut start = now;
            if rate > 0 {
                p.wire = p.wire.max(start) + (len * 1000) / rate;
                start = p.wire;
            }
            let mut rng = rand::rng();
            let j: f64 = if jitter > 0 { rng.random::<f64>() * (jitter as f64) } else { 0.0 };
            let l: f64 = if lag > 0 { (lag as f64) * (0.67 + rng.random::<f64>() * 0.66) } else { 0.0 };
            let due = ((start as f64 + l + j) as i64).max(p.last_due + 1);
            p.last_due = due;
            p.lag_q.push_back(LagItem { payload, due });
            if !p.lag_scheduled {
                p.lag_scheduled = true;
                (true, due)
            } else {
                (false, due)
            }
        };
        if schedule && tokio::runtime::Handle::try_current().is_ok() {
            let arc = inner_arc.clone();
            tokio::spawn(async move {
                let mut next_due = first_due;
                loop {
                    let wait = (next_due - now_ms()).max(1) as u64;
                    tokio::time::sleep(Duration::from_millis(wait)).await;
                    let mut g = arc.lock().unwrap();
                    let now2 = now_ms();
                    let mut ready = Vec::new();
                    let mut more = None;
                    if let Some(p) = g.peers.get_mut(&id) {
                        while let Some(front) = p.lag_q.front() {
                            if front.due <= now2 {
                                ready.push(p.lag_q.pop_front().unwrap());
                            } else {
                                break;
                            }
                        }
                        if let Some(front) = p.lag_q.front() {
                            more = Some(front.due);
                        } else {
                            p.lag_scheduled = false;
                        }
                    } else {
                        break;
                    }
                    for item in ready {
                        g.deliver_direct(id, item.payload);
                    }
                    match more {
                        Some(d) => next_due = d,
                        None => break,
                    }
                }
            });
        }
    }

    fn broadcast(&mut self, msg: &Value, except_id: u8) {
        let s: Arc<str> = serde_json::to_string(msg).unwrap_or_default().into();
        let ids: Vec<u8> = self.peers.keys().copied().filter(|&id| id != except_id).collect();
        for id in ids {
            self.deliver(id, LagPayload::Text(Arc::clone(&s)));
        }
    }

    fn is_bot(&self, peer: &Peer) -> bool {
        if let Some(last) = &peer.last {
            if truthy(last.get("bot")) {
                return true;
            }
        }
        if let Some(partners) = &self.partners {
            if peer.named {
                let lower = peer.name.to_ascii_lowercase();
                if partners.all_names().into_iter().any(|n| n.to_ascii_lowercase() == lower) {
                    return true;
                }
            }
        }
        false
    }

    fn host_person_id(&self) -> Option<u8> {
        let mut keys: Vec<u8> = self.peers.keys().copied().collect();
        keys.sort();
        for id in keys {
            if let Some(p) = self.peers.get(&id) {
                if p.host && p.named && !p.dead_wait && !self.is_bot(p) {
                    return Some(id);
                }
            }
        }
        None
    }

    fn can_set_rules(&self, peer_id: u8) -> bool {
        match self.host_person_id() {
            Some(host) => host == peer_id,
            None => self.peers.get(&peer_id).is_some_and(|p| p.host && !self.is_bot(p)),
        }
    }

    fn tell_decider(&mut self) {
        let now = self.host_person_id();
        let was = self.decider;
        if now == was {
            return;
        }
        self.decider = now;
        if let Some(w) = was {
            if self.peers.contains_key(&w) {
                self.send_id(w, &json!({ "t": "decides", "on": false }));
            }
        }
        if let Some(n) = now {
            self.send_id(n, &json!({ "t": "decides", "on": true }));
            let unnamed: Vec<u8> = self.peers.values()
                .filter(|p| p.host && !p.named && p.id != n)
                .map(|p| p.id).collect();
            for id in unnamed {
                self.send_id(id, &json!({ "t": "decides", "on": false }));
            }
            // The new host may have loaded before the previous host left.
            if self.peers[&n].live && self.recall_names.is_some() {
                if let Some(arc) = self.self_weak.upgrade() {
                    self.maybe_recall(&arc);
                }
            }
        }
    }

    fn take_rules(&mut self, val: Option<&Value>) -> bool {
        let Some(obj) = val.and_then(|v| v.as_object()) else { return false };
        let mut moved = false;
        if let Some(b) = obj.get("balance").and_then(|v| v.as_bool()) {
            if b != self.rules.balance {
                self.rules.balance = b;
                moved = true;
            }
        }
        if let Some(l) = obj.get("loot").and_then(|v| v.as_bool()) {
            if l != self.rules.loot {
                self.rules.loot = l;
                moved = true;
            }
        }
        if let Some(h) = obj.get("hexen").and_then(|v| v.as_bool()) {
            if h != self.rules.hexen {
                self.rules.hexen = h;
                moved = true;
            }
        }
        if moved {
            self.dirty = true;
        }
        moved
    }

    fn run_now(&self) -> Option<Value> {
        if self.founded && self.base_stamp != 0 {
            Some(json!({ "runId": self.run_id, "stamp": self.base_stamp, "by": self.base_by }))
        } else {
            None
        }
    }

    fn read_base(&self, run_id: &str) -> Option<(i64, String)> {
        let bytes = fs::read(self.run_dir(run_id).join("base.json")).ok()?;
        let v: Value = serde_json::from_slice(&bytes).ok()?;
        let stamp = v.get("stamp").and_then(|x| x.as_i64()).unwrap_or(0);
        let by = v.get("by").and_then(|x| x.as_str()).unwrap_or("").to_string();
        Some((stamp, by))
    }

    fn write_base(&self) {
        let dir = self.run_dir(&self.run_id);
        if fs::create_dir_all(&dir).is_ok() {
            let _ = fs::write(
                dir.join("base.json"),
                json!({ "stamp": self.base_stamp, "by": self.base_by }).to_string(),
            );
        }
    }

    fn run_for(&self, peer_name: &str, named: bool) -> Option<Value> {
        if named && self.entered.contains(&peer_name.to_ascii_lowercase()) {
            None
        } else {
            self.run_now()
        }
    }

    fn latest_stamp(&self, run_id: &str) -> i64 {
        let mut latest = 0i64;
        if let Ok(entries) = fs::read_dir(self.run_dir(run_id)) {
            for e in entries.flatten() {
                let s = e.file_name().to_string_lossy().to_string();
                if let Some(num) = s.strip_prefix("world@").and_then(|r| r.strip_suffix(".json")) {
                    if let Ok(n) = num.parse::<i64>() {
                        if n > latest {
                            latest = n;
                        }
                    }
                }
            }
        }
        latest
    }

    fn taken_initials(&self) -> Vec<i64> {
        let mut s = HashSet::new();
        for p in self.peers.values() {
            for &id in &p.ini {
                s.insert(id);
            }
        }
        s.into_iter().collect()
    }

    fn park_file(&self, name: &str) -> PathBuf {
        park_file_in(&self.save_dir, name)
    }

    fn home_file(&self, name: &str) -> PathBuf {
        home_file_in(&self.save_dir, name)
    }

    fn mark_parked(&self, name: &str, dropped_as: &str) {
        let file = self.park_file(name);
        if let Ok(bytes) = fs::read(&file) {
            if let Ok(mut v) = serde_json::from_slice::<Value>(&bytes) {
                if let Some(m) = v.as_object_mut() {
                    m.insert("droppedAs".to_string(), Value::String(dropped_as.to_string()));
                    let _ = write_checkpoint(&file, &v);
                }
            }
        }
    }

    fn unpark(&self, name: &str) {
        let _ = fs::remove_file(self.park_file(name));
    }

    fn keep_home(&mut self, name: &str) {
        let key = name.to_ascii_lowercase();
        let sent = self.sent_home.remove(&key);
        let file = self.park_file(name);
        if let Ok(bytes) = fs::read(&file) {
            if let Ok(mut parked) = serde_json::from_slice::<Value>(&bytes) {
                if let Some(obj) = parked.as_object_mut() {
                    if let Some(s) = sent {
                        let parked_at = obj.get("at").and_then(|x| x.as_i64()).unwrap_or(0);
                        let da = obj.get("droppedAs").and_then(|x| x.as_str()).unwrap_or("");
                        if !s.fight.is_empty() && parked_at < s.at && da != "dead" {
                            obj.insert("droppedAs".to_string(), Value::String(s.fight));
                        }
                    }
                    if write_checkpoint(&self.home_file(name), &parked).is_ok() {
                        self.unpark(name);
                    }
                }
            }
        }
    }

    fn resume_for(&self, peer: &Peer) -> Option<Value> {
        if !peer.named || peer.live { return None; }
        let bot = self.is_bot(peer);
        let parked = read_parked_in(&self.save_dir, &peer.name, bot)?;
        let run = parked["runId"].as_str()?;
        if self.founded && !run.is_empty() && run != self.run_id { return None; }
        valid_checkpoint(parked["blob"].as_str()?, run).then_some(parked)
    }

    fn deliver_owed(&mut self, peer_id: u8, name: &str) {
        let key = name.to_ascii_lowercase();
        let Some(list) = self.owed.remove(&key) else { return };
        let now = now_ms();
        for o in list {
            if now - o.at < 30 * 60 * 1000 {
                self.send_id(
                    peer_id,
                    &json!({ "t": "owed", "fight": o.fight, "actors": o.actors, "inv": o.inv }),
                );
            }
        }
    }

    //--- Lobby helpers --------------------------------------------------------

    fn people_ids(&self) -> Vec<u8> {
        let mut ids: Vec<u8> = self
            .peers
            .values()
            .filter(|p| p.named && !self.is_bot(p))
            .map(|p| p.id)
            .collect();
        ids.sort();
        ids
    }

    fn at_title(&self, p: &Peer) -> bool {
        if p.live {
            return false;
        }
        match &p.last {
            None => true,
            Some(l) => {
                let st = l.get("st").and_then(|x| x.as_str()).unwrap_or("");
                let up = truthy(l.get("up"));
                st == "title" && !up
            }
        }
    }

    fn in_line(&self, p: &Peer) -> bool {
        self.lobby_line.contains(&p.name.to_ascii_lowercase())
    }

    fn lobby_run_for(&self, p: &Peer) -> Value {
        if !self.founded {
            return serde_json::to_value(&self.lobby_run).unwrap_or(Value::Null);
        }
        match self.run_for(&p.name, p.named) {
            Some(r) => json!({
                "kind": "save",
                "runId": r["runId"],
                "stamp": r["stamp"],
            }),
            None => json!({
                "kind": "new",
                "runId": self.run_id,
            }),
        }
    }

    fn lobby_char(p: &Peer) -> i64 {
        if p.lob.pick != 0 {
            p.lob.pick
        } else {
            p.lob.has
        }
    }

    fn lobby_busy(&self) -> HashSet<i64> {
        let mut out = HashSet::new();
        for p in self.peers.values() {
            if p.live && p.has_ini {
                for &c in &p.ini {
                    out.insert(c);
                }
            } else if p.named && self.in_line(p) {
                out.insert(Self::lobby_char(p));
            }
        }
        for hold in self.lobby_held.values() {
            out.insert(hold.char_id);
        }
        out.remove(&0);
        out
    }

    fn lobby_reset(&mut self) {
        let in_line_ids: Vec<u8> = self
            .peers
            .values()
            .filter(|p| p.named && self.in_line(p))
            .map(|p| p.id)
            .collect();
        for id in in_line_ids {
            if let Some(p) = self.peers.get_mut(&id) {
                p.called_off = true;
            }
        }
        self.lobby_run = None;
        self.lobby_line.clear();
        self.hold_gen += 1;
        self.lobby_held.clear();
        for p in self.peers.values_mut() {
            p.lob.ready = false;
            p.lob.pick = 0;
            p.lob.has = 0;
        }
    }

    fn lobby_tell(&mut self) {
        let host = self.host_person_id();
        let people = self.people_ids();
        let on = people.len() >= 2 && (self.founded || host.is_some());
        let mut rows = Map::new();
        for &id in &people {
            if let Some(p) = self.peers.get(&id) {
                rows.insert(
                    id.to_string(),
                    json!({
                        "ready": p.lob.ready,
                        "pick": p.lob.pick,
                        "has": p.lob.has,
                        "away": p.lob.away,
                    }),
                );
            }
        }
        let mut line: Vec<u8> = self
            .peers
            .values()
            .filter(|p| p.named && self.in_line(p))
            .map(|p| p.id)
            .collect();
        line.sort();
        let held: Vec<i64> = self.lobby_held.values().map(|h| h.char_id).collect();
        let rows_val = Value::Object(rows);

        let all_named_ids: Vec<u8> = self
            .peers
            .values()
            .filter(|p| p.named)
            .map(|p| p.id)
            .collect();
        for id in all_named_ids {
            let run_val = {
                let p = &self.peers[&id];
                self.lobby_run_for(p)
            };
            let msg = json!({
                "t": "lobby",
                "on": on,
                "run": run_val,
                "host": host.unwrap_or(0),
                "founded": self.founded,
                "line": line,
                "held": held,
                "rows": rows_val,
            })
            .to_string();
            let same = self
                .peers
                .get(&id)
                .map(|p| p.lobby_sent == msg)
                .unwrap_or(true);
            if same {
                continue;
            }
            if let Some(p) = self.peers.get_mut(&id) {
                p.lobby_sent = msg.clone();
            }
            self.deliver(id, LagPayload::Text(msg.into()));
        }
    }

    fn who_has(&self, ch: i64, except_id: u8) -> String {
        for p in self.peers.values() {
            if p.id == except_id || !p.named {
                continue;
            }
            if p.live && p.has_ini && p.ini.contains(&ch) {
                return p.name.clone();
            }
            if !p.live && Self::lobby_char(p) == ch {
                return p.name.clone();
            }
        }
        for h in self.lobby_held.values() {
            if h.char_id == ch {
                return h.name.clone();
            }
        }
        "someone".to_string()
    }

    fn trace_as(&mut self, peer_id: u8) -> String {
        let Some(p) = self.peers.get(&peer_id) else { return String::new() };
        if self.is_bot(p) {
            return "Partner".to_string();
        }
        if !p.trace_as.is_empty() {
            return p.trace_as.clone();
        }
        let token = p.token.clone();
        let name = p.name.clone();
        let prior = if !token.is_empty() {
            self.trace_names.get(&token).cloned()
        } else {
            None
        };
        let taken = prior.as_ref().map(|pr| {
            self.peers
                .values()
                .any(|q| q.id != peer_id && q.trace_as == *pr)
        }).unwrap_or(false);
        let assigned = match (&prior, taken) {
            (Some(pr), false) => pr.clone(),
            _ => name.clone(),
        };
        if !token.is_empty() && prior.is_none() {
            self.trace_names.insert(token, name);
        }
        if let Some(pm) = self.peers.get_mut(&peer_id) {
            pm.trace_as = assigned.clone();
        }
        assigned
    }

    fn trace(&self, event: &str, who_name: Option<&str>, more: Option<Value>) {
        let Ok(file) = env::var("FH_LOBBY_TRACE") else { return };
        if file.is_empty() {
            return;
        }
        let as_name = |p: &Peer| -> String {
            if self.is_bot(p) {
                "Partner".to_string()
            } else if !p.trace_as.is_empty() {
                p.trace_as.clone()
            } else {
                p.name.clone()
            }
        };
        let mut line: Vec<String> = self
            .peers
            .values()
            .filter(|p| p.named && self.in_line(p))
            .map(as_name)
            .collect();
        for h in self.lobby_held.values() {
            let first = if !h.token.is_empty() {
                self.trace_names.get(&h.token).cloned().unwrap_or_else(|| h.name.clone())
            } else {
                h.name.clone()
            };
            line.push(first);
        }
        line.sort();
        let mut ready: Vec<String> = self
            .peers
            .values()
            .filter(|p| p.named && p.lob.ready)
            .map(as_name)
            .collect();
        ready.sort();
        let mut ins: Vec<String> = self
            .peers
            .values()
            .filter(|p| p.named && p.live)
            .map(as_name)
            .collect();
        ins.sort();
        let mut obj = Map::new();
        obj.insert("event".to_string(), json!(event));
        obj.insert("who".to_string(), json!(who_name.unwrap_or("")));
        if let Some(Value::Object(m)) = more {
            for (k, v) in m {
                obj.insert(k, v);
            }
        }
        obj.insert(
            "now".to_string(),
            json!({
                "founded": self.founded,
                "run": self.lobby_run.as_ref().map(|r| r.kind.as_str()).unwrap_or("none"),
                "line": line,
                "ready": ready,
                "ins": ins,
            }),
        );
        if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(file) {
            let _ = writeln!(f, "{}", Value::Object(obj));
        }
    }

    fn traced(&self, kind: &str, key: &str) -> bool {
        let Some(wt) = &self.writes_trace else { return false };
        if kind != wt.kind {
            return false;
        }
        if kind == "fs" {
            key.split(',').nth(1) == Some(wt.key.as_str())
        } else {
            key == wt.key
        }
    }

    fn trace_write(&self, event: &str, peer_name: &str, more: Value) {
        let Some(wt) = &self.writes_trace else { return };
        let table = match wt.kind.as_str() {
            "sw" => &self.world.sw,
            "va" => &self.world.va,
            "ss" => &self.world.ss,
            "el" => &self.world.el,
            "fs" => &self.world.fs,
            _ => return,
        };
        let room_val = if wt.kind == "fs" {
            let mut m = Map::new();
            for (k, v) in table {
                let mut parts = k.split(',');
                let floor = parts.next().unwrap_or("");
                if parts.next() == Some(wt.key.as_str()) {
                    m.insert(floor.to_string(), v.clone());
                }
            }
            Value::Object(m)
        } else {
            table.get(&wt.key).cloned().unwrap_or(json!(0))
        };
        let mut obj = Map::new();
        obj.insert("event".to_string(), json!(event));
        obj.insert("who".to_string(), json!(peer_name));
        obj.insert("room".to_string(), room_val);
        if let Value::Object(m) = more {
            for (k, v) in m {
                obj.insert(k, v);
            }
        }
        if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(&wt.file) {
            let _ = writeln!(f, "{}", Value::Object(obj));
        }
    }

    fn hold_ends(&mut self, who: &str) {
        let Some(hold) = self.lobby_held.remove(who) else { return };
        self.lobby_line.remove(who);
        self.trace("HoldEnds", Some(&hold.name), None);
    }

    fn schedule_hold_end(&self, who: &str, gen: u64, inner_arc: Option<&Arc<Mutex<Inner>>>) {
        let Some(arc) = inner_arc.cloned().or_else(|| self.self_weak.upgrade()) else { return };
        if tokio::runtime::Handle::try_current().is_err() {
            return;
        }
        let who2 = who.to_string();
        let hold_ms = env_ms("FH_LINE_HOLD", 30_000).max(1) as u64;
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(hold_ms)).await;
            let mut g = arc.lock().unwrap();
            if g.lobby_held.get(&who2).map(|h| h.gen == gen).unwrap_or(false) {
                g.hold_ends(&who2);
                g.lobby_tell();
            }
        });
    }

    fn lobby_gone(&mut self, peer_id: u8, here: bool, inner_arc: Option<&Arc<Mutex<Inner>>>) {
        let Some(p) = self.peers.get(&peer_id) else { return };
        if !p.named {
            return;
        }
        let host_id = self.host_person_id();
        let was_host = p.host && !self.is_bot(p) && (if here { host_id == Some(peer_id) } else { host_id.is_none() });
        let who = p.name.to_ascii_lowercase();
        let cancel = was_host && !self.founded;
        let in_line = self.lobby_line.contains(&who);
        let trace_who = self.trace_as(peer_id);

        if !here && !cancel && in_line {
            let p_ro = &self.peers[&peer_id];
            let ch = Self::lobby_char(p_ro);
            self.hold_gen += 1;
            let gen = self.hold_gen;
            let hold = HeldCall {
                name: p_ro.name.clone(),
                token: p_ro.token.clone(),
                char_id: ch,
                pick: p_ro.lob.pick,
                has: p_ro.lob.has,
                gen,
            };
            self.lobby_held.insert(who.clone(), hold);
            self.schedule_hold_end(&who, gen, inner_arc);
        } else {
            self.lobby_line.remove(&who);
        }
        if let Some(pm) = self.peers.get_mut(&peer_id) {
            pm.lob.ready = false;
            pm.lob.away = false;
        }
        if cancel {
            self.lobby_reset();
        }
        self.trace(if here { "GiveUp" } else { "Drop" }, Some(&trace_who), None);
    }

    fn lobby_say(&mut self, peer_id: u8, msg: &Value, inner_arc: &Arc<Mutex<Inner>>) {
        let (named, bot, peer_name, at_title_now, in_line_now, lob_snapshot) = {
            let Some(p) = self.peers.get(&peer_id) else { return };
            (
                p.named,
                self.is_bot(p),
                p.name.clone(),
                self.at_title(p),
                self.in_line(p),
                p.lob.clone(),
            )
        };
        if !named || bot {
            return;
        }
        let host_id = self.host_person_id();
        let is_host = host_id == Some(peer_id);
        let action = msg.get("do").and_then(|x| x.as_str()).unwrap_or("");
        let mut called = Vec::new();
        let not_at_title = "Your game is still running. Try again once you are back at the title.";
        let on_the_way = "Someone is already on the way in. Wait until they are in.";

        let send_no = |this: &mut Self, why: &str| {
            this.log(format!("lobby: {}'s {} refused: {}", peer_name, action, why));
            this.send_id(peer_id, &json!({ "t": "lobbyno", "do": action, "why": why }));
        };

        let others_ids: Vec<u8> = self.people_ids().into_iter().filter(|&id| id != peer_id).collect();
        let taken_msg = |this: &Self, ch: i64| -> String {
            format!("{} is taken by {}.", character_name(ch), this.who_has(ch, peer_id))
        };

        match action {
            "run" => {
                if !is_host { send_no(self, "Only the host chooses the run."); }
                else if self.founded { send_no(self, "A run is already under way."); }
                else if !self.lobby_line.is_empty() { send_no(self, on_the_way); }
                else if !at_title_now { send_no(self, not_at_title); }
                else {
                    self.lobby_reset();
                    let run = msg.get("run").and_then(|v| v.as_object());
                    let kind = run.and_then(|r| r.get("kind")).and_then(|x| x.as_str()).unwrap_or("");
                    let msg_pick = character_id(msg.get("pick"));
                    let msg_has = character_id(msg.get("has"));
                    let mut chosen_c = 0i64;
                    let mut chosen_kind = "none".to_string();
                    if kind == "new" && msg_pick != 0 {
                        self.lobby_run = Some(LobbyRun { kind: "new".to_string(), run_id: None, stamp: None, map: None });
                        if let Some(p) = self.peers.get_mut(&peer_id) {
                            p.lob.pick = msg_pick;
                        }
                        chosen_c = msg_pick;
                        chosen_kind = "new".to_string();
                    } else if kind == "save" && msg_has != 0 {
                        let raw_id = run.and_then(|r| r.get("runId")).and_then(|x| x.as_str()).unwrap_or("");
                        let clean_id: String = raw_id
                            .chars()
                            .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
                            .take(40)
                            .collect();
                        let stamp = run.and_then(|r| r.get("stamp")).and_then(|x| x.as_i64()).unwrap_or(0);
                        let map = run.and_then(|r| r.get("map")).and_then(|x| x.as_i64()).unwrap_or(0);
                        self.lobby_run = Some(LobbyRun {
                            kind: "save".to_string(),
                            run_id: Some(clean_id),
                            stamp: Some(stamp),
                            map: Some(map),
                        });
                        if let Some(p) = self.peers.get_mut(&peer_id) {
                            p.lob.has = msg_has;
                        }
                        chosen_c = msg_has;
                        chosen_kind = "save".to_string();
                    }
                    let tw = self.trace_as(peer_id);
                    self.trace("ChooseRun", Some(&tw), Some(json!({ "run": chosen_kind, "c": chosen_c })));
                }
            }
            "has" => {
                let has = character_id(msg.get("has"));
                let skip = {
                    let p = &self.peers[&peer_id];
                    has == p.lob.has || p.live || in_line_now
                        || (is_host && !self.founded && self.lobby_run.as_ref().map(|r| r.kind == "save").unwrap_or(false))
                };
                if !skip {
                    if let Some(p) = self.peers.get_mut(&peer_id) {
                        if p.lob.pick == 0 {
                            p.lob.ready = false;
                        }
                        p.lob.has = has;
                    }
                    let tw = self.trace_as(peer_id);
                    self.trace("Has", Some(&tw), Some(json!({ "c": has })));
                }
            }
            "pick" => {
                let run_val = {
                    let p = &self.peers[&peer_id];
                    self.lobby_run_for(p)
                };
                let run_kind = run_val.get("kind").and_then(|x| x.as_str()).unwrap_or("");
                if run_val.is_null() { send_no(self, "The host has not chosen the run yet."); }
                else if !at_title_now { send_no(self, not_at_title); }
                else if in_line_now { send_no(self, "You are already on your way in."); }
                else if lob_snapshot.ready { send_no(self, "You have chosen already. Choose again once the room has caught up."); }
                else if is_host && run_kind != "new" { send_no(self, "You are carrying your save on, so you come in as who it is."); }
                else {
                    let want = character_id(msg.get("pick"));
                    if want == 0 && is_host {
                        send_no(self, "Choose a character.");
                    } else {
                        let busy = self.lobby_busy();
                        let conflict = want != 0
                            && (others_ids.iter().any(|&oid| Self::lobby_char(&self.peers[&oid]) == want)
                                || busy.contains(&want));
                        if conflict {
                            let wmsg = taken_msg(self, want);
                            send_no(self, &wmsg);
                        } else {
                            if let Some(p) = self.peers.get_mut(&peer_id) {
                                p.lob.pick = want;
                            }
                            let tw = self.trace_as(peer_id);
                            self.trace("Pick", Some(&tw), Some(json!({ "c": want })));
                        }
                    }
                }
            }
            "ready" => {
                if !is_host {
                    let on = truthy(msg.get("on"));
                    if !on {
                        if lob_snapshot.ready && !in_line_now {
                            if !at_title_now {
                                send_no(self, not_at_title);
                            } else {
                                if let Some(p) = self.peers.get_mut(&peer_id) {
                                    p.lob.ready = false;
                                }
                                let tw = self.trace_as(peer_id);
                                self.trace("Unready", Some(&tw), None);
                            }
                        }
                    } else if !lob_snapshot.ready {
                        let as_picked = match msg.get("pick") {
                            None => true,
                            Some(pv) => character_id(Some(pv)) == lob_snapshot.pick,
                        };
                        if as_picked {
                            let mine = Self::lobby_char(&self.peers[&peer_id]);
                            if lob_snapshot.away { send_no(self, "You were away. Press any key and try again."); }
                            else if self.founded { send_no(self, "The run is already under way: join it instead."); }
                            else if !self.lobby_line.is_empty() { send_no(self, on_the_way); }
                            else if self.lobby_run.is_none() { send_no(self, "The host has not chosen the run yet."); }
                            else if !at_title_now { send_no(self, not_at_title); }
                            else if mine == 0 { send_no(self, "Choose who you come in as first."); }
                            else {
                                let conflict = others_ids.iter().any(|&oid| {
                                    let op = &self.peers[&oid];
                                    (Some(oid) == host_id || op.lob.ready) && Self::lobby_char(op) == mine
                                });
                                if conflict {
                                    let wmsg = taken_msg(self, mine);
                                    send_no(self, &wmsg);
                                } else {
                                    if let Some(p) = self.peers.get_mut(&peer_id) {
                                        p.lob.ready = true;
                                    }
                                    let tw = self.trace_as(peer_id);
                                    self.trace("Ready", Some(&tw), None);
                                }
                            }
                        }
                    }
                }
            }
            "away" => {
                let on = truthy(msg.get("on"));
                if !on {
                    if lob_snapshot.away {
                        if let Some(p) = self.peers.get_mut(&peer_id) {
                            p.lob.away = false;
                        }
                        let tw = self.trace_as(peer_id);
                        self.trace("Back", Some(&tw), None);
                    }
                } else if !is_host && !lob_snapshot.away && !lob_snapshot.ready && at_title_now {
                    if let Some(p) = self.peers.get_mut(&peer_id) {
                        p.lob.away = true;
                    }
                    let tw = self.trace_as(peer_id);
                    self.trace("GoAway", Some(&tw), None);
                }
            }
            "start" => {
                let my_char = Self::lobby_char(&self.peers[&peer_id]);
                if !is_host { send_no(self, "Only the host starts the run."); }
                else if self.founded { send_no(self, "The run is already under way."); }
                else if !self.lobby_line.is_empty() { send_no(self, on_the_way); }
                else if self.lobby_run.is_none() { send_no(self, "Choose the run first."); }
                else if !at_title_now { send_no(self, not_at_title); }
                else if my_char == 0 { send_no(self, "Choose who you come in as first."); }
                else {
                    let waiting: Vec<(u8, String)> = others_ids
                        .iter()
                        .filter_map(|&oid| {
                            let op = &self.peers[&oid];
                            if self.at_title(op) && !op.lob.away && !op.lob.ready {
                                Some((oid, op.name.clone()))
                            } else {
                                None
                            }
                        })
                        .collect();
                    if !waiting.is_empty() {
                        let names: Vec<String> = waiting.into_iter().map(|(_, n)| n).collect();
                        send_no(self, &format!("Waiting on {} to choose who they come in as.", names.join(" and ")));
                    } else {
                        called.push(peer_id);
                        for &oid in &others_ids {
                            if self.peers[&oid].lob.ready {
                                called.push(oid);
                            }
                        }
                        for &cid in &called {
                            let ln = self.peers[&cid].name.to_ascii_lowercase();
                            self.lobby_line.insert(ln);
                        }
                        let tw = self.trace_as(peer_id);
                        self.trace("Start", Some(&tw), None);
                    }
                }
            }
            "join" => {
                if !in_line_now {
                    let as_picked = match msg.get("pick") {
                        None => true,
                        Some(pv) => character_id(Some(pv)) == lob_snapshot.pick,
                    };
                    if as_picked {
                        let mine = Self::lobby_char(&self.peers[&peer_id]);
                        let busy = self.lobby_busy();
                        if !self.founded { send_no(self, "The run has not started yet."); }
                        else if !at_title_now { send_no(self, not_at_title); }
                        else if lob_snapshot.away { send_no(self, "You were away. Press any key and try again."); }
                        else if mine == 0 { send_no(self, "Choose who you come in as first."); }
                        else if busy.contains(&mine) {
                            let wmsg = taken_msg(self, mine);
                            send_no(self, &wmsg);
                        } else {
                            self.lobby_line.insert(peer_name.to_ascii_lowercase());
                            let tw = self.trace_as(peer_id);
                            self.trace("Join", Some(&tw), None);
                            called.push(peer_id);
                        }
                    }
                }
            }
            "claim" => {
                let run_val = {
                    let p = &self.peers[&peer_id];
                    self.lobby_run_for(p)
                };
                if run_val.is_null() { send_no(self, "The host has not chosen the run yet."); }
                else if !at_title_now { send_no(self, not_at_title); }
                else if in_line_now { send_no(self, "You are already on your way in."); }
                else if lob_snapshot.away { send_no(self, "You were away. Press any key and try again."); }
                else if !is_host && lob_snapshot.ready { send_no(self, "Unready first."); }
                else {
                    let want_pick = character_id(msg.get("pick"));
                    let want_has = character_id(msg.get("has"));
                    let want = if want_pick != 0 { want_pick } else { want_has };
                    let run_kind = run_val.get("kind").and_then(|x| x.as_str()).unwrap_or("");
                    if want == 0 { send_no(self, "Choose a character."); }
                    else if is_host && !self.founded && (run_kind != "new" || want_pick == 0) {
                        send_no(self, "You are carrying your save on, so you come in as who it is.");
                    } else if truthy(msg.get("join")) || self.founded {
                        if !self.founded {
                            send_no(self, "The run has not started yet.");
                        } else if self.lobby_busy().contains(&want) {
                            let wmsg = taken_msg(self, want);
                            send_no(self, &wmsg);
                        } else {
                            if let Some(p) = self.peers.get_mut(&peer_id) {
                                p.lob.pick = want_pick;
                                if want_pick == 0 {
                                    p.lob.has = want_has;
                                }
                                p.lob.ready = false;
                            }
                            self.lobby_line.insert(peer_name.to_ascii_lowercase());
                            let tw = self.trace_as(peer_id);
                            self.trace("ClaimJoin", Some(&tw), Some(json!({ "p": want_pick, "h": if want_pick != 0 { 0 } else { want_has } })));
                            called.push(peer_id);
                        }
                    } else if !self.lobby_line.is_empty() {
                        send_no(self, on_the_way);
                    } else {
                        let busy = self.lobby_busy();
                        let conflict = others_ids.iter().any(|&oid| {
                            let op = &self.peers[&oid];
                            (Some(oid) == host_id || op.lob.ready) && Self::lobby_char(op) == want
                        }) || busy.contains(&want);
                        if conflict {
                            let wmsg = taken_msg(self, want);
                            send_no(self, &wmsg);
                        } else {
                            if let Some(p) = self.peers.get_mut(&peer_id) {
                                p.lob.pick = want_pick;
                                if want_pick == 0 {
                                    p.lob.has = want_has;
                                }
                                p.lob.ready = !is_host;
                            }
                            let tw = self.trace_as(peer_id);
                            self.trace("Claim", Some(&tw), Some(json!({ "p": want_pick, "h": if want_pick != 0 { 0 } else { want_has } })));
                        }
                    }
                }
            }
            "leave" => {
                let is_live = self.peers.get(&peer_id).map(|p| p.live).unwrap_or(false);
                if in_line_now && !is_live {
                    self.lobby_gone(peer_id, true, Some(inner_arc));
                }
            }
            _ => {}
        }
        self.lobby_tell();
        for id in called {
            let who = self.trace_as(id);
            self.trace("BeginLoad", Some(&who), None);
            let lob = &self.peers[&id].lob;
            let go = json!({ "t": "go", "pick": lob.pick, "has": if lob.pick == 0 { lob.has } else { 0 } });
            self.send_id(id, &go);
        }
    }

    fn assign_owner(&mut self, map_id: i64) {
        if let Some(&cur_id) = self.map_owners.get(&map_id) {
            if let Some(cur) = self.peers.get(&cur_id) {
                if cur.map_id == map_id && cur.can_own {
                    return;
                }
            }
        }
        let mut candidates: Vec<u8> = self
            .peers
            .values()
            .filter(|p| p.map_id == map_id && p.can_own)
            .map(|p| p.id)
            .collect();
        candidates.sort();
        let id = candidates.into_iter().next().unwrap_or(0);
        if self.map_owners.get(&map_id).copied().unwrap_or(0) == id && id == 0 {
            if !self.map_owners.contains_key(&map_id) {
                return;
            }
        }
        if id != 0 {
            if self.map_owners.get(&map_id).copied() == Some(id) {
                return;
            }
            self.map_owners.insert(map_id, id);
        } else {
            self.map_owners.remove(&map_id);
        }
        self.broadcast(&json!({ "t": "owner", "mapId": map_id, "id": id }), 0);
    }

    fn leave_map(&mut self, peer_id: u8) {
        let map_id = {
            let Some(p) = self.peers.get_mut(&peer_id) else { return };
            let m = p.map_id;
            p.map_id = 0;
            p.can_own = false;
            m
        };
        if map_id != 0 {
            self.assign_owner(map_id);
        }
    }

    fn leave_world(&mut self, peer_id: u8) {
        if let Some(p) = self.peers.get_mut(&peer_id) {
            p.live = false;
            p.park_upload = None;
            p.ini.clear();
            p.has_ini = false;
        }
        if !self.peers.values().any(|p| p.live) {
            self.persist();
            if self.founded {
                self.broadcast(&json!({ "t": "runover" }), 0);
                self.lobby_reset();
            }
            self.founded = false;
        }
    }

    fn recall_holds(&self, name: &str, named: bool) -> bool {
        let Some(names) = &self.recall_names else { return false };
        if !named {
            return false;
        }
        let want = name.to_ascii_lowercase();
        names.iter().any(|n| n.to_ascii_lowercase() == want)
    }

    fn end_with_partners(&mut self, peer_id: u8, peer_is_bot: bool) {
        if self.partners.is_none() || peer_is_bot {
            return;
        }
        if self.peers.values().any(|p| p.id != peer_id && p.live && !self.is_bot(p)) {
            return;
        }
        let names = self.partners.as_ref().unwrap().names();
        if names.is_empty() {
            return;
        }
        self.recall_names = Some(names.clone());
        self.recall_run_id = self.run_id.clone();
        let mut to_leave_map = Vec::new();
        for p in self.peers.values_mut() {
            if !p.live || p.id == peer_id {
                continue;
            }
            let pname = p.name.to_ascii_lowercase();
            if !names.iter().any(|n| n.to_ascii_lowercase() == pname) {
                continue;
            }
            p.live = false;
            p.park_upload = None;
            p.ini.clear();
            p.has_ini = false;
            to_leave_map.push(p.id);
        }
        for mid in to_leave_map {
            self.leave_map(mid);
        }
        let partners = self.partners.as_ref().unwrap().clone();
        for n in names {
            partners.stop(Some(&n));
        }
    }

    fn maybe_recall(&mut self, inner_arc: &Arc<Mutex<Inner>>) {
        let Some(names) = self.recall_names.clone() else { return };
        let Some(partners) = self.partners.clone() else { return };
        if !self.founded {
            return;
        }
        let Some(host_id) = self.host_person_id() else { return };
        if !self.peers.get(&host_id).map(|p| p.live).unwrap_or(false) {
            return;
        }
        let still_here = names.iter().any(|n| {
            let lower = n.to_ascii_lowercase();
            partners.is_leaving(n)
                || partners.is_running(n)
                || self.peers.values().any(|p| p.named && p.name.to_ascii_lowercase() == lower)
        });
        if still_here {
            if !self.recall_pending && tokio::runtime::Handle::try_current().is_ok() {
                self.recall_pending = true;
                let arc = inner_arc.clone();
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(200)).await;
                    let mut g = arc.lock().unwrap();
                    g.recall_pending = false;
                    g.maybe_recall(&arc);
                });
            }
            return;
        }
        self.recall_names = None;
        let run_mismatch = self.run_id != self.recall_run_id;
        self.recall_run_id.clear();
        if run_mismatch {
            for n in &names {
                self.unpark(n);
            }
        }
        let mut taken: HashSet<String> = self
            .peers
            .values()
            .filter(|p| p.named)
            .map(|p| p.name.to_ascii_lowercase())
            .collect();
        let ini = self.taken_initials();
        for _ in 0..names.len() {
            partners.start(&taken, &ini);
            for n in partners.names() {
                taken.insert(n.to_ascii_lowercase());
            }
        }
    }

    fn went_to_title(&mut self, peer_id: u8) {
        let Some((was, is_bot, pname, named)) = self.peers.get(&peer_id).map(|p| {
            (p.live, self.is_bot(p), p.name.clone(), p.named)
        }) else { return };
        if !is_bot {
            self.end_with_partners(peer_id, is_bot);
        }
        let key = pname.to_ascii_lowercase();
        let sent = self.sent_home.contains_key(&key);
        if self.recall_holds(&pname, named) {
            // kept to recall with run
        } else if sent {
            self.keep_home(&pname);
        } else {
            self.unpark(&pname);
        }
        self.leave_world(peer_id);
        let tw = self.trace_as(peer_id);
        if was && is_bot {
            self.trace("Drop", Some(&tw), None);
            self.trace("Connect", Some(&tw), None);
        } else if was {
            self.trace("BackToTitle", Some(&tw), None);
        }
        self.lobby_tell();
    }

    fn drop_inner(&mut self, peer_id: u8, why: &str) {
        let Some(peer) = self.peers.remove(&peer_id) else { return };
        self.trace_write("Breaks", &peer.name, json!({}));
        self.log(format!(
            "player {} ({}) left: {}",
            peer.id,
            peer.name,
            if why.is_empty() { "dropped" } else { why }
        ));
        let now = now_ms();
        self.freed_at.insert(peer.id, now);
        let st = peer
            .last
            .as_ref()
            .and_then(|l| l.get("st"))
            .and_then(|x| x.as_str())
            .unwrap_or("");
        if peer.named && (st == "battle" || st == "dead") {
            let br = peer
                .last
                .as_ref()
                .and_then(|l| l.get("br"))
                .and_then(|x| x.as_str())
                .unwrap_or("");
            let da = if st == "dead" {
                "dead"
            } else if br == "g" {
                "guest"
            } else {
                "owner"
            };
            self.mark_parked(&peer.name, da);
        }
        let recall = self.recall_holds(&peer.name, peer.named);
        if peer.named && self.sent_home.contains_key(&peer.name.to_ascii_lowercase()) && !recall {
            self.keep_home(&peer.name);
        }
        if peer.map_id != 0 {
            self.assign_owner(peer.map_id);
        }
        if peer.live && !self.peers.values().any(|p| p.live) {
            self.persist();
            if self.founded {
                self.broadcast(&json!({ "t": "runover" }), 0);
                self.lobby_reset();
            }
            self.founded = false;
        }

        // Handle drop in lobby
        let bot = truthy(peer.last.as_ref().and_then(|l| l.get("bot")))
            || self
                .partners
                .as_ref()
                .map(|pt| peer.named && pt.all_names().into_iter().any(|n| n.eq_ignore_ascii_case(&peer.name)))
                .unwrap_or(false);
        if peer.named {
            let host_id = self.host_person_id();
            let was_host = peer.host && !bot && host_id.is_none();
            let who = peer.name.to_ascii_lowercase();
            let cancel = was_host && !self.founded;
            let in_line = self.lobby_line.contains(&who);
            let trace_who = if bot {
                "Partner".to_string()
            } else if !peer.trace_as.is_empty() {
                peer.trace_as.clone()
            } else {
                peer.name.clone()
            };
            if !cancel && in_line {
                let ch = Self::lobby_char(&peer);
                self.hold_gen += 1;
                let gen = self.hold_gen;
                self.lobby_held.insert(
                    who.clone(),
                    HeldCall {
                        name: peer.name.clone(),
                        token: peer.token.clone(),
                        char_id: ch,
                        pick: peer.lob.pick,
                        has: peer.lob.has,
                        gen,
                    },
                );
                self.schedule_hold_end(&who, gen, None);
            } else {
                self.lobby_line.remove(&who);
            }
            if cancel {
                self.lobby_reset();
            }
            self.trace("Drop", Some(&trace_who), None);
        }

        self.broadcast(&json!({ "t": "leave", "id": peer.id }), 0);

        if peer.named && !peer.token.is_empty() {
            let back_id = self
                .peers
                .values()
                .find(|p| p.named && p.token == peer.token && peer.heard < p.at)
                .map(|p| p.id);
            if let Some(bid) = back_id {
                let bname = self.peers[&bid].name.clone();
                if !bname.eq_ignore_ascii_case(&peer.name) {
                    self.broadcast(&json!({ "t": "was", "id": bid, "was": peer.id, "name": bname }), 0);
                }
            } else {
                self.gone_tabs.retain(|_, g| now - g.at <= 300_000);
                self.gone_tabs.insert(
                    peer.token.clone(),
                    GoneTab {
                        id: peer.id,
                        name: peer.name.clone(),
                        at: now,
                    },
                );
            }
        }
        self.tell_decider();
        self.lobby_tell();
    }

    fn on_message(&mut self, peer_id: u8, t: &str, msg: Value, inner_arc: &Arc<Mutex<Inner>>) {
        match t {
            "name" => {
                let raw_name = msg.get("name").and_then(|x| x.as_str()).unwrap_or("");
                let clean: String = raw_name
                    .chars()
                    .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | ' ' | '-' | '\''))
                    .collect();
                let name: String = clean.trim().chars().take(16).collect();
                if name.is_empty() {
                    return;
                }
                let token: String = msg
                    .get("token")
                    .and_then(|x| x.as_str())
                    .unwrap_or("")
                    .chars()
                    .take(40)
                    .collect();
                let clash_id = self
                    .peers
                    .values()
                    .find(|p| p.id != peer_id && p.named && p.name.eq_ignore_ascii_case(&name))
                    .map(|p| p.id);
                if let Some(cid) = clash_id {
                    let clash_tok = self.peers[&cid].token.clone();
                    if token.is_empty() || clash_tok != token {
                        self.send_id(peer_id, &json!({ "t": "nametaken", "name": name }));
                        return;
                    }
                    self.send_id(
                        cid,
                        &json!({ "t": "replaced" }),
                    );
                    if let Some(cp) = self.peers.get(&cid) {
                        let _ = cp.tx.send(OutMsg::Close(4003, "replaced".to_string()));
                    }
                    self.drop_inner(cid, "its own tab came back");
                }

                let fresh = !self.peers[&peer_id].named;
                let was_lower = if fresh {
                    String::new()
                } else {
                    self.peers[&peer_id].name.to_ascii_lowercase()
                };
                let name_lower = name.to_ascii_lowercase();
                let called_flag = truthy(msg.get("called"));
                if let Some(hold) = self.lobby_held.get(&name_lower) {
                    if fresh && called_flag && !token.is_empty() && hold.token == token {
                        let hold_owned = self.lobby_held.remove(&name_lower).unwrap();
                        if let Some(p) = self.peers.get_mut(&peer_id) {
                            p.lob.pick = hold_owned.pick;
                            p.lob.has = hold_owned.has;
                        }
                    } else {
                        self.hold_ends(&name_lower);
                    }
                }
                if !was_lower.is_empty() && was_lower != name_lower {
                    if self.lobby_line.remove(&was_lower) {
                        self.lobby_line.insert(name_lower.clone());
                    }
                    if self.entered.contains(&was_lower) {
                        self.entered.insert(name_lower.clone());
                    }
                }
                if let Some(p) = self.peers.get_mut(&peer_id) {
                    if p.name != name { p.park_upload = None; }
                    p.name = name.clone();
                    p.named = true;
                    p.token = token.clone();
                }
                self.broadcast(&json!({ "t": "name", "id": peer_id, "name": name }), 0);
                if fresh && !token.is_empty() {
                    if let Some(gone) = self.gone_tabs.remove(&token) {
                        if !gone.name.eq_ignore_ascii_case(&name) {
                            self.broadcast(
                                &json!({ "t": "was", "id": peer_id, "was": gone.id, "name": name }),
                                0,
                            );
                        }
                    }
                }
                let run_val = self.run_for(&name, true);
                let decides = self.host_person_id() == Some(peer_id);
                self.send_id(
                    peer_id,
                    &json!({ "t": "nameok", "name": name, "run": run_val, "decides": decides }),
                );
                if fresh {
                    let tw = self.trace_as(peer_id);
                    self.trace("Connect", Some(&tw), None);
                }
                self.lobby_tell();
            }
            "map" => {
                let map_id = msg.get("mapId").and_then(|x| x.as_i64()).unwrap_or(0);
                let can_own = truthy(msg.get("canOwn"));
                let old_map = self.peers[&peer_id].map_id;
                if old_map != map_id {
                    self.leave_map(peer_id);
                }
                if let Some(p) = self.peers.get_mut(&peer_id) {
                    p.map_id = map_id;
                    p.can_own = can_own;
                }
                if map_id != 0 {
                    self.assign_owner(map_id);
                    let owner = self.map_owners.get(&map_id).copied().unwrap_or(0);
                    self.send_id(peer_id, &json!({ "t": "owner", "mapId": map_id, "id": owner }));
                }
            }
            "world?" => {
                let p_snap = &self.peers[&peer_id];
                let who = p_snap.name.to_ascii_lowercase();
                let peer_name = p_snap.name.clone();
                let is_bot = self.is_bot(p_snap);
                let called_off = p_snap.called_off;
                let how_raw = msg.get("how").and_then(|x| x.as_str()).unwrap_or("new");
                let how = match how_raw {
                    "new" | "load" | "park" | "again" => how_raw,
                    _ => "new",
                };
                if is_bot && !self.lobby_line.is_empty() {
                    let by = self.lobby_line.iter().next().cloned().unwrap_or_default();
                    self.send_id(peer_id, &json!({ "t": "worldhost", "by": by }));
                    return;
                }
                let lead = truthy(msg.get("lead"));
                if is_bot && !self.founded && !lead {
                    self.send_id(peer_id, &json!({ "t": "worldhost", "by": "a player" }));
                    return;
                }
                if called_off && !self.founded {
                    self.send_id(peer_id, &json!({ "t": "worldhost", "by": "the host" }));
                    return;
                }
                if how == "new" {
                    let ending_ids: Vec<u8> = self
                        .peers
                        .values()
                        .filter(|p| {
                            p.id != peer_id
                                && p.live
                                && p.last.as_ref().and_then(|l| l.get("m")).and_then(|m| m.as_i64()) == Some(86)
                        })
                        .map(|p| p.id)
                        .collect();
                    for eid in ending_ids {
                        self.leave_world(eid);
                    }
                }
                let ini: Vec<i64> = msg
                    .get("ini")
                    .and_then(|x| x.as_array())
                    .map(|a| a.iter().filter_map(|v| v.as_i64()).take(8).collect())
                    .unwrap_or_default();
                let called = self.in_line(&self.peers[&peer_id]);
                let twin = self
                    .peers
                    .values()
                    .find(|p| {
                        p.id != peer_id
                            && p.named
                            && if p.live && p.has_ini {
                                p.ini.iter().any(|c| ini.contains(c))
                            } else {
                                !called && self.in_line(p) && ini.contains(&Self::lobby_char(p))
                            }
                    })
                    .map(|p| p.name.clone())
                    .or_else(|| {
                        if !called {
                            self.lobby_held
                                .values()
                                .find(|h| ini.contains(&h.char_id))
                                .map(|h| h.name.clone())
                        } else {
                            None
                        }
                    });
                if let Some(tname) = twin {
                    self.send_id(peer_id, &json!({ "t": "worldclash", "name": tname }));
                    return;
                }
                let msg_run_id = msg.get("runId").and_then(|x| x.as_str()).unwrap_or("");
                let other = self.founded
                    && if how == "load" {
                        msg_run_id != self.run_id
                    } else {
                        !msg_run_id.is_empty() && msg_run_id != self.run_id
                    };
                if other && is_bot {
                    let rid = self.run_id.clone();
                    self.send_id(peer_id, &json!({ "t": "worldbusy", "runId": rid }));
                    return;
                }
                if other && how == "park" {
                    let rid = self.run_id.clone();
                    self.send_id(peer_id, &json!({ "t": "worldbusy", "runId": rid }));
                    return;
                }
                if self.founded && how == "load" && !msg_run_id.is_empty() && msg_run_id == self.run_id && self.entered.contains(&who) {
                    let others: Vec<String> = self
                        .peers
                        .values()
                        .filter(|p| p.live && p.id != peer_id)
                        .map(|p| p.name.clone())
                        .collect();
                    self.send_id(peer_id, &json!({ "t": "worldstale", "others": others }));
                    return;
                }
                let mut behind = false;
                let stamp = msg.get("stamp").and_then(|x| x.as_i64()).unwrap_or(0);
                if self.founded && how == "load" && !other && !msg_run_id.is_empty() && self.base_stamp != 0 && stamp != self.base_stamp {
                    let have: Vec<i64> = msg
                        .get("have")
                        .and_then(|x| x.as_array())
                        .map(|a| a.iter().filter_map(|v| v.as_i64()).collect())
                        .unwrap_or_default();
                    let swap = have.contains(&self.base_stamp);
                    if swap || stamp > self.base_stamp {
                        let rid = self.run_id.clone();
                        let bs = self.base_stamp;
                        let bb = self.base_by.clone();
                        self.send_id(peer_id, &json!({ "t": "worldwhen", "runId": rid, "stamp": bs, "by": bb, "swap": swap }));
                        return;
                    }
                    behind = true;
                }
                if !self.founded && how == "load" && truthy(msg.get("dead")) {
                    if let Some(pm) = self.peers.get_mut(&peer_id) {
                        pm.dead_wait = true;
                    }
                    self.send_id(peer_id, &json!({ "t": "worldwait" }));
                    return;
                }
                if !self.founded {
                    let host_id = self.host_person_id().or_else(|| self.peers.values()
                        .find(|p| p.host && !p.dead_wait && !self.is_bot(p)).map(|p| p.id));
                    if let Some(hid) = host_id {
                        let p_ref = &self.peers[&peer_id];
                        if hid != peer_id && (!p_ref.host || is_bot) {
                            let host = &self.peers[&hid];
                            let host_name = if host.named { host.name.clone() } else { "the host".into() };
                            let host_in_line = host.named && self.in_line(host);
                            let now = now_ms();
                            let host_wait = env_ms("FH_HOST_WAIT", 120_000);
                            let pm = self.peers.get_mut(&peer_id).unwrap();
                            if pm.host_wait_since == 0 || now - pm.host_wait_last > 15_000 {
                                pm.host_wait_since = now;
                            }
                            pm.host_wait_last = now;
                            let elapsed = now - pm.host_wait_since;
                            if elapsed < host_wait || host_in_line {
                                self.send_id(peer_id, &json!({ "t": "worldhost", "by": host_name }));
                                return;
                            }
                        }
                    }
                }

                let mut mode = "join";
                let mut newer = 0i64;
                let mut founded_now = false;
                if self.founded && how == "again" && self.entered.contains(&who) && msg_run_id == self.run_id {
                    mode = "again";
                }
                if !self.founded {
                    mode = "found";
                    self.entered.clear();
                    let saved = if !msg_run_id.is_empty() {
                        self.read_world(msg_run_id, stamp)
                    } else {
                        None
                    };
                    let carried = !msg_run_id.is_empty() && (saved.is_some() || how == "load");
                    let kept = if carried && how != "load" && how != "new" {
                        self.read_base(msg_run_id)
                    } else {
                        None
                    };
                    self.base_stamp = if carried && how == "load" {
                        stamp
                    } else {
                        kept.as_ref().map(|k| k.0).unwrap_or(0)
                    };
                    self.base_by = kept
                        .and_then(|k| if k.1.is_empty() { None } else { Some(k.1) })
                        .unwrap_or_else(|| peer_name.clone());
                    let latest = if self.base_stamp != 0 {
                        self.latest_stamp(msg_run_id)
                    } else {
                        0
                    };
                    if latest > self.base_stamp {
                        newer = latest;
                    }
                    self.persist();
                    self.run_id = if carried {
                        msg_run_id.to_string()
                    } else {
                        let mut bytes = [0u8; 6];
                        rand::rng().fill_bytes(&mut bytes);
                        hex::encode(bytes)
                    };
                    self.world = saved.unwrap_or_default();
                    if let Some(r) = &self.world.rules {
                        self.rules = r.clone();
                    }
                    self.world.rules = Some(self.rules.clone());
                    self.founded = true;
                    self.dirty = true;
                    founded_now = true;
                    if carried && how == "load" {
                        self.write_base();
                    }
                }

                self.lobby_line.remove(&who);
                if founded_now && !called {
                    self.lobby_reset();
                } else if founded_now {
                    self.lobby_run = None;
                }
                if !self.peers[&peer_id].live && matches!(how, "new" | "load") {
                    self.unpark(&peer_name);
                }
                if let Some(p) = self.peers.get_mut(&peer_id) {
                    p.lob.ready = false;
                    p.live = true;
                    p.has_ini = !ini.is_empty();
                    p.ini = ini.clone();
                    p.dead_wait = false;
                    p.host_wait_since = 0;
                }
                let tw = self.trace_as(peer_id);
                let first_c = ini.first().copied().unwrap_or(0);
                self.trace("Arrive", Some(&tw), Some(json!({ "c": first_c })));
                self.entered.insert(who);
                if self.host_person_id() == Some(peer_id) && self.take_rules(msg.get("rules")) {
                    self.world.rules = Some(self.rules.clone());
                    let r = self.rules.clone();
                    self.broadcast(&json!({ "t": "rules", "rules": r }), peer_id);
                }
                let reply = json!({
                    "t": "world",
                    "runId": self.run_id,
                    "world": self.world,
                    "founded": founded_now,
                    "mode": mode,
                    "stamp": self.base_stamp,
                    "by": self.base_by,
                    "behind": behind,
                    "other": other,
                    "newer": newer,
                    "rules": self.rules,
                });
                self.send_id(peer_id, &reply);
                if other {
                    let clean_id: String = msg_run_id.chars().take(40).collect();
                    self.log(format!("{} brought a character from another run ({}) into this one", peer_name, clean_id));
                }
                self.trace_write("Asked", &peer_name, json!({ "mode": mode }));
                if founded_now {
                    let other_ids: Vec<(u8, String, bool)> = self
                        .peers
                        .values()
                        .filter(|p| p.id != peer_id)
                        .map(|p| (p.id, p.name.clone(), p.named))
                        .collect();
                    for (oid, oname, onamed) in other_ids {
                        let r = self.run_for(&oname, onamed);
                        self.send_id(oid, &json!({ "t": "run", "run": r }));
                    }
                }
                self.deliver_owed(peer_id, &peer_name);
                if self.host_person_id() == Some(peer_id) {
                    self.maybe_recall(inner_arc);
                }
                self.lobby_tell();
            }
            "lobby" => {
                self.lobby_say(peer_id, &msg, inner_arc);
            }
            "rules" => {
                if self.can_set_rules(peer_id) && self.take_rules(msg.get("rules")) {
                    self.world.rules = Some(self.rules.clone());
                    let r = self.rules.clone();
                    self.broadcast(&json!({ "t": "rules", "rules": r }), 0);
                }
            }
            "p" => {
                let st = msg.get("st").and_then(|x| x.as_str()).unwrap_or("").to_string();
                let up = truthy(msg.get("up"));
                let alone = truthy(msg.get("alone"));
                let now = now_ms();
                let mut went_ghost = false;
                let mut drop_line = false;
                let mut pname_copy = String::new();
                if let Some(p) = self.peers.get_mut(&peer_id) {
                    p.last = Some(msg.clone());
                    pname_copy = p.name.clone();
                    if p.live && st == "title" {
                        if p.title_since == 0 {
                            p.title_since = now;
                        } else if now - p.title_since > env_ms("FH_TITLE_GHOST", 10_000) {
                            p.title_since = 0;
                            went_ghost = true;
                        }
                    } else {
                        p.title_since = 0;
                    }
                }
                if went_ghost {
                    self.log(format!("player {} ({}) said title while in the run; out of it", peer_id, pname_copy));
                    self.went_to_title(peer_id);
                }
                let in_line_now = {
                    let p = &self.peers[&peer_id];
                    p.named && !p.live && st == "title" && (!up || alone) && self.in_line(p)
                };
                if in_line_now {
                    let p = self.peers.get_mut(&peer_id).unwrap();
                    if p.line_since == 0 {
                        p.line_since = now;
                    } else if now - p.line_since > env_ms("FH_LINE_TITLE", 15_000) {
                        p.line_since = 0;
                        drop_line = true;
                    }
                } else if let Some(p) = self.peers.get_mut(&peer_id) {
                    p.line_since = 0;
                }
                if drop_line {
                    self.log(format!("player {} ({}) was called in and stayed at the title; no longer waited for", peer_id, pname_copy));
                    self.lobby_gone(peer_id, true, Some(inner_arc));
                    self.lobby_tell();
                }
                if st == "title" && !up {
                    if let Some(p) = self.peers.get_mut(&peer_id) {
                        p.called_off = false;
                    }
                }
                self.broadcast(&msg, peer_id);
            }
            "partner" => {
                let partner_mgr = self.partners.clone();
                let is_host_flag = self.peers[&peer_id].host;
                if partner_mgr.is_none() {
                    self.send_id(peer_id, &json!({ "t": "partnernote", "text": "AI partners are not available on this server." }));
                    return;
                }
                if !is_host_flag {
                    self.send_id(peer_id, &json!({ "t": "partnernote", "text": "Only the player hosting the game can call an AI partner." }));
                    return;
                }
                if let Some(names) = &self.recall_names {
                    let txt = if names.len() > 1 {
                        "Your partners are on the way back."
                    } else {
                        "Your partner is on the way back."
                    };
                    self.send_id(peer_id, &json!({ "t": "partnernote", "text": txt }));
                    return;
                }
                let partners = partner_mgr.unwrap();
                let toggle = truthy(msg.get("toggle"));
                let on = if toggle {
                    partners.names().is_empty()
                } else {
                    truthy(msg.get("on"))
                };
                if !on {
                    let target = partners.names().pop();
                    if let Some(tname) = &target {
                        let fight = self
                            .peers
                            .values()
                            .find(|p| p.named && p.name.eq_ignore_ascii_case(tname))
                            .and_then(|p| p.last.as_ref())
                            .and_then(|l| {
                                if l.get("st").and_then(|x| x.as_str()) == Some("battle") {
                                    Some(if l.get("br").and_then(|x| x.as_str()) == Some("g") {
                                        "guest".to_string()
                                    } else {
                                        "owner".to_string()
                                    })
                                } else {
                                    None
                                }
                            })
                            .unwrap_or_default();
                        self.sent_home.insert(tname.to_ascii_lowercase(), SentHomeInfo { at: now_ms(), fight });
                    }
                    let gone = partners.stop(target.as_deref());
                    let text = if let Some(g) = gone {
                        format!("{} is going home.", g)
                    } else {
                        "There is no AI partner here to send home.".to_string()
                    };
                    self.send_id(peer_id, &json!({ "t": "partnernote", "text": text }));
                    return;
                }

                let all_p: HashSet<String> = partners.all_names().into_iter().map(|n| n.to_ascii_lowercase()).collect();
                let mut taken = HashSet::new();
                let mut people_count = 0usize;
                for p in self.peers.values() {
                    if p.named {
                        let l = p.name.to_ascii_lowercase();
                        taken.insert(l.clone());
                        if !all_p.contains(&l) {
                            people_count += 1;
                        }
                    }
                }
                if people_count + partners.names().len() >= 4 {
                    self.send_id(peer_id, &json!({ "t": "partnernote", "text": "There is no room for another partner: four characters at most." }));
                    return;
                }
                let anyway = truthy(msg.get("anyway"));
                let settings_brain = crate::find_game::load_settings().partner.brain;
                let saved_brain = brain::saved_mind().brain;
                if anyway || !settings_brain.is_empty() || !saved_brain.is_empty() || !partners.names().is_empty() {
                    let ini = self.taken_initials();
                    let why = partners.start(&taken, &ini);
                    let text = if why.is_empty() {
                        "An AI partner is on the way. It joins once you are in the dungeon. Press Y to talk to it, F8 to send it home.".to_string()
                    } else {
                        why
                    };
                    self.send_id(peer_id, &json!({ "t": "partnernote", "text": text }));
                    return;
                }
                if partners.set_asking(true) {
                    return;
                }
                let arc = inner_arc.clone();
                let p_clone = partners.clone();
                let ini = self.taken_initials();
                tokio::spawn(async move {
                    let detected = p_clone.mind().await;
                    p_clone.set_asking(false);
                    let mut g = arc.lock().unwrap();
                    if detected.brain == "none" {
                        g.send_id(peer_id, &json!({ "t": "partnersetup" }));
                    } else {
                        let mut taken2 = HashSet::new();
                        for p in g.peers.values() {
                            if p.named {
                                taken2.insert(p.name.to_ascii_lowercase());
                            }
                        }
                        let why = p_clone.start(&taken2, &ini);
                        let text = if why.is_empty() {
                            "An AI partner is on the way. It joins once you are in the dungeon. Press Y to talk to it, F8 to send it home.".to_string()
                        } else {
                            why
                        };
                        g.send_id(peer_id, &json!({ "t": "partnernote", "text": text }));
                    }
                });
            }
            "partnerminds" => {
                if self.partners.is_none() || !self.peers[&peer_id].host {
                    return;
                }
                let arc = inner_arc.clone();
                tokio::spawn(async move {
                    let mut v = brain::minds_json().await;
                    if let Some(m) = v.as_object_mut() {
                        m.insert("t".to_string(), json!("partnerminds"));
                        m.insert("plays".to_string(), json!(brain::saved_mind().plays));
                    }
                    arc.lock().unwrap().send_id(peer_id, &v);
                });
            }
            "partnerplays" => {
                if self.partners.is_none() || !self.peers[&peer_id].host {
                    return;
                }
                let plays = msg.get("plays").and_then(|x| x.as_str()).unwrap_or("");
                if matches!(plays, "" | "knight" | "mercenary" | "priest" | "outlander") {
                    brain::save_plays(plays);
                }
            }
            "partnermodels" => {
                if self.partners.is_none() || !self.peers[&peer_id].host {
                    return;
                }
                let pick = brain::mind_pick(&msg);
                let bname = msg.get("brain").and_then(|x| x.as_str()).unwrap_or("").to_string();
                let arc = inner_arc.clone();
                tokio::spawn(async move {
                    match brain::list_models(&pick).await {
                        Ok(models) => {
                            let sliced: Vec<String> = models.into_iter().take(200).collect();
                            arc.lock().unwrap().send_id(peer_id, &json!({ "t": "partnermodels", "brain": bname, "models": sliced }));
                        }
                        Err(e) => {
                            let why: String = e.chars().take(160).collect();
                            arc.lock().unwrap().send_id(peer_id, &json!({ "t": "partnermodels", "brain": bname, "models": [], "why": why }));
                        }
                    }
                });
            }
            "partnermind" => {
                if self.partners.is_none() || !self.peers[&peer_id].host {
                    return;
                }
                let partners = self.partners.as_ref().unwrap().clone();
                let mut pick = brain::mind_pick(&msg);
                if !pick.key.is_empty() && (pick.key.len() < 8 || pick.key.len() > 300 || !pick.key.bytes().all(|b| (0x21..=0x7e).contains(&b))) {
                    self.log(format!("partner mind {} not kept: invalid key", pick.brain));
                    self.send_id(peer_id, &json!({ "t": "partnermindbad", "text": "That does not look like a key." }));
                    return;
                }
                if pick.brain == "openai" && !pick.url.starts_with("http://") && !pick.url.starts_with("https://") {
                    self.send_id(peer_id, &json!({ "t": "partnermindbad", "text": "Give the service's address, starting http:// or https://." }));
                    return;
                }
                if partners.set_checking(true) {
                    return;
                }
                let arc = inner_arc.clone();
                tokio::spawn(async move {
                    let res = tokio::time::timeout(Duration::from_secs(45), brain::check_mind(&mut pick)).await;
                    partners.set_checking(false);
                    let mut g = arc.lock().unwrap();
                    match res {
                        Err(_) => {
                            g.send_id(peer_id, &json!({ "t": "partnermindbad", "text": "It did not answer in time. Try Save again." }));
                        }
                        Ok(why) if !why.is_empty() => {
                            g.log(format!("partner mind {} not kept: {}", pick.brain, why));
                            g.send_id(peer_id, &json!({ "t": "partnermindbad", "text": why }));
                        }
                        Ok(_) => {
                            brain::save_mind(&pick);
                            g.log(format!("partner mind kept: {}", pick.brain));
                            g.send_id(peer_id, &json!({ "t": "partnermindok" }));
                            let running = partners.names();
                            if !running.is_empty() {
                                g.recall_names = Some(running.clone());
                                g.recall_run_id = g.run_id.clone();
                                for n in running {
                                    partners.stop(Some(&n));
                                }
                                g.maybe_recall(&arc);
                                g.send_id(peer_id, &json!({ "t": "partnernote", "text": "Saved. Your partner steps out and comes back thinking that way." }));
                            } else {
                                let taken: HashSet<String> = g.peers.values().filter(|p| p.named).map(|p| p.name.to_ascii_lowercase()).collect();
                                let ini = g.taken_initials();
                                let why = partners.start(&taken, &ini);
                                let text = if why.is_empty() {
                                    "Saved. An AI partner is on the way.".to_string()
                                } else {
                                    format!("Saved. {}", why)
                                };
                                g.send_id(peer_id, &json!({ "t": "partnernote", "text": text }));
                            }
                        }
                    }
                });
            }
            "leftworld" => {
                self.went_to_title(peer_id);
            }
            "park" => {
                let p = &self.peers[&peer_id];
                let ok_hold = p.live || self.recall_holds(&p.name, p.named);
                if !ok_hold || !p.named {
                    return;
                }
                let pname = p.name.clone();
                let bot = self.is_bot(p);
                let rid = msg.get("runId").and_then(|x| x.as_str()).unwrap_or("");
                let multipart = msg.get("part").is_some() || msg.get("more").is_some();
                let may_upload = p.live && self.founded && rid == self.run_id;
                let slot = &mut self.peers.get_mut(&peer_id).unwrap().park_upload;
                let blob_owned = if multipart && may_upload {
                    match park_part(slot, &msg) {
                        Some(ParkPart::More(part)) => {
                            self.send_id(peer_id, &json!({ "t": "parknext", "n": msg["n"], "part": part }));
                            return;
                        }
                        Some(ParkPart::Complete(gz)) => inflate_park(&gz),
                        None => None,
                    }
                } else {
                    *slot = None;
                    if multipart { None } else { park_blob(&msg) }
                };
                let blob = blob_owned.as_deref().unwrap_or("");
                if blob_owned.is_none() || (self.founded && rid != self.run_id) || !valid_checkpoint(blob, rid) {
                    self.send_id(peer_id, &json!({ "t": "parkno", "why": "incomplete checkpoint" }));
                    return;
                }
                let n = msg.get("n").and_then(|x| x.as_i64()).unwrap_or(0);
                let file = self.park_file(&pname);
                let res = write_checkpoint(&file, &json!({ "at": now_ms(), "runId": rid, "blob": blob }));
                match res {
                    Ok(()) => {
                        if bot {
                            let _ = fs::remove_file(self.home_file(&pname));
                        }
                        self.send_id(peer_id, &json!({ "t": "parkok", "n": n }));
                    }
                    Err(e) => {
                        let why = write_why(&e);
                        self.log(format!("park failed for {}: {}", pname, e));
                        self.send_id(peer_id, &json!({ "t": "parkno", "why": why }));
                    }
                }
            }
            "park?" => {
                let p = &self.peers[&peer_id];
                if !p.named {
                    return;
                }
                let parked = self.resume_for(p);
                let age_sec = parked
                    .as_ref()
                    .and_then(|v| v.get("at").and_then(|x| x.as_i64()))
                    .map(|at| ((now_ms() - at) as f64 / 1000.0).round() as i64)
                    .unwrap_or(0);
                self.send_id(peer_id, &json!({ "t": "parked", "has": parked.is_some(), "ageSec": age_sec }));
            }
            "park!" => {
                // Keep the original until its first safe replacement. A
                // live peer cannot redeem it during play.
                let parked = self.resume_for(&self.peers[&peer_id]);
                let blob = parked.as_ref().and_then(|v| v.get("blob").cloned()).unwrap_or(Value::Null);
                let dropped_as = parked.as_ref().and_then(|v| v.get("droppedAs").and_then(|x| x.as_str())).unwrap_or("").to_string();
                let home = truthy(parked.as_ref().and_then(|v| v.get("home")));
                self.send_id(peer_id, &json!({ "t": "parkdata", "blob": blob, "droppedAs": dropped_as, "home": home }));
            }
            "owed" => {
                let name = msg.get("name").and_then(|x| x.as_str()).unwrap_or("").to_ascii_lowercase();
                let actors = msg.get("actors").cloned();
                if name.is_empty() || !actors.as_ref().map(|a| a.is_array()).unwrap_or(false) {
                    return;
                }
                let item = OwedResult {
                    fight: msg.get("fight").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                    actors: actors.unwrap(),
                    inv: msg.get("inv").cloned().unwrap_or(Value::Null),
                    at: now_ms(),
                };
                self.owed.entry(name.clone()).or_default().push(item);
                let there = self
                    .peers
                    .values()
                    .find(|p| p.live && p.name.to_ascii_lowercase() == name)
                    .map(|p| (p.id, p.name.clone()));
                if let Some((tid, tname)) = there {
                    self.deliver_owed(tid, &tname);
                }
            }
            "w" => {
                self.send_id(peer_id, &json!({ "t": "wk" }));
                let p = &self.peers[&peer_id];
                if !p.live {
                    return;
                }
                let pname = p.name.clone();
                let Some(arr) = msg.get("w").and_then(|x| x.as_array()) else { return };
                let valid: Vec<(String, String, Value)> = arr.iter().filter_map(valid_write).collect();
                let mut fixed = Vec::new();
                let mut kept = Vec::new();
                for (kind, key, val) in valid {
                    if kind == "va" {
                        if let Ok(key_num) = key.parse::<i64>() {
                            if self.once.contains(&key_num) {
                                if let Some(existing) = self.world.va.get(&key) {
                                    fixed.push(json!(["va", key_num, existing]));
                                    if self.traced("va", &key) {
                                        self.trace_write("Refuses", &pname, json!({ "v": val }));
                                    }
                                    continue;
                                }
                            }
                        }
                    }
                    kept.push((kind, key, val));
                }
                if !fixed.is_empty() {
                    self.send_id(peer_id, &json!({ "t": "w", "w": fixed }));
                }
                if kept.is_empty() {
                    return;
                }
                let mut out_arr = Vec::with_capacity(kept.len());
                for (kind, key, val) in kept {
                    match kind.as_str() {
                        "sw" => { self.world.sw.insert(key.clone(), val.clone()); }
                        "va" => { self.world.va.insert(key.clone(), val.clone()); }
                        "ss" => { self.world.ss.insert(key.clone(), val.clone()); }
                        "el" => { self.world.el.insert(key.clone(), val.clone()); }
                        "fs" => { self.world.fs.insert(key.clone(), val.clone()); }
                        _ => {}
                    }
                    if self.traced(&kind, &key) {
                        if kind == "fs" {
                            let m = key.split(',').next().unwrap_or("");
                            self.trace_write("Takes", &pname, json!({ "m": m, "v": val }));
                        } else {
                            self.trace_write("Takes", &pname, json!({ "v": val }));
                        }
                    }
                    if kind == "sw" || kind == "va" {
                        if let Ok(n) = key.parse::<i64>() {
                            out_arr.push(json!([kind, n, val]));
                            continue;
                        }
                    }
                    out_arr.push(json!([kind, key, val]));
                }
                self.dirty = true;
                let fwd = json!({ "t": "w", "w": out_arr, "from": peer_id });
                let recipients: Vec<u8> = self.peers.values().filter(|p| p.live && p.id != peer_id).map(|p| p.id).collect();
                let raw_fwd: Arc<str> = serde_json::to_string(&fwd).unwrap_or_default().into();
                for rid in recipients {
                    self.deliver(rid, LagPayload::Text(Arc::clone(&raw_fwd)));
                }
            }
            "savepoint" => {
                let p = &self.peers[&peer_id];
                if self.run_id.is_empty() || !p.live {
                    return;
                }
                let stamp = msg.get("stamp").and_then(|x| x.as_i64()).unwrap_or(0);
                let dir = self.run_dir(&self.run_id);
                let res = (|| -> std::io::Result<()> {
                    let txt = serde_json::to_string(&self.world).unwrap_or_else(|_| "{}".to_string());
                    write_json_atomic(&dir.join(format!("world@{}.json", stamp)), &txt)
                })();
                if let Err(e) = res {
                    self.dirty = true;
                    let why = write_why(&e);
                    self.log(format!("could not keep the save: {}", e));
                    self.send_id(peer_id, &json!({ "t": "savefail", "stamp": stamp, "why": why }));
                    return;
                }
                self.persist();
                self.broadcast(&msg, peer_id);
                let copy: Arc<str> = json!({
                    "t": "worldcopy",
                    "runId": self.run_id,
                    "stamp": stamp,
                    "world": self.world,
                })
                .to_string()
                .into();
                let targets: Vec<u8> = self
                    .peers
                    .values()
                    .filter(|p| !p.host && p.named && p.buffered.load(Ordering::Relaxed) < 4 * 1024 * 1024)
                    .map(|p| p.id)
                    .collect();
                for tid in targets {
                    self.deliver_id(tid, LagPayload::Text(Arc::clone(&copy)), inner_arc);
                }
            }
            "demote" => {
                let key = msg.get("key").and_then(|x| x.as_str()).unwrap_or("");
                let _ = fs::create_dir_all(&self.save_dir);
                if let Ok(mut f) = OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(self.save_dir.join("demoted.log"))
                {
                    let _ = writeln!(f, "{} {}", Utc::now().to_rfc3339(), key);
                }
                self.broadcast(&msg, peer_id);
            }
            "to" => {
                let k = msg.get("k").and_then(|x| x.as_str()).unwrap_or("");
                if self.relay_only && k.starts_with("rtc") {
                    return;
                }
                if let Some(target_id) = msg.get("to").and_then(|x| x.as_u64()).map(|n| n as u8) {
                    if self.peers.contains_key(&target_id) {
                        self.send_id(target_id, &msg);
                    }
                }
            }
            "chat" => {
                let id = msg
                    .get("id")
                    .and_then(|x| x.as_str())
                    .map(|s| s.chars().take(24).collect::<String>())
                    .unwrap_or_default();
                if id.is_empty() || !self.chat_set.contains(&id) {
                    self.broadcast(&msg, peer_id);
                }
                if !id.is_empty() {
                    if self.chat_set.insert(id.clone()) {
                        self.chat_seen.push_back(id.clone());
                        if self.chat_seen.len() > 500 {
                            if let Some(old) = self.chat_seen.pop_front() {
                                self.chat_set.remove(&old);
                            }
                        }
                    }
                    self.send_id(peer_id, &json!({ "t": "chatok", "id": id }));
                }
            }
            "relay" => {}
            "rtt" => {
                let at = msg.get("at").cloned().unwrap_or(Value::Null);
                self.send_id(peer_id, &json!({ "t": "rtt", "at": at }));
            }
            "stats" => {
                let now = now_ms();
                let meter_ms = env_ms("FH_METER_LOG_MS", 60_000);
                if let Some(s) = msg.get("s").and_then(|x| x.as_object()) {
                    let pname = {
                        let p = self.peers.get_mut(&peer_id).unwrap();
                        if now - p.stats_at >= meter_ms {
                            p.stats_at = now;
                            Some(if p.name.is_empty() {
                                format!("player {}", p.id)
                            } else {
                                p.name.clone()
                            })
                        } else {
                            None
                        }
                    };
                    if let Some(who) = pname {
                        self.log(format!("meter {}: {}", who, meter_line(s)));
                    }
                }
                self.broadcast(&msg, peer_id);
            }
            "notes" => {
                let Some(lines) = msg.get("lines").and_then(|x| x.as_array()) else { return };
                let now = now_ms();
                let mut logs = Vec::new();
                if let Some(p) = self.peers.get_mut(&peer_id) {
                    if now - p.notes_at >= 60_000 {
                        p.notes_at = now;
                        p.notes_n = 0;
                    }
                    let who = format!(
                        "note {}: ",
                        if p.name.is_empty() { format!("player {}", p.id) } else { p.name.clone() }
                    );
                    for val in lines.iter().take(50) {
                        let Some(l) = val.as_str() else { continue };
                        p.notes_n += 1;
                        if p.notes_n == NOTES_PER_MIN + 1 {
                            logs.push(format!("{}(more notes this minute left out)", who));
                        }
                        if p.notes_n > NOTES_PER_MIN {
                            continue;
                        }
                        let clean: String = l.chars().take(300).map(|c| if c == '\r' || c == '\n' { ' ' } else { c }).collect();
                        logs.push(format!("{}{}", who, clean));
                    }
                }
                for l in logs {
                    self.log(l);
                }
            }
            _ => {
                self.broadcast(&msg, peer_id);
            }
        }
    }
}

fn meter_line(s: &Map<String, Value>) -> String {
    let n = |k: &str| -> String {
        s.get(k)
            .and_then(|v| v.as_i64().map(|i| i.to_string()).or_else(|| v.as_f64().map(|f| f.to_string())))
            .unwrap_or_else(|| "?".to_string())
    };
    let mut parts = vec![
        format!("{} steps/s", n("stepsPerSec")),
        format!("screen {} Hz", n("screenHz")),
        format!("late {}", n("lateSteps")),
        format!("stalls {}", n("stalls")),
    ];
    if s.get("stepCostMs").map(|v| !v.is_null()).unwrap_or(false) {
        parts.push(format!("step {} ms (worst {})", n("stepCostMs"), n("stepCostWorstMs")));
    }
    if s.get("drawWorstMs").map(|v| !v.is_null()).unwrap_or(false) {
        parts.push(format!("draw worst {} ms", n("drawWorstMs")));
    }
    if let Some(m) = s.get("map").and_then(|v| v.as_i64()) {
        if m != 0 {
            parts.push(format!("map {}", m));
        }
    }
    if s.get("heapMB").map(|v| !v.is_null()).unwrap_or(false) {
        parts.push(format!("heap {} MB", n("heapMB")));
    }
    if s.get("lineMs").map(|v| !v.is_null()).unwrap_or(false) {
        parts.push(format!("line {} ms (worst {})", n("lineMs"), n("lineWorstMs")));
    }
    if s.get("keyToPictureMs").map(|v| !v.is_null()).unwrap_or(false) {
        parts.push(format!("key to picture {} ms", n("keyToPictureMs")));
    }
    if let Some(w) = s.get("watching").and_then(|v| v.as_str()) {
        if !w.is_empty() {
            parts.push(format!("watching {} at {} fps", w.chars().take(20).collect::<String>(), n("watchFps")));
        }
    }
    if let Some(st) = s.get("streamingTo").and_then(|v| v.as_i64()) {
        if st != 0 {
            parts.push(format!("streaming to {}", st));
        }
    }
    if truthy(s.get("hidden")) {
        parts.push("window hidden".to_string());
    }
    if let Some(g) = s.get("gpu").and_then(|v| v.as_str()) {
        if !g.is_empty() {
            parts.push(format!("gpu {}", g.chars().take(48).collect::<String>()));
        }
    }
    parts.join(", ")
}

fn valid_write(row: &Value) -> Option<(String, String, Value)> {
    let arr = row.as_array()?;
    if arr.len() != 3 {
        return None;
    }
    let kind = arr[0].as_str()?;
    let val = &arr[2];
    match kind {
        "fs" => {
            let ks = arr[1].as_str()?;
            let mut it = ks.split(',');
            let a = it.next()?;
            let b = it.next()?;
            if it.next().is_some() || a.is_empty() || b.is_empty() || !a.bytes().all(|c| c.is_ascii_digit()) || !b.bytes().all(|c| c.is_ascii_digit()) {
                return None;
            }
            let n = val.as_i64()?;
            if n != 0 && n != 1 {
                return None;
            }
            Some((kind.to_string(), ks.to_string(), val.clone()))
        }
        "el" => {
            let ks = arr[1].as_str()?;
            let mut it = ks.split(',');
            let a = it.next()?;
            let b = it.next()?;
            if it.next().is_some() || a.is_empty() || b.is_empty() || !a.bytes().all(|c| c.is_ascii_digit()) || !b.bytes().all(|c| c.is_ascii_digit()) {
                return None;
            }
            let v_arr = val.as_array()?;
            if v_arr.len() != 3 {
                return None;
            }
            for x in v_arr {
                let n = x.as_i64()?;
                if !(0..=9999).contains(&n) {
                    return None;
                }
            }
            Some((kind.to_string(), ks.to_string(), val.clone()))
        }
        "ss" => {
            let ks = arr[1].as_str()?;
            let parts: Vec<&str> = ks.split(',').collect();
            if parts.len() != 3
                || parts[0].is_empty()
                || parts[1].is_empty()
                || !parts[0].bytes().all(|c| c.is_ascii_digit())
                || !parts[1].bytes().all(|c| c.is_ascii_digit())
                || parts[2].len() != 1
                || !parts[2].bytes().next().map(|b| b.is_ascii_uppercase()).unwrap_or(false)
            {
                return None;
            }
            if !val.is_number() {
                return None;
            }
            Some((kind.to_string(), ks.to_string(), val.clone()))
        }
        "sw" | "va" => {
            let key_num = arr[1].as_i64()?;
            if !(1..100_000).contains(&key_num) {
                return None;
            }
            let ok_val = val.is_number() || (kind == "va" && val.as_str().map(|s| s.len() < 2000).unwrap_or(false));
            if !ok_val {
                return None;
            }
            Some((kind.to_string(), key_num.to_string(), val.clone()))
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn atomic_claim_and_ready_lifecycle() {
        let dir = env::temp_dir().join(format!("fh-room-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let room = Room::new(dir.clone(), None, Arc::new(|_| {}));

        let (tx1, mut rx1) = mpsc::unbounded_channel();
        let (tx2, mut rx2) = mpsc::unbounded_channel();
        let p1 = room.accept(tx1, Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)), true).unwrap();
        let p2 = room.accept(tx2, Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)), false).unwrap();

        room.on_text(p1, r#"{"t":"name","name":"Ann","token":"tok1"}"#);
        room.on_text(p2, r#"{"t":"name","name":"Bo","token":"tok2"}"#);
        room.on_text(p2, r#"{"t":"claim","pick":0,"ready":false}"#);
        room.on_text(p1, r#"{"t":"claim","pick":0,"ready":false}"#);

        // Drain initial hello/join messages and verify Ann did NOT steal Bo's pick 0
        let mut texts1 = Vec::new();
        while let Ok(msg) = rx1.try_recv() {
            if let OutMsg::Text(t) = msg {
                texts1.push(t);
            }
        }
        let mut texts2 = Vec::new();
        while let Ok(msg) = rx2.try_recv() {
            if let OutMsg::Text(t) = msg {
                texts2.push(t);
            }
        }
        assert!(texts2.iter().any(|t| t.contains("\"t\":\"lobby\"")));
        assert!(texts1.iter().any(|t| t.contains("\"t\":\"decides\",\"on\":true")));

        room.drop_peer(p1, "done");
        room.drop_peer(p2, "done");
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn js_numeric_up_and_bot_truthiness() {
        assert!(truthy(Some(&json!(1))));
        assert!(!truthy(Some(&json!(0))));
        assert!(truthy(Some(&json!(true))));
        assert!(!truthy(Some(&json!(false))));
        assert!(truthy(Some(&json!("1"))));
        assert!(!truthy(Some(&json!(""))));

        let dir = env::temp_dir().join(format!("fh-room-truthy-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let room = Room::new(dir.clone(), None, Arc::new(|_| {}));
        let (tx1, _rx1) = mpsc::unbounded_channel();
        let (tx2, _rx2) = mpsc::unbounded_channel();
        let p1 = room.accept(tx1, Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)), true).unwrap();
        let p2 = room.accept(tx2, Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)), false).unwrap();

        room.on_text(p1, r#"{"t":"name","name":"Ann","token":"t1"}"#);
        room.on_text(p2, r#"{"t":"name","name":"Bo","token":"t2"}"#);
        room.on_text(p1, r#"{"t":"lobby","do":"run","run":{"kind":"new"},"pick":661}"#);
        room.on_text(p2, r#"{"t":"lobby","do":"claim","pick":663}"#);
        room.on_text(p1, r#"{"t":"lobby","do":"start"}"#);
        room.on_text(p2, r#"{"t":"p","st":"title","m":0,"up":1,"alone":0,"bot":1}"#);

        {
            let g = room.inner.lock().unwrap();
            let peer2 = &g.peers[&p2];
            assert!(!g.at_title(peer2));
            assert!(g.is_bot(peer2));
            assert_eq!(peer2.line_since, 0);
        }

        room.drop_peer(p1, "done");
        room.drop_peer(p2, "done");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn partial_world_json_deserializes_with_rules() {
        let raw = r#"{"sw":{},"va":{},"ss":{},"el":{},"rules":{"balance":true,"loot":true}}"#;
        let w: WorldState = serde_json::from_str(raw).unwrap();
        assert!(w.fs.is_empty());
        assert_eq!(w.rules, Some(Rules { balance: true, loot: true, hexen: false }));
    }

    #[tokio::test]
    async fn hello_sets_may_decide_only_for_first_unnamed_local_host() {
        let dir = env::temp_dir().join(format!("fh-room-may-decide-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let room = Room::new(dir.clone(), None, Arc::new(|_| {}));

        let (tx1, mut rx1) = mpsc::unbounded_channel();
        let p1 = room.accept(tx1, Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)), true).unwrap();
        let hello1: Value = match rx1.try_recv().unwrap() {
            OutMsg::Text(t) => serde_json::from_str(&t).unwrap(),
            _ => panic!("expected text hello"),
        };
        assert_eq!(hello1.get("mayDecide"), Some(&json!(true)));

        let (tx2, mut rx2) = mpsc::unbounded_channel();
        let p2 = room.accept(tx2, Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)), false).unwrap();
        let hello2: Value = match rx2.try_recv().unwrap() {
            OutMsg::Text(t) => serde_json::from_str(&t).unwrap(),
            _ => panic!("expected text hello"),
        };
        assert_eq!(hello2.get("mayDecide"), Some(&json!(false)));

        room.on_text(p1, r#"{"t":"name","name":"Ann","token":"t1"}"#);

        let (tx3, mut rx3) = mpsc::unbounded_channel();
        let p3 = room.accept(tx3, Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)), true).unwrap();
        let hello3: Value = match rx3.try_recv().unwrap() {
            OutMsg::Text(t) => serde_json::from_str(&t).unwrap(),
            _ => panic!("expected text hello"),
        };
        assert_eq!(hello3.get("mayDecide"), Some(&json!(false)));

        room.drop_peer(p1, "done");
        room.drop_peer(p2, "done");
        room.drop_peer(p3, "done");
        let _ = fs::remove_dir_all(&dir);
    }

    fn test_room(tag: &str) -> (Room, PathBuf) {
        let dir = env::temp_dir().join(format!("fh-room-{}-{}", tag, std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        (Room::new(dir.clone(), None, Arc::new(|_| {})), dir)
    }

    fn join(room: &Room, host: bool) -> (u8, mpsc::UnboundedReceiver<OutMsg>) {
        let (tx, rx) = mpsc::unbounded_channel();
        (room.accept(tx, Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)), host).unwrap(), rx)
    }

    /// Every text message waiting for a peer, oldest first.
    fn heard(rx: &mut mpsc::UnboundedReceiver<OutMsg>) -> Vec<Value> {
        let mut out = Vec::new();
        while let Ok(m) = rx.try_recv() {
            if let OutMsg::Text(t) = m {
                out.push(serde_json::from_str(&t).unwrap());
            }
        }
        out
    }

    fn of_type<'a>(msgs: &'a [Value], t: &str) -> Vec<&'a Value> {
        msgs.iter().filter(|m| m["t"] == t).collect()
    }

    #[tokio::test]
    async fn unnamed_local_host_sets_rules_until_another_is_named() {
        let (room, dir) = test_room("early-rules");
        let (a, mut ra) = join(&room, true);
        let (b, mut rb) = join(&room, true);
        let (c, mut rc) = join(&room, false);
        room.on_text(c, r#"{"t":"name","name":"Bo","token":"tc"}"#);
        heard(&mut ra);
        heard(&mut rb);
        heard(&mut rc);

        // Before the host has typed a name, their rule toggles still reach an early joiner.
        room.on_text(a, r#"{"t":"rules","rules":{"hexen":true}}"#);
        let to_c = heard(&mut rc);
        let rules = of_type(&to_c, "rules");
        assert_eq!(rules.len(), 1, "joiner got {to_c:?}");
        assert_eq!(rules[0]["rules"]["hexen"], json!(true));

        // Once a local host is named, the other unnamed local tab loses its provisional say.
        room.on_text(a, r#"{"t":"name","name":"Ann","token":"ta"}"#);
        assert!(of_type(&heard(&mut ra), "decides").iter().any(|m| m["on"] == json!(true)));
        let to_b = heard(&mut rb);
        assert!(of_type(&to_b, "decides").iter().any(|m| m["on"] == json!(false)), "second tab got {to_b:?}");
        heard(&mut rc);

        room.on_text(b, r#"{"t":"rules","rules":{"hexen":false}}"#);
        assert!(room.inner.lock().unwrap().rules.hexen, "the second tab's word is dropped");
        assert!(of_type(&heard(&mut rc), "rules").is_empty());

        for p in [a, b, c] {
            room.drop_peer(p, "done");
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn friend_waits_while_the_host_is_unnamed() {
        let (room, dir) = test_room("unnamed-host-wait");
        let (a, _ra) = join(&room, true);
        let (b, mut rb) = join(&room, false);
        room.on_text(b, r#"{"t":"name","name":"Bo","token":"tb"}"#);
        heard(&mut rb);

        room.on_text(b, r#"{"t":"world?","how":"new","ini":[662]}"#);
        let to_b = heard(&mut rb);
        let wait = of_type(&to_b, "worldhost");
        assert_eq!(wait.len(), 1, "friend got {to_b:?}");
        assert_eq!(wait[0]["by"], json!("the host"));
        assert!(!room.inner.lock().unwrap().founded, "the friend did not found the run");

        room.drop_peer(a, "done");
        room.drop_peer(b, "done");
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn late_claim_hears_the_lobby_before_go() {
        let (room, dir) = test_room("claim-order");
        let (a, mut ra) = join(&room, false);
        let (b, mut rb) = join(&room, false);
        room.on_text(a, r#"{"t":"name","name":"Ann","token":"ta"}"#);
        room.on_text(b, r#"{"t":"name","name":"Bo","token":"tb"}"#);
        {
            let mut g = room.inner.lock().unwrap();
            g.founded = true;
            g.run_id = "0123456789ab".to_string();
        }
        heard(&mut ra);
        heard(&mut rb);

        room.on_text(b, r#"{"t":"lobby","do":"claim","pick":662}"#);
        let to_b: Vec<Value> = heard(&mut rb)
            .into_iter()
            .filter(|m| m["t"] == "lobby" || m["t"] == "go")
            .collect();
        assert_eq!(to_b.len(), 2, "claimer got {to_b:?}");
        assert_eq!(to_b[0]["t"], json!("lobby"));
        assert_eq!(to_b[0]["rows"][b.to_string()]["pick"], json!(662));
        assert_eq!(to_b[1], json!({ "t": "go", "pick": 662, "has": 0 }));

        room.drop_peer(a, "done");
        room.drop_peer(b, "done");
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_second_hold_is_never_ended_by_the_first_ones_timer() {
        let (room, dir) = test_room("hold-gen");
        let (a, _ra) = join(&room, false);
        room.on_text(a, r#"{"t":"name","name":"Bo","token":"tb"}"#);
        let first = {
            let mut g = room.inner.lock().unwrap();
            g.lobby_line.insert("bo".to_string());
            g.lobby_gone(a, false, None);
            g.lobby_held["bo"].gen
        };

        // The page is back and reclaims its place, then its line drops again.
        let second = {
            let mut g = room.inner.lock().unwrap();
            g.lobby_held.remove("bo");
            g.lobby_gone(a, false, None);
            g.lobby_held["bo"].gen
        };
        assert!(second > first, "hold generations {first} then {second}");
        room.drop_peer(a, "done");

        // A drop (rather than a give-up) makes its hold through drop_inner: a newer one again.
        let (b, _rb) = join(&room, false);
        room.on_text(b, r#"{"t":"name","name":"Bo","token":"tb","called":true}"#);
        room.inner.lock().unwrap().lobby_line.insert("bo".to_string());
        room.drop_peer(b, "dropped");
        let third = room.inner.lock().unwrap().lobby_held["bo"].gen;
        assert!(third > second, "hold generations {second} then {third}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn checkpoint_validation_staging_and_cross_run_isolation() {
        let (room, dir) = test_room("checkpoint-recovery");
        let run_id = "run-alpha-01".to_string();
        let mut state = json!({ "coop": { "runId": run_id } });
        for k in [
            "system", "screen", "timer", "switches", "variables",
            "selfSwitches", "actors", "party", "map", "player",
        ] {
            state[k] = json!({ "@": format!("Game_{}", k) });
        }
        state["map"]["_mapId"] = json!(1);
        let blob = state.to_string();

        assert!(valid_checkpoint(&blob, &run_id));
        assert!(!valid_checkpoint(&blob, ""));
        assert!(!valid_checkpoint(r#"{"party":{}}"#, &run_id));
        let mut by_ref = state.clone();
        by_ref["player"] = json!({ "@r": 2 });
        assert!(valid_checkpoint(&by_ref.to_string(), &run_id));

        let (a, mut ra) = join(&room, true);
        let (b, mut rb) = join(&room, false);
        room.on_text(a, r#"{"t":"name","name":"Ann","token":"ta"}"#);
        room.on_text(b, r#"{"t":"name","name":"Bo","token":"tb"}"#);
        room.on_text(a, r#"{"t":"world?","how":"new","ini":[661]}"#);
        let founded_id = room.inner.lock().unwrap().run_id.clone();
        room.on_text(b, &json!({ "t": "world?", "how": "new", "ini": [664], "runId": founded_id }).to_string());
        heard(&mut ra);
        heard(&mut rb);

        // Build blob matching the founded run_id
        state["coop"]["runId"] = json!(founded_id);
        let founded_blob = state.to_string();

        // Reject incomplete / mismatched runId checkpoints
        room.on_text(b, &json!({ "t": "park", "runId": "wrong-run", "blob": blob, "n": 1 }).to_string());
        assert_eq!(of_type(&heard(&mut rb), "parkno").len(), 1);

        // Successful park writes atomically
        room.on_text(b, &json!({ "t": "park", "runId": founded_id, "blob": founded_blob, "n": 2 }).to_string());
        let ok = heard(&mut rb);
        assert_eq!(of_type(&ok, "parkok")[0]["n"], json!(2));
        let park_file = park_file_in(&dir, "Bo");
        let saved_bytes = fs::read(&park_file).unwrap();

        // Staging failure leaves prior checkpoint byte-for-byte intact
        let tmp_blocker = PathBuf::from(format!("{}.tmp", park_file.display()));
        fs::create_dir_all(&tmp_blocker).unwrap();
        room.on_text(b, &json!({ "t": "park", "runId": founded_id, "blob": founded_blob, "n": 3 }).to_string());
        assert_eq!(of_type(&heard(&mut rb), "parkno").len(), 1);
        assert_eq!(fs::read(&park_file).unwrap(), saved_bytes);
        fs::remove_dir(&tmp_blocker).unwrap();

        // A gzipped checkpoint (parkGz) is stored as the same plain blob; garbage is refused
        {
            use base64::Engine;
            use std::io::Write as _;
            let mut enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
            enc.write_all(founded_blob.as_bytes()).unwrap();
            let gz = base64::engine::general_purpose::STANDARD.encode(enc.finish().unwrap());
            room.on_text(b, &json!({ "t": "park", "runId": founded_id, "gz": gz, "n": 4 }).to_string());
            assert_eq!(of_type(&heard(&mut rb), "parkok")[0]["n"], json!(4));
            let stored: Value = serde_json::from_slice(&fs::read(&park_file).unwrap()).unwrap();
            assert_eq!(stored["blob"], json!(founded_blob));
            room.on_text(b, &json!({ "t": "park", "runId": founded_id, "gz": "bm90IGd6aXA=", "n": 5 }).to_string());
            assert_eq!(of_type(&heard(&mut rb), "parkno").len(), 1);

            // Partial progress never acknowledges a save. An explicit replacement
            // retires the upload, and a late tail must not overwrite that save.
            let mut longer = state.clone();
            longer["extra"] = json!("x".repeat(15_000));
            let mut enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::none());
            enc.write_all(longer.to_string().as_bytes()).unwrap();
            let gz = base64::engine::general_purpose::STANDARD.encode(enc.finish().unwrap());
            let (start, end) = gz.split_at(PARK_PART);
            let first = json!({"t":"park", "runId":founded_id, "n":6, "part":0, "more":true, "gz":start});
            let last = json!({"t":"park", "runId":founded_id, "n":6, "part":PARK_PART, "more":false, "gz":end});
            let previous = fs::read(&park_file).unwrap();
            room.on_text(b, &first.to_string());
            let progress = heard(&mut rb);
            assert_eq!(of_type(&progress, "parknext")[0]["part"], json!(PARK_PART));
            assert!(of_type(&progress, "parkok").is_empty());
            assert_eq!(previous, fs::read(&park_file).unwrap());
            room.on_text(b, &last.to_string());
            assert_eq!(of_type(&heard(&mut rb), "parkok")[0]["n"], json!(6));
            let stored: Value = serde_json::from_slice(&fs::read(&park_file).unwrap()).unwrap();
            assert_eq!(stored["blob"], json!(longer.to_string()));

            let previous = fs::read(&park_file).unwrap();
            for (key, v) in [("n", json!(9)), ("part", json!(PARK_PART + 4)),
                             ("runId", json!("wrong")), ("gz", json!("x".repeat(PARK_PART + 1)))] {
                room.on_text(b, &first.to_string());
                let mut bad = last.clone();
                bad[key] = v;
                room.on_text(b, &bad.to_string());
                assert_eq!(of_type(&heard(&mut rb), "parkno").len(), 1);
                assert_eq!(previous, fs::read(&park_file).unwrap());
            }
            room.on_text(b, &first.to_string());
            room.on_text(b, &json!({"t":"park", "runId":founded_id, "n":11, "blob":founded_blob}).to_string());
            room.on_text(b, &last.to_string());
            let replies = heard(&mut rb);
            assert_eq!(of_type(&replies, "parkok").len(), 1);
            assert_eq!(of_type(&replies, "parkok")[0]["n"], json!(11));
            assert_eq!(of_type(&replies, "parkno").len(), 1);
            room.on_text(b, &first.to_string());
            heard(&mut rb);
        }

        // Live player cannot replay checkpoint
        room.on_text(b, r#"{"t":"park!"}"#);
        assert_eq!(of_type(&heard(&mut rb), "parkdata")[0]["blob"], Value::Null);

        // Drop and reconnect: checkpoint stays across dropped reply until safe replace or new start
        room.drop_peer(b, "dropped");
        let (b2, mut rb2) = join(&room, false);
        room.on_text(b2, r#"{"t":"name","name":"Bo","token":"tb2"}"#);
        heard(&mut rb2);
        room.on_text(b2, r#"{"t":"park?"}"#);
        assert_eq!(of_type(&heard(&mut rb2), "parked")[0]["has"], json!(true));
        room.on_text(b2, r#"{"t":"park!"}"#);
        assert_eq!(of_type(&heard(&mut rb2), "parkdata")[0]["blob"], json!(founded_blob));
        room.on_text(b2, r#"{"t":"park?"}"#);
        assert_eq!(of_type(&heard(&mut rb2), "parked")[0]["has"], json!(true));

        // Cross-run isolation for humans when host starts another run
        room.inner.lock().unwrap().run_id = "other-run-active".to_string();
        room.on_text(b2, r#"{"t":"park?"}"#);
        assert_eq!(of_type(&heard(&mut rb2), "parked")[0]["has"], json!(false));
        room.on_text(b2, r#"{"t":"park!"}"#);
        assert_eq!(of_type(&heard(&mut rb2), "parkdata")[0]["blob"], Value::Null);
        room.on_text(b2, &json!({ "t": "world?", "how": "park", "ini": [664], "runId": founded_id }).to_string());
        assert_eq!(of_type(&heard(&mut rb2), "worldbusy")[0]["runId"], json!("other-run-active"));

        // Entering fresh clears old checkpoint
        room.on_text(b2, r#"{"t":"world?","how":"new","ini":[664]}"#);
        heard(&mut rb2);
        room.on_text(b2, r#"{"t":"leftworld"}"#);
        room.on_text(b2, r#"{"t":"park?"}"#);
        assert_eq!(of_type(&heard(&mut rb2), "parked")[0]["has"], json!(false));

        room.drop_peer(a, "done");
        room.drop_peer(b2, "done");
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn tell_decider_triggers_pending_recall_when_live_host_takes_over() {
        let dir = env::temp_dir().join(format!("fh-room-recall-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let partners = Partners::new(0, crate::find_game::Settings::default(), Arc::new(|_| {}));
        let room = Room::new(dir.clone(), Some(partners), Arc::new(|_| {}));
        let (old_host, _) = join(&room, true);
        let (new_host, _) = join(&room, true);
        let (bot_peer, _) = join(&room, false);
        room.on_text(old_host, r#"{"t":"name","name":"Ann","token":"t1"}"#);
        room.on_text(new_host, r#"{"t":"name","name":"Bo","token":"t2"}"#);
        room.on_text(bot_peer, r#"{"t":"name","name":"Claude","token":"tb"}"#);
        {
            let mut g = room.inner.lock().unwrap();
            g.founded = true;
            g.run_id = "run-recall".to_string();
            g.peers.get_mut(&new_host).unwrap().live = true;
            g.recall_names = Some(vec!["Claude".to_string()]);
            assert!(!g.recall_pending);
        }
        // Dropping old_host transfers decider to live new_host and invokes maybe_recall.
        room.drop_peer(old_host, "closed");
        assert!(room.inner.lock().unwrap().recall_pending);
        room.drop_peer(new_host, "done");
        room.drop_peer(bot_peer, "done");
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn hello_advertises_mcast_and_on_binary_fans_out_multicast() {
        let (room, dir) = test_room("mcast-binary");
        let (p1, mut r1) = join(&room, true);
        let (p2, mut r2) = join(&room, false);
        let (p3, mut r3) = join(&room, false);

        let hello1 = heard(&mut r1);
        assert_eq!(of_type(&hello1, "hello")[0]["mcast"], json!(true));
        heard(&mut r2);
        heard(&mut r3);

        // Duplicate target, self target, and absent target are filtered while valid targets receive [2, sender, ...payload].
        room.on_binary(p1, vec![3, 5, p2, p3, p2, p1, 99, 0xaa, 0xbb, 0xcc]);
        assert!(r1.try_recv().is_err());
        match r2.try_recv().unwrap() {
            OutMsg::Binary(b) => assert_eq!(b.as_ref(), &[2, p1, 0xaa, 0xbb, 0xcc]),
            _ => panic!("expected binary frame for p2"),
        }
        match r3.try_recv().unwrap() {
            OutMsg::Binary(b) => assert_eq!(b.as_ref(), &[2, p1, 0xaa, 0xbb, 0xcc]),
            _ => panic!("expected binary frame for p3"),
        }

        // Malformed multicast headers drop cleanly.
        room.on_binary(p1, vec![3, 0, 1, 2]);
        room.on_binary(p1, vec![3, 9, p2, p3, 4, 5, 6, 7, 8, 9, 10, 1]);
        room.on_binary(p1, vec![3, 2, p2, p3]);
        assert!(r2.try_recv().is_err());
        assert!(r3.try_recv().is_err());

        // Legacy unicast kind=2 still passes through cleanly.
        room.on_binary(p2, vec![2, p3, 0x11, 0x22]);
        match r3.try_recv().unwrap() {
            OutMsg::Binary(b) => assert_eq!(b.as_ref(), &[2, p2, 0x11, 0x22]),
            _ => panic!("expected unicast binary frame for p3"),
        }

        for p in [p1, p2, p3] {
            room.drop_peer(p, "done");
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn on_binary_checks_binary_buffer_separately_from_text() {
        let (room, dir) = test_room("bin-vs-text-bp");
        let (tx1, mut r1) = mpsc::unbounded_channel();
        let (tx2, mut r2) = mpsc::unbounded_channel();
        let buf2 = Arc::new(AtomicUsize::new(0));
        let bin2 = Arc::new(AtomicUsize::new(0));
        let p1 = room.accept(tx1, Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)), true).unwrap();
        let p2 = room.accept(tx2, buf2.clone(), bin2.clone(), false).unwrap();
        heard(&mut r1);
        heard(&mut r2);

        // 600 KB of queued text must NOT drop video frames when binary backlog is 0.
        buf2.store(600_000, Ordering::Relaxed);
        bin2.store(0, Ordering::Relaxed);
        room.on_binary(p1, vec![2, p2, 0xaa, 0xbb]);
        room.on_binary(p1, vec![3, 1, p2, 0xcc, 0xdd]);
        let mut got = 0;
        while let Ok(m) = r2.try_recv() {
            if matches!(m, OutMsg::Binary(_)) {
                got += 1;
            }
        }
        assert_eq!(got, 2, "large queued text must not drop video frames");

        // > 512 KB of queued binary DOES drop video while text still delivers.
        bin2.store(600_000, Ordering::Relaxed);
        room.on_binary(p1, vec![2, p2, 0x11, 0x22]);
        room.on_binary(p1, vec![3, 1, p2, 0x33, 0x44]);
        assert!(r2.try_recv().is_err(), "video must drop past 512 KB binary backlog");
        room.on_text(p1, r#"{"t":"chat","id":"bp-rs","text":"still passes"}"#);
        let texts = heard(&mut r2);
        assert!(texts.iter().any(|v| v["t"] == "chat"), "text control passes while video drops");

        room.drop_peer(p1, "done");
        room.drop_peer(p2, "done");
        let _ = fs::remove_dir_all(&dir);
    }
}
