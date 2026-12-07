use crate::brain::{detect, saved_mind, DetectedMind};
use crate::find_game::Settings;
use std::collections::{HashMap, HashSet};
use std::env;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};

pub struct CharacterRole {
    pub id: &'static str,
    pub hero_name: &'static str,
    pub initial_switch: i64,
}

pub const CHARACTERS: &[CharacterRole] = &[
    CharacterRole {
        id: "knight",
        hero_name: "D'arce",
        initial_switch: 662,
    },
    CharacterRole {
        id: "mercenary",
        hero_name: "Cahara",
        initial_switch: 661,
    },
    CharacterRole {
        id: "priest",
        hero_name: "Enki",
        initial_switch: 663,
    },
    CharacterRole {
        id: "outlander",
        hero_name: "Ragnvaldr",
        initial_switch: 664,
    },
];

fn hero_for_char(ch: &str) -> Option<&'static CharacterRole> {
    CHARACTERS.iter().find(|c| c.id == ch)
}

fn char_for_hero(name: &str) -> Option<&'static CharacterRole> {
    CHARACTERS
        .iter()
        .find(|c| c.hero_name.eq_ignore_ascii_case(name))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

struct RunningPartner {
    name: String,
    child: Child,
    stdin: Option<ChildStdin>,
    last_err: Arc<Mutex<String>>,
}

struct PartnersInner {
    running: HashMap<String, RunningPartner>,
    leaving: HashMap<String, u64>,
    home: Vec<String>,
    cast: HashMap<String, String>,
}

pub struct Partners {
    port: AtomicU16,
    settings: Settings,
    asking: AtomicBool,
    checking: AtomicBool,
    parked_fn: Mutex<Option<Arc<dyn Fn(&str) -> bool + Send + Sync>>>,
    on_fail: Mutex<Option<Arc<dyn Fn(String, String) + Send + Sync>>>,
    log: Arc<dyn Fn(String) + Send + Sync>,
    inner: Arc<Mutex<PartnersInner>>,
}

impl Partners {
    pub fn new(
        port: u16,
        settings: Settings,
        log: Arc<dyn Fn(String) + Send + Sync>,
    ) -> Arc<Self> {
        Arc::new(Self {
            port: AtomicU16::new(port),
            settings,
            asking: AtomicBool::new(false),
            checking: AtomicBool::new(false),
            parked_fn: Mutex::new(None),
            on_fail: Mutex::new(None),
            log,
            inner: Arc::new(Mutex::new(PartnersInner {
                running: HashMap::new(),
                leaving: HashMap::new(),
                home: Vec::new(),
                cast: HashMap::new(),
            })),
        })
    }

    pub fn set_port(&self, port: u16) {
        self.port.store(port, Ordering::Relaxed);
    }

    pub fn set_parked_fn(&self, f: Arc<dyn Fn(&str) -> bool + Send + Sync>) {
        *self.parked_fn.lock().unwrap() = Some(f);
    }

    pub fn set_on_fail(&self, f: Arc<dyn Fn(String, String) + Send + Sync>) {
        *self.on_fail.lock().unwrap() = Some(f);
    }

    pub fn set_asking(&self, v: bool) -> bool {
        self.asking.swap(v, Ordering::Relaxed)
    }

    pub fn set_checking(&self, v: bool) -> bool {
        self.checking.swap(v, Ordering::Relaxed)
    }

    pub async fn mind(&self) -> DetectedMind {
        detect(&self.settings.partner).await
    }

    fn is_parked(&self, name: &str) -> bool {
        let f = self.parked_fn.lock().unwrap().clone();
        f.map(|cb| cb(name)).unwrap_or(false)
    }

    pub fn all_names(&self) -> Vec<String> {
        self.reap();
        let mut g = self.inner.lock().unwrap();
        let now = now_ms();
        g.leaving.retain(|_, until| *until > now);
        let mut out: HashSet<String> = g.running.values().map(|r| r.name.clone()).collect();
        for k in g.leaving.keys() {
            out.insert(k.clone());
        }
        let mut list: Vec<String> = out.into_iter().collect();
        list.sort();
        list
    }

    pub fn names(&self) -> Vec<String> {
        self.reap();
        let g = self.inner.lock().unwrap();
        g.running.values().map(|r| r.name.clone()).collect()
    }

    pub fn is_running(&self, name: &str) -> bool {
        self.reap();
        let g = self.inner.lock().unwrap();
        let lower = name.to_ascii_lowercase();
        g.running.keys().any(|k| k.to_ascii_lowercase() == lower)
    }

    pub fn is_leaving(&self, name: &str) -> bool {
        let mut g = self.inner.lock().unwrap();
        let now = now_ms();
        g.leaving.retain(|_, until| *until > now);
        let lower = name.to_ascii_lowercase();
        g.leaving.keys().any(|k| k.to_ascii_lowercase() == lower)
    }

    fn reap(&self) {
        let failed = {
            let mut g = self.inner.lock().unwrap();
            Self::reap_locked(&mut g)
        };
        if !failed.is_empty() {
            if let Some(cb) = self.on_fail.lock().unwrap().clone() {
                for (n, why) in failed {
                    cb(n, why);
                }
            }
        }
    }

    fn reap_locked(g: &mut PartnersInner) -> Vec<(String, String)> {
        let mut gone = Vec::new();
        let mut failed = Vec::new();
        for (k, r) in &mut g.running {
            if let Ok(Some(status)) = r.child.try_wait() {
                let err_msg = r.last_err.lock().unwrap().clone();
                if !status.success() {
                    let why = if !err_msg.is_empty() {
                        err_msg
                    } else {
                        format!("exit {}", status.code().unwrap_or(1))
                    };
                    failed.push((r.name.clone(), why));
                }
                gone.push(k.clone());
            }
        }
        for k in gone {
            g.running.remove(&k);
            g.leaving.remove(&k);
        }
        failed
    }

    fn pick_identity(&self, taken: &HashSet<String>, ini: &[i64]) -> Result<(String, String), String> {
        let saved = saved_mind();
        let plays = saved.plays.trim().to_string();
        let cfg_name = self.settings.partner.name.trim().to_string();
        let custom_name = if !cfg_name.is_empty() && cfg_name != "Claude" {
            cfg_name
        } else {
            String::new()
        };

        self.reap();
        let mut g = self.inner.lock().unwrap();
        let now = now_ms();
        g.leaving.retain(|_, until| *until > now);

        let is_taken = |n: &str| -> bool {
            let l = n.to_ascii_lowercase();
            taken.contains(&l)
                || g.running.keys().any(|k| k.to_ascii_lowercase() == l)
                || g.leaving.keys().any(|k| k.to_ascii_lowercase() == l)
        };

        let ini_set: HashSet<i64> = ini.iter().copied().collect();

        // Determine chosen role if `plays` set and untaken.
        let picked_role = if !plays.is_empty() {
            hero_for_char(&plays).filter(|r| !ini_set.contains(&r.initial_switch))
        } else {
            None
        };

        // 1. Recall the most recently sent-home compatible partner.
        let mut home_idx = None;
        for (i, hname) in g.home.iter().enumerate().rev() {
            if is_taken(hname) || !self.is_parked(hname) {
                continue;
            }
            let hchar = g
                .cast
                .get(hname)
                .cloned()
                .or_else(|| char_for_hero(hname).map(|r| r.id.to_string()))
                .unwrap_or_default();
            if let Some(req) = picked_role {
                if hchar != req.id {
                    continue;
                }
            }
            if let Some(role) = hero_for_char(&hchar) {
                if ini_set.contains(&role.initial_switch) {
                    continue;
                }
            }
            home_idx = Some((i, hname.clone(), hchar));
            break;
        }
        if let Some((i, hname, hchar)) = home_idx {
            g.home.remove(i);
            let final_char = if hchar.is_empty() {
                "knight".to_string()
            } else {
                hchar
            };
            return Ok((hname, final_char));
        }

        // 2. Choose target role: picked_role if available, else first free role.
        let role = if let Some(r) = picked_role {
            r
        } else {
            let mut chosen = None;
            for r in CHARACTERS {
                if !ini_set.contains(&r.initial_switch) && !is_taken(r.hero_name) {
                    chosen = Some(r);
                    break;
                }
            }
            match chosen {
                Some(r) => r,
                None => {
                    return Err("There is no untaken character left for an AI partner.".to_string());
                }
            }
        };

        // 3. Pick name: custom_name only if free and not bound in cast/home to a different character.
        let final_name = if !custom_name.is_empty()
            && !is_taken(&custom_name)
            && !g.cast.get(&custom_name).map(|c| c != role.id).unwrap_or(false)
        {
            custom_name
        } else if !is_taken(role.hero_name) {
            role.hero_name.to_string()
        } else {
            let mut n = String::new();
            for r in CHARACTERS {
                if !is_taken(r.hero_name) {
                    n = r.hero_name.to_string();
                    break;
                }
            }
            if n.is_empty() {
                return Err("Every partner slot is full.".to_string());
            }
            n
        };

        Ok((final_name, role.id.to_string()))
    }

    pub fn start(&self, taken: &HashSet<String>, ini: &[i64]) -> String {
        let port = self.port.load(Ordering::Relaxed);
        if port == 0 {
            return "The server is still starting up.".to_string();
        }
        let (name, character) = match self.pick_identity(taken, ini) {
            Ok(pair) => pair,
            Err(why) => return why,
        };
        let exe = match env::current_exe() {
            Ok(p) => p,
            Err(e) => return format!("Could not find server binary: {}", e),
        };

        let url = format!("http://127.0.0.1:{}/", port);
        let mut cmd = Command::new(&exe);
        cmd.args([
            "--bot",
            "--name",
            &name,
            "--char",
            &character,
            "--stdin-stop",
            &url,
        ]);
        if !self.settings.partner.follow.trim().is_empty() {
            cmd.args(["--follow", self.settings.partner.follow.trim()]);
        }
        if !self.settings.partner.brain.trim().is_empty() {
            cmd.args(["--brain", self.settings.partner.brain.trim()]);
        }
        if !self.settings.partner.model.trim().is_empty() {
            cmd.args(["--model", self.settings.partner.model.trim()]);
        }
        if !self.settings.partner.effort.trim().is_empty() {
            cmd.args(["--effort", self.settings.partner.effort.trim()]);
        }
        if !self.settings.partner.url.trim().is_empty() {
            cmd.args(["--url", self.settings.partner.url.trim()]);
        }
        if !self.settings.partner.key.trim().is_empty() {
            cmd.args(["--key", self.settings.partner.key.trim()]);
        }
        if let Ok(extra) = env::var("FH_BOT_ARGS") {
            for tok in extra.split_whitespace() {
                cmd.arg(tok);
            }
        }
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        cmd.creation_flags(0x0800_0000);

        match cmd.spawn() {
            Ok(mut child) => {
                let stdin = child.stdin.take();
                let last_err = Arc::new(Mutex::new(String::new()));
                let format_line = |pname: &str, t: &str| -> String {
                    if t.starts_with("[bot]") {
                        t.replacen("[bot]", &format!("[{}]", pname), 1)
                    } else {
                        format!("[{}] {}", pname, t)
                    }
                };
                if let Some(out_pipe) = child.stdout.take() {
                    let log = self.log.clone();
                    let pname = name.clone();
                    if tokio::runtime::Handle::try_current().is_ok() {
                        tokio::spawn(async move {
                            let mut reader = BufReader::new(out_pipe).lines();
                            while let Ok(Some(line)) = reader.next_line().await {
                                let t = line.trim();
                                if !t.is_empty() {
                                    log(format_line(&pname, t));
                                }
                            }
                        });
                    }
                }
                if let Some(err_pipe) = child.stderr.take() {
                    let le = last_err.clone();
                    let log = self.log.clone();
                    let pname = name.clone();
                    if tokio::runtime::Handle::try_current().is_ok() {
                        tokio::spawn(async move {
                            let mut reader = BufReader::new(err_pipe).lines();
                            while let Ok(Some(line)) = reader.next_line().await {
                                let t = line.trim();
                                if !t.is_empty() {
                                    *le.lock().unwrap() = t.to_string();
                                    log(format_line(&pname, t));
                                }
                            }
                        });
                    }
                }
                let mut g = self.inner.lock().unwrap();
                g.cast.insert(name.clone(), character.clone());
                g.leaving.remove(&name);
                g.running.insert(
                    name.clone(),
                    RunningPartner {
                        name: name.clone(),
                        child,
                        stdin,
                        last_err,
                    },
                );
                (self.log)(format!("partner {} ({}) starting", name, character));
                String::new()
            }
            Err(e) => format!("Could not start AI partner: {}", e),
        }
    }

    pub fn stop(&self, name: Option<&str>) -> Option<String> {
        self.reap();
        let popped = {
            let mut g = self.inner.lock().unwrap();
            let target_key = match name {
                Some(n) => {
                    let l = n.to_ascii_lowercase();
                    g.running
                        .keys()
                        .find(|k| k.to_ascii_lowercase() == l)
                        .cloned()
                }
                None => g.running.keys().next().cloned(),
            };
            let key = target_key?;
            let r = g.running.remove(&key).unwrap();
            g.leaving.insert(r.name.clone(), now_ms() + 18_000);
            g.home.retain(|h| !h.eq_ignore_ascii_case(&r.name));
            g.home.push(r.name.clone());
            if g.home.len() > 8 {
                g.home.remove(0);
            }
            r
        };

        let stopped_name = popped.name.clone();
        let inner_arc = self.inner.clone();
        let name_for_bg = stopped_name.clone();
        if tokio::runtime::Handle::try_current().is_ok() {
            tokio::spawn(async move {
                let mut child = popped.child;
                if let Some(mut stdin) = popped.stdin {
                    let _ = stdin.write_all(b"stop\n").await;
                    let _ = stdin.shutdown().await;
                }
                let _ = tokio::time::timeout(Duration::from_secs(15), child.wait()).await;
                let _ = child.kill().await;
                let _ = child.wait().await;
                inner_arc.lock().unwrap().leaving.remove(&name_for_bg);
            });
        } else {
            let mut child = popped.child;
            let _ = child.start_kill();
            self.inner.lock().unwrap().leaving.remove(&name_for_bg);
        }
        Some(stopped_name)
    }

    pub fn stop_all(&self) {
        let all_keys: Vec<String> = self.names();
        for k in all_keys {
            let _ = self.stop(Some(&k));
        }
    }
}
