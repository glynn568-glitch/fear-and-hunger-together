use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Path as AxumPath, RawQuery, State,
    },
    http::StatusCode,
    response::IntoResponse,
    routing::get,
    Json, Router,
};
use futures_util::{SinkExt, StreamExt};
use rand::Rng;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{
    atomic::{AtomicBool, AtomicUsize, Ordering},
    Arc, Mutex, OnceLock,
};
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message as TMsg;
use url::Url;

pub const ALPHABET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
pub const MAX_JOINERS: usize = 6;
pub const TYPE_TEXT: u8 = 1;
pub const TYPE_BINARY: u8 = 2;

pub fn normalize_code(raw: &str) -> String {
    let clean: String = raw
        .trim()
        .to_uppercase()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect();
    if clean.len() == 6 && clean.bytes().all(|b| ALPHABET.contains(&b)) {
        clean
    } else {
        String::new()
    }
}

pub fn format_code(code: &str) -> String {
    let norm = normalize_code(code);
    if norm.is_empty() {
        String::new()
    } else {
        format!("{}-{}", &norm[..3], &norm[3..])
    }
}

fn relay_origin(relay_url: &str, websocket: bool) -> Result<String, String> {
    const INVALID: &str = "Use an HTTP, HTTPS, WS or WSS relay address.";
    let u = Url::parse(relay_url.trim()).map_err(|_| INVALID.to_string())?;
    let proto = match (u.scheme(), websocket) {
        ("https" | "wss", true) => "wss",
        ("https" | "wss", false) => "https",
        ("http" | "ws", true) => "ws",
        ("http" | "ws", false) => "http",
        _ => return Err(INVALID.to_string()),
    };
    let host_port = match (u.host_str(), u.port()) {
        (Some(h), Some(p)) => format!("{}:{}", h, p),
        (Some(h), None) => h.to_string(),
        _ => return Err(INVALID.to_string()),
    };
    let path = u.path().trim_end_matches('/');
    Ok(format!("{}://{}{}", proto, host_port, path))
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum JoinTarget {
    Code {
        code: String,
        display: String,
        ws_origin: String,
        http_origin: String,
        link: String,
    },
    Url {
        origin: String,
        key: String,
        link: String,
    },
}

impl JoinTarget {
    pub fn display_target(&self) -> &str {
        match self {
            JoinTarget::Code { code, .. } => code,
            JoinTarget::Url { origin, .. } => origin,
        }
    }

    pub fn link(&self) -> &str {
        match self {
            JoinTarget::Code { link, .. } => link,
            JoinTarget::Url { link, .. } => link,
        }
    }
}

pub fn parse_target(input: &str, relay_url: &str) -> Result<JoinTarget, String> {
    let raw = input.trim();
    if raw.is_empty() {
        return Err("Enter a room code or host link.".to_string());
    }
    let code = normalize_code(raw);
    if !code.is_empty() && !raw.contains("://") && !raw.contains('.') {
        if relay_url.trim().is_empty() {
            return Err("Room codes need a relay address, or ask your friend for their full link.".to_string());
        }
        return Ok(JoinTarget::Code {
            display: format_code(&code),
            ws_origin: relay_origin(relay_url, true)?,
            http_origin: relay_origin(relay_url, false)?,
            link: format_code(&code),
            code,
        });
    }
    let has_scheme = raw.to_ascii_lowercase().starts_with("http://") || raw.to_ascii_lowercase().starts_with("https://");
    if raw.contains("://") && !has_scheme {
        return Err("not a web link".to_string());
    }
    let normalized = if has_scheme { raw.to_string() } else { format!("http://{}", raw) };
    let mut u = Url::parse(&normalized).map_err(|_| "not a web link".to_string())?;
    if u.scheme() != "http" && u.scheme() != "https" {
        return Err("not a web link".to_string());
    }
    static IP_RE: OnceLock<Regex> = OnceLock::new();
    let ip_re = IP_RE.get_or_init(|| Regex::new(r"^\d+\.\d+\.\d+\.\d+$").unwrap());
    if u.port().is_none() {
        if let Some(h) = u.host_str() {
            if ip_re.is_match(h) {
                let _ = u.set_port(Some(8420));
            }
        }
    }
    let key = u
        .query_pairs()
        .find(|(k, _)| k == "k")
        .map(|(_, v)| v.to_string())
        .unwrap_or_default();
    let port_part = u.port().map(|p| format!(":{}", p)).unwrap_or_default();
    let host_part = u.host_str().unwrap_or("");
    let origin = format!("{}://{}{}", u.scheme(), host_part, port_part);
    let link = if key.is_empty() {
        format!("{}/", origin)
    } else {
        format!("{}/?k={}", origin, key)
    };
    Ok(JoinTarget::Url { origin, key, link })
}

//--- Host-side relay multiplexer ----------------------------------------------

#[derive(Debug)]
pub enum VirtualMsg {
    Text(String),
    Binary(Vec<u8>),
    Closed(#[allow(dead_code)] u16, String),
}

// Sized well above RELAY_BINARY_LIMIT / typical frame size so the 512 KB byte cap
// governs bursts across all watchers on 200-450 ms RTT lines (matching JS parity).
const RELAY_BINARY_QUEUE: usize = 1024;
const RELAY_BINARY_LIMIT: usize = 512 * 1024;

#[derive(Clone)]
pub struct VirtualSocket {
    pub cid: u8,
    host_tx: mpsc::UnboundedSender<RelayOut>,
    bin_tx: mpsc::Sender<(Vec<u8>, usize)>,
    bin_queued: Arc<AtomicUsize>,
    pub closed: Arc<AtomicBool>,
}

impl VirtualSocket {
    pub fn send_text(&self, s: &str) {
        if self.closed.load(Ordering::Relaxed) {
            return;
        }
        let mut buf = Vec::with_capacity(2 + s.len());
        buf.push(TYPE_TEXT);
        buf.push(self.cid);
        buf.extend_from_slice(s.as_bytes());
        let _ = self.host_tx.send(RelayOut::Binary(buf));
    }

    pub fn send_binary(&self, data: &[u8]) {
        if self.closed.load(Ordering::Relaxed) {
            return;
        }
        if self.bin_queued.load(Ordering::Relaxed) > RELAY_BINARY_LIMIT {
            return;
        }
        let mut buf = Vec::with_capacity(2 + data.len());
        buf.push(TYPE_BINARY);
        buf.push(self.cid);
        buf.extend_from_slice(data);
        let sz = buf.len();
        self.bin_queued.fetch_add(sz, Ordering::Relaxed);
        if self.bin_tx.try_send((buf, sz)).is_err() {
            self.bin_queued.fetch_sub(sz, Ordering::Relaxed);
        }
    }

    pub fn close(&self, code: u16, reason: &str) {
        if self.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        let _ = self.host_tx.send(RelayOut::Ctrl(json!({
            "t": "_close",
            "cid": self.cid,
            "code": code,
            "reason": reason,
        }).to_string()));
    }
}

#[derive(Debug)]
enum RelayOut {
    Binary(Vec<u8>),
    Ctrl(String),
    Stop,
}

pub type OnRelayClient = Arc<dyn Fn(VirtualSocket, mpsc::UnboundedReceiver<VirtualMsg>, String) + Send + Sync>;

pub struct RelayHost {
    pub formatted: String,
    stop_tx: mpsc::UnboundedSender<RelayOut>,
}

impl RelayHost {
    pub async fn connect(
        relay_url: &str,
        on_client: OnRelayClient,
        on_drop: Arc<dyn Fn() + Send + Sync>,
    ) -> Result<Self, String> {
        let url = format!("{}/host", relay_origin(relay_url, true)?);
        // Keep the socket in this future until the code arrives. A timeout or
        // cancelled host request must leave no task that can later take clients.
        let (ws, formatted) = tokio::time::timeout(Duration::from_secs(10), async {
            let (mut ws, _) = tokio_tungstenite::connect_async_tls_with_config(&url, None, false, Some(crate::tls::ws_connector()))
                .await
                .map_err(|e| format!("Could not connect to the relay: {}", e))?;
            loop {
                match ws.next().await {
                    Some(Ok(TMsg::Text(txt))) => {
                        let msg = serde_json::from_str::<Value>(&txt).unwrap_or(Value::Null);
                        let code = msg.get("code").and_then(Value::as_str).unwrap_or("");
                        let formatted = format_code(code);
                        if msg.get("t").and_then(Value::as_str) != Some("hosted") || formatted.is_empty() {
                            return Err("The relay did not return a valid room code.".to_string());
                        }
                        return Ok((ws, formatted));
                    }
                    Some(Ok(TMsg::Ping(_) | TMsg::Pong(_))) => continue,
                    _ => return Err("Relay closed before room code arrived.".to_string()),
                }
            }
        })
        .await
        .map_err(|_| "Relay did not answer within 10 seconds.".to_string())??;

        let (mut ws_sink, mut ws_stream) = ws.split();
        let (out_tx, mut out_rx) = mpsc::unbounded_channel::<RelayOut>();
        let (bin_tx, mut bin_rx) = mpsc::channel::<(Vec<u8>, usize)>(RELAY_BINARY_QUEUE);
        let bin_queued = Arc::new(AtomicUsize::new(0));
        let bin_queued_w = bin_queued.clone();
        let (pong_tx, mut pong_rx) = mpsc::unbounded_channel();
        let (writer_done_tx, mut writer_done_rx) = tokio::sync::oneshot::channel::<()>();
        let stop_tx = out_tx.clone();

        // Dedicated writer task so a congested host->relay upload never stalls
        // reading guest messages or relay _pong heartbeats.
        let writer_task = tokio::spawn(async move {
            loop {
                tokio::select! {
                    biased;
                    p = pong_rx.recv() => {
                        match p {
                            Some(payload) => {
                                if ws_sink.send(TMsg::Pong(payload)).await.is_err() { break; }
                            }
                            None => break,
                        }
                    }
                    cmd = out_rx.recv() => {
                        match cmd {
                            Some(RelayOut::Binary(b)) => {
                                if ws_sink.send(TMsg::Binary(b.into())).await.is_err() { break; }
                            }
                            Some(RelayOut::Ctrl(s)) => {
                                if ws_sink.send(TMsg::Text(s.into())).await.is_err() { break; }
                            }
                            Some(RelayOut::Stop) | None => {
                                let _ = ws_sink.close().await;
                                break;
                            }
                        }
                    }
                    Some((b, sz)) = bin_rx.recv() => {
                        let ok = ws_sink.send(TMsg::Binary(b.into())).await.is_ok();
                        bin_queued_w.fetch_sub(sz, Ordering::Relaxed);
                        if !ok { break; }
                    }
                }
            }
            let _ = writer_done_tx.send(());
        });

        tokio::spawn(async move {
            let clients: Arc<Mutex<HashMap<u8, (mpsc::UnboundedSender<VirtualMsg>, Arc<AtomicBool>)>>> =
                Arc::new(Mutex::new(HashMap::new()));
            let mut last_pong = Instant::now();
            let mut ping_iv = tokio::time::interval(Duration::from_secs(15));
            ping_iv.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            ping_iv.tick().await;

            loop {
                tokio::select! {
                    biased;
                    _ = &mut writer_done_rx => {
                        break;
                    }
                    _ = ping_iv.tick() => {
                        if last_pong.elapsed() > Duration::from_secs(45) {
                            break;
                        }
                        let msg = json!({ "t": "_ping", "at": chrono::Utc::now().timestamp_millis() }).to_string();
                        if out_tx.send(RelayOut::Ctrl(msg)).is_err() {
                            break;
                        }
                    }
                    incoming = ws_stream.next() => {
                        match incoming {
                            Some(Ok(TMsg::Text(txt))) => {
                                let Ok(v) = serde_json::from_str::<Value>(&txt) else { continue };
                                let t = v.get("t").and_then(|x| x.as_str()).unwrap_or("");
                                match t {
                                    "_pong" => {
                                        last_pong = Instant::now();
                                    }
                                    "_open" => {
                                        let cid = v.get("cid").and_then(|x| x.as_u64()).unwrap_or(0) as u8;
                                        let query = v.get("query").and_then(|x| x.as_str()).unwrap_or("").to_string();
                                        if cid > 0 {
                                            let (tx, rx) = mpsc::unbounded_channel();
                                            let closed = Arc::new(AtomicBool::new(false));
                                            clients.lock().unwrap().insert(cid, (tx, closed.clone()));
                                            let vs = VirtualSocket { cid, host_tx: out_tx.clone(), bin_tx: bin_tx.clone(), bin_queued: bin_queued.clone(), closed };
                                            on_client(vs, rx, query);
                                        }
                                    }
                                    "_close" => {
                                        let cid = v.get("cid").and_then(|x| x.as_u64()).unwrap_or(0) as u8;
                                        if let Some((tx, closed)) = clients.lock().unwrap().remove(&cid) {
                                            closed.store(true, Ordering::SeqCst);
                                            let c = v.get("code").and_then(|x| x.as_u64()).unwrap_or(1006) as u16;
                                            let r = v.get("reason").and_then(|x| x.as_str()).unwrap_or("").to_string();
                                            let _ = tx.send(VirtualMsg::Closed(c, r));
                                        }
                                    }
                                    _ => {}
                                }
                            }
                            Some(Ok(TMsg::Binary(buf))) => {
                                if buf.len() >= 2 {
                                    let kind = buf[0];
                                    let cid = buf[1];
                                    let payload = &buf[2..];
                                    if let Some((tx, _)) = clients.lock().unwrap().get(&cid).cloned() {
                                        if kind == TYPE_TEXT {
                                            if let Ok(s) = std::str::from_utf8(payload) {
                                                let _ = tx.send(VirtualMsg::Text(s.to_string()));
                                            }
                                        } else if kind == TYPE_BINARY {
                                            let _ = tx.send(VirtualMsg::Binary(payload.to_vec()));
                                        }
                                    }
                                }
                            }
                            Some(Ok(TMsg::Ping(p))) => {
                                let _ = pong_tx.send(p);
                            }
                            Some(Ok(TMsg::Pong(_))) => {
                                last_pong = Instant::now();
                            }
                            Some(Ok(TMsg::Close(_))) | Some(Err(_)) | None => {
                                break;
                            }
                            _ => {}
                        }
                    }
                }
            }

            let _ = out_tx.send(RelayOut::Stop);
            drop(pong_tx);
            let writer_abort = writer_task.abort_handle();
            if tokio::time::timeout(Duration::from_secs(2), writer_task).await.is_err() {
                writer_abort.abort();
            }

            let leftover: Vec<_> = clients.lock().unwrap().drain().collect();
            for (_, (tx, closed)) in leftover {
                closed.store(true, Ordering::SeqCst);
                let _ = tx.send(VirtualMsg::Closed(1006, "relay closed".to_string()));
            }
            on_drop();
        });

        Ok(Self { formatted, stop_tx })
    }
}

impl Drop for RelayHost {
    fn drop(&mut self) {
        let _ = self.stop_tx.send(RelayOut::Stop);
    }
}

//--- Standalone relay server (--relay) ----------------------------------------

#[derive(Clone)]
struct RelayState {
    rooms: Arc<Mutex<HashMap<String, RelayRoom>>>,
}

#[derive(Clone)]
enum RelayMsgOut {
    Text(String),
    Binary(Vec<u8>),
    Close(u16, String),
}

#[derive(Clone)]
struct RelaySender {
    control: mpsc::UnboundedSender<RelayMsgOut>,
    binary: mpsc::Sender<(Vec<u8>, usize)>,
    bin_queued: Arc<AtomicUsize>,
}

impl RelaySender {
    fn send_control(&self, msg: RelayMsgOut) {
        let _ = self.control.send(msg);
    }

    fn send_binary(&self, data: Vec<u8>) {
        if self.bin_queued.load(Ordering::Relaxed) > RELAY_BINARY_LIMIT {
            return;
        }
        let sz = data.len();
        self.bin_queued.fetch_add(sz, Ordering::Relaxed);
        if self.binary.try_send((data, sz)).is_err() {
            self.bin_queued.fetch_sub(sz, Ordering::Relaxed);
        }
    }
}

fn spawn_relay_writer(
    mut sink: futures_util::stream::SplitSink<WebSocket, Message>,
) -> (RelaySender, tokio::task::JoinHandle<()>) {
    let (ctrl_tx, mut ctrl_rx) = mpsc::unbounded_channel::<RelayMsgOut>();
    let (bin_tx, mut bin_rx) = mpsc::channel::<(Vec<u8>, usize)>(RELAY_BINARY_QUEUE);
    let bin_queued = Arc::new(AtomicUsize::new(0));
    let bin_queued_w = bin_queued.clone();
    let task = tokio::spawn(async move {
        loop {
            tokio::select! {
                biased;
                m = ctrl_rx.recv() => {
                    match m {
                        Some(RelayMsgOut::Text(s)) => {
                            if sink.send(Message::Text(s.into())).await.is_err() { break; }
                        }
                        Some(RelayMsgOut::Binary(b)) => {
                            if sink.send(Message::Binary(b.into())).await.is_err() { break; }
                        }
                        Some(RelayMsgOut::Close(c, r)) => {
                            let _ = sink
                                .send(Message::Close(Some(axum::extract::ws::CloseFrame {
                                    code: c,
                                    reason: r.into(),
                                })))
                                .await;
                            break;
                        }
                        None => break,
                    }
                }
                Some((b, sz)) = bin_rx.recv() => {
                    let ok = sink.send(Message::Binary(b.into())).await.is_ok();
                    bin_queued_w.fetch_sub(sz, Ordering::Relaxed);
                    if !ok { break; }
                }
            }
        }
    });
    (RelaySender { control: ctrl_tx, binary: bin_tx, bin_queued }, task)
}

struct RelayRoom {
    host_tx: RelaySender,
    joiners: HashMap<u8, RelaySender>,
    next_cid: u8,
}

fn random_code(rooms: &HashMap<String, RelayRoom>) -> Option<String> {
    let mut rng = rand::rng();
    for _ in 0..64 {
        let mut code = String::with_capacity(6);
        for _ in 0..6 {
            let idx = rng.random_range(0..ALPHABET.len());
            code.push(ALPHABET[idx] as char);
        }
        if !rooms.contains_key(&code) {
            return Some(code);
        }
    }
    None
}

async fn relay_health(State(st): State<RelayState>) -> impl IntoResponse {
    let count = st.rooms.lock().unwrap().len();
    Json(json!({ "ok": true, "rooms": count }))
}

async fn relay_probe(State(st): State<RelayState>, AxumPath(raw): AxumPath<String>) -> impl IntoResponse {
    let code = normalize_code(&raw);
    let ok = !code.is_empty() && st.rooms.lock().unwrap().contains_key(&code);
    let status = if ok { StatusCode::OK } else { StatusCode::NOT_FOUND };
    (status, Json(json!({ "ok": ok, "code": code })))
}

async fn relay_host_ws(ws: WebSocketUpgrade, State(st): State<RelayState>) -> impl IntoResponse {
    ws.max_message_size(32 * 1024 * 1024)
        .max_frame_size(32 * 1024 * 1024)
        .on_upgrade(move |sock| handle_relay_host(sock, st))
}

async fn handle_relay_host(sock: WebSocket, st: RelayState) {
    let (sink, mut stream) = sock.split();
    let (tx, write_task) = spawn_relay_writer(sink);
    let opt_code = {
        let mut guard = st.rooms.lock().unwrap();
        let maybe_code = random_code(&guard);
        if let Some(code) = maybe_code {
            guard.insert(
                code.clone(),
                RelayRoom {
                    host_tx: tx.clone(),
                    joiners: HashMap::new(),
                    next_cid: 1,
                },
            );
            Some(code)
        } else {
            None
        }
    };
    let Some(code) = opt_code else {
        tx.send_control(RelayMsgOut::Close(1013, "No codes".to_string()));
        drop(tx);
        let _ = write_task.await;
        return;
    };
    tx.send_control(RelayMsgOut::Text(json!({ "t": "hosted", "code": code }).to_string()));

    while let Some(Ok(msg)) = stream.next().await {
        match msg {
            Message::Text(txt) => {
                if let Ok(v) = serde_json::from_str::<Value>(&txt) {
                    let t = v.get("t").and_then(|x| x.as_str()).unwrap_or("");
                    if t == "_ping" {
                        tx.send_control(RelayMsgOut::Text(
                            json!({ "t": "_pong", "at": v.get("at").cloned().unwrap_or(Value::Null) }).to_string(),
                        ));
                    } else if t == "_close" {
                        let cid = v.get("cid").and_then(|x| x.as_u64()).unwrap_or(0) as u8;
                        let c = v.get("code").and_then(|x| x.as_u64()).unwrap_or(1000) as u16;
                        let r = v.get("reason").and_then(|x| x.as_str()).unwrap_or("").to_string();
                        if let Some(jtx) = st
                            .rooms
                            .lock()
                            .unwrap()
                            .get_mut(&code)
                            .and_then(|room| room.joiners.remove(&cid))
                        {
                            let valid = if c == 1000 || (3000..=4999).contains(&c) { c } else { 1000 };
                            jtx.send_control(RelayMsgOut::Close(valid, r.chars().take(120).collect()));
                        }
                    }
                }
            }
            Message::Binary(buf) => {
                if buf.len() >= 2 {
                    let kind = buf[0];
                    let cid = buf[1];
                    let payload = &buf[2..];
                    if let Some(jtx) = st
                        .rooms
                        .lock()
                        .unwrap()
                        .get(&code)
                        .and_then(|r| r.joiners.get(&cid))
                        .cloned()
                    {
                        if kind == TYPE_TEXT {
                            if let Ok(s) = std::str::from_utf8(payload) {
                                jtx.send_control(RelayMsgOut::Text(s.to_string()));
                            }
                        } else if kind == TYPE_BINARY {
                            jtx.send_binary(payload.to_vec());
                        }
                    }
                }
            }
            Message::Close(_) => break,
            _ => {}
        }
    }

    if let Some(room) = st.rooms.lock().unwrap().remove(&code) {
        for (_, jtx) in room.joiners {
            jtx.send_control(RelayMsgOut::Close(1001, "Host closed room".to_string()));
        }
    }
    drop(tx);
    let _ = write_task.await;
}

async fn relay_join_ws(
    ws: WebSocketUpgrade,
    State(st): State<RelayState>,
    AxumPath(raw): AxumPath<String>,
    RawQuery(q): RawQuery,
) -> impl IntoResponse {
    ws.max_message_size(32 * 1024 * 1024)
        .max_frame_size(32 * 1024 * 1024)
        .on_upgrade(move |sock| handle_relay_join(sock, st, raw, q.unwrap_or_default()))
}

async fn handle_relay_join(sock: WebSocket, st: RelayState, raw: String, q: String) {
    let (mut sink, mut stream) = sock.split();
    let code = normalize_code(&raw);
    let mut setup_err = None;
    {
        let guard = st.rooms.lock().unwrap();
        if code.is_empty() || !guard.contains_key(&code) {
            setup_err = Some((4404u16, "Room not found"));
        } else if guard.get(&code).map(|r| r.joiners.len() >= MAX_JOINERS).unwrap_or(true) {
            setup_err = Some((4403u16, "Room full"));
        }
    }
    if let Some((close_code, reason)) = setup_err {
        let _ = sink
            .send(Message::Close(Some(axum::extract::ws::CloseFrame {
                code: close_code,
                reason: reason.into(),
            })))
            .await;
        return;
    }
    let (tx, write_task) = spawn_relay_writer(sink);
    let setup = 'setup: {
        let mut guard = st.rooms.lock().unwrap();
        let Some(room) = guard.get_mut(&code) else {
            break 'setup None;
        };
        if room.joiners.len() >= MAX_JOINERS {
            None
        } else {
            let mut assigned = 0u8;
            for _ in 0..254 {
                let cid = room.next_cid;
                room.next_cid = if room.next_cid >= 254 { 1 } else { room.next_cid + 1 };
                if !room.joiners.contains_key(&cid) {
                    assigned = cid;
                    break;
                }
            }
            if assigned == 0 {
                None
            } else {
                room.joiners.insert(assigned, tx.clone());
                let host_tx = room.host_tx.clone();
                let query = if q.is_empty() { String::new() } else { format!("?{}", q) };
                host_tx.send_control(RelayMsgOut::Text(
                    json!({ "t": "_open", "cid": assigned, "query": query }).to_string(),
                ));
                Some((assigned, host_tx))
            }
        }
    };
    let Some((cid, host_tx)) = setup else {
        let (close_code, reason) = {
            let guard = st.rooms.lock().unwrap();
            if code.is_empty() || !guard.contains_key(&code) {
                (4404, "Room not found")
            } else {
                (4403, "Room full")
            }
        };
        tx.send_control(RelayMsgOut::Close(close_code, reason.to_string()));
        drop(tx);
        let _ = write_task.await;
        return;
    };

    while let Some(Ok(msg)) = stream.next().await {
        match msg {
            Message::Text(txt) => {
                let bytes = txt.as_bytes();
                let mut out = Vec::with_capacity(2 + bytes.len());
                out.push(TYPE_TEXT);
                out.push(cid);
                out.extend_from_slice(bytes);
                host_tx.send_control(RelayMsgOut::Binary(out));
            }
            Message::Binary(buf) => {
                let mut out = Vec::with_capacity(2 + buf.len());
                out.push(TYPE_BINARY);
                out.push(cid);
                out.extend_from_slice(&buf);
                host_tx.send_binary(out);
            }
            Message::Close(frame) => {
                let (c, r) = frame
                    .map(|f| (f.code, f.reason.to_string()))
                    .unwrap_or((1000, String::new()));
                if let Some(room) = st.rooms.lock().unwrap().get_mut(&code) {
                    room.joiners.remove(&cid);
                }
                host_tx.send_control(RelayMsgOut::Text(
                    json!({ "t": "_close", "cid": cid, "code": c, "reason": r }).to_string(),
                ));
                break;
            }
            _ => {}
        }
    }

    if let Some(room) = st.rooms.lock().unwrap().get_mut(&code) {
        if room.joiners.remove(&cid).is_some() {
            host_tx.send_control(RelayMsgOut::Text(
                json!({ "t": "_close", "cid": cid, "code": 1006, "reason": "closed" }).to_string(),
            ));
        }
    }
    drop(tx);
    let _ = write_task.await;
}

pub async fn run_relay(port: u16) -> Result<(), String> {
    let state = RelayState {
        rooms: Arc::new(Mutex::new(HashMap::new())),
    };
    let app = Router::new()
        .route("/", get(|| async { "fh-coop relay" }))
        .route("/health", get(relay_health))
        .route("/probe/{code}", get(relay_probe))
        .route("/host", get(relay_host_ws))
        .route("/join/{code}", get(relay_join_ws))
        .with_state(state);

    let listener = tokio::net::TcpListener::bind(("0.0.0.0", port))
        .await
        .map_err(|e| format!("Failed to bind relay :{}: {}", port, e))?;
    let actual = listener.local_addr().map(|a| a.port()).unwrap_or(port);
    println!("fh-coop relay listening on :{}", actual);
    axum::serve(listener, app).await.map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn missing_room_closes_join_with_4404() {
        let state = RelayState { rooms: Arc::new(Mutex::new(HashMap::new())) };
        let app = Router::new().route("/join/{code}", get(relay_join_ws)).with_state(state);
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://{}/join/ABC-D23", addr)).await.unwrap();
        let msg = tokio::time::timeout(Duration::from_secs(3), ws.next()).await.unwrap();
        let Some(Ok(TMsg::Close(Some(frame)))) = msg else { panic!("expected a close frame, got {msg:?}") };
        assert_eq!(u16::from(frame.code), 4404);
        assert_eq!(frame.reason.as_str(), "Room not found");
        server.abort();
    }

    #[test]
    fn room_code_and_target_parsing() {
        assert_eq!(normalize_code("ab-cd23"), "ABCD23");
        assert_eq!(normalize_code("oil"), "");
        assert_eq!(normalize_code("ab01il"), "");
        assert_eq!(format_code("abcd23"), "ABC-D23");

        let code_t = parse_target("abc-d23", "https://relay.example.com").unwrap();
        match code_t {
            JoinTarget::Code { code, display, ws_origin, http_origin, .. } => {
                assert_eq!(code, "ABCD23");
                assert_eq!(display, "ABC-D23");
                assert_eq!(http_origin, "https://relay.example.com");
                assert_eq!(ws_origin, "wss://relay.example.com");
            }
            _ => panic!("expected code"),
        }

        let url_t = parse_target("https://demo.trycloudflare.com/?k=0123456789abcdef", "").unwrap();
        match url_t {
            JoinTarget::Url { origin, key, .. } => {
                assert_eq!(origin, "https://demo.trycloudflare.com");
                assert_eq!(key, "0123456789abcdef");
            }
            _ => panic!("expected url"),
        }

        assert!(parse_target("", "").is_err());
        assert!(parse_target("ftp://example.com", "").is_err());
        assert!(parse_target("ab-cd23", "").is_err());
    }

    #[test]
    fn virtual_socket_caps_binary_and_keeps_text_separate() {
        let (out_tx, mut out_rx) = mpsc::unbounded_channel::<RelayOut>();
        let (bin_tx, mut bin_rx) = mpsc::channel::<(Vec<u8>, usize)>(RELAY_BINARY_QUEUE);
        let bin_queued = Arc::new(AtomicUsize::new(0));
        let vs = VirtualSocket {
            cid: 3,
            host_tx: out_tx,
            bin_tx,
            bin_queued: bin_queued.clone(),
            closed: Arc::new(AtomicBool::new(false)),
        };
        let frame = vec![7u8; 40_000];
        for _ in 0..32 {
            vs.send_binary(&frame);
        }
        // Byte cap drops excess frames without blocking or leaking bin_queued.
        let queued_bytes = bin_queued.load(Ordering::Relaxed);
        assert!(queued_bytes <= RELAY_BINARY_LIMIT + frame.len() + 2);
        let mut count = 0;
        let mut sum = 0;
        while let Ok((b, sz)) = bin_rx.try_recv() {
            assert_eq!(b[0], TYPE_BINARY);
            assert_eq!(b[1], 3);
            assert_eq!(sz, b.len());
            sum += sz;
            count += 1;
        }
        assert!(count > 0 && count <= RELAY_BINARY_QUEUE);
        assert_eq!(sum, queued_bytes);
        // 100 small 2.5 KB video frames (~250 KB < 512 KB) must all enqueue without slot drops.
        bin_queued.store(0, Ordering::Relaxed);
        let small = vec![5u8; 2_500];
        for _ in 0..100 {
            vs.send_binary(&small);
        }
        let mut small_count = 0;
        while bin_rx.try_recv().is_ok() {
            small_count += 1;
        }
        assert_eq!(small_count, 100);
        // Control text always goes on the prioritized host_tx channel, never blocked by video.
        vs.send_text("{\"t\":\"ping\"}");
        match out_rx.try_recv().unwrap() {
            RelayOut::Binary(b) => {
                assert_eq!(b[0], TYPE_TEXT);
                assert_eq!(b[1], 3);
                assert_eq!(&b[2..], b"{\"t\":\"ping\"}");
            }
            other => panic!("expected TYPE_TEXT frame on control queue, got {other:?}"),
        }
    }

    #[test]
    fn relay_sender_drops_video_past_budget_and_keeps_control() {
        let (ctrl_tx, mut ctrl_rx) = mpsc::unbounded_channel::<RelayMsgOut>();
        let (bin_tx, mut bin_rx) = mpsc::channel::<(Vec<u8>, usize)>(RELAY_BINARY_QUEUE);
        let bin_queued = Arc::new(AtomicUsize::new(0));
        let sender = RelaySender { control: ctrl_tx, binary: bin_tx, bin_queued: bin_queued.clone() };
        for _ in 0..32 {
            sender.send_binary(vec![9u8; 40_000]);
        }
        let queued = bin_queued.load(Ordering::Relaxed);
        assert!(queued <= RELAY_BINARY_LIMIT + 40_000);
        let mut count = 0;
        let mut sum = 0;
        while let Ok((b, sz)) = bin_rx.try_recv() {
            assert_eq!(sz, b.len());
            sum += sz;
            count += 1;
        }
        assert!(count > 0 && count <= RELAY_BINARY_QUEUE);
        assert_eq!(sum, queued);
        bin_queued.store(0, Ordering::Relaxed);
        for _ in 0..100 {
            sender.send_binary(vec![4u8; 2_500]);
        }
        let mut small_count = 0;
        while bin_rx.try_recv().is_ok() {
            small_count += 1;
        }
        assert_eq!(small_count, 100);
        sender.send_control(RelayMsgOut::Text("ctrl".to_string()));
        assert!(matches!(ctrl_rx.try_recv().unwrap(), RelayMsgOut::Text(s) if s == "ctrl"));
    }
}
