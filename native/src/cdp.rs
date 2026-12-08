use crate::assets::BOT_PAGE_JS;
use crate::brain::{create_brain, detect, BrainSession};
use crate::find_game::{find_game, load_settings};
use crate::paths::partners_dir;
use futures_util::{SinkExt, StreamExt};
use regex::Regex;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::env;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::{mpsc, oneshot, Mutex};
use tokio_tungstenite::{connect_async_with_config, tungstenite::protocol::WebSocketConfig, tungstenite::Message};

pub fn find_browser() -> Option<PathBuf> {
    if let Ok(p) = env::var("FH_BROWSER") {
        let pb = PathBuf::from(p.trim());
        if pb.is_file() {
            return Some(pb);
        }
    }
    #[cfg(windows)]
    {
        let bases: Vec<PathBuf> = ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"]
            .iter()
            .filter_map(|v| env::var(v).ok().filter(|s| !s.is_empty()).map(PathBuf::from))
            .collect();
        let rel_paths: &[&[&str]] = &[
            &["Google", "Chrome", "Application", "chrome.exe"],
            &["Microsoft", "Edge", "Application", "msedge.exe"],
            &["BraveSoftware", "Brave-Browser", "Application", "brave.exe"],
            &["Programs", "Opera", "opera.exe"],
            &["Opera", "opera.exe"],
            &["Programs", "Opera GX", "opera.exe"],
            &["Opera GX", "opera.exe"],
        ];
        for rel in rel_paths {
            for b in &bases {
                let mut c = b.clone();
                for seg in *rel {
                    c.push(seg);
                }
                if c.is_file() {
                    return Some(c);
                }
            }
        }
        if let Ok(path_var) = env::var("PATH") {
            for dir in env::split_paths(&path_var) {
                for bin in ["chrome.exe", "msedge.exe", "brave.exe", "opera.exe"] {
                    let c = dir.join(bin);
                    if c.is_file() {
                        return Some(c);
                    }
                }
            }
        }
        None
    }
    #[cfg(not(windows))]
    {
        for bin in [
            "google-chrome",
            "google-chrome-stable",
            "chromium",
            "chromium-browser",
            "microsoft-edge",
            "microsoft-edge-stable",
            "brave-browser",
            "opera",
        ] {
            if let Ok(path_var) = env::var("PATH") {
                for dir in env::split_paths(&path_var) {
                    let c = dir.join(bin);
                    if c.is_file() {
                        return Some(c);
                    }
                }
            }
        }
        None
    }
}

fn parse_devtools_port(text: &str) -> u16 {
    let re = Regex::new(r"DevTools listening on ws://[^:]+:(\d+)").unwrap();
    re.captures(text)
        .and_then(|c| c.get(1))
        .and_then(|m| m.as_str().parse::<u16>().ok())
        .unwrap_or(0)
}

async fn page_ws_url(port: u16) -> Result<String, String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(2))
        .build()
        .map_err(|e| e.to_string())?;
    let list_url = format!("http://127.0.0.1:{}/json/list", port);
    for _ in 0..80 {
        if let Ok(resp) = client.get(&list_url).send().await {
            if resp.status().is_success() {
                if let Ok(targets) = resp.json::<Vec<Value>>().await {
                    for t in targets {
                        if t.get("type").and_then(|x| x.as_str()) == Some("page") {
                            if let Some(ws) = t.get("webSocketDebuggerUrl").and_then(|x| x.as_str()) {
                                return Ok(ws.to_string());
                            }
                        }
                    }
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    Err("no browser page target found".to_string())
}

type BindingFn = Arc<
    dyn Fn(Vec<Value>) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Value, String>> + Send>>
        + Send
        + Sync,
>;

#[cfg(windows)]
struct BrowserJob(*mut std::ffi::c_void);

#[cfg(windows)]
unsafe impl Send for BrowserJob {}
#[cfg(windows)]
unsafe impl Sync for BrowserJob {}

#[cfg(windows)]
impl BrowserJob {
    fn bind(child: &tokio::process::Child) -> Option<Self> {
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };
        let raw = child.raw_handle()?;
        unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if job.is_null() {
                return None;
            }
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok1 = SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const _,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            let ok2 = AssignProcessToJobObject(job, raw);
            if ok1 == 0 || ok2 == 0 {
                let _ = CloseHandle(job);
                return None;
            }
            Some(Self(job))
        }
    }
}

#[cfg(windows)]
impl Drop for BrowserJob {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                let _ = windows_sys::Win32::Foundation::CloseHandle(self.0);
            }
        }
    }
}

pub struct CdpClient {
    child: Mutex<Option<tokio::process::Child>>,
    #[cfg(windows)]
    job: std::sync::Mutex<Option<BrowserJob>>,
    user_data_dir: PathBuf,
    ws_tx: mpsc::UnboundedSender<String>,
    next_id: AtomicU64,
    inflight: Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>>,
    dom_waiters: Arc<Mutex<Vec<oneshot::Sender<()>>>>,
    bindings: Arc<Mutex<HashMap<String, BindingFn>>>,
    bridge_ready: AtomicBool,
    dead: Arc<AtomicBool>,
}

impl CdpClient {
    pub async fn launch(
        exe: &Path,
        user_data_dir: PathBuf,
        headless: bool,
        extra_args: &[String],
        verbose: bool,
    ) -> Result<Arc<Self>, String> {
        let _ = fs::create_dir_all(&user_data_dir);
        let _ = fs::remove_file(user_data_dir.join("DevToolsActivePort"));

        let mut cmd = Command::new(exe);
        cmd.args([
            "--remote-debugging-port=0",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-extensions",
            "--disable-sync",
            "--disable-features=Translate,SkiaGraphite",
            "--disable-domain-blocking-for-3d-apis",
            "--autoplay-policy=no-user-gesture-required",
            "--use-gl=angle",
            "--use-angle=swiftshader",
            "--enable-webgl",
            "--ignore-gpu-blocklist",
            "--window-size=900,720",
        ]);
        cmd.arg(format!("--user-data-dir={}", user_data_dir.display()));
        if headless {
            cmd.args(["--headless=new", "--mute-audio"]);
        }
        for a in extra_args {
            cmd.arg(a);
        }
        cmd.stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(windows)]
        if headless {
            cmd.creation_flags(0x0800_0000);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("could not launch browser: {}", e))?;
        #[cfg(windows)]
        let job = BrowserJob::bind(&child);

        let (port_tx, mut port_rx) = mpsc::unbounded_channel::<u16>();
        if let Some(err_stream) = child.stderr.take() {
            let tx = port_tx.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(err_stream).lines();
                while let Ok(Some(line)) = reader.next_line().await {
                    let p = parse_devtools_port(&line);
                    if p > 0 {
                        let _ = tx.send(p);
                    }
                }
            });
        }
        if let Some(out_stream) = child.stdout.take() {
            let tx = port_tx.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(out_stream).lines();
                while let Ok(Some(line)) = reader.next_line().await {
                    let p = parse_devtools_port(&line);
                    if p > 0 {
                        let _ = tx.send(p);
                    }
                }
            });
        }

        let port_file = user_data_dir.join("DevToolsActivePort");
        let port = {
            let deadline = Instant::now() + Duration::from_secs(25);
            let found_port;
            loop {
                if let Ok(p) = port_rx.try_recv() {
                    if p > 0 {
                        found_port = p;
                        break;
                    }
                }
                if let Ok(raw) = fs::read_to_string(&port_file) {
                    if let Some(first) = raw.lines().next() {
                        if let Ok(n) = first.trim().parse::<u16>() {
                            if n > 0 {
                                found_port = n;
                                break;
                            }
                        }
                    }
                }
                if let Ok(Some(st)) = child.try_wait() {
                    let _ = fs::remove_dir_all(&user_data_dir);
                    return Err(format!("browser exited ({}) before DevTools opened", st));
                }
                if Instant::now() >= deadline {
                    let _ = child.kill().await;
                    let _ = fs::remove_dir_all(&user_data_dir);
                    return Err("browser DevTools port timeout".to_string());
                }
                tokio::time::sleep(Duration::from_millis(80)).await;
            }
            found_port
        };

        let ws_url = match page_ws_url(port).await {
            Ok(u) => u,
            Err(e) => {
                let _ = child.kill().await;
                let _ = fs::remove_dir_all(&user_data_dir);
                return Err(e);
            }
        };

        let mut ws_cfg = WebSocketConfig::default();
        ws_cfg.max_message_size = Some(32 * 1024 * 1024);
        ws_cfg.max_frame_size = Some(32 * 1024 * 1024);
        let (ws_stream, _) = match connect_async_with_config(&ws_url, Some(ws_cfg), false).await {
            Ok(s) => s,
            Err(e) => {
                let _ = child.kill().await;
                let _ = fs::remove_dir_all(&user_data_dir);
                return Err(format!("CDP connect failed: {}", e));
            }
        };
        let (mut sink, mut stream) = ws_stream.split();
        let (ws_tx, mut ws_rx) = mpsc::unbounded_channel::<String>();

        let inflight: Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let dom_waiters: Arc<Mutex<Vec<oneshot::Sender<()>>>> = Arc::new(Mutex::new(Vec::new()));
        let bindings: Arc<Mutex<HashMap<String, BindingFn>>> = Arc::new(Mutex::new(HashMap::new()));
        let dead = Arc::new(AtomicBool::new(false));

        let cdp = Arc::new(Self {
            child: Mutex::new(Some(child)),
            #[cfg(windows)]
            job: std::sync::Mutex::new(job),
            user_data_dir,
            ws_tx,
            next_id: AtomicU64::new(0),
            inflight: inflight.clone(),
            dom_waiters: dom_waiters.clone(),
            bindings: bindings.clone(),
            bridge_ready: AtomicBool::new(false),
            dead: dead.clone(),
        });

        // Writer loop
        tokio::spawn(async move {
            while let Some(txt) = ws_rx.recv().await {
                if sink.send(Message::Text(txt.into())).await.is_err() {
                    break;
                }
            }
        });

        // Reader loop
        let cdp_weak = Arc::downgrade(&cdp);
        tokio::spawn(async move {
            while let Some(Ok(msg)) = stream.next().await {
                let Message::Text(raw) = msg else {
                    if matches!(msg, Message::Close(_)) {
                        break;
                    }
                    continue;
                };
                let Ok(m) = serde_json::from_str::<Value>(&raw) else {
                    continue;
                };
                if let Some(id) = m.get("id").and_then(|x| x.as_u64()) {
                    if let Some(tx) = inflight.lock().await.remove(&id) {
                        if let Some(err) = m.get("error") {
                            let msg = err
                                .get("message")
                                .and_then(|x| x.as_str())
                                .unwrap_or("CDP error")
                                .to_string();
                            let _ = tx.send(Err(msg));
                        } else {
                            let _ = tx.send(Ok(m.get("result").cloned().unwrap_or_else(|| json!({}))));
                        }
                    }
                    continue;
                }
                let method = m.get("method").and_then(|x| x.as_str()).unwrap_or("");
                let params = m.get("params").cloned().unwrap_or(Value::Null);
                match method {
                    "Page.domContentEventFired" => {
                        let waiters: Vec<_> = dom_waiters.lock().await.drain(..).collect();
                        for w in waiters {
                            let _ = w.send(());
                        }
                    }
                    "Runtime.consoleAPICalled" => {
                        if verbose {
                            let typ = params.get("type").and_then(|x| x.as_str()).unwrap_or("log");
                            let text: String = params
                                .get("args")
                                .and_then(|x| x.as_array())
                                .map(|arr| {
                                    arr.iter()
                                        .map(|a| {
                                            a.get("value")
                                                .map(|v| {
                                                    v.as_str()
                                                        .map(|s| s.to_string())
                                                        .unwrap_or_else(|| v.to_string())
                                                })
                                                .or_else(|| {
                                                    a.get("description")
                                                        .and_then(|d| d.as_str())
                                                        .map(|s| s.to_string())
                                                })
                                                .unwrap_or_default()
                                        })
                                        .collect::<Vec<_>>()
                                        .join(" ")
                                })
                                .unwrap_or_default();
                            eprintln!("[bot page {}] {}", typ, text);
                        }
                    }
                    "Runtime.exceptionThrown" => {
                        let details = params.get("exceptionDetails").unwrap_or(&Value::Null);
                        let ex = details.get("exception").unwrap_or(&Value::Null);
                        let url = details.get("url").and_then(|x| x.as_str()).unwrap_or("");
                        let stack = details.get("stackTrace").map(|x| x.to_string()).unwrap_or_default();
                        let desc = ex
                            .get("description")
                            .or_else(|| ex.get("value"))
                            .or_else(|| details.get("text"))
                            .and_then(|x| x.as_str())
                            .unwrap_or("Script error");
                        if !url.contains("physical_attack_animation")
                            && !stack.contains("physical_attack_animation")
                            && !desc.contains("physical_attack_animation")
                        {
                            eprintln!("[bot error] {}", desc.lines().next().unwrap_or(desc));
                        }
                    }
                    "Runtime.bindingCalled"
                        if params.get("name").and_then(|x| x.as_str()) == Some("__cdpBridge") =>
                    {
                        let payload = params.get("payload").and_then(|x| x.as_str()).unwrap_or("");
                        if let Ok(call) = serde_json::from_str::<Value>(payload) {
                            let call_id = call.get("id").and_then(|x| x.as_u64()).unwrap_or(0);
                            let name = call.get("name").and_then(|x| x.as_str()).unwrap_or("").to_string();
                            let args = call
                                .get("args")
                                .and_then(|x| x.as_array())
                                .cloned()
                                .unwrap_or_default();
                            let fn_opt = bindings.lock().await.get(&name).cloned();
                            if let Some(parent) = cdp_weak.upgrade() {
                                tokio::spawn(async move {
                                    let res = match fn_opt {
                                        Some(f) => f(args).await,
                                        None => Ok(Value::Null),
                                    };
                                    let expr = match res {
                                        Ok(val) => format!(
                                            "window.__cdpResolve && window.__cdpResolve({}, true, {})",
                                            call_id,
                                            serde_json::to_string(&val).unwrap_or_else(|_| "null".into())
                                        ),
                                        Err(err) => format!(
                                            "window.__cdpResolve && window.__cdpResolve({}, false, {})",
                                            call_id,
                                            serde_json::to_string(&err).unwrap_or_else(|_| "\"error\"".into())
                                        ),
                                    };
                                    let _ = parent
                                        .send("Runtime.evaluate", json!({ "expression": expr }))
                                        .await;
                                });
                            }
                        }
                    }
                    _ => {}
                }
            }
            dead.store(true, Ordering::Relaxed);
            for (_, tx) in inflight.lock().await.drain() {
                let _ = tx.send(Err("CDP socket closed".to_string()));
            }
        });

        cdp.send("Page.enable", json!({})).await?;
        cdp.send("Runtime.enable", json!({})).await?;
        let _ = cdp
            .send(
                "Emulation.setDeviceMetricsOverride",
                json!({
                    "width": 900,
                    "height": 720,
                    "deviceScaleFactor": 1,
                    "mobile": false
                }),
            )
            .await;

        Ok(cdp)
    }

    pub async fn send(&self, method: &str, params: Value) -> Result<Value, String> {
        if self.dead.load(Ordering::Relaxed) {
            return Err("CDP socket closed".to_string());
        }
        let id = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        let (tx, rx) = oneshot::channel();
        self.inflight.lock().await.insert(id, tx);
        let msg = json!({"id": id, "method": method, "params": params});
        if self.ws_tx.send(msg.to_string()).is_err() {
            self.inflight.lock().await.remove(&id);
            return Err("CDP socket closed".to_string());
        }
        rx.await.unwrap_or_else(|_| Err("CDP socket closed".to_string()))
    }

    pub async fn expose_function(&self, name: &str, f: BindingFn) -> Result<(), String> {
        self.bindings.lock().await.insert(name.to_string(), f);
        if !self.bridge_ready.swap(true, Ordering::Relaxed) {
            self.send("Runtime.addBinding", json!({ "name": "__cdpBridge" }))
                .await?;
        }
        let jname = serde_json::to_string(name).unwrap();
        let src = format!(
            "window.__cdpSeq = window.__cdpSeq || 0;\n\
            window.__cdpPending = window.__cdpPending || {{}};\n\
            window.__cdpResolve = window.__cdpResolve || function (id, ok, val) {{\n\
              var p = window.__cdpPending[id]; if (!p) return; delete window.__cdpPending[id];\n\
              if (ok) p[0](val); else p[1](new Error(val || 'error'));\n\
            }};\n\
            window[{jname}] = function () {{\n\
              var args = Array.prototype.slice.call(arguments);\n\
              return new Promise(function (resolve, reject) {{\n\
                var id = ++window.__cdpSeq; window.__cdpPending[id] = [resolve, reject];\n\
                window.__cdpBridge(JSON.stringify({{ id: id, name: {jname}, args: args }}));\n\
              }});\n\
            }};"
        );
        self.send("Page.addScriptToEvaluateOnNewDocument", json!({ "source": src }))
            .await?;
        let _ = self.send("Runtime.evaluate", json!({ "expression": src })).await;
        Ok(())
    }

    pub async fn goto(&self, url: &str) -> Result<(), String> {
        let (tx, rx) = oneshot::channel();
        self.dom_waiters.lock().await.push(tx);
        self.send("Page.navigate", json!({ "url": url })).await?;
        let _ = tokio::time::timeout(Duration::from_secs(30), rx).await;
        Ok(())
    }

    pub async fn evaluate(&self, expression: &str) -> Result<Value, String> {
        let res = self
            .send(
                "Runtime.evaluate",
                json!({
                    "expression": expression,
                    "awaitPromise": true,
                    "returnByValue": true
                }),
            )
            .await?;
        if let Some(d) = res.get("exceptionDetails") {
            let msg = d
                .get("exception")
                .and_then(|e| e.get("description").or_else(|| e.get("value")))
                .or_else(|| d.get("text"))
                .and_then(|x| x.as_str())
                .unwrap_or("evaluate error")
                .to_string();
            return Err(msg);
        }
        Ok(res
            .get("result")
            .and_then(|r| r.get("value"))
            .cloned()
            .unwrap_or(Value::Null))
    }

    pub async fn wait_for_expression(&self, expr: &str, timeout_ms: u64) -> Result<Value, String> {
        let deadline = Instant::now() + Duration::from_millis(timeout_ms);
        loop {
            if let Ok(v) = self.evaluate(expr).await {
                let truthy = match &v {
                    Value::Null | Value::Bool(false) => false,
                    Value::String(s) => !s.is_empty(),
                    Value::Number(n) => n.as_f64().unwrap_or(0.0) != 0.0,
                    _ => true,
                };
                if truthy {
                    return Ok(v);
                }
            }
            if Instant::now() >= deadline {
                return Err(format!("waitForFunction timed out after {} ms", timeout_ms));
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    pub async fn close(&self) {
        self.dead.store(true, Ordering::Relaxed);
        #[cfg(windows)]
        if let Ok(mut g) = self.job.lock() {
            let _ = g.take();
        }
        if let Some(mut c) = self.child.lock().await.take() {
            let _ = c.kill().await;
            let _ = c.wait().await;
        }
        let _ = &self.user_data_dir;
    }
}

impl Drop for CdpClient {
    fn drop(&mut self) {
        #[cfg(windows)]
        if let Ok(mut g) = self.job.lock() {
            let _ = g.take();
        }
    }
}

pub async fn run_bot(args: Vec<String>) -> i32 {
    let mut name = String::new();
    let mut character = String::new();
    let mut follow = String::new();
    let mut brain_flag = String::new();
    let mut model = String::new();
    let mut effort = String::new();
    let mut svc_url = String::new();
    let mut key = String::new();
    let mut game_url = String::new();
    let mut show = false;
    let mut verbose = false;
    let mut stdin_stop = false;
    let mut party = false;
    let mut walk_only = false;
    let mut intro = false;
    let mut once = false;
    let mut story = false;

    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        let next = |idx: &mut usize| -> String {
            *idx += 1;
            args.get(*idx).cloned().unwrap_or_default()
        };
        match a {
            "--name" => name = next(&mut i),
            "--char" => character = next(&mut i),
            "--follow" => follow = next(&mut i),
            "--brain" => brain_flag = next(&mut i),
            "--model" => model = next(&mut i),
            "--effort" => effort = next(&mut i),
            "--url" => svc_url = next(&mut i),
            "--key" => key = next(&mut i),
            "--show" => show = true,
            "--verbose" => verbose = true,
            "--stdin-stop" => stdin_stop = true,
            "--party" => party = true,
            "--walk-only" => walk_only = true,
            "--intro" => intro = true,
            "--once" => once = true,
            "--story" => story = true,
            s if !s.starts_with('-') && game_url.is_empty() => game_url = s.to_string(),
            _ => {}
        }
        i += 1;
    }

    let settings = load_settings();
    if name.is_empty() {
        name = if settings.partner.name.is_empty() {
            "Claude".to_string()
        } else {
            settings.partner.name.clone()
        };
    }
    if character.is_empty() {
        character = if settings.partner.character.is_empty() {
            "knight".to_string()
        } else {
            settings.partner.character.clone()
        };
    }
    if follow.is_empty() {
        follow = settings.partner.follow.clone();
    }
    if game_url.is_empty() {
        game_url = "http://127.0.0.1:8472/".to_string();
    }

    let Some(browser_exe) = find_browser() else {
        eprintln!("bot: no Chrome or Edge executable found");
        return 1;
    };

    let game_dir = find_game();
    let mut ps = settings.partner.clone();
    if !brain_flag.is_empty() {
        ps.brain = brain_flag;
    }
    if !model.is_empty() {
        ps.model = model;
    }
    if !effort.is_empty() {
        ps.effort = effort;
    }
    if !svc_url.is_empty() {
        ps.url = svc_url;
    }
    if !key.is_empty() {
        ps.key = key;
    }
    let mind = detect(&ps).await;
    let mind_name = if mind.brain == "none" { "none" } else { mind.label.as_str() };
    println!("[bot] mind: {}", mind_name);
    let _ = std::io::stdout().flush();

    let (leave_tx, mut leave_rx) = mpsc::unbounded_channel::<()>();
    if stdin_stop {
        let ltx = leave_tx.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(tokio::io::stdin()).lines();
            loop {
                match reader.next_line().await {
                    Ok(Some(line)) => {
                        if line.trim() == "stop" {
                            let _ = ltx.send(());
                            break;
                        }
                    }
                    Ok(None) | Err(_) => {
                        let _ = ltx.send(());
                        break;
                    }
                }
            }
        });
    }

    let log_fn: Arc<dyn Fn(String) + Send + Sync> = Arc::new(move |msg: String| {
        eprintln!("[bot] {}", msg);
    });
    let session_cell: Arc<Mutex<Option<Arc<BrainSession>>>> = Arc::new(Mutex::new(None));
    let on_down_cdp: Arc<Mutex<Option<Arc<CdpClient>>>> = Arc::new(Mutex::new(None));

    let make_session = {
        let mind = mind.clone();
        let name = name.clone();
        let game_dir = game_dir.clone();
        let log_fn = log_fn.clone();
        let on_down_cdp = on_down_cdp.clone();
        move |char_name: String| {
            let mind = mind.clone();
            let name = name.clone();
            let game_dir = game_dir.clone();
            let log_fn = log_fn.clone();
            let on_down_cdp = on_down_cdp.clone();
            async move {
                let on_down: Arc<dyn Fn(String) + Send + Sync> = Arc::new(move |why: String| {
                    let cdp_holder = on_down_cdp.clone();
                    tokio::spawn(async move {
                        let maybe = cdp_holder.lock().await.clone();
                        if let Some(c) = maybe {
                            let j = serde_json::to_string(&format!(
                                "My AI stopped answering ({}).",
                                why
                            ))
                            .unwrap();
                            let _ = c
                                .evaluate(&format!(
                                    "typeof Coop !== 'undefined' && Coop.send && Coop.send({{ t: 'partnernote', text: {} }})",
                                    j
                                ))
                                .await;
                        }
                    });
                });
                create_brain(&mind, &name, &char_name, &game_dir, log_fn, on_down).await
            }
        }
    };

    let initial_session = make_session(character.clone()).await;
    *session_cell.lock().await = Some(initial_session);

    let mut parsed = url::Url::parse(&game_url).unwrap_or_else(|_| url::Url::parse("http://127.0.0.1:8472/").unwrap());
    let port_str = parsed.port().map(|p| p.to_string()).unwrap_or_else(|| "80".to_string());
    let clean_name: String = name.chars().filter(|c| c.is_ascii_alphanumeric()).collect();
    let profile_dir = partners_dir().join(format!(
        "{}-{}",
        port_str,
        if clean_name.is_empty() { "partner" } else { &clean_name }
    ));
    let _ = fs::create_dir_all(&profile_dir);
    let cdp = tokio::select! {
        _ = leave_rx.recv() => {
            if let Some(s) = session_cell.lock().await.take() { s.close().await; }
            std::process::exit(0);
        }
        res = CdpClient::launch(&browser_exe, profile_dir, !show, &[], verbose) => {
            match res {
                Ok(c) => c,
                Err(e) => {
                    eprintln!("bot: {}", e);
                    return 1;
                }
            }
        }
    };
    *on_down_cdp.lock().await = Some(cdp.clone());

    // Bindings
    {
        let sess = session_cell.clone();
        let mind_clone = mind.clone();
        let name_clone = name.clone();
        let gdir = game_dir.clone();
        let lfn = log_fn.clone();
        let od = on_down_cdp.clone();
        let _ = cdp
            .expose_function(
                "fhBrainCharacter",
                Arc::new(move |args| {
                    let sess = sess.clone();
                    let mind_clone = mind_clone.clone();
                    let name_clone = name_clone.clone();
                    let gdir = gdir.clone();
                    let lfn = lfn.clone();
                    let od = od.clone();
                    Box::pin(async move {
                        let ch = args
                            .first()
                            .and_then(|x| x.as_str())
                            .unwrap_or("")
                            .to_string();
                        if !ch.is_empty() {
                            let on_down: Arc<dyn Fn(String) + Send + Sync> = Arc::new(move |_| {
                                let _ = &od;
                            });
                            let new_s =
                                create_brain(&mind_clone, &name_clone, &ch, &gdir, lfn, on_down).await;
                            let old = sess.lock().await.replace(new_s);
                            if let Some(o) = old {
                                o.close().await;
                            }
                        }
                        Ok(Value::Null)
                    })
                }),
            )
            .await;
    }

    {
        let sess = session_cell.clone();
        let _ = cdp
            .expose_function(
                "fhBrain",
                Arc::new(move |args| {
                    let sess = sess.clone();
                    Box::pin(async move {
                        let kind = args.first().and_then(|x| x.as_str()).unwrap_or("chat").to_string();
                        let text = args.get(1).and_then(|x| x.as_str()).unwrap_or("").to_string();
                        let s = sess.lock().await.clone();
                        if let Some(s) = s {
                            Ok(s.ask(&kind, &text).await.unwrap_or(Value::Null))
                        } else {
                            Ok(Value::Null)
                        }
                    })
                }),
            )
            .await;
    }

    {
        let ltx = leave_tx.clone();
        let _ = cdp
            .expose_function(
                "fhLeave",
                Arc::new(move |_args| {
                    let ltx = ltx.clone();
                    Box::pin(async move {
                        tokio::spawn(async move {
                            tokio::time::sleep(Duration::from_millis(2500)).await;
                            let _ = ltx.send(());
                        });
                        Ok(Value::Null)
                    })
                }),
            )
            .await;
    }

    {
        let mut qp = parsed.query_pairs_mut();
        qp.append_pair("partner", "1");
        qp.append_pair("name", &name);
        qp.append_pair("char", &character);
        if !follow.is_empty() {
            qp.append_pair("follow", &follow);
        }
    }

    let origin = parsed.origin().ascii_serialization();
    println!("[bot] {} is opening {}", name, origin);
    let _ = std::io::stdout().flush();

    tokio::select! {
        _ = leave_rx.recv() => {
            if let Some(s) = session_cell.lock().await.take() { s.close().await; }
            cdp.close().await;
            std::process::exit(0);
        }
        res = cdp.goto(parsed.as_str()) => {
            if let Err(e) = res {
                eprintln!("bot navigate error: {}", e);
                cdp.close().await;
                return 1;
            }
        }
    }

    tokio::select! {
        _ = leave_rx.recv() => {
            if let Some(s) = session_cell.lock().await.take() { s.close().await; }
            cdp.close().await;
            std::process::exit(0);
        }
        res = cdp.wait_for_expression(
            "window.Coop && Coop.connected && window.DataManager && DataManager.isDatabaseLoaded && DataManager.isDatabaseLoaded() && window.SceneManager && SceneManager._scene instanceof Scene_Title",
            30_000,
        ) => {
            if let Err(e) = res {
                eprintln!("bot wait Coop error: {}", e);
                cdp.close().await;
                return 1;
            }
        }
    }

    let opts = json!({
        "character": character,
        "follow": follow,
        "brainless": mind.brain == "none",
        "party": party,
        "walkOnly": walk_only,
        "intro": intro,
        "once": once,
        "story": story,
    });
    let inject_expr = format!(
        "(function(){{ var module = {{ exports: null }};\n{}\nreturn !!(module.exports && (module.exports({}), window.BOT)); }})()",
        BOT_PAGE_JS, opts
    );
    if let Err(e) = cdp.evaluate(&inject_expr).await {
        eprintln!("bot inject error: {}", e);
        cdp.close().await;
        return 1;
    }
    println!("[bot] at the title screen, waiting for a player to be in the dungeon");
    let _ = std::io::stdout().flush();

    // Also exit cleanly if browser closes or Ctrl-C arrives
    loop {
        tokio::select! {
            _ = leave_rx.recv() => {
                break;
            }
            _ = tokio::signal::ctrl_c() => {
                break;
            }
            _ = tokio::time::sleep(Duration::from_millis(500)) => {
                if cdp.dead.load(Ordering::Relaxed) {
                    break;
                }
            }
        }
    }

    // Graceful park & exit matching tools/bot.js lines 71-108.
    let leave_expr = r#"(function () {
        if (window.BOT) BOT.leaving = true;
        if (!(window.Coop && Coop.world && Coop.world.live && window.SceneManager)) return '';
        var go = function () {
            if (Coop.dead) return (Coop.parkNow && Coop.parkNow(true)) || '';
            SceneManager.goto(Scene_Title);
            return 'alive';
        };
        if (Coop.dead) return go();
        return new Promise(function (resolve) {
            var begin = Date.now();
            var tick = function () {
                var n = Coop.parkNow && (Coop.parkNow() || (Date.now() - begin > 1500 && Coop.parkNow('leaving')));
                if (!n) {
                    if (Date.now() - begin > 4000) resolve(go());
                    else setTimeout(tick, 80);
                    return;
                }
                var got = Date.now();
                var waitAck = function () {
                    if (Coop._parkAck >= n || Date.now() - got > 4000) resolve(go());
                    else setTimeout(waitAck, 40);
                };
                waitAck();
            };
            tick();
        });
    })()"#;
    let _ = tokio::time::timeout(Duration::from_secs(9), async {
        match cdp.evaluate(leave_expr).await {
            Ok(Value::Number(n)) => {
                if let Some(seq) = n.as_i64().or_else(|| n.as_f64().map(|f| f as i64)) {
                    let _ = cdp
                        .wait_for_expression(
                            &format!("window.Coop && Coop._parkAck >= {}", seq),
                            5000,
                        )
                        .await;
                }
            }
            Ok(Value::String(s)) if !s.is_empty() => {
                tokio::time::sleep(Duration::from_millis(1500)).await;
            }
            _ => {}
        }
    })
    .await;

    if let Some(s) = session_cell.lock().await.take() {
        s.close().await;
    }
    cdp.close().await;
    std::process::exit(0);
}
