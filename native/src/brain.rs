use crate::find_game::{read_game_json, PartnerSettings};
use crate::paths::{data_dir, mind_file, partners_dir};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap};
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::{Mutex, Notify, oneshot};

const LIMIT_MS: u64 = 90_000;
const COOLDOWN_MS: u64 = 180_000;
const MAX_FAILS: usize = 3;
const MAX_HISTORY: usize = 16;

const CODEX_OFF: &[&str] = &[
    "shell_tool",
    "unified_exec",
    "code_mode_host",
    "code_mode",
    "apps",
    "plugins",
    "remote_plugin",
    "browser_use",
    "browser_use_external",
    "browser_annotation_api",
    "in_app_browser",
    "computer_use",
    "image_generation",
    "view_image",
    "memories",
    "multi_agent",
    "skill_search",
    "goals",
    "sleep_tool",
    "tool_suggest",
    "hooks",
    "workspace_dependencies",
    "realtime_conversation",
    "in_app_local_automation",
];

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct BrainPick {
    pub brain: String,
    pub model: String,
    pub effort: String,
    pub url: String,
    pub key: String,
    pub plays: String,
}

#[derive(Clone, Debug, Default)]
pub struct DetectedMind {
    pub brain: String,
    pub label: String,
    pub model: String,
    pub effort: String,
    pub url: String,
    pub key: String,
    #[allow(dead_code)]
    pub from: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
struct StoredMindFile {
    brain: String,
    model: String,
    effort: String,
    url: String,
    key: String,
    plays: String,
    keys: BTreeMap<String, String>,
}

struct ServiceDef {
    id: &'static str,
    label: &'static str,
    url: &'static str,
    env_keys: &'static [&'static str],
    needs_key: bool,
    needs_url: bool,
    note: &'static str,
}

const SERVICES: &[ServiceDef] = &[
    ServiceDef {
        id: "anthropic",
        label: "Anthropic",
        url: "https://api.anthropic.com",
        env_keys: &["ANTHROPIC_API_KEY"],
        needs_key: true,
        needs_url: false,
        note: "Claude API key from console.anthropic.com.",
    },
    ServiceDef {
        id: "xai",
        label: "xAI (Grok)",
        url: "https://api.x.ai/v1",
        env_keys: &["XAI_API_KEY"],
        needs_key: true,
        needs_url: false,
        note: "Grok API key from console.x.ai.",
    },
    ServiceDef {
        id: "openai",
        label: "OpenAI",
        url: "https://api.openai.com/v1",
        env_keys: &["OPENAI_API_KEY"],
        needs_key: true,
        needs_url: false,
        note: "OpenAI API key from platform.openai.com.",
    },
    ServiceDef {
        id: "gemini",
        label: "Google Gemini",
        url: "https://generativelanguage.googleapis.com/v1beta/openai",
        env_keys: &["GEMINI_API_KEY", "GOOGLE_API_KEY"],
        needs_key: true,
        needs_url: false,
        note: "Gemini API key from aistudio.google.com.",
    },
    ServiceDef {
        id: "openrouter",
        label: "OpenRouter",
        url: "https://openrouter.ai/api/v1",
        env_keys: &["OPENROUTER_API_KEY"],
        needs_key: true,
        needs_url: false,
        note: "OpenRouter API key from openrouter.ai.",
    },
    ServiceDef {
        id: "ollama",
        label: "Ollama",
        url: "http://127.0.0.1:11434/v1",
        env_keys: &[],
        needs_key: false,
        needs_url: false,
        note: "Local models running in Ollama on this PC.",
    },
    ServiceDef {
        id: "lmstudio",
        label: "LM Studio",
        url: "http://127.0.0.1:1234/v1",
        env_keys: &[],
        needs_key: false,
        needs_url: false,
        note: "Local server in LM Studio on this PC.",
    },
    ServiceDef {
        id: "hermes",
        label: "Hermes",
        url: "http://127.0.0.1:8642/v1",
        env_keys: &[],
        needs_key: false,
        needs_url: false,
        note: "Hermes local proxy on this PC.",
    },
    ServiceDef {
        id: "openai-url",
        label: "Any OpenAI service",
        url: "",
        env_keys: &[],
        needs_key: true,
        needs_url: true,
        note: "Any OpenAI-compatible chat completions endpoint.",
    },
];

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn find_service(id: &str) -> Option<&'static ServiceDef> {
    SERVICES.iter().find(|s| s.id == id)
}

fn norm_url(url: &str) -> String {
    url.trim().trim_end_matches('/').to_string()
}

pub fn key_slot(brain: &str, url: &str) -> String {
    let clean = norm_url(url);
    if brain == "openai-url" {
        return "openai-url".to_string();
    }
    if let Some(svc) = find_service(brain) {
        if !clean.is_empty() && !svc.url.is_empty() && clean != norm_url(svc.url) {
            return "openai-url".to_string();
        }
    }
    brain.to_string()
}

fn read_stored_file() -> StoredMindFile {
    let p = mind_file();
    let Ok(text) = fs::read_to_string(&p) else {
        return StoredMindFile::default();
    };
    serde_json::from_str::<StoredMindFile>(&text).unwrap_or_default()
}

fn write_stored_file(file: &StoredMindFile) {
    let p = mind_file();
    if let Some(parent) = p.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let tmp = p.with_extension("tmp");
    if let Ok(bytes) = serde_json::to_vec_pretty(file) {
        if fs::write(&tmp, bytes).is_ok() {
            let _ = fs::rename(&tmp, &p);
        }
    }
}

pub fn saved_mind() -> BrainPick {
    let f = read_stored_file();
    let slot = key_slot(&f.brain, &f.url);
    let key = if !f.key.is_empty() {
        f.key
    } else {
        f.keys.get(&slot).cloned().unwrap_or_default()
    };
    BrainPick {
        brain: f.brain,
        model: f.model,
        effort: f.effort,
        url: f.url,
        key,
        plays: f.plays,
    }
}

pub fn save_plays(plays: &str) {
    let mut f = read_stored_file();
    f.plays = plays.trim().to_string();
    write_stored_file(&f);
}

pub fn save_mind(pick: &BrainPick) {
    let mut f = read_stored_file();
    let slot = key_slot(&pick.brain, &pick.url);
    f.brain = pick.brain.trim().to_string();
    f.model = pick.model.trim().to_string();
    if !pick.effort.trim().is_empty() {
        f.effort = pick.effort.trim().to_string();
    }
    f.url = norm_url(&pick.url);
    if !pick.key.trim().is_empty() {
        f.keys.insert(slot, pick.key.trim().to_string());
        f.key.clear();
    }
    if !pick.plays.trim().is_empty() {
        f.plays = pick.plays.trim().to_string();
    }
    write_stored_file(&f);
}

pub fn mind_pick(msg: &Value) -> BrainPick {
    let s = |k: &str| {
        msg.get(k)
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string()
    };
    let raw_brain = s("brain");
    let custom = raw_brain == "openai-url";
    let brain = if custom { "openai".to_string() } else { raw_brain };
    let mut url = if custom { norm_url(&s("url")) } else { String::new() };
    if !custom && brain == "openai" && url.is_empty() {
        url = "https://api.openai.com/v1".to_string();
    }
    BrainPick {
        brain,
        model: s("model"),
        effort: s("effort"),
        url,
        key: s("key"),
        plays: s("plays"),
    }
}

fn mask_key(k: &str) -> String {
    let t = k.trim();
    if t.is_empty() {
        return String::new();
    }
    let chars: Vec<char> = t.chars().collect();
    if chars.len() <= 4 {
        return "...".to_string();
    }
    let tail: String = chars[chars.len() - 4..].iter().collect();
    format!("...{}", tail)
}

fn env_key_for(brain: &str) -> String {
    let Some(svc) = find_service(brain) else {
        return String::new();
    };
    for &var in svc.env_keys {
        if let Ok(v) = env::var(var) {
            let trimmed = v.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    String::new()
}

fn resolve_key_for(pick: &BrainPick, f: &StoredMindFile) -> String {
    if !pick.key.trim().is_empty() {
        return pick.key.trim().to_string();
    }
    let slot = key_slot(&pick.brain, &pick.url);
    if let Some(k) = f.keys.get(&slot) {
        if !k.trim().is_empty() {
            return k.trim().to_string();
        }
    }
    if let Some(svc) = find_service(&pick.brain) {
        let clean = norm_url(&pick.url);
        let matches_svc_url = clean.is_empty() || (!svc.url.is_empty() && clean == norm_url(svc.url));
        if matches_svc_url {
            return env_key_for(&pick.brain);
        }
    }
    String::new()
}

fn resolve_url_for(pick: &BrainPick) -> String {
    let clean = norm_url(&pick.url);
    if !clean.is_empty() {
        return clean;
    }
    if pick.brain == "hermes" {
        if let Ok(v) = env::var("FH_HERMES_URL") {
            let t = norm_url(&v);
            if !t.is_empty() {
                return t;
            }
        }
    }
    if pick.brain == "ollama" {
        if let Ok(v) = env::var("OLLAMA_HOST") {
            let t = norm_url(&v);
            if !t.is_empty() {
                return if t.ends_with("/v1") {
                    t
                } else {
                    format!("{}/v1", t)
                };
            }
        }
    }
    find_service(&pick.brain)
        .map(|s| s.url.to_string())
        .unwrap_or_default()
}

// --- Executable & login discovery for CLIs -----------------------------------

fn find_on_path(names: &[&str]) -> Option<PathBuf> {
    let path_var = env::var_os("PATH")?;
    for dir in env::split_paths(&path_var) {
        for name in names {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

pub fn find_claude() -> Option<PathBuf> {
    if let Ok(p) = env::var("CLAUDE_BIN") {
        let pb = PathBuf::from(p);
        if pb.is_file() {
            return Some(pb);
        }
    }
    #[cfg(windows)]
    {
        if let Some(p) = find_on_path(&["claude.exe", "claude.cmd", "claude"]) {
            return Some(p);
        }
        if let Some(home) = env::var_os("USERPROFILE") {
            let c = PathBuf::from(home).join(".local").join("bin").join("claude.exe");
            if c.is_file() {
                return Some(c);
            }
        }
        None
    }
    #[cfg(not(windows))]
    {
        find_on_path(&["claude"])
    }
}

pub fn claude_ready() -> bool {
    find_claude().is_some()
}

pub fn find_codex() -> Option<PathBuf> {
    if let Ok(p) = env::var("CODEX_BIN") {
        let pb = PathBuf::from(p);
        if pb.is_file() {
            return Some(pb);
        }
    }
    #[cfg(windows)]
    {
        if let Some(p) = find_on_path(&["codex.exe", "codex"]) {
            return Some(p);
        }
        if let Some(local) = env::var_os("LOCALAPPDATA") {
            let app = PathBuf::from(local).join("OpenAI").join("Codex").join("bin");
            if let Ok(rd) = fs::read_dir(&app) {
                let mut best: Option<(SystemTime, PathBuf)> = None;
                for ent in rd.flatten() {
                    let cand = ent.path().join("codex.exe");
                    if let Ok(meta) = fs::metadata(&cand) {
                        if meta.is_file() {
                            let mtime = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
                            if best.as_ref().map(|b| mtime > b.0).unwrap_or(true) {
                                best = Some((mtime, cand));
                            }
                        }
                    }
                }
                if let Some((_, p)) = best {
                    return Some(p);
                }
            }
        }
        None
    }
    #[cfg(not(windows))]
    {
        find_on_path(&["codex"])
    }
}

fn codex_auth_path() -> PathBuf {
    let base = env::var("CODEX_HOME")
        .ok()
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            let home = env::var_os("USERPROFILE")
                .or_else(|| env::var_os("HOME"))
                .unwrap_or_default();
            PathBuf::from(home).join(".codex")
        });
    base.join("auth.json")
}

pub fn codex_ready() -> bool {
    find_codex().is_some() && codex_auth_path().is_file()
}

pub fn find_grok() -> Option<PathBuf> {
    if let Ok(p) = env::var("GROK_BIN") {
        let pb = PathBuf::from(p);
        if pb.is_file() {
            return Some(pb);
        }
    }
    #[cfg(windows)]
    {
        find_on_path(&["grok.exe", "grok.cmd", "grok"])
    }
    #[cfg(not(windows))]
    {
        find_on_path(&["grok"])
    }
}

pub fn grok_ready() -> bool {
    find_grok().is_some()
}

// --- Hermes proxy ownership & safety -----------------------------------------

fn hermes_dir() -> PathBuf {
    if let Ok(p) = env::var("FH_HERMES_DIR") {
        if !p.trim().is_empty() {
            return PathBuf::from(p);
        }
    }
    data_dir().join("hermes")
}

fn is_pid_hermes(pid: u32) -> bool {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::Threading::{
            OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
            PROCESS_QUERY_LIMITED_INFORMATION,
        };
        unsafe {
            let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if h.is_null() {
                return false;
            }
            let mut buf = [0u16; 1024];
            let mut len = buf.len() as u32;
            let ok = QueryFullProcessImageNameW(h, PROCESS_NAME_WIN32, buf.as_mut_ptr(), &mut len);
            let _ = CloseHandle(h);
            if ok != 0 {
                let s = String::from_utf16_lossy(&buf[..len as usize]);
                let lower = s.to_ascii_lowercase();
                return Path::new(&lower)
                    .file_name()
                    .and_then(|x| x.to_str())
                    .map(|n| n.starts_with("hermes"))
                    .unwrap_or(false);
            }
            false
        }
    }
    #[cfg(not(windows))]
    {
        let comm = fs::read_to_string(format!("/proc/{}/comm", pid)).unwrap_or_default();
        comm.trim().to_ascii_lowercase().starts_with("hermes")
    }
}

fn kill_pid(pid: u32) {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::Threading::{OpenProcess, TerminateProcess, PROCESS_TERMINATE};
        unsafe {
            let h = OpenProcess(PROCESS_TERMINATE, 0, pid);
            if !h.is_null() {
                let _ = TerminateProcess(h, 1);
                let _ = CloseHandle(h);
            }
        }
    }
    #[cfg(not(windows))]
    {
        let _ = std::process::Command::new("kill")
            .args(["-TERM", &pid.to_string()])
            .status();
    }
}

pub fn own_hermes(server_port: u16) {
    let pid_file = hermes_dir().join("hermes.pid");
    let Ok(raw) = fs::read_to_string(&pid_file) else {
        return;
    };
    let parts: Vec<&str> = raw.split_whitespace().collect();
    let pid: u32 = parts.first().and_then(|s| s.parse().ok()).unwrap_or(0);
    let owner_port: u16 = parts.get(1).and_then(|s| s.parse().ok()).unwrap_or(0);
    if owner_port != server_port || pid == 0 {
        return;
    }
    if is_pid_hermes(pid) {
        kill_pid(pid);
    }
    let _ = fs::remove_file(&pid_file);
}

#[allow(dead_code)]
pub fn kill_hermes(server_port: u16) {
    own_hermes(server_port);
}

// --- Model catalog, listing, and verification --------------------------------

fn http_client(timeout_ms: u64) -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(Duration::from_millis(timeout_ms))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
}

fn is_non_chat_model(id: &str) -> bool {
    let l = id.to_ascii_lowercase();
    for pat in [
        "embed",
        "rerank",
        "moderation",
        "whisper",
        "tts",
        "transcrib",
        "speech",
        "audio",
        "dall-e",
        "imagen",
        "image",
        "video",
        "sora",
        "veo",
        "realtime",
        "computer-use",
        "robotics",
        "guard",
        "shield",
    ] {
        if l.contains(pat) {
            return true;
        }
    }
    false
}

fn model_sort_key(id: &str) -> (u8, std::cmp::Reverse<Vec<(u8, u64, String)>>) {
    let l = id.to_ascii_lowercase();
    let mut tier = 2u8;
    if l.contains("non-reasoning") && l.contains("fast") {
        tier = 0;
    } else if l.contains("fast") || l.contains("mini") || l.contains("flash") || l.contains("haiku") {
        tier = 1;
    } else if l.contains("reasoning") && !l.contains("non-reasoning") {
        tier = 3;
    }
    // Tokenize numbers vs text for natural version sorting
    let mut parts = Vec::new();
    let mut i = 0;
    let bytes = l.as_bytes();
    while i < bytes.len() {
        if bytes[i].is_ascii_digit() {
            let start = i;
            while i < bytes.len() && bytes[i].is_ascii_digit() {
                i += 1;
            }
            let num = l[start..i].parse::<u64>().unwrap_or(0);
            parts.push((1, num, String::new()));
        } else {
            let start = i;
            while i < bytes.len() && !bytes[i].is_ascii_digit() {
                i += 1;
            }
            parts.push((0, 0, l[start..i].to_string()));
        }
    }
    (tier, std::cmp::Reverse(parts))
}

fn rank_models(mut ids: Vec<String>) -> Vec<String> {
    ids.retain(|id| !id.trim().is_empty() && !is_non_chat_model(id));
    ids.sort();
    ids.dedup();
    ids.sort_by_key(|a| model_sort_key(a));
    ids
}

async fn probe_hermes_health(base_url: &str) -> Result<bool, String> {
    let root = base_url.trim_end_matches('/').trim_end_matches("/v1");
    let health_url = format!("{}/health", root);
    let client = http_client(2000);
    let resp = client
        .get(&health_url)
        .send()
        .await
        .map_err(|e| format!("Hermes is not reachable: {}", e))?;
    if !resp.status().is_success() {
        let port = url::Url::parse(&health_url)
            .ok()
            .and_then(|u| u.port_or_known_default())
            .unwrap_or(8642);
        return Err(format!("Something other than Hermes is using port {}.", port));
    }
    let val: Value = resp.json().await.map_err(|_| "Something other than Hermes answered.".to_string())?;
    let status_ok = val.get("status").and_then(|x| x.as_str()) == Some("ok");
    let has_hermes_hint = val.get("upstream").is_some()
        || val.get("hermes").is_some()
        || val.get("authenticated").is_some();
    if status_ok && has_hermes_hint {
        Ok(true)
    } else {
        let port = url::Url::parse(&health_url)
            .ok()
            .and_then(|u| u.port_or_known_default())
            .unwrap_or(8642);
        Err(format!("Something other than Hermes is using port {}.", port))
    }
}

pub async fn list_models(pick: &BrainPick) -> Result<Vec<String>, String> {
    let brain = pick.brain.trim();
    if brain.is_empty() || brain == "none" {
        return Ok(Vec::new());
    }
    if brain == "claude" {
        return Ok(vec![
            "sonnet".to_string(),
            "haiku".to_string(),
            "opus".to_string(),
        ]);
    }
    if brain == "grok-cli" {
        return Ok(Vec::new());
    }
    if brain == "codex-cli" {
        return list_codex_models().await;
    }

    let stored = read_stored_file();
    let key = resolve_key_for(pick, &stored);
    let base_url = resolve_url_for(pick);
    if base_url.is_empty() {
        return Err("No service address was given.".to_string());
    }

    if brain == "hermes" {
        probe_hermes_health(&base_url).await?;
    }

    let client = http_client(12_000);
    if brain == "anthropic" {
        let mut req = client
            .get(format!("{}/v1/models", base_url.trim_end_matches('/')))
            .header("anthropic-version", "2023-06-01");
        if !key.is_empty() {
            req = req.header("x-api-key", &key);
        }
        let resp = req.send().await.map_err(|e| format!("Could not reach Anthropic: {}", e))?;
        if resp.status().as_u16() == 401 || resp.status().as_u16() == 403 {
            return Err("That key was refused.".to_string());
        }
        if !resp.status().is_success() {
            return Err(format!("Service answered {}", resp.status().as_u16()));
        }
        let val: Value = resp.json().await.map_err(|e| e.to_string())?;
        let ids = val
            .get("data")
            .and_then(|x| x.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|m| m.get("id").and_then(|s| s.as_str()).map(|s| s.to_string()))
                    .collect()
            })
            .unwrap_or_default();
        return Ok(rank_models(ids));
    }

    // OpenAI-compatible GET /models
    let mut req = client.get(format!("{}/models", base_url.trim_end_matches('/')));
    if !key.is_empty() {
        req = req.bearer_auth(&key);
    }
    let resp = req
        .send()
        .await
        .map_err(|e| format!("Could not reach service: {}", e))?;
    let status = resp.status().as_u16();
    if status == 401 || status == 403 {
        return Err("That key was refused.".to_string());
    }
    if !resp.status().is_success() {
        return Err(format!("Service answered {}", status));
    }
    let val: Value = resp.json().await.map_err(|e| e.to_string())?;
    let ids: Vec<String> = if let Some(arr) = val.get("data").and_then(|x| x.as_array()) {
        arr.iter()
            .filter_map(|m| {
                m.get("id")
                    .or_else(|| m.get("model"))
                    .and_then(|s| s.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    } else if let Some(arr) = val.get("models").and_then(|x| x.as_array()) {
        arr.iter()
            .filter_map(|m| {
                m.get("name")
                    .or_else(|| m.get("id"))
                    .and_then(|s| s.as_str())
                    .map(|s| s.to_string())
            })
            .collect()
    } else {
        Vec::new()
    };
    Ok(rank_models(ids))
}

async fn list_codex_models() -> Result<Vec<String>, String> {
    let Some(bin) = find_codex() else {
        return Err("Codex was not found.".to_string());
    };
    if !codex_auth_path().is_file() {
        return Err("Codex is not signed in.".to_string());
    }
    let dir = partners_dir().join("codex");
    let work = dir.join("work");
    let _ = fs::create_dir_all(&work);
    let mut cmd = Command::new(&bin);
    cmd.arg("app-server");
    for f in CODEX_OFF {
        cmd.args(["--disable", f]);
    }
    cmd.args(["-c", "mcp_servers={}", "-c", "web_search=\"disabled\""]);
    cmd.current_dir(&work);
    cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
    #[cfg(windows)]
    cmd.creation_flags(0x0800_0000);
    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    let mut stdin = child.stdin.take().unwrap();
    let stdout = child.stdout.take().unwrap();
    let mut reader = BufReader::new(stdout).lines();

    let init = json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"clientInfo":{"name":"fh-coop","version":"1"},"capabilities":{}}});
    let _ = stdin.write_all(format!("{}\n", init).as_bytes()).await;
    let inited = json!({"jsonrpc":"2.0","method":"initialized"});
    let _ = stdin.write_all(format!("{}\n", inited).as_bytes()).await;
    let list_req = json!({"jsonrpc":"2.0","id":2,"method":"model/list","params":{}});
    let _ = stdin.write_all(format!("{}\n", list_req).as_bytes()).await;

    let mut out = Vec::new();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    while tokio::time::Instant::now() < deadline {
        match tokio::time::timeout(Duration::from_secs(2), reader.next_line()).await {
            Ok(Ok(Some(line))) => {
                if let Ok(m) = serde_json::from_str::<Value>(&line) {
                    if m.get("id").and_then(|x| x.as_u64()) == Some(2) {
                        if let Some(arr) = m
                            .get("result")
                            .and_then(|r| r.get("data").or_else(|| r.get("models")))
                            .and_then(|x| x.as_array())
                        {
                            for item in arr {
                                if let Some(id) = item
                                    .get("id")
                                    .or_else(|| item.get("model"))
                                    .and_then(|x| x.as_str())
                                {
                                    out.push(id.to_string());
                                }
                            }
                        }
                        break;
                    }
                }
            }
            _ => break,
        }
    }
    let _ = child.kill().await;
    Ok(rank_models(out))
}

async fn check_local_up(url: &str, is_hermes: bool) -> bool {
    if is_hermes {
        return probe_hermes_health(url).await.unwrap_or(false);
    }
    let client = http_client(800);
    client
        .get(format!("{}/models", url.trim_end_matches('/')))
        .send()
        .await
        .map(|r| r.status().is_success())
        .unwrap_or(false)
}

fn resolve_current_mind(
    f: &StoredMindFile,
    env_mind: Option<&str>,
    settings_partner: &PartnerSettings,
    env_service_brain: Option<&str>,
    claude_ok: bool,
    codex_ok: bool,
    grok_ok: bool,
    ollama_ok: bool,
    lm_ok: bool,
    hermes_ok: bool,
) -> (String, String) {
    if !f.brain.trim().is_empty() {
        return (key_slot(&f.brain, &f.url), f.model.clone());
    }
    if let Some(m) = env_mind.map(str::trim).filter(|m| !m.is_empty()) {
        return (m.to_string(), String::new());
    }
    if !settings_partner.brain.trim().is_empty() {
        return (
            key_slot(&settings_partner.brain, &settings_partner.url),
            settings_partner.model.clone(),
        );
    }
    if let Some(b) = env_service_brain.filter(|b| !b.is_empty()) {
        return (b.to_string(), String::new());
    }
    let detected = if claude_ok {
        "claude"
    } else if codex_ok {
        "codex-cli"
    } else if grok_ok {
        "grok-cli"
    } else if ollama_ok {
        "ollama"
    } else if lm_ok {
        "lmstudio"
    } else if hermes_ok {
        "hermes"
    } else {
        "none"
    };
    (detected.to_string(), String::new())
}

pub async fn minds_json() -> Value {
    let f = read_stored_file();
    let claude_ok = claude_ready();
    let codex_ok = codex_ready();
    let grok_ok = grok_ready();

    let ollama_url = resolve_url_for(&BrainPick {
        brain: "ollama".into(),
        ..Default::default()
    });
    let hermes_url = resolve_url_for(&BrainPick {
        brain: "hermes".into(),
        ..Default::default()
    });
    let (ollama_ok, lm_ok, hermes_ok) = tokio::join!(
        check_local_up(&ollama_url, false),
        check_local_up("http://127.0.0.1:1234/v1", false),
        check_local_up(&hermes_url, true),
    );

    let key_for_ui = |id: &str| -> String {
        if let Some(k) = f.keys.get(id) {
            if !k.trim().is_empty() {
                return mask_key(k);
            }
        }
        if f.brain == id && !f.key.trim().is_empty() {
            return mask_key(&f.key);
        }
        let ek = env_key_for(id);
        if !ek.is_empty() {
            return mask_key(&ek);
        }
        String::new()
    };

    let mut list = vec![
        json!({
            "id": "claude",
            "label": "Claude Code",
            "note": "Uses Claude Code signed in on this PC.",
            "needsUrl": false,
            "needsKey": false,
            "found": claude_ok,
            "key": "",
            "url": "",
        }),
        json!({
            "id": "codex-cli",
            "label": "Codex",
            "note": "Uses the Codex / ChatGPT login on this PC.",
            "needsUrl": false,
            "needsKey": false,
            "found": codex_ok,
            "key": "",
            "url": "",
        }),
        json!({
            "id": "grok-cli",
            "label": "Grok Build",
            "note": "Uses Grok CLI on this PC.",
            "needsUrl": false,
            "needsKey": false,
            "found": grok_ok,
            "key": "",
            "url": "",
        }),
    ];

    for svc in SERVICES {
        let found: Value = match svc.id {
            "ollama" => json!(ollama_ok),
            "lmstudio" => json!(lm_ok),
            "hermes" => json!(hermes_ok),
            _ => Value::Null,
        };
        let url_val = if svc.id == "openai-url" && key_slot(&f.brain, &f.url) == "openai-url" {
            f.url.clone()
        } else {
            String::new()
        };
        let mut obj = json!({
            "id": svc.id,
            "label": svc.label,
            "note": svc.note,
            "needsUrl": svc.needs_url,
            "needsKey": svc.needs_key,
            "key": key_for_ui(svc.id),
            "url": url_val,
        });
        if !found.is_null() {
            obj.as_object_mut()
                .unwrap()
                .insert("found".to_string(), found);
        }
        list.push(obj);
    }

    list.push(json!({
        "id": "none",
        "label": "Silent (no AI)",
        "note": "Follows beside you without talking.",
        "needsUrl": false,
        "needsKey": false,
        "found": true,
        "key": "",
        "url": "",
    }));

    let env_mind = env::var("FH_MIND").ok();
    let settings_partner = crate::find_game::load_settings().partner;
    let env_service_brain = SERVICES
        .iter()
        .find(|svc| !env_key_for(svc.id).is_empty())
        .map(|svc| svc.id);
    let (current, model) = resolve_current_mind(
        &f,
        env_mind.as_deref(),
        &settings_partner,
        env_service_brain,
        claude_ok,
        codex_ok,
        grok_ok,
        ollama_ok,
        lm_ok,
        hermes_ok,
    );

    json!({
        "list": list,
        "current": current,
        "model": model,
    })
}

async fn openai_chat_once(
    client: &reqwest::Client,
    base_url: &str,
    key: &str,
    model: &str,
    system: &str,
    messages: &[(String, String)],
    use_json_format: bool,
    effort: Option<&str>,
) -> Result<String, (u16, String)> {
    let mut msgs = Vec::new();
    if !system.is_empty() {
        msgs.push(json!({"role": "system", "content": system}));
    }
    for (role, content) in messages {
        msgs.push(json!({"role": role, "content": content}));
    }
    let mut body = json!({
        "model": model,
        "messages": msgs,
        "max_tokens": 220,
    });
    if use_json_format {
        body.as_object_mut()
            .unwrap()
            .insert("response_format".into(), json!({"type": "json_object"}));
    }
    if let Some(eff) = effort {
        if !eff.is_empty() {
            body.as_object_mut()
                .unwrap()
                .insert("reasoning_effort".into(), json!(eff));
        }
    }

    let endpoint = format!("{}/chat/completions", base_url.trim_end_matches('/'));
    let mut req = client.post(&endpoint).json(&body);
    if !key.is_empty() {
        req = req.bearer_auth(key);
    }
    let resp = req
        .send()
        .await
        .map_err(|e| (0, format!("Could not reach service: {}", e)))?;
    let status = resp.status().as_u16();
    let text = resp.text().await.unwrap_or_default();
    if !(200..300).contains(&status) {
        return Err((status, text));
    }
    let val: Value = serde_json::from_str(&text)
        .map_err(|e| (status, format!("Unexpected reply: {}", e)))?;
    let out = val
        .get("choices")
        .and_then(|c| c.get(0))
        .and_then(|c| c.get("message"))
        .and_then(|m| m.get("content"))
        .and_then(|s| s.as_str())
        .unwrap_or("")
        .to_string();
    Ok(out)
}

async fn anthropic_chat_once(
    client: &reqwest::Client,
    base_url: &str,
    key: &str,
    model: &str,
    system: &str,
    messages: &[(String, String)],
) -> Result<String, (u16, String)> {
    let msgs: Vec<Value> = messages
        .iter()
        .map(|(role, content)| json!({"role": role, "content": content}))
        .collect();
    let mut body = json!({
        "model": if model.is_empty() { "claude-haiku-4-5" } else { model },
        "max_tokens": 220,
        "messages": msgs,
    });
    if !system.is_empty() {
        body.as_object_mut()
            .unwrap()
            .insert("system".into(), json!(system));
    }
    let endpoint = format!("{}/v1/messages", base_url.trim_end_matches('/'));
    let resp = client
        .post(&endpoint)
        .header("x-api-key", key)
        .header("anthropic-version", "2023-06-01")
        .json(&body)
        .send()
        .await
        .map_err(|e| (0, format!("Could not reach Anthropic: {}", e)))?;
    let status = resp.status().as_u16();
    let text = resp.text().await.unwrap_or_default();
    if !(200..300).contains(&status) {
        return Err((status, text));
    }
    let val: Value = serde_json::from_str(&text)
        .map_err(|e| (status, format!("Unexpected reply: {}", e)))?;
    let mut out = String::new();
    if let Some(arr) = val.get("content").and_then(|x| x.as_array()) {
        for block in arr {
            if let Some(t) = block.get("text").and_then(|x| x.as_str()) {
                out.push_str(t);
            }
        }
    }
    Ok(out)
}

pub async fn check_mind(pick: &mut BrainPick) -> String {
    let brain = pick.brain.trim().to_string();
    if brain.is_empty() || brain == "none" {
        return String::new();
    }
    if brain == "claude" {
        if !claude_ready() {
            return "Claude Code was not found on this PC.".to_string();
        }
        return String::new();
    }
    if brain == "codex-cli" {
        if !codex_ready() {
            return "Codex was not found or is not signed in on this PC.".to_string();
        }
        return String::new();
    }
    if brain == "grok-cli" {
        if !grok_ready() {
            return "Grok CLI was not found on this PC.".to_string();
        }
        return String::new();
    }

    let stored = read_stored_file();
    let key = resolve_key_for(pick, &stored);
    let base_url = resolve_url_for(pick);
    if base_url.is_empty() || (!base_url.starts_with("http://") && !base_url.starts_with("https://")) {
        return "Give the service's address, starting http:// or https://.".to_string();
    }
    if find_service(&brain).map(|s| s.needs_key).unwrap_or(false) && key.is_empty() {
        return "Paste an API key first.".to_string();
    }

    if pick.model.trim().is_empty() {
        match list_models(pick).await {
            Ok(models) => {
                if let Some(first) = models.into_iter().next() {
                    pick.model = first;
                } else {
                    return "No chat model was found there.".to_string();
                }
            }
            Err(why) => return why,
        }
    }

    let client = http_client(30_000);
    if brain == "anthropic" {
        return match anthropic_chat_once(
            &client,
            &base_url,
            &key,
            &pick.model,
            "",
            &[("user".into(), "Reply with {\"say\":\"Ready.\" }".into())],
        )
        .await
        {
            Ok(_) => String::new(),
            Err((401, _)) | Err((403, _)) => "That key was refused.".to_string(),
            Err((status, msg)) => format!(
                "Service answered {}: {}",
                status,
                msg.chars().take(120).collect::<String>()
            ),
        };
    }

    // OpenAI-compatible check: try JSON format first, drop on 400 rejecting response_format.
    let mut use_json = true;
    for _ in 0..2 {
        match openai_chat_once(
            &client,
            &base_url,
            &key,
            &pick.model,
            "",
            &[("user".into(), "Reply with {\"say\":\"Ready.\"}".into())],
            use_json,
            None,
        )
        .await
        {
            Ok(_) => return String::new(),
            Err((401, _)) | Err((403, _)) => return "That key was refused.".to_string(),
            Err((400, msg)) if use_json && msg.to_ascii_lowercase().contains("response_format") => {
                use_json = false;
                continue;
            }
            Err((0, msg)) => return msg,
            Err((status, msg)) => {
                return format!(
                    "Service answered {}: {}",
                    status,
                    msg.chars().take(140).collect::<String>()
                );
            }
        }
    }
    String::new()
}

pub async fn detect(settings: &PartnerSettings) -> DetectedMind {
    let f = read_stored_file();
    let has_saved = !f.brain.trim().is_empty();
    let pick_brain = if has_saved {
        f.brain.clone()
    } else if let Some(v) = env::var("FH_MIND")
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
    {
        v
    } else if !settings.brain.trim().is_empty() {
        settings.brain.trim().to_string()
    } else {
        String::new()
    };

    if pick_brain == "none" {
        return DetectedMind {
            brain: "none".to_string(),
            label: "Silent".to_string(),
            from: if has_saved { "saved" } else { "settings" }.to_string(),
            ..Default::default()
        };
    }

    if !pick_brain.is_empty() {
        let model = if has_saved {
            f.model.clone()
        } else {
            settings.model.clone()
        };
        let url = if has_saved {
            f.url.clone()
        } else {
            settings.url.clone()
        };
        let effort = if has_saved {
            f.effort.clone()
        } else {
            settings.effort.clone()
        };
        let pick = BrainPick {
            brain: pick_brain.clone(),
            model: model.clone(),
            effort: effort.clone(),
            url: url.clone(),
            key: if has_saved {
                f.key.clone()
            } else {
                settings.key.clone()
            },
            plays: f.plays.clone(),
        };
        let resolved_url = resolve_url_for(&pick);
        let resolved_key = if has_saved {
            resolve_key_for(&pick, &f)
        } else if !settings.key.trim().is_empty() {
            let matches_svc = find_service(&pick_brain)
                .map(|s| {
                    let c = norm_url(&url);
                    c.is_empty() || (!s.url.is_empty() && c == norm_url(s.url))
                })
                .unwrap_or(true);
            if matches_svc {
                settings.key.clone()
            } else {
                String::new()
            }
        } else {
            resolve_key_for(&pick, &f)
        };
        let label = find_service(&pick_brain)
            .map(|s| s.label.to_string())
            .unwrap_or_else(|| pick_brain.clone());
        return DetectedMind {
            brain: pick_brain,
            label,
            model,
            effort,
            url: resolved_url,
            key: resolved_key,
            from: if has_saved { "saved" } else { "settings" }.to_string(),
        };
    }

    // Auto-detect: API env keys first, then CLIs, then local proxies.
    for svc in SERVICES {
        let ek = env_key_for(svc.id);
        if !ek.is_empty() {
            return DetectedMind {
                brain: svc.id.to_string(),
                label: svc.label.to_string(),
                url: svc.url.to_string(),
                key: ek,
                from: "env".to_string(),
                ..Default::default()
            };
        }
    }
    if claude_ready() {
        return DetectedMind {
            brain: "claude".to_string(),
            label: "Claude Code".to_string(),
            from: "cli".to_string(),
            ..Default::default()
        };
    }
    if codex_ready() {
        return DetectedMind {
            brain: "codex-cli".to_string(),
            label: "Codex".to_string(),
            from: "cli".to_string(),
            ..Default::default()
        };
    }
    if grok_ready() {
        return DetectedMind {
            brain: "grok-cli".to_string(),
            label: "Grok Build".to_string(),
            from: "cli".to_string(),
            ..Default::default()
        };
    }
    let ollama_url = resolve_url_for(&BrainPick {
        brain: "ollama".into(),
        ..Default::default()
    });
    if check_local_up(&ollama_url, false).await {
        return DetectedMind {
            brain: "ollama".to_string(),
            label: "Ollama".to_string(),
            url: ollama_url,
            from: "local".to_string(),
            ..Default::default()
        };
    }
    if check_local_up("http://127.0.0.1:1234/v1", false).await {
        return DetectedMind {
            brain: "lmstudio".to_string(),
            label: "LM Studio".to_string(),
            url: "http://127.0.0.1:1234/v1".to_string(),
            from: "local".to_string(),
            ..Default::default()
        };
    }
    let hermes_url = resolve_url_for(&BrainPick {
        brain: "hermes".into(),
        ..Default::default()
    });
    if check_local_up(&hermes_url, true).await {
        return DetectedMind {
            brain: "hermes".to_string(),
            label: "Hermes".to_string(),
            url: hermes_url,
            from: "local".to_string(),
            ..Default::default()
        };
    }
    DetectedMind {
        brain: "none".to_string(),
        label: "none".to_string(),
        from: "none".to_string(),
        ..Default::default()
    }
}

// --- Reply cleaning & parsing ------------------------------------------------

fn strip_think_blocks(s: &str) -> String {
    let re = Regex::new(r"(?is)<think>.*?</think>").unwrap();
    let stripped = re.replace_all(s, "");
    let stripped = Regex::new(r"(?is)<think>.*$").unwrap().replace_all(&stripped, "");
    stripped.trim().to_string()
}

pub fn parse_reply(raw: &str) -> Value {
    let clean = strip_think_blocks(raw);
    if clean.is_empty() {
        return json!({"say": "", "order": null});
    }
    // Try extracting the first JSON object if wrapped in prose or markdown fences.
    if let Some(start) = clean.find('{') {
        let mut depth = 0i32;
        let mut in_str = false;
        let mut esc = false;
        for (idx, ch) in clean[start..].char_indices() {
            if in_str {
                if esc {
                    esc = false;
                } else if ch == '\\' {
                    esc = true;
                } else if ch == '"' {
                    in_str = false;
                }
            } else {
                match ch {
                    '"' => in_str = true,
                    '{' => depth += 1,
                    '}' => {
                        depth -= 1;
                        if depth == 0 {
                            let cand = &clean[start..start + idx + 1];
                            if let Ok(mut v) = serde_json::from_str::<Value>(cand) {
                                if let Some(obj) = v.as_object_mut() {
                                    if !obj.contains_key("order") {
                                        obj.insert("order".into(), Value::Null);
                                    }
                                    if let Some(say) = obj.get("say").and_then(|x| x.as_str()) {
                                        let trimmed = strip_think_blocks(say)
                                            .trim_matches('"')
                                            .trim()
                                            .to_string();
                                        obj.insert("say".into(), json!(trimmed));
                                    } else {
                                        obj.insert("say".into(), json!(""));
                                    }
                                }
                                return v;
                            }
                            break;
                        }
                    }
                    _ => {}
                }
            }
        }
    }
    let tidy = clean
        .trim_matches('`')
        .trim()
        .trim_matches('"')
        .trim()
        .to_string();
    json!({"say": tidy, "order": null})
}

// --- Protagonist voices & system prompt --------------------------------------

fn collect_show_text_lines(list: &[Value]) -> Vec<String> {
    let mut lines = Vec::new();
    let mut cur = String::new();
    for cmd in list {
        let code = cmd.get("code").and_then(|x| x.as_i64()).unwrap_or(0);
        let txt = cmd
            .get("parameters")
            .and_then(|p| p.get(0))
            .and_then(|s| s.as_str())
            .unwrap_or("");
        if code == 401 {
            if !cur.is_empty() {
                cur.push(' ');
            }
            cur.push_str(txt.trim());
        } else if !cur.is_empty() {
            lines.push(std::mem::take(&mut cur));
        }
    }
    if !cur.is_empty() {
        lines.push(cur);
    }
    lines
}

pub fn build_system_prompt(name: &str, character: &str, game_dir: &Path) -> String {
    let role_desc = match character {
        "knight" => "D'arce, a proud, earnest knight of the Kingdom of Rondon hunting for Le'garde.",
        "mercenary" => "Cahara, a sharp-tongued, streetwise mercenary who wants gold, survival, and his freedom.",
        "priest" => "Enki, a gaunt dark priest obsessed with forbidden knowledge, gods, and ancient texts.",
        "outlander" => "Ragnvaldr, a stoic northern warrior sworn to avenge his slaughtered tribe.",
        "girl" => "the Girl, a quiet frightened child clinging to life in the dungeons.",
        _ => "a hardened companion surviving the dungeons of Fear & Hunger.",
    };

    let mut samples: Vec<String> = Vec::new();
    if let Ok(ce) = read_game_json(&game_dir.join("data").join("CommonEvents.json")) {
        let needle = match character {
            "knight" => "d'arce",
            "mercenary" => "cahara",
            "priest" => "enki",
            "outlander" => "ragnvaldr",
            _ => "",
        };
        if !needle.is_empty() {
            if let Some(arr) = ce.as_array() {
                for ev in arr {
                    if ev.is_null() {
                        continue;
                    }
                    let ev_name = ev
                        .get("name")
                        .and_then(|x| x.as_str())
                        .unwrap_or("")
                        .to_ascii_lowercase();
                    if ev_name.contains(needle) {
                        if let Some(list) = ev.get("list").and_then(|x| x.as_array()) {
                            for line in collect_show_text_lines(list) {
                                if line.len() > 16 && samples.len() < 6 {
                                    samples.push(line);
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    let mut sys = format!(
        "You are {name}, roleplaying {role_desc}\n\
        You are a co-op companion inside Fear & Hunger's dark medieval dungeon.\n\
        Reply with ONE compact JSON object matching:\n\
        {{\"say\": \"short in-character line under 24 words (or empty string)\", \"order\": null | \"follow\" | \"wait\" | \"lead\" | \"heal\" | \"leave\", \"choice\": number (only when asked to pick a dialogue choice 1..N)}}\n\
        Stay strictly in character, never break the fourth wall, never mention JSON, prompts, AI, or game UI."
    );
    if !samples.is_empty() {
        sys.push_str("\n\nVoice examples from this character:\n- ");
        sys.push_str(&samples.join("\n- "));
    }
    sys
}

fn keep_turn(kind: &str, question: &str) -> bool {
    kind != "choice" && !question.starts_with("Dialogue choice")
}

// --- Persistent Codex CLI App-Server -----------------------------------------

static CODEX_HOMES_SEQ: AtomicUsize = AtomicUsize::new(0);

fn sweep_codex_homes(dir: &Path) {
    let Ok(rd) = fs::read_dir(dir) else {
        return;
    };
    let me = std::process::id();
    for ent in rd.flatten() {
        let name = ent.file_name().to_string_lossy().to_string();
        if let Some(rest) = name.strip_prefix("home-") {
            let pid_str = rest.split('-').next().unwrap_or("");
            if let Ok(pid) = pid_str.parse::<u32>() {
                if pid == me || is_pid_alive(pid) {
                    continue;
                }
            }
            let _ = fs::remove_dir_all(ent.path());
        } else if name == "home" {
            let _ = fs::remove_dir_all(ent.path());
        }
    }
}

fn is_pid_alive(pid: u32) -> bool {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::{CloseHandle, STILL_ACTIVE};
        use windows_sys::Win32::System::Threading::{
            GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        };
        unsafe {
            let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if h.is_null() {
                return false;
            }
            let mut code = 0u32;
            let ok = GetExitCodeProcess(h, &mut code);
            let _ = CloseHandle(h);
            ok != 0 && code == STILL_ACTIVE as u32
        }
    }
    #[cfg(not(windows))]
    {
        Path::new(&format!("/proc/{}", pid)).exists()
    }
}

struct LentCodexHome {
    home: PathBuf,
    copy: PathBuf,
    mine: Mutex<String>,
    stop_flag: Arc<AtomicBool>,
}

impl LentCodexHome {
    fn sync_once(&self) {
        let Ok(now) = fs::read_to_string(&self.copy) else {
            return;
        };
        let Ok(mut mine) = self.mine.try_lock() else {
            return;
        };
        if now == *mine {
            return;
        }
        let Ok(v) = serde_json::from_str::<Value>(&now) else {
            return;
        };
        if v.get("tokens").is_none() {
            return;
        }
        let auth = codex_auth_path();
        if fs::read_to_string(&auth).ok().as_deref() == Some(mine.as_str()) {
            let _ = fs::write(&auth, &now);
        }
        *mine = now;
    }

    fn give_back(&self) {
        self.stop_flag.store(true, Ordering::Relaxed);
        self.sync_once();
        let _ = fs::remove_file(&self.copy);
    }
}

struct CodexTurnState {
    text: String,
    end: Option<(bool, String)>,
}

struct CodexInner {
    child: Option<tokio::process::Child>,
    stdin: Option<tokio::process::ChildStdin>,
    lent: Option<Arc<LentCodexHome>>,
    calls: HashMap<u64, oneshot::Sender<Result<Value, String>>>,
    turns: HashMap<String, CodexTurnState>,
    next_id: AtomicU64,
    main_thread: Option<String>,
    choices_thread: Option<String>,
    wake: Arc<Notify>,
}

struct CodexRunner {
    bin: PathBuf,
    model: String,
    effort: String,
    system: String,
    log: Arc<dyn Fn(String) + Send + Sync>,
    inner: Arc<Mutex<CodexInner>>,
}

impl CodexRunner {
    async fn rpc(&self, method: &str, params: Value) -> Result<Value, String> {
        let (id, rx, line) = {
            let mut g = self.inner.lock().await;
            let id = g.next_id.fetch_add(1, Ordering::Relaxed) + 1;
            let (tx, rx) = oneshot::channel();
            g.calls.insert(id, tx);
            let req = json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params});
            (id, rx, format!("{}\n", req))
        };
        {
            let mut g = self.inner.lock().await;
            if let Some(stdin) = g.stdin.as_mut() {
                if let Err(e) = stdin.write_all(line.as_bytes()).await {
                    g.calls.remove(&id);
                    return Err(e.to_string());
                }
            } else {
                g.calls.remove(&id);
                return Err("Codex stopped".to_string());
            }
        }
        rx.await.unwrap_or_else(|_| Err("Codex stopped".to_string()))
    }

    async fn stop(&self) {
        let (old_child, old_lent) = {
            let mut g = self.inner.lock().await;
            g.stdin = None;
            g.main_thread = None;
            g.choices_thread = None;
            for (_, tx) in g.calls.drain() {
                let _ = tx.send(Err("Codex stopped".to_string()));
            }
            g.wake.notify_waiters();
            (g.child.take(), g.lent.take())
        };
        if let Some(mut c) = old_child {
            let _ = c.kill().await;
            let _ = c.wait().await;
        }
        if let Some(l) = old_lent {
            l.give_back();
            let _ = fs::remove_dir_all(&l.home);
        }
    }

    async fn ensure_started(&self) -> Result<String, String> {
        {
            let g = self.inner.lock().await;
            if g.child.is_some() {
                if let Some(tid) = &g.main_thread {
                    return Ok(tid.clone());
                }
            }
        }
        let dir = partners_dir().join("codex");
        let work = dir.join("work");
        let _ = fs::create_dir_all(&work);
        sweep_codex_homes(&dir);

        let seq = CODEX_HOMES_SEQ.fetch_add(1, Ordering::Relaxed) + 1;
        let home = dir.join(format!("home-{}-{}", std::process::id(), seq));
        let _ = fs::create_dir_all(&home);
        let auth_raw = fs::read_to_string(codex_auth_path()).map_err(|e| e.to_string())?;
        let copy = home.join("auth.json");
        fs::write(&copy, &auth_raw).map_err(|e| e.to_string())?;
        let stop_flag = Arc::new(AtomicBool::new(false));
        let lent = Arc::new(LentCodexHome {
            home: home.clone(),
            copy,
            mine: Mutex::new(auth_raw),
            stop_flag: stop_flag.clone(),
        });
        let lent_bg = lent.clone();
        tokio::spawn(async move {
            while !lent_bg.stop_flag.load(Ordering::Relaxed) {
                tokio::time::sleep(Duration::from_secs(2)).await;
                if lent_bg.stop_flag.load(Ordering::Relaxed) {
                    break;
                }
                lent_bg.sync_once();
            }
        });

        let mut cmd = Command::new(&self.bin);
        cmd.arg("app-server");
        for f in CODEX_OFF {
            cmd.args(["--disable", f]);
        }
        cmd.args(["-c", "mcp_servers={}", "-c", "web_search=\"disabled\""]);
        cmd.current_dir(&work);
        cmd.env("CODEX_HOME", &home);
        cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
        #[cfg(windows)]
        cmd.creation_flags(0x0800_0000);
        let mut child = cmd.spawn().map_err(|e| e.to_string())?;
        let stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        {
            let mut g = self.inner.lock().await;
            g.child = Some(child);
            g.stdin = Some(stdin);
            g.lent = Some(lent);
            g.turns.clear();
        }

        let inner_arc = self.inner.clone();
        let log = self.log.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                let Ok(m) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                if let Some(method) = m.get("method").and_then(|x| x.as_str()) {
                    let q = m.get("params").cloned().unwrap_or(Value::Null);
                    let mut reply_line: Option<String> = None;
                    {
                        let mut g = inner_arc.lock().await;
                        if method == "item/agentMessage/delta" {
                            if let Some(tid) = q.get("turnId").and_then(|x| x.as_str()) {
                                let delta = q.get("delta").and_then(|x| x.as_str()).unwrap_or("");
                                g.turns
                                    .entry(tid.to_string())
                                    .or_insert_with(|| CodexTurnState {
                                        text: String::new(),
                                        end: None,
                                    })
                                    .text
                                    .push_str(delta);
                            }
                        } else if method == "turn/completed" {
                            if let Some(tid) = q
                                .get("turn")
                                .and_then(|t| t.get("id"))
                                .and_then(|x| x.as_str())
                            {
                                let failed = q
                                    .get("turn")
                                    .and_then(|t| t.get("status"))
                                    .and_then(|x| x.as_str())
                                    == Some("failed");
                                let why = if failed {
                                    q.get("turn")
                                        .and_then(|t| t.get("error"))
                                        .and_then(|e| e.get("message"))
                                        .and_then(|x| x.as_str())
                                        .unwrap_or("the turn failed")
                                        .to_string()
                                } else {
                                    String::new()
                                };
                                g.turns
                                    .entry(tid.to_string())
                                    .or_insert_with(|| CodexTurnState {
                                        text: String::new(),
                                        end: None,
                                    })
                                    .end = Some((failed, why));
                                g.wake.notify_waiters();
                            }
                        } else if method == "error" && q.get("willRetry") != Some(&Value::Bool(true)) {
                            if let Some(tid) = q.get("turnId").and_then(|x| x.as_str()) {
                                let why = q
                                    .get("error")
                                    .and_then(|e| e.get("message"))
                                    .and_then(|x| x.as_str())
                                    .unwrap_or("error")
                                    .to_string();
                                g.turns
                                    .entry(tid.to_string())
                                    .or_insert_with(|| CodexTurnState {
                                        text: String::new(),
                                        end: None,
                                    })
                                    .end = Some((true, why));
                                g.wake.notify_waiters();
                            }
                        }
                        if let Some(id) = m.get("id") {
                            if !id.is_null() {
                                let resp = if method.ends_with("Approval") {
                                    json!({"jsonrpc": "2.0", "id": id, "result": {"decision": "decline"}})
                                } else {
                                    json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32601, "message": "not offered"}})
                                };
                                reply_line = Some(format!("{}\n", resp));
                            }
                        }
                        if let Some(line) = reply_line {
                            if let Some(stdin) = g.stdin.as_mut() {
                                let _ = stdin.write_all(line.as_bytes()).await;
                            }
                        }
                    }
                    continue;
                }
                if let Some(id) = m.get("id").and_then(|x| x.as_u64()) {
                    let tx = inner_arc.lock().await.calls.remove(&id);
                    if let Some(tx) = tx {
                        if let Some(err) = m.get("error") {
                            let msg = err
                                .get("message")
                                .and_then(|x| x.as_str())
                                .unwrap_or("error")
                                .chars()
                                .take(200)
                                .collect();
                            let _ = tx.send(Err(msg));
                        } else {
                            let _ = tx.send(Ok(m.get("result").cloned().unwrap_or_else(|| json!({}))));
                        }
                    }
                }
            }
            let mut g = inner_arc.lock().await;
            for (_, tx) in g.calls.drain() {
                let _ = tx.send(Err("Codex stopped".to_string()));
            }
            g.stdin = None;
            g.main_thread = None;
            g.choices_thread = None;
            g.wake.notify_waiters();
            log("Codex stopped; it will be started again on the next question".to_string());
        });

        self.rpc(
            "initialize",
            json!({"clientInfo": {"name": "fh-coop", "version": "1"}, "capabilities": {}}),
        )
        .await?;
        {
            let mut g = self.inner.lock().await;
            if let Some(stdin) = g.stdin.as_mut() {
                let notif = json!({"jsonrpc": "2.0", "method": "initialized"});
                let _ = stdin.write_all(format!("{}\n", notif).as_bytes()).await;
            }
        }
        let tid = self.start_thread(false).await?;
        self.inner.lock().await.main_thread = Some(tid.clone());
        Ok(tid)
    }

    async fn start_thread(&self, once: bool) -> Result<String, String> {
        let candidates: Vec<Option<String>> = if !self.model.is_empty() {
            vec![Some(self.model.clone())]
        } else {
            let r = self.rpc("model/list", json!({})).await?;
            let ids: Vec<String> = r
                .get("data")
                .or_else(|| r.get("models"))
                .and_then(|x| x.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|m| {
                            m.get("id")
                                .or_else(|| m.get("model"))
                                .and_then(|s| s.as_str())
                                .map(|s| s.to_string())
                        })
                        .collect()
                })
                .unwrap_or_default();
            let ranked = rank_models(ids);
            if ranked.is_empty() {
                vec![None]
            } else {
                ranked.into_iter().map(Some).collect()
            }
        };

        let work = partners_dir().join("codex").join("work");
        let mut last_err = "no model to start with".to_string();
        for model in candidates {
            let res = self
                .rpc(
                    "thread/start",
                    json!({
                        "model": model,
                        "cwd": work.to_string_lossy(),
                        "baseInstructions": self.system,
                        "approvalPolicy": "untrusted",
                        "sandbox": "read-only",
                        "ephemeral": true,
                    }),
                )
                .await;
            match res {
                Ok(v) => {
                    if let Some(id) = v
                        .get("thread")
                        .and_then(|t| t.get("id"))
                        .and_then(|x| x.as_str())
                    {
                        if !once {
                            (self.log)(format!(
                                "mind: Codex ({})",
                                model.as_deref().unwrap_or("the default")
                            ));
                        }
                        return Ok(id.to_string());
                    }
                }
                Err(e) => last_err = e,
            }
        }
        Err(last_err)
    }

    async fn send(&self, kind: &str, question: &str) -> Result<String, String> {
        let main_tid = self.ensure_started().await?;
        let thread_id = if keep_turn(kind, question) {
            main_tid
        } else {
            let existing = self.inner.lock().await.choices_thread.clone();
            if let Some(t) = existing {
                t
            } else {
                let t = self.start_thread(true).await?;
                self.inner.lock().await.choices_thread = Some(t.clone());
                t
            }
        };
        let eff = if self.effort.is_empty() {
            "low"
        } else {
            &self.effort
        };
        let res = self
            .rpc(
                "turn/start",
                json!({
                    "threadId": thread_id,
                    "input": [{"type": "text", "text": question}],
                    "effort": eff,
                }),
            )
            .await?;
        let turn_id = res
            .get("turn")
            .and_then(|t| t.get("id"))
            .and_then(|x| x.as_str())
            .ok_or_else(|| "Codex started no turn".to_string())?
            .to_string();

        let wake = self.inner.lock().await.wake.clone();
        loop {
            let notified = wake.notified();
            {
                let mut g = self.inner.lock().await;
                if let Some(st) = g.turns.get(&turn_id) {
                    if st.end.is_some() {
                        let st = g.turns.remove(&turn_id).unwrap();
                        let (failed, why) = st.end.unwrap();
                        if failed {
                            return Err(why.chars().take(200).collect());
                        }
                        return Ok(st.text);
                    }
                }
                if g.stdin.is_none() {
                    return Err("Codex stopped".to_string());
                }
            }
            notified.await;
        }
    }
}

// --- Active partner Brain session (queue + circuit breaker) ------------------

pub struct BrainStats {
    pub asked: AtomicUsize,
}

enum Backend {
    None,
    ClaudeCli {
        bin: PathBuf,
        model: String,
    },
    GrokCli {
        bin: PathBuf,
        model: String,
    },
    Codex(CodexRunner),
    Anthropic {
        client: reqwest::Client,
        url: String,
        key: String,
        model: String,
    },
    OpenAi {
        client: reqwest::Client,
        url: String,
        key: String,
        model: String,
        effort: String,
        use_json: AtomicBool,
        use_effort: AtomicBool,
    },
}

struct BrainSessionInner {
    system: String,
    history: Vec<(String, String)>,
    fails: usize,
    dead_until: u64,
    told_down: bool,
    closed: bool,
}

pub struct BrainSession {
    name: String,
    backend: Backend,
    log: Arc<dyn Fn(String) + Send + Sync>,
    on_down: Arc<dyn Fn(String) + Send + Sync>,
    pub stats: BrainStats,
    queue: Mutex<()>,
    state: Mutex<BrainSessionInner>,
}

impl BrainSession {
    #[allow(dead_code)]
    pub fn display_name(&self) -> &str {
        &self.name
    }

    pub async fn ask(&self, kind: &str, question: &str) -> Option<Value> {
        let _lock = self.queue.lock().await;
        {
            let mut st = self.state.lock().await;
            if st.closed {
                return None;
            }
            if st.dead_until > 0 && now_ms() < st.dead_until {
                return None;
            }
            if st.dead_until > 0 && now_ms() >= st.dead_until {
                st.dead_until = 0;
                st.fails = 0;
                st.told_down = false;
            }
        }
        self.stats.asked.fetch_add(1, Ordering::Relaxed);

        let keep = keep_turn(kind, question);
        let res = match tokio::time::timeout(
            Duration::from_millis(LIMIT_MS),
            self.send_backend(kind, question, keep),
        )
        .await
        {
            Ok(r) => r,
            Err(_) => Err(format!("no answer in {} s", LIMIT_MS / 1000)),
        };

        match res {
            Ok(raw) => {
                let mut st = self.state.lock().await;
                st.fails = 0;
                st.told_down = false;
                if keep {
                    st.history.push(("user".to_string(), question.to_string()));
                    st.history.push(("assistant".to_string(), raw.clone()));
                    if st.history.len() > MAX_HISTORY * 2 {
                        let drop_n = st.history.len() - MAX_HISTORY * 2;
                        st.history.drain(0..drop_n);
                    }
                }
                Some(parse_reply(&raw))
            }
            Err(why) => {
                (self.log)(format!("brain error: {}", why));
                let notify_msg = {
                    let mut st = self.state.lock().await;
                    st.fails += 1;
                    if st.fails >= MAX_FAILS && !st.told_down {
                        st.dead_until = now_ms() + COOLDOWN_MS;
                        st.told_down = true;
                        Some(why)
                    } else {
                        None
                    }
                };
                if let Some(msg) = notify_msg {
                    (self.on_down)(msg);
                }
                None
            }
        }
    }

    async fn send_backend(&self, kind: &str, question: &str, keep: bool) -> Result<String, String> {
        let msgs = {
            let st = self.state.lock().await;
            let mut m = if keep { st.history.clone() } else { Vec::new() };
            m.push(("user".to_string(), question.to_string()));
            m
        };
        let system = self.state.lock().await.system.clone();

        match &self.backend {
            Backend::None => Err("no AI mind configured".to_string()),
            Backend::Anthropic {
                client,
                url,
                key,
                model,
            } => anthropic_chat_once(client, url, key, model, &system, &msgs)
                .await
                .map_err(|(c, m)| format!("HTTP {}: {}", c, m)),
            Backend::OpenAi {
                client,
                url,
                key,
                model,
                effort,
                use_json,
                use_effort,
            } => {
                for _ in 0..3 {
                    let json_flag = use_json.load(Ordering::Relaxed);
                    let eff = if use_effort.load(Ordering::Relaxed) && !effort.is_empty() {
                        Some(effort.as_str())
                    } else {
                        None
                    };
                    match openai_chat_once(
                        client, url, key, model, &system, &msgs, json_flag, eff,
                    )
                    .await
                    {
                        Ok(txt) => return Ok(txt),
                        Err((400, msg)) => {
                            let l = msg.to_ascii_lowercase();
                            if json_flag && l.contains("response_format") {
                                use_json.store(false, Ordering::Relaxed);
                                continue;
                            }
                            if eff.is_some()
                                && (l.contains("reasoning_effort") || l.contains("reasoningeffort"))
                            {
                                use_effort.store(false, Ordering::Relaxed);
                                continue;
                            }
                            return Err(format!("HTTP 400: {}", msg));
                        }
                        Err((c, m)) => return Err(format!("HTTP {}: {}", c, m)),
                    }
                }
                Err("OpenAI retries exhausted".to_string())
            }
            Backend::ClaudeCli { bin, model } => {
                let mut cmd = Command::new(bin);
                cmd.args(["--print", "--tools", "", "--no-session-persistence"]);
                if !system.is_empty() {
                    cmd.args(["--system-prompt", &system]);
                }
                if !model.is_empty() {
                    cmd.args(["--model", model]);
                }
                cmd.arg(question);
                cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
                #[cfg(windows)]
                cmd.creation_flags(0x0800_0000);
                let out = cmd.output().await.map_err(|e| e.to_string())?;
                if !out.status.success() {
                    let err = String::from_utf8_lossy(&out.stderr);
                    return Err(format!("claude exited {}: {}", out.status, err.trim()));
                }
                Ok(String::from_utf8_lossy(&out.stdout).to_string())
            }
            Backend::GrokCli { bin, model } => {
                let mut cmd = Command::new(bin);
                cmd.args(["-p"]);
                if !model.is_empty() {
                    cmd.args(["--model", model]);
                }
                let full_prompt = if system.is_empty() {
                    question.to_string()
                } else {
                    format!("{}\n\n{}", system, question)
                };
                cmd.arg(full_prompt);
                cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
                #[cfg(windows)]
                cmd.creation_flags(0x0800_0000);
                let out = cmd.output().await.map_err(|e| e.to_string())?;
                if !out.status.success() {
                    let err = String::from_utf8_lossy(&out.stderr);
                    return Err(format!("grok exited {}: {}", out.status, err.trim()));
                }
                Ok(String::from_utf8_lossy(&out.stdout).to_string())
            }
            Backend::Codex(runner) => runner.send(kind, question).await,
        }
    }

    pub async fn close(&self) {
        self.state.lock().await.closed = true;
        if let Backend::Codex(runner) = &self.backend {
            runner.stop().await;
        }
    }
}

pub async fn create_brain(
    mind: &DetectedMind,
    name: &str,
    character: &str,
    game_dir: &Path,
    log: Arc<dyn Fn(String) + Send + Sync>,
    on_down: Arc<dyn Fn(String) + Send + Sync>,
) -> Arc<BrainSession> {
    let system = build_system_prompt(name, character, game_dir);
    let mut display_name = mind.label.clone();

    let backend = match mind.brain.as_str() {
        "" | "none" => Backend::None,
        "claude" => {
            if let Some(bin) = find_claude() {
                Backend::ClaudeCli {
                    bin,
                    model: mind.model.clone(),
                }
            } else {
                Backend::None
            }
        }
        "grok-cli" => {
            if let Some(bin) = find_grok() {
                Backend::GrokCli {
                    bin,
                    model: mind.model.clone(),
                }
            } else {
                Backend::None
            }
        }
        "codex-cli" => {
            if let Some(bin) = find_codex() {
                display_name = format!(
                    "Codex ({})",
                    if mind.model.is_empty() {
                        "a light model"
                    } else {
                        &mind.model
                    }
                );
                Backend::Codex(CodexRunner {
                    bin,
                    model: mind.model.clone(),
                    effort: mind.effort.clone(),
                    system: system.clone(),
                    log: log.clone(),
                    inner: Arc::new(Mutex::new(CodexInner {
                        child: None,
                        stdin: None,
                        lent: None,
                        calls: HashMap::new(),
                        turns: HashMap::new(),
                        next_id: AtomicU64::new(0),
                        main_thread: None,
                        choices_thread: None,
                        wake: Arc::new(Notify::new()),
                    })),
                })
            } else {
                Backend::None
            }
        }
        "anthropic" => {
            let model = if mind.model.is_empty() {
                "claude-haiku-4-5".to_string()
            } else {
                mind.model.clone()
            };
            let url = if mind.url.is_empty() {
                "https://api.anthropic.com".to_string()
            } else {
                mind.url.clone()
            };
            display_name = format!("{} at {}", model, url);
            Backend::Anthropic {
                client: http_client(LIMIT_MS),
                url,
                key: mind.key.clone(),
                model,
            }
        }
        _ => {
            let mut model = mind.model.clone();
            let url = mind.url.clone();
            if model.is_empty() {
                let p = BrainPick {
                    brain: mind.brain.clone(),
                    url: url.clone(),
                    key: mind.key.clone(),
                    ..Default::default()
                };
                if let Ok(list) = list_models(&p).await {
                    if let Some(first) = list.into_iter().next() {
                        model = first;
                    }
                }
            }
            display_name = format!("{} at {}", model, url);
            Backend::OpenAi {
                client: http_client(LIMIT_MS),
                url,
                key: mind.key.clone(),
                model,
                effort: mind.effort.clone(),
                use_json: AtomicBool::new(true),
                use_effort: AtomicBool::new(true),
            }
        }
    };

    Arc::new(BrainSession {
        name: display_name,
        backend,
        log,
        on_down,
        stats: BrainStats {
            asked: AtomicUsize::new(0),
        },
        queue: Mutex::new(()),
        state: Mutex::new(BrainSessionInner {
            system,
            history: Vec::new(),
            fails: 0,
            dead_until: 0,
            told_down: false,
            closed: false,
        }),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_reply_strips_think_and_keeps_json() {
        let v1 = parse_reply("<think>\nThe partner wants...\n</think>\n{\"say\":\"Fine.\"}");
        assert_eq!(v1["say"], "Fine.");
        let v2 = parse_reply("<think> </think> \"Ann! I owe you this.\"");
        assert_eq!(v2["say"], "Ann! I owe you this.");
        assert!(!v2["say"].as_str().unwrap().contains("think"));
    }

    #[test]
    fn key_slot_and_model_ranking() {
        assert_eq!(key_slot("openai", "http://127.0.0.1:9999/v1"), "openai-url");
        assert_eq!(key_slot("openai", "https://api.openai.com/v1"), "openai");
        let ranked = rank_models(vec![
            "text-embedding-3".into(),
            "grok-2".into(),
            "grok-4.1-fast-non-reasoning".into(),
            "grok-4-fast-non-reasoning".into(),
            "grok-imagine-video".into(),
            "grok-4.1-fast-reasoning".into(),
        ]);
        assert_eq!(ranked[0], "grok-4.1-fast-non-reasoning");
        assert_eq!(ranked[1], "grok-4-fast-non-reasoning");
        assert!(!ranked.iter().any(|m| m.contains("embed") || m.contains("video")));
    }

    #[test]
    fn current_mind_matches_detect_precedence_and_custom_url() {
        let none_settings = PartnerSettings::default();
        let custom_saved = StoredMindFile {
            brain: "openai".into(),
            model: "model-mini".into(),
            url: "http://127.0.0.1:16741/v1".into(),
            ..Default::default()
        };
        assert_eq!(
            resolve_current_mind(&custom_saved, None, &none_settings, None, true, false, false, false, false, false),
            ("openai-url".to_string(), "model-mini".to_string())
        );

        let default_openai = StoredMindFile {
            brain: "openai".into(),
            model: "gpt-4o-mini".into(),
            url: "https://api.openai.com/v1".into(),
            ..Default::default()
        };
        assert_eq!(
            resolve_current_mind(&default_openai, None, &none_settings, None, false, false, false, false, false, false),
            ("openai".to_string(), "gpt-4o-mini".to_string())
        );

        let empty = StoredMindFile::default();
        assert_eq!(
            resolve_current_mind(&empty, Some("none"), &none_settings, Some("anthropic"), true, true, true, true, true, true),
            ("none".to_string(), String::new())
        );
        assert_eq!(
            resolve_current_mind(&empty, None, &none_settings, None, true, false, false, false, false, false),
            ("claude".to_string(), String::new())
        );
        let custom_settings = PartnerSettings {
            brain: "openai".into(),
            model: "local-7b".into(),
            url: "http://127.0.0.1:8080/v1".into(),
            ..Default::default()
        };
        assert_eq!(
            resolve_current_mind(&empty, None, &custom_settings, Some("anthropic"), true, false, false, false, false, false),
            ("openai-url".to_string(), "local-7b".to_string())
        );
    }
}
