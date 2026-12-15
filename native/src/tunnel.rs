use rand::Rng;
use regex::Regex;
use sha2::{Digest, Sha256};
use std::env;
use std::fs;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{
    atomic::{AtomicBool, AtomicU32, Ordering},
    Arc, Mutex, OnceLock,
};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::net::{lookup_host, UdpSocket};
use tokio::process::{Child, Command};

use crate::paths::{app_root, data_dir};

const CF_VERSION: &str = "2026.10.0";

fn build_spec() -> Option<(&'static str, &'static str, &'static str)> {
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    return Some((
        "cloudflared-windows-amd64.exe",
        "86aee4017b26625cee8484c113558f48effa4cd47f7aa05fcf425604e5d2b23c",
        "cloudflared.exe",
    ));
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    return Some((
        "cloudflared-linux-amd64",
        "d33ff2d14475178d2012c2c56beba87389ac5ded27649519f198a7d3134a99db",
        "cloudflared",
    ));
    #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
    return Some((
        "cloudflared-linux-arm64",
        "e6422b9d4f72d3194bc5a38676f13667c06666523217b842a877d72a80b5ac08",
        "cloudflared",
    ));
    #[cfg(not(any(
        all(target_os = "windows", target_arch = "x86_64"),
        all(target_os = "linux", target_arch = "x86_64"),
        all(target_os = "linux", target_arch = "aarch64")
    )))]
    return None;
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

static FETCH_LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
static PART_SEQ: AtomicU32 = AtomicU32::new(0);

async fn fetch_cloudflared() -> Result<PathBuf, String> {
    let Some((file, expected_sha, local_name)) = build_spec() else {
        return Err("hosting online is not available on this system".to_string());
    };
    let _guard = FETCH_LOCK
        .get_or_init(|| tokio::sync::Mutex::new(()))
        .lock()
        .await;
    let legacy = app_root().join("tools").join(local_name);
    if legacy.is_file() {
        if let Ok(b) = fs::read(&legacy) {
            if sha256_hex(&b) == expected_sha {
                return Ok(legacy);
            }
        }
    }
    let dir = data_dir();
    let _ = fs::create_dir_all(&dir);
    let exe = dir.join(local_name);
    if exe.is_file() {
        if let Ok(b) = fs::read(&exe) {
            if sha256_hex(&b) == expected_sha {
                return Ok(exe);
            }
        }
        let _ = fs::remove_file(&exe);
    }

    let url = format!(
        "https://github.com/cloudflare/cloudflared/releases/download/{}/{}",
        CF_VERSION, file
    );
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(180))
        .build()
        .map_err(|e| e.to_string())?;
    let resp = client
        .get(&url)
        .send()
        .await
        .map_err(|e| format!("could not download cloudflared: {}", e))?;
    if !resp.status().is_success() {
        return Err(format!("could not download cloudflared: the download answered {}", resp.status().as_u16()));
    }
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("could not download cloudflared: {}", e))?;
    if sha256_hex(&bytes) != expected_sha {
        return Err("could not download cloudflared: the download did not match its published checksum".to_string());
    }
    let seq = PART_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = dir.join(format!("{}.{}.{}.part", local_name, std::process::id(), seq));
    fs::write(&tmp, &bytes).map_err(|e| e.to_string())?;
    let mut rename_err = None;
    for attempt in 0..5 {
        match fs::rename(&tmp, &exe) {
            Ok(()) => {
                rename_err = None;
                break;
            }
            Err(e) => {
                if exe.is_file() {
                    if let Ok(b) = fs::read(&exe) {
                        if sha256_hex(&b) == expected_sha {
                            let _ = fs::remove_file(&tmp);
                            rename_err = None;
                            break;
                        }
                    }
                }
                rename_err = Some(e);
                if attempt < 4 {
                    tokio::time::sleep(Duration::from_millis(150)).await;
                }
            }
        }
    }
    if let Some(e) = rename_err {
        let _ = fs::remove_file(&tmp);
        return Err(e.to_string());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&exe, fs::Permissions::from_mode(0o755));
    }
    Ok(exe)
}

pub fn address_in(said: &str) -> Option<String> {
    let re = Regex::new(r"https://([a-z0-9-]+)\.trycloudflare\.com").ok()?;
    for cap in re.captures_iter(said) {
        if &cap[1] != "api" {
            return Some(cap[0].to_string());
        }
    }
    None
}

fn why_stopped(code: Option<i32>, said: &str) -> String {
    let lower = said.to_ascii_lowercase();
    if lower.contains("quick tunnel provisioning failed") || lower.contains("failed to unmarshal quick tunnel") {
        return "Cloudflare gave out no link just now (it does on a busy day, or after many links in a short time). Try again in a minute.".to_string();
    }
    if lower.contains("failed to request quick tunnel") {
        return "Cloudflare could not be reached. Check this PC's internet connection and try again in a minute.".to_string();
    }
    let last_line = said.trim().lines().last().unwrap_or("").to_string();
    format!("cloudflared stopped ({}): {}", code.map(|c| c.to_string()).unwrap_or_default(), last_line)
}

pub struct Tunnel {
    pub port: AtomicU32,
    pub url: Arc<Mutex<String>>,
    pub ready: Arc<AtomicBool>,
    registered: Arc<AtomicBool>,
    round: Arc<AtomicU32>,
    child: Arc<Mutex<Option<Child>>>,
}

impl Tunnel {
    pub fn new(port: u16) -> Self {
        Self {
            port: AtomicU32::new(port as u32),
            url: Arc::new(Mutex::new(String::new())),
            ready: Arc::new(AtomicBool::new(false)),
            registered: Arc::new(AtomicBool::new(false)),
            round: Arc::new(AtomicU32::new(0)),
            child: Arc::new(Mutex::new(None)),
        }
    }

    pub fn get_url(&self) -> String {
        self.url.lock().unwrap().clone()
    }

    pub fn is_ready(&self) -> bool {
        self.ready.load(Ordering::Relaxed)
    }

    fn watch_published(
        &self,
        round: u32,
        target_url: String,
        log_fn: Arc<dyn Fn(String) + Send + Sync>,
        on_ready: Arc<dyn Fn() + Send + Sync>,
    ) {
        spawn_publish_watch(
            self.round.clone(),
            self.url.clone(),
            self.ready.clone(),
            self.registered.clone(),
            round,
            target_url,
            log_fn,
            on_ready,
        );
    }

    pub async fn when_ready(&self, ms: u64) -> bool {
        let deadline = Instant::now() + Duration::from_millis(ms);
        while Instant::now() < deadline {
            if self.ready.load(Ordering::Relaxed) {
                return true;
            }
            if self.url.lock().unwrap().is_empty() {
                return false;
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        self.ready.load(Ordering::Relaxed)
    }

    pub async fn start(
        &self,
        log_fn: Arc<dyn Fn(String) + Send + Sync>,
        on_ready: Arc<dyn Fn() + Send + Sync>,
        on_drop: Arc<dyn Fn() + Send + Sync>,
    ) -> Result<String, String> {
        {
            let cur = self.url.lock().unwrap();
            if !cur.is_empty() {
                return Ok(cur.clone());
            }
        }
        let round = self.round.fetch_add(1, Ordering::SeqCst) + 1;
        self.registered.store(false, Ordering::SeqCst);
        self.ready.store(false, Ordering::SeqCst);

        if let Ok(fake) = env::var("FH_TUNNEL_FAKE") {
            if !fake.is_empty() {
                *self.url.lock().unwrap() = fake.clone();
                self.registered.store(true, Ordering::SeqCst);
                let use_doh = env::var("FH_DOH").is_ok() || env::var("FH_NS").is_ok();
                self.ready.store(!use_doh, Ordering::SeqCst);
                if use_doh {
                    self.watch_published(round, fake.clone(), log_fn.clone(), on_ready);
                }
                if let Ok(drop_ms_str) = env::var("FH_TUNNEL_FAKE_DROP") {
                    if let Ok(drop_ms) = drop_ms_str.parse::<u64>() {
                        if drop_ms > 0 {
                            let round_ref = self.round.clone();
                            let url_ref = self.url.clone();
                            let ready_ref = self.ready.clone();
                            tokio::spawn(async move {
                                while round_ref.load(Ordering::Relaxed) == round {
                                    if ready_ref.load(Ordering::Relaxed) {
                                        tokio::time::sleep(Duration::from_millis(drop_ms)).await;
                                        if let Some(mut current) = current_url(&round_ref, &url_ref, round) {
                                            if current.is_empty() { return; }
                                            current.clear();
                                            ready_ref.store(false, Ordering::SeqCst);
                                            drop(current);
                                            on_drop();
                                        }
                                        return;
                                    }
                                    tokio::time::sleep(Duration::from_millis(250)).await;
                                }
                            });
                        }
                    }
                }
                return Ok(fake);
            }
        }

        let exe = fetch_cloudflared().await?;
        if self.round.load(Ordering::SeqCst) != round { return Err("stopped".to_string()); }
        let port = self.port.load(Ordering::Relaxed);
        let mut cmd = Command::new(&exe);
        cmd.arg("tunnel").arg("--no-autoupdate");
        if let Ok(svc) = env::var("FH_QUICK_SERVICE") {
            if !svc.is_empty() {
                cmd.arg("--quick-service").arg(svc);
            }
        }
        cmd.arg("--url").arg(format!("http://127.0.0.1:{}", port));
        cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped());
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = cmd.spawn().map_err(|e| format!("cloudflared could not start: {}", e))?;
        let stderr = child.stderr.take().ok_or_else(|| "cloudflared stderr unavailable".to_string())?;
        {
            let Some(_current) = current_url(&self.round, &self.url, round) else {
                let _ = child.start_kill();
                return Err("stopped".to_string());
            };
            *self.child.lock().unwrap() = Some(child);
        }

        let (addr_tx, addr_rx) = tokio::sync::oneshot::channel::<Result<String, String>>();
        let url_ref = self.url.clone();
        let ready_ref = self.ready.clone();
        let reg_ref = self.registered.clone();
        let round_ref = self.round.clone();
        let child_ref = self.child.clone();

        let doh_watch_args = (round_ref.clone(), url_ref.clone(), ready_ref.clone(), reg_ref.clone(), log_fn.clone(), on_ready);

        tokio::spawn(async move {
            let mut reader = BufReader::new(stderr).lines();
            let mut said = String::new();
            let mut addr_tx = Some(addr_tx);
            let mut warned = 0usize;
            let mut warned_at = Instant::now();
            while let Ok(Some(line)) = reader.next_line().await {
                if round_ref.load(Ordering::Relaxed) != round {
                    return;
                }
                said.push_str(&line);
                said.push('\n');
                if said.len() > 4000 {
                    let mut cut = said.len() - 4000;
                    while !said.is_char_boundary(cut) { cut += 1; }
                    said.drain(..cut);
                }
                if !url_ref.lock().unwrap().is_empty() && (line.contains("ERR") || line.contains("WRN")) {
                    if warned_at.elapsed() > Duration::from_secs(60) {
                        warned_at = Instant::now();
                        warned = 0;
                    }
                    warned += 1;
                    if warned <= 20 {
                        log_fn(format!("cloudflared: {}", line.trim().chars().take(300).collect::<String>()));
                    }
                }
                let Some(mut current) = current_url(&round_ref, &url_ref, round) else { return };
                if line.contains("Registered tunnel connection") {
                    reg_ref.store(true, Ordering::SeqCst);
                }
                if current.is_empty() {
                    if let Some(addr) = address_in(&said) {
                        *current = addr.clone();
                        ready_ref.store(false, Ordering::SeqCst);
                        let (rr, ur, rdr, rgr, lfn, cb) = doh_watch_args.clone();
                        spawn_publish_watch(rr, ur, rdr, rgr, round, addr.clone(), lfn, cb);
                        if let Some(tx) = addr_tx.take() {
                            let _ = tx.send(Ok(addr));
                        }
                    }
                }
            }
            let Some(mut current) = current_url(&round_ref, &url_ref, round) else { return };
            let code = child_ref.lock().unwrap().take().and_then(|mut c| c.try_wait().ok().flatten().and_then(|s| s.code()));
            let was = std::mem::take(&mut *current);
            reg_ref.store(false, Ordering::SeqCst);
            ready_ref.store(false, Ordering::SeqCst);
            drop(current);
            if was.is_empty() {
                let why = why_stopped(code, &said);
                log_fn(why.clone());
                if let Some(tx) = addr_tx.take() {
                    let _ = tx.send(Err(why));
                }
            } else {
                log_fn(format!("cloudflared stopped ({:?}) while online", code));
                on_drop();
            }
        });

        match tokio::time::timeout(Duration::from_secs(40), addr_rx).await {
            Ok(Ok(Ok(addr))) => Ok(addr),
            Ok(Ok(Err(e))) => Err(e),
            Ok(Err(_)) => Err("cloudflared stopped before returning an address".to_string()),
            Err(_) => {
                self.stop();
                Err("no tunnel address after 40 seconds".to_string())
            }
        }
    }

    pub fn stop(&self) {
        let mut current = self.url.lock().unwrap();
        self.round.fetch_add(1, Ordering::SeqCst);
        current.clear();
        self.ready.store(false, Ordering::SeqCst);
        self.registered.store(false, Ordering::SeqCst);
        if let Some(mut child) = self.child.lock().unwrap().take() {
            let _ = child.start_kill();
        }
    }
}

// Stop and the worker must agree on the round under the same lock. A line
// read before Stop, or the old helper's exit, cannot touch its replacement.
fn current_url<'a>(
    rounds: &AtomicU32, url: &'a Mutex<String>, round: u32,
) -> Option<std::sync::MutexGuard<'a, String>> {
    let current = url.lock().unwrap();
    (rounds.load(Ordering::SeqCst) == round).then_some(current)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum DnsAnswer {
    Yes,
    No,
    None,
}

fn encode_dns_a_query(host: &str, txid: u16) -> Vec<u8> {
    let mut pkt = Vec::with_capacity(32 + host.len());
    pkt.extend_from_slice(&txid.to_be_bytes());
    pkt.extend_from_slice(&[0x01, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
    for label in host.trim_end_matches('.').split('.') {
        let bytes = label.as_bytes();
        if bytes.is_empty() || bytes.len() > 63 {
            continue;
        }
        pkt.push(bytes.len() as u8);
        pkt.extend_from_slice(bytes);
    }
    pkt.push(0);
    pkt.extend_from_slice(&[0x00, 0x01, 0x00, 0x01]); // QTYPE=A, QCLASS=IN
    pkt
}

// Expand a DNS name to wire labels. A compression pointer terminates the name
// here and continues at an earlier name. Requiring backward progress bounds loops.
fn dns_name(packet: &[u8], cursor: &mut usize) -> Option<Vec<u8>> {
    let mut pos = *cursor;
    let mut limit = pos;
    let mut end = None;
    let mut name = Vec::new();
    loop {
        let len = *packet.get(pos)? as usize;
        match len {
            0 => {
                *cursor = end.unwrap_or(pos + 1);
                name.push(0);
                return Some(name);
            }
            1..=63 if name.len() + len + 2 <= 255 => {
                let next = pos + 1 + len;
                name.extend_from_slice(packet.get(pos..next)?);
                pos = next;
            }
            192..=255 => {
                let offset = ((len & 63) << 8) | *packet.get(pos + 1)? as usize;
                if offset < 12 || offset >= limit { return None; }
                end.get_or_insert(pos + 2);
                pos = offset;
                limit = offset;
            }
            _ => return None,
        }
    }
}

fn parse_dns_a_response(resp: &[u8], query: &[u8]) -> DnsAnswer {
    // Match the transaction and the one IN A question. Ignore truncated or
    // malformed replies so the resolver fallback remains available.
    if query.len() < 17 || resp.len() < query.len() || resp[..2] != query[..2]
        || resp[2] & 0xfa != 0x80 || resp[4..6] != [0, 1]
        || !resp[12..query.len()].eq_ignore_ascii_case(&query[12..])
    {
        return DnsAnswer::None;
    }
    match resp[3] & 0x0f {
        0 => {}
        3 => return DnsAnswer::No,
        _ => return DnsAnswer::None,
    }

    // A CNAME alone is not an address. Accept an A record for this name or
    // the end of its alias chain, regardless of the order of the answers.
    let mut pos = query.len();
    let mut aliases = Vec::new();
    let mut addresses = Vec::new();
    for _ in 0..u16::from_be_bytes([resp[6], resp[7]]) {
        let Some(owner) = dns_name(resp, &mut pos) else { return DnsAnswer::None };
        let Some(header) = resp.get(pos..pos + 10) else { return DnsAnswer::None };
        let len = u16::from_be_bytes([header[8], header[9]]) as usize;
        pos += 10;
        let end = pos + len;
        if end > resp.len() { return DnsAnswer::None; }
        match header[..4] {
            [0, 1, 0, 1] if len == 4 => addresses.push(owner),
            [0, 1, 0, 1] => return DnsAnswer::None,
            [0, 5, 0, 1] => {
                let Some(target) = dns_name(resp, &mut pos) else { return DnsAnswer::None };
                if pos != end { return DnsAnswer::None; }
                aliases.push((owner, target));
            }
            _ => {}
        }
        pos = end;
    }
    let mut wanted = &query[12..query.len() - 4];
    for _ in 0..=aliases.len() {
        if addresses.iter().any(|a| a.eq_ignore_ascii_case(wanted)) { return DnsAnswer::Yes; }
        let Some((_, next)) = aliases.iter().find(|(name, _)| name.eq_ignore_ascii_case(wanted))
            else { return DnsAnswer::No };
        wanted = next;
    }
    DnsAnswer::None
}

async fn resolve_zone_servers() -> Vec<SocketAddr> {
    if let Ok(raw) = env::var("FH_NS") {
        let mut out = Vec::new();
        for tok in raw.split(',').map(str::trim).filter(|s| !s.is_empty()) {
            let with_port = if tok.contains(':') {
                tok.to_string()
            } else {
                format!("{}:53", tok)
            };
            if let Ok(addr) = with_port.parse::<SocketAddr>() {
                out.push(addr);
            } else if let Ok(addrs) = lookup_host(&with_port).await {
                if let Some(a) = addrs.into_iter().next() {
                    out.push(a);
                }
            }
        }
        return out;
    }
    let mut out = Vec::new();
    for host in ["kevin.ns.cloudflare.com:53", "marjory.ns.cloudflare.com:53"] {
        if let Ok(addrs) = lookup_host(host).await {
            if let Some(a) = addrs.into_iter().find(|a| a.is_ipv4()) {
                out.push(a);
            }
        }
    }
    out
}

async fn query_udp_dns(server: SocketAddr, host: &str) -> DnsAnswer {
    let bind_addr = if server.is_ipv6() { "[::]:0" } else { "0.0.0.0:0" };
    let Ok(sock) = UdpSocket::bind(bind_addr).await else {
        return DnsAnswer::None;
    };
    let txid: u16 = rand::rng().random();
    let req = encode_dns_a_query(host, txid);
    if sock.send_to(&req, server).await.is_err() {
        return DnsAnswer::None;
    }
    let mut buf = [0u8; 512];
    match tokio::time::timeout(Duration::from_secs(2), sock.recv_from(&mut buf)).await {
        Ok(Ok((n, from))) if from == server => parse_dns_a_response(&buf[..n], &req),
        _ => DnsAnswer::None,
    }
}

// Registration connects the host to the edge. An explicit DNS miss still
// keeps friends out. When a signal is unavailable, check the game without a key.
async fn publication_confirmed(dns: DnsAnswer, registered: bool, slow: bool, target_url: &str) -> bool {
    match dns {
        DnsAnswer::No => return false,
        DnsAnswer::Yes if registered => return true,
        DnsAnswer::Yes if !slow => return false,
        _ => {}
    }
    let url = format!("{}/coop/hello", target_url.trim_end_matches('/'));
    let Ok(client) = reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .redirect(reqwest::redirect::Policy::none())
        .build()
    else {
        return false;
    };
    let Ok(resp) = client.get(&url).send().await else {
        return false;
    };
    if resp.status().is_success() {
        return resp.json::<serde_json::Value>().await.is_ok_and(|j| {
            j["fh"] == "together" && j["hosting"] == true
        });
    }
    if resp.status().as_u16() == 403 {
        if let Ok(body) = resp.text().await {
            return body.trim() == "Ask the host for the full link.";
        }
    }
    false
}

// A probe can finish after a stop, restart or spontaneous exit. Release the
// URL lock before notifying the server, which reads the URL again.
fn mark_ready(
    round_ref: &AtomicU32, url_ref: &Mutex<String>, ready_ref: &AtomicBool,
    round: u32, target_url: &str,
) -> bool {
    let current = url_ref.lock().unwrap();
    round_ref.load(Ordering::SeqCst) == round && *current == target_url
        && !ready_ref.swap(true, Ordering::SeqCst)
}

#[allow(clippy::too_many_arguments)]
async fn run_doh_watch(
    round_ref: Arc<AtomicU32>,
    url_ref: Arc<Mutex<String>>,
    ready_ref: Arc<AtomicBool>,
    reg_ref: Arc<AtomicBool>,
    round: u32,
    target_url: String,
    host: String,
    since: Instant,
    on_ready: Arc<dyn Fn() + Send + Sync>,
) {
    let doh = env::var("FH_DOH").unwrap_or_else(|_| "https://cloudflare-dns.com/dns-query".to_string());
    let client = reqwest::Client::builder().timeout(Duration::from_secs(5)).build().ok();
    let mut failures = 0u32;
    loop {
        if round_ref.load(Ordering::Relaxed) != round || url_ref.lock().unwrap().is_empty() {
            return;
        }
        let timed_out = since.elapsed() > Duration::from_secs(90);
        let answer = if let Some(c) = &client {
            match c
                .get(format!("{}?name={}&type=A", doh, host))
                .header("accept", "application/dns-json")
                .send()
                .await
            {
                Ok(r) if r.status().is_success() => match r.json::<serde_json::Value>().await {
                    Ok(j) if j["Status"] == 0 && j["Answer"].as_array()
                        .is_some_and(|a| a.iter().any(|rr| rr["type"] == 1)) => DnsAnswer::Yes,
                    Ok(j) if j["Status"] == 3 || j["Status"] == 0 => DnsAnswer::No,
                    _ => DnsAnswer::None,
                },
                _ => DnsAnswer::None,
            }
        } else {
            DnsAnswer::None
        };
        failures = if answer == DnsAnswer::None { failures + 1 } else { 0 };
        if (answer != DnsAnswer::None || failures >= 4)
            && publication_confirmed(answer, reg_ref.load(Ordering::Relaxed), timed_out, &target_url).await
        {
            if mark_ready(&round_ref, &url_ref, &ready_ref, round, &target_url) {
                on_ready();
            }
            return;
        }
        let wait = if timed_out { Duration::from_secs(5) } else { Duration::from_secs(2) };
        tokio::time::sleep(wait).await;
    }
}

#[allow(clippy::too_many_arguments)]
fn spawn_publish_watch(
    round_ref: Arc<AtomicU32>,
    url_ref: Arc<Mutex<String>>,
    ready_ref: Arc<AtomicBool>,
    reg_ref: Arc<AtomicBool>,
    round: u32,
    target_url: String,
    log_fn: Arc<dyn Fn(String) + Send + Sync>,
    on_ready: Arc<dyn Fn() + Send + Sync>,
) {
    let host = url::Url::parse(&target_url)
        .ok()
        .and_then(|u| u.host_str().map(|s| s.to_string()))
        .unwrap_or_default();

    tokio::spawn(async move {
        let since = Instant::now();
        let servers = resolve_zone_servers().await;
        if servers.is_empty() || host.is_empty() {
            run_doh_watch(
                round_ref, url_ref, ready_ref, reg_ref, round, target_url, host, since, on_ready,
            )
            .await;
            return;
        }
        let mut unanswered = 0u32;
        loop {
            if round_ref.load(Ordering::Relaxed) != round || url_ref.lock().unwrap().is_empty() {
                return;
            }
            let timed_out = since.elapsed() > Duration::from_secs(90);
            let mut set = tokio::task::JoinSet::new();
            for &srv in &servers {
                let h = host.clone();
                set.spawn(async move { query_udp_dns(srv, &h).await });
            }
            let mut answers = Vec::with_capacity(servers.len());
            while let Some(res) = set.join_next().await {
                answers.push(res.unwrap_or(DnsAnswer::None));
            }
            if round_ref.load(Ordering::Relaxed) != round {
                return;
            }
            if answers.iter().all(|a| *a == DnsAnswer::None) {
                unanswered += 1;
                if unanswered >= 3 {
                    log_fn("trycloudflare.com's nameservers do not answer here; asking over HTTPS".to_string());
                    run_doh_watch(
                        round_ref, url_ref, ready_ref, reg_ref, round, target_url, host, since,
                        on_ready,
                    )
                    .await;
                    return;
                }
            } else {
                unanswered = 0;
                let answer = if answers.contains(&DnsAnswer::No) { DnsAnswer::No } else { DnsAnswer::Yes };
                if publication_confirmed(answer, reg_ref.load(Ordering::Relaxed), timed_out, &target_url).await {
                    if mark_ready(&round_ref, &url_ref, &ready_ref, round, &target_url) {
                        on_ready();
                    }
                    return;
                }
            }
            let wait = if timed_out && unanswered == 0 { Duration::from_secs(5) } else { Duration::from_secs(1) };
            tokio::time::sleep(wait).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn late_publication_needs_dns_and_the_same_live_tunnel() {
        let url = "https://delayed.invalid";
        assert!(!publication_confirmed(DnsAnswer::No, true, true, url).await);
        assert!(publication_confirmed(DnsAnswer::Yes, true, true, url).await);
        let t = Tunnel::new(0);
        let finish = || mark_ready(&t.round, &t.url, &t.ready, 1, url);
        t.round.store(1, Ordering::SeqCst);
        assert!(!finish()); // process exited during the probe
        *t.url.lock().unwrap() = url.to_string();
        assert!(finish());
        assert!(!finish()); // only one copy
        t.stop();
        *t.url.lock().unwrap() = url.to_string();
        assert!(!finish()); // address reused by the next host
        assert!(current_url(&t.round, &t.url, 1).is_none()); // old worker cannot clear the replacement
        assert_eq!(*current_url(&t.round, &t.url, 2).unwrap(), url);
        assert!(!t.is_ready());
    }

    #[test]
    fn udp_dns_query_encoding_and_response_parsing() {
        let q = encode_dns_a_query("test-one.trycloudflare.com", 0x1234);
        assert_eq!(&q[0..2], &[0x12, 0x34]);
        assert_eq!(q[12], 8);
        assert_eq!(&q[13..21], b"test-one");

        let mut reply = q.clone();
        reply[2] = 0x84;
        reply[3] = 3;
        assert_eq!(parse_dns_a_response(&reply, &q), DnsAnswer::No);
        reply[3] = 0;
        assert_eq!(parse_dns_a_response(&reply, &q), DnsAnswer::No);

        reply[7] = 1;
        assert_eq!(parse_dns_a_response(&reply, &q), DnsAnswer::None);
        reply.extend_from_slice(&[0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 127, 0, 0, 1]);
        assert_eq!(parse_dns_a_response(&reply, &q), DnsAnswer::Yes);
        assert_eq!(parse_dns_a_response(&reply[..reply.len() - 1], &q), DnsAnswer::None);
        for offset in [0, 13] { // wrong transaction or question
            reply[offset] ^= 1;
            assert_eq!(parse_dns_a_response(&reply, &q), DnsAnswer::None);
            reply[offset] ^= 1;
        }
        reply[2] |= 2; // truncated
        assert_eq!(parse_dns_a_response(&reply, &q), DnsAnswer::None);
    }

    #[test]
    fn udp_publication_needs_an_address_for_the_queried_name() {
        let q = encode_dns_a_query("example.invalid", 0x1234);
        let mut reply = q.clone();
        reply[2] = 0x84;
        reply[7] = 1;
        // example.invalid -> a.example.invalid
        reply.extend_from_slice(&[0xc0, 12, 0, 5, 0, 1, 0, 0, 0, 60, 0, 4]);
        let target = reply.len() as u8;
        reply.extend_from_slice(&[1, b'a', 0xc0, 12]);
        assert_eq!(parse_dns_a_response(&reply, &q), DnsAnswer::No);
        reply[7] = 2;
        let record = reply.len();
        reply.extend_from_slice(&[0xc0, target, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 127, 0, 0, 1]);
        assert_eq!(parse_dns_a_response(&reply, &q), DnsAnswer::Yes);
        reply[record + 1] = 20; // unrelated address for invalid
        assert_eq!(parse_dns_a_response(&reply, &q), DnsAnswer::No);
        reply[record + 1] = record as u8; // pointer loop
        assert_eq!(parse_dns_a_response(&reply, &q), DnsAnswer::None);
    }
}
