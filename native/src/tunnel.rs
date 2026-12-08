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
                                        if round_ref.load(Ordering::Relaxed) == round && !url_ref.lock().unwrap().is_empty() {
                                            *url_ref.lock().unwrap() = String::new();
                                            ready_ref.store(false, Ordering::SeqCst);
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
        *self.child.lock().unwrap() = Some(child);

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
                    let cut = said.len() - 4000;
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
                if line.contains("Registered tunnel connection") {
                    reg_ref.store(true, Ordering::SeqCst);
                }
                if url_ref.lock().unwrap().is_empty() {
                    if let Some(addr) = address_in(&said) {
                        *url_ref.lock().unwrap() = addr.clone();
                        ready_ref.store(false, Ordering::SeqCst);
                        let (rr, ur, rdr, rgr, lfn, cb) = doh_watch_args.clone();
                        spawn_publish_watch(rr, ur, rdr, rgr, round, addr.clone(), lfn, cb);
                        if let Some(tx) = addr_tx.take() {
                            let _ = tx.send(Ok(addr));
                        }
                    }
                }
            }
            if round_ref.load(Ordering::Relaxed) != round {
                return;
            }
            let code = child_ref.lock().unwrap().take().and_then(|mut c| c.try_wait().ok().flatten().and_then(|s| s.code()));
            let was = url_ref.lock().unwrap().clone();
            *url_ref.lock().unwrap() = String::new();
            ready_ref.store(false, Ordering::SeqCst);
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
        self.round.fetch_add(1, Ordering::SeqCst);
        *self.url.lock().unwrap() = String::new();
        self.ready.store(false, Ordering::SeqCst);
        self.registered.store(false, Ordering::SeqCst);
        if let Some(mut child) = self.child.lock().unwrap().take() {
            let _ = child.start_kill();
        }
    }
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

fn parse_dns_a_response(resp: &[u8], txid: u16) -> DnsAnswer {
    if resp.len() < 12 {
        return DnsAnswer::None;
    }
    if u16::from_be_bytes([resp[0], resp[1]]) != txid {
        return DnsAnswer::None;
    }
    let rcode = resp[3] & 0x0f;
    let ancount = u16::from_be_bytes([resp[6], resp[7]]);
    if rcode == 0 && ancount > 0 {
        DnsAnswer::Yes
    } else if rcode == 3 || (rcode == 0 && ancount == 0) {
        DnsAnswer::No
    } else {
        DnsAnswer::None
    }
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
        Ok(Ok((n, _))) => parse_dns_a_response(&buf[..n], txid),
        _ => DnsAnswer::None,
    }
}

async fn probe_tunnel_hello(target_url: &str) -> bool {
    let url = format!("{}/coop/hello", target_url.trim_end_matches('/'));
    let Ok(client) = reqwest::Client::builder()
        .timeout(Duration::from_secs(5))
        .build()
    else {
        return false;
    };
    let Ok(resp) = client.get(&url).send().await else {
        return false;
    };
    if resp.status().is_success() {
        return true;
    }
    if resp.status().as_u16() == 403 {
        if let Ok(body) = resp.text().await {
            return body.contains("Ask the host for the full link");
        }
    }
    false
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
        if timed_out
            && (reg_ref.load(Ordering::Relaxed) || probe_tunnel_hello(&target_url).await)
        {
            if round_ref.load(Ordering::Relaxed) == round && !ready_ref.swap(true, Ordering::SeqCst) {
                on_ready();
            }
            return;
        }
        let ok_dns = if let Some(c) = &client {
            match c
                .get(format!("{}?name={}&type=A", doh, host))
                .header("accept", "application/dns-json")
                .send()
                .await
            {
                Ok(r) => r
                    .json::<serde_json::Value>()
                    .await
                    .ok()
                    .map(|j| {
                        j.get("Status").and_then(|x| x.as_i64()) == Some(0)
                            && j.get("Answer").and_then(|x| x.as_array()).map(|a| !a.is_empty()).unwrap_or(false)
                    })
                    .unwrap_or(false),
                Err(_) => {
                    failures += 1;
                    failures >= 4
                }
            }
        } else {
            true
        };
        if ok_dns && reg_ref.load(Ordering::Relaxed) {
            if round_ref.load(Ordering::Relaxed) == round && !ready_ref.swap(true, Ordering::SeqCst) {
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
            if timed_out
                && (reg_ref.load(Ordering::Relaxed) || probe_tunnel_hello(&target_url).await)
            {
                if round_ref.load(Ordering::Relaxed) == round
                    && !ready_ref.swap(true, Ordering::SeqCst)
                {
                    on_ready();
                }
                return;
            }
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
                if !answers.contains(&DnsAnswer::No) && reg_ref.load(Ordering::Relaxed) {
                    if !ready_ref.swap(true, Ordering::SeqCst) {
                        on_ready();
                    }
                    return;
                }
            }
            let wait = if timed_out { Duration::from_secs(5) } else { Duration::from_secs(1) };
            tokio::time::sleep(wait).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn udp_dns_query_encoding_and_response_parsing() {
        let q = encode_dns_a_query("test-one.trycloudflare.com", 0x1234);
        assert_eq!(&q[0..2], &[0x12, 0x34]);
        assert_eq!(q[12], 8);
        assert_eq!(&q[13..21], b"test-one");

        let mut yes_pkt = vec![0u8; 12];
        yes_pkt[0..2].copy_from_slice(&0x1234u16.to_be_bytes());
        yes_pkt[3] = 0x00;
        yes_pkt[6..8].copy_from_slice(&1u16.to_be_bytes());
        assert_eq!(parse_dns_a_response(&yes_pkt, 0x1234), DnsAnswer::Yes);
        assert_eq!(parse_dns_a_response(&yes_pkt, 0x9999), DnsAnswer::None);

        let mut nx_pkt = vec![0u8; 12];
        nx_pkt[0..2].copy_from_slice(&0x1234u16.to_be_bytes());
        nx_pkt[3] = 0x03;
        assert_eq!(parse_dns_a_response(&nx_pkt, 0x1234), DnsAnswer::No);

        let mut empty_pkt = vec![0u8; 12];
        empty_pkt[0..2].copy_from_slice(&0x1234u16.to_be_bytes());
        assert_eq!(parse_dns_a_response(&empty_pkt, 0x1234), DnsAnswer::No);
    }
}
