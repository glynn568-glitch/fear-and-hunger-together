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
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use tokio_tungstenite::{connect_async, tungstenite::Message as TMsg};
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

pub fn ws_origin(relay_url: &str) -> Result<String, String> {
    let u = Url::parse(relay_url.trim()).map_err(|e| e.to_string())?;
    let proto = if u.scheme() == "https" || u.scheme() == "wss" {
        "wss"
    } else {
        "ws"
    };
    let host_port = match (u.host_str(), u.port()) {
        (Some(h), Some(p)) => format!("{}:{}", h, p),
        (Some(h), None) => h.to_string(),
        _ => return Err("relay URL has no host".to_string()),
    };
    let path = u.path().trim_end_matches('/');
    Ok(format!("{}://{}{}", proto, host_port, path))
}

pub fn http_origin(relay_url: &str) -> Result<String, String> {
    let u = Url::parse(relay_url.trim()).map_err(|e| e.to_string())?;
    let proto = if u.scheme() == "https" || u.scheme() == "wss" {
        "https"
    } else {
        "http"
    };
    let host_port = match (u.host_str(), u.port()) {
        (Some(h), Some(p)) => format!("{}:{}", h, p),
        (Some(h), None) => h.to_string(),
        _ => return Err("relay URL has no host".to_string()),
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
            ws_origin: ws_origin(relay_url)?,
            http_origin: http_origin(relay_url)?,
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
    let ip_re = Regex::new(r"^\d+\.\d+\.\d+\.\d+$").unwrap();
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

#[derive(Clone)]
pub struct VirtualSocket {
    pub cid: u8,
    host_tx: mpsc::UnboundedSender<RelayOut>,
    pub closed: Arc<AtomicBool>,
}

impl VirtualSocket {
    pub fn send_text(&self, s: String) {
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
        let mut buf = Vec::with_capacity(2 + data.len());
        buf.push(TYPE_BINARY);
        buf.push(self.cid);
        buf.extend_from_slice(data);
        let _ = self.host_tx.send(RelayOut::Binary(buf));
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
    relay_ws: String,
    pub code: Arc<Mutex<String>>,
    pub formatted: Arc<Mutex<String>>,
    pub ready: Arc<AtomicBool>,
    stop_tx: Mutex<Option<mpsc::UnboundedSender<RelayOut>>>,
}

impl RelayHost {
    pub fn new(relay_url: &str) -> Result<Self, String> {
        Ok(Self {
            relay_ws: ws_origin(relay_url)?,
            code: Arc::new(Mutex::new(String::new())),
            formatted: Arc::new(Mutex::new(String::new())),
            ready: Arc::new(AtomicBool::new(false)),
            stop_tx: Mutex::new(None),
        })
    }

    pub async fn start(
        &self,
        on_client: OnRelayClient,
        on_drop: Arc<dyn Fn() + Send + Sync>,
    ) -> Result<String, String> {
        {
            let f = self.formatted.lock().unwrap();
            if self.ready.load(Ordering::Relaxed) && !f.is_empty() {
                return Ok(f.clone());
            }
        }
        let url = format!("{}/host", self.relay_ws);
        let (ws, _) = tokio::time::timeout(Duration::from_secs(10), connect_async(&url))
            .await
            .map_err(|_| "Relay did not answer within 10 seconds.".to_string())?
            .map_err(|e| format!("Could not connect to the relay: {}", e))?;

        let (mut ws_sink, mut ws_stream) = ws.split();
        let (out_tx, mut out_rx) = mpsc::unbounded_channel::<RelayOut>();
        *self.stop_tx.lock().unwrap() = Some(out_tx.clone());

        let (ready_tx, ready_rx) = tokio::sync::oneshot::channel::<Result<String, String>>();
        let code_ref = self.code.clone();
        let fmt_ref = self.formatted.clone();
        let ready_ref = self.ready.clone();

        tokio::spawn(async move {
            let clients: Arc<Mutex<HashMap<u8, (mpsc::UnboundedSender<VirtualMsg>, Arc<AtomicBool>)>>> =
                Arc::new(Mutex::new(HashMap::new()));
            let mut ready_tx = Some(ready_tx);
            let mut last_pong = Instant::now();
            let mut ping_iv = tokio::time::interval(Duration::from_secs(15));
            ping_iv.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            ping_iv.tick().await;

            loop {
                tokio::select! {
                    biased;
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
                    _ = ping_iv.tick() => {
                        if last_pong.elapsed() > Duration::from_secs(45) {
                            break;
                        }
                        let msg = json!({ "t": "_ping", "at": chrono::Utc::now().timestamp_millis() }).to_string();
                        if ws_sink.send(TMsg::Text(msg.into())).await.is_err() {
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
                                    "hosted" => {
                                        if let Some(c) = v.get("code").and_then(|x| x.as_str()) {
                                            let f = format_code(c);
                                            *code_ref.lock().unwrap() = c.to_string();
                                            *fmt_ref.lock().unwrap() = f.clone();
                                            ready_ref.store(true, Ordering::SeqCst);
                                            if let Some(tx) = ready_tx.take() {
                                                let _ = tx.send(Ok(f));
                                            }
                                        }
                                    }
                                    "_open" => {
                                        let cid = v.get("cid").and_then(|x| x.as_u64()).unwrap_or(0) as u8;
                                        let query = v.get("query").and_then(|x| x.as_str()).unwrap_or("").to_string();
                                        if cid > 0 {
                                            let (tx, rx) = mpsc::unbounded_channel();
                                            let closed = Arc::new(AtomicBool::new(false));
                                            clients.lock().unwrap().insert(cid, (tx, closed.clone()));
                                            let vs = VirtualSocket { cid, host_tx: out_tx.clone(), closed };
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
                                let _ = ws_sink.send(TMsg::Pong(p)).await;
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

            let was_ready = ready_ref.swap(false, Ordering::SeqCst);
            *code_ref.lock().unwrap() = String::new();
            *fmt_ref.lock().unwrap() = String::new();
            let leftover: Vec<_> = clients.lock().unwrap().drain().collect();
            for (_, (tx, closed)) in leftover {
                closed.store(true, Ordering::SeqCst);
                let _ = tx.send(VirtualMsg::Closed(1006, "relay closed".to_string()));
            }
            if let Some(tx) = ready_tx.take() {
                let _ = tx.send(Err("Could not connect to the relay.".to_string()));
            } else if was_ready {
                on_drop();
            }
        });

        tokio::time::timeout(Duration::from_secs(10), ready_rx)
            .await
            .map_err(|_| {
                self.stop();
                "Relay did not answer within 10 seconds.".to_string()
            })?
            .map_err(|_| "Relay closed before room code arrived.".to_string())?
    }

    pub fn stop(&self) {
        self.ready.store(false, Ordering::SeqCst);
        *self.code.lock().unwrap() = String::new();
        *self.formatted.lock().unwrap() = String::new();
        if let Some(tx) = self.stop_tx.lock().unwrap().take() {
            let _ = tx.send(RelayOut::Stop);
        }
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

struct RelayRoom {
    host_tx: mpsc::UnboundedSender<RelayMsgOut>,
    joiners: HashMap<u8, mpsc::UnboundedSender<RelayMsgOut>>,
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
    let (mut sink, mut stream) = sock.split();
    let (tx, mut rx) = mpsc::unbounded_channel::<RelayMsgOut>();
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
        let _ = sink.close().await;
        return;
    };
    let _ = tx.send(RelayMsgOut::Text(json!({ "t": "hosted", "code": code }).to_string()));

    let write_task = tokio::spawn(async move {
        while let Some(m) = rx.recv().await {
            match m {
                RelayMsgOut::Text(s) => {
                    if sink.send(Message::Text(s.into())).await.is_err() {
                        break;
                    }
                }
                RelayMsgOut::Binary(b) => {
                    if sink.send(Message::Binary(b.into())).await.is_err() {
                        break;
                    }
                }
                RelayMsgOut::Close(c, r) => {
                    let _ = sink
                        .send(Message::Close(Some(axum::extract::ws::CloseFrame {
                            code: c,
                            reason: r.into(),
                        })))
                        .await;
                    break;
                }
            }
        }
    });

    while let Some(Ok(msg)) = stream.next().await {
        match msg {
            Message::Text(txt) => {
                if let Ok(v) = serde_json::from_str::<Value>(&txt) {
                    let t = v.get("t").and_then(|x| x.as_str()).unwrap_or("");
                    if t == "_ping" {
                        let _ = tx.send(RelayMsgOut::Text(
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
                            let _ = jtx.send(RelayMsgOut::Close(valid, r.chars().take(120).collect()));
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
                                let _ = jtx.send(RelayMsgOut::Text(s.to_string()));
                            }
                        } else if kind == TYPE_BINARY {
                            let _ = jtx.send(RelayMsgOut::Binary(payload.to_vec()));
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
            let _ = jtx.send(RelayMsgOut::Close(1001, "Host closed room".to_string()));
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
    let (tx, mut rx) = mpsc::unbounded_channel::<RelayMsgOut>();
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
                let _ = host_tx.send(RelayMsgOut::Text(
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
        let _ = sink
            .send(Message::Close(Some(axum::extract::ws::CloseFrame {
                code: close_code,
                reason: reason.into(),
            })))
            .await;
        return;
    };

    let write_task = tokio::spawn(async move {
        while let Some(m) = rx.recv().await {
            match m {
                RelayMsgOut::Text(s) => {
                    if sink.send(Message::Text(s.into())).await.is_err() {
                        break;
                    }
                }
                RelayMsgOut::Binary(b) => {
                    if sink.send(Message::Binary(b.into())).await.is_err() {
                        break;
                    }
                }
                RelayMsgOut::Close(c, r) => {
                    let _ = sink
                        .send(Message::Close(Some(axum::extract::ws::CloseFrame {
                            code: c,
                            reason: r.into(),
                        })))
                        .await;
                    break;
                }
            }
        }
    });

    while let Some(Ok(msg)) = stream.next().await {
        match msg {
            Message::Text(txt) => {
                let bytes = txt.as_bytes();
                let mut out = Vec::with_capacity(2 + bytes.len());
                out.push(TYPE_TEXT);
                out.push(cid);
                out.extend_from_slice(bytes);
                let _ = host_tx.send(RelayMsgOut::Binary(out));
            }
            Message::Binary(buf) => {
                let mut out = Vec::with_capacity(2 + buf.len());
                out.push(TYPE_BINARY);
                out.push(cid);
                out.extend_from_slice(&buf);
                let _ = host_tx.send(RelayMsgOut::Binary(out));
            }
            Message::Close(frame) => {
                let (c, r) = frame
                    .map(|f| (f.code, f.reason.to_string()))
                    .unwrap_or((1000, String::new()));
                if let Some(room) = st.rooms.lock().unwrap().get_mut(&code) {
                    room.joiners.remove(&cid);
                }
                let _ = host_tx.send(RelayMsgOut::Text(
                    json!({ "t": "_close", "cid": cid, "code": c, "reason": r }).to_string(),
                ));
                break;
            }
            _ => {}
        }
    }

    if let Some(room) = st.rooms.lock().unwrap().get_mut(&code) {
        if room.joiners.remove(&cid).is_some() {
            let _ = host_tx.send(RelayMsgOut::Text(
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
        let (mut ws, _) = connect_async(format!("ws://{}/join/ABC-D23", addr)).await.unwrap();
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
}
