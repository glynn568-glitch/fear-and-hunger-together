use crate::cdp::find_browser;
use crate::find_game::set_game;
use crate::paths::{app_root, data_dir, is_portable};
use serde_json::json;
use std::env;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

const PORT: u16 = 8420;
const TITLE: &str = "Fear & Hunger Together";

fn parse_link(arg: &str) -> Option<String> {
    let t = arg.trim();
    if t.is_empty() {
        return None;
    }
    if t.to_ascii_lowercase().starts_with("fhtogether:") {
        if let Ok(u) = url::Url::parse(t) {
            for (k, v) in u.query_pairs() {
                if k.eq_ignore_ascii_case("code") {
                    let c = v.trim().to_string();
                    if !c.is_empty() {
                        return Some(c);
                    }
                }
                if k.eq_ignore_ascii_case("link") {
                    let l = v.trim().to_string();
                    if l.starts_with("https://") || l.starts_with("http://") {
                        return Some(l);
                    }
                }
            }
        }
        return None;
    }
    if t.starts_with("https://") || t.starts_with("http://") {
        return Some(t.to_string());
    }
    None
}

fn note(log_file: &Path, lock: &Mutex<()>, line: &str) {
    let _g = lock.lock().unwrap();
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(log_file) {
        let _ = writeln!(f, "{}", line);
    }
}

fn log_tail(log_file: &Path) -> String {
    let Ok(raw) = fs::read_to_string(log_file) else {
        return String::new();
    };
    let lines: Vec<&str> = raw
        .lines()
        .filter(|l| {
            let t = l.trim();
            !t.is_empty() && t != "^" && !t.starts_with("at ") && !l.starts_with("Node.js v")
        })
        .collect();
    let start = lines.len().saturating_sub(8);
    lines[start..].join("\n")
}

fn is_server_running() -> bool {
    use std::io::Read;
    use std::net::TcpStream;
    let Ok(mut s) = TcpStream::connect(("127.0.0.1", PORT)) else {
        return false;
    };
    let _ = s.set_read_timeout(Some(Duration::from_millis(1500)));
    let _ = s.set_write_timeout(Some(Duration::from_millis(1500)));
    let req = format!(
        "GET /coop/hello HTTP/1.1\r\nHost: localhost:{}\r\nConnection: close\r\n\r\n",
        PORT
    );
    if s.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut resp = String::new();
    let _ = s.read_to_string(&mut resp);
    resp.contains("\"together\"")
}

fn post_app(path: &str, body: &str, log_file: &Path, lock: &Mutex<()>) {
    use std::io::Read;
    use std::net::TcpStream;
    match TcpStream::connect(("127.0.0.1", PORT)) {
        Ok(mut s) => {
            let _ = s.set_read_timeout(Some(Duration::from_secs(15)));
            let _ = s.set_write_timeout(Some(Duration::from_secs(15)));
            let req = format!(
                "POST {} HTTP/1.1\r\nHost: localhost:{}\r\nContent-Type: application/json\r\nx-fh-app: 1\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                path,
                PORT,
                body.len(),
                body
            );
            if let Err(e) = s.write_all(req.as_bytes()) {
                note(log_file, lock, &format!("post {}: {}", path, e));
                return;
            }
            let mut drain = Vec::new();
            let _ = s.read_to_end(&mut drain);
        }
        Err(e) => note(log_file, lock, &format!("post {}: {}", path, e)),
    }
}

#[cfg(windows)]
mod win {
    use super::*;
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::AsRawHandle;
    use std::os::windows::process::CommandExt;
    use windows_sys::Win32::Foundation::{CloseHandle, GetLastError, BOOL, ERROR_ALREADY_EXISTS, HWND, LPARAM};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_WRITE, REG_SZ,
    };
    use windows_sys::Win32::System::Threading::CreateMutexW;
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetClassNameW, GetWindowTextW, IsWindowVisible, MessageBoxW,
        SetForegroundWindow, ShowWindow, IDCANCEL, IDOK, MB_ICONERROR, MB_ICONINFORMATION,
        MB_OK, MB_OKCANCEL, SW_RESTORE, SW_SHOW,
    };

    fn wide(s: &str) -> Vec<u16> {
        OsStr::new(s).encode_wide().chain(Some(0)).collect()
    }

    pub fn msg_box(text: &str, cancel: bool, error: bool) -> bool {
        let wtext = wide(text);
        let wtitle = wide(TITLE);
        let flags = (if cancel { MB_OKCANCEL } else { MB_OK })
            | (if error { MB_ICONERROR } else { MB_ICONINFORMATION });
        let res = unsafe { MessageBoxW(std::ptr::null_mut(), wtext.as_ptr(), wtitle.as_ptr(), flags) };
        if cancel {
            res == IDOK && res != IDCANCEL
        } else {
            true
        }
    }

    pub fn pick_folder(prompt: &str) -> Option<PathBuf> {
        let safe = prompt.replace('\'', "''");
        let ps = format!(
            "Add-Type -AssemblyName System.Windows.Forms; \
            $d = New-Object System.Windows.Forms.FolderBrowserDialog; \
            $d.Description = '{}'; \
            if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {{ Write-Output $d.SelectedPath }}",
            safe
        );
        let out = Command::new("powershell")
            .args(["-NoProfile", "-STA", "-Command", &ps])
            .creation_flags(0x0800_0000)
            .output()
            .ok()?;
        if !out.status.success() {
            return None;
        }
        let chosen = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if chosen.is_empty() {
            None
        } else {
            Some(PathBuf::from(chosen))
        }
    }

    pub fn register_protocol() -> Result<(), String> {
        let exe = env::current_exe().map_err(|e| e.to_string())?;
        let exe_s = exe.display().to_string();
        unsafe {
            let mut root_key: HKEY = std::ptr::null_mut();
            let sub = wide("Software\\Classes\\fhtogether");
            let rc = RegCreateKeyExW(
                HKEY_CURRENT_USER,
                sub.as_ptr(),
                0,
                std::ptr::null_mut(),
                0,
                KEY_WRITE,
                std::ptr::null(),
                &mut root_key,
                std::ptr::null_mut(),
            );
            if rc != 0 {
                return Err(format!("RegCreateKeyExW {}", rc));
            }
            let title_val = wide("URL:Fear & Hunger Together");
            let empty = wide("");
            let proto_name = wide("URL Protocol");
            let _ = RegSetValueExW(
                root_key,
                std::ptr::null(),
                0,
                REG_SZ,
                title_val.as_ptr() as *const u8,
                (title_val.len() * 2) as u32,
            );
            let _ = RegSetValueExW(
                root_key,
                proto_name.as_ptr(),
                0,
                REG_SZ,
                empty.as_ptr() as *const u8,
                (empty.len() * 2) as u32,
            );

            let mut cmd_key: HKEY = std::ptr::null_mut();
            let cmd_sub = wide("shell\\open\\command");
            if RegCreateKeyExW(
                root_key,
                cmd_sub.as_ptr(),
                0,
                std::ptr::null_mut(),
                0,
                KEY_WRITE,
                std::ptr::null(),
                &mut cmd_key,
                std::ptr::null_mut(),
            ) == 0
            {
                let cmdline = wide(&format!("\"{}\" \"%1\"", exe_s));
                let _ = RegSetValueExW(
                    cmd_key,
                    std::ptr::null(),
                    0,
                    REG_SZ,
                    cmdline.as_ptr() as *const u8,
                    (cmdline.len() * 2) as u32,
                );
                let _ = RegCloseKey(cmd_key);
            }
            let _ = RegCloseKey(root_key);
        }
        Ok(())
    }

    pub struct SingleMutex(*mut std::ffi::c_void);
    impl SingleMutex {
        pub fn acquire() -> (Self, bool) {
            let name = wide("Local\\FearAndHungerTogether");
            unsafe {
                let h = CreateMutexW(std::ptr::null(), 1, name.as_ptr());
                let already = GetLastError() == ERROR_ALREADY_EXISTS;
                (Self(h), !already)
            }
        }
    }
    impl Drop for SingleMutex {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    let _ = CloseHandle(self.0);
                }
            }
        }
    }

    pub struct JobGuard(*mut std::ffi::c_void);
    impl JobGuard {
        pub fn bind(child: &Child) -> Option<Self> {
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
                let ok2 = AssignProcessToJobObject(job, child.as_raw_handle());
                if ok1 == 0 || ok2 == 0 {
                    let _ = CloseHandle(job);
                    return None;
                }
                Some(Self(job))
            }
        }
    }
    impl Drop for JobGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    let _ = CloseHandle(self.0);
                }
            }
        }
    }

    struct EnumState {
        count: usize,
        activate: bool,
    }

    unsafe extern "system" fn enum_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
        if IsWindowVisible(hwnd) == 0 {
            return 1;
        }
        let mut cls = [0u16; 128];
        let clen = GetClassNameW(hwnd, cls.as_mut_ptr(), cls.len() as i32);
        let cls_s = if clen > 0 {
            String::from_utf16_lossy(&cls[..clen as usize])
        } else {
            String::new()
        };
        let mut ttl = [0u16; 256];
        let tlen = GetWindowTextW(hwnd, ttl.as_mut_ptr(), ttl.len() as i32);
        let ttl_s = if tlen > 0 {
            String::from_utf16_lossy(&ttl[..tlen as usize])
        } else {
            String::new()
        };
        if ttl_s.contains("Fear & Hunger") && cls_s.contains("Chrome_WidgetWin") {
            let st = &mut *(lparam as *mut EnumState);
            st.count += 1;
            if st.activate {
                let _ = ShowWindow(hwnd, SW_RESTORE);
                let _ = SetForegroundWindow(hwnd);
            }
        }
        1
    }

    pub fn game_window_count() -> usize {
        let mut st = EnumState {
            count: 0,
            activate: false,
        };
        unsafe {
            let _ = EnumWindows(Some(enum_cb), &mut st as *mut _ as LPARAM);
        }
        st.count
    }

    pub fn activate_game_window() {
        let mut st = EnumState {
            count: 0,
            activate: true,
        };
        unsafe {
            let _ = EnumWindows(Some(enum_cb), &mut st as *mut _ as LPARAM);
        }
    }

    pub fn open_default_browser(url: &str) {
        let wop = wide("open");
        let wurl = wide(url);
        unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                wop.as_ptr(),
                wurl.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                SW_SHOW,
            );
        }
    }

    pub fn spawn_hidden_serve(
        exe: &Path,
        work_dir: &Path,
        log_file: Arc<PathBuf>,
        lock: Arc<Mutex<()>>,
    ) -> std::io::Result<Child> {
        let _ = fs::write(
            &*log_file,
            format!("{} starting\n", chrono::Local::now().format("%Y-%m-%d %H:%M:%S")),
        );
        let mut cmd = Command::new(exe);
        cmd.arg("--serve")
            .current_dir(work_dir)
            .env("PORT", PORT.to_string())
            .env("FH_APP", "1")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .creation_flags(0x0800_0000);
        let mut child = cmd.spawn()?;
        if let Some(out) = child.stdout.take() {
            let lf = log_file.clone();
            let lk = lock.clone();
            thread::spawn(move || {
                use std::io::{BufRead, BufReader};
                for line in BufReader::new(out).lines().map_while(Result::ok) {
                    note(&lf, &lk, &line);
                }
            });
        }
        if let Some(err) = child.stderr.take() {
            let lf = log_file;
            let lk = lock;
            thread::spawn(move || {
                use std::io::{BufRead, BufReader};
                for line in BufReader::new(err).lines().map_while(Result::ok) {
                    note(&lf, &lk, &line);
                }
            });
        }
        Ok(child)
    }

    pub fn open_app_window(
        browser: Option<&Path>,
        profile: &Path,
        log_file: &Path,
        lock: &Mutex<()>,
    ) -> Option<Child> {
        let url = format!("http://localhost:{}/", PORT);
        let Some(exe) = browser else {
            open_default_browser(&url);
            return None;
        };
        let prefs = profile.join("Default").join("Preferences");
        if !prefs.exists() {
            if let Some(parent) = prefs.parent() {
                let _ = fs::create_dir_all(parent);
            }
            if let Err(e) = fs::write(
                &prefs,
                r#"{"signin":{"allowed":false,"allowed_on_next_startup":false},"sync":{"requested":false}}"#,
            ) {
                note(log_file, lock, &format!("could not set up the window profile: {}", e));
            }
        }
        let mut cmd = Command::new(exe);
        cmd.args([
            format!("--app={}", url),
            format!("--user-data-dir={}", profile.display()),
            "--window-size=1280,1000".to_string(),
            "--no-first-run".to_string(),
            "--no-default-browser-check".to_string(),
            "--autoplay-policy=no-user-gesture-required".to_string(),
            "--disable-features=Translate,SkiaGraphite".to_string(),
            "--disable-domain-blocking-for-3d-apis".to_string(),
            "--disable-extensions".to_string(),
            "--disable-sync".to_string(),
            "--disable-backgrounding-occluded-windows".to_string(),
            "--disable-renderer-backgrounding".to_string(),
            "--disable-background-timer-throttling".to_string(),
        ]);
        cmd.spawn().ok()
    }
}

pub fn run_launcher(args: Vec<String>) -> i32 {
    let app = app_root();
    let mut link: Option<String> = None;
    let mut check_out: Option<PathBuf> = None;

    let mut i = 0;
    while i < args.len() {
        if args[i] == "--check" && i + 1 < args.len() {
            check_out = Some(PathBuf::from(&args[i + 1]));
            i += 2;
            continue;
        }
        if let Some(l) = parse_link(&args[i]) {
            link = Some(l);
        }
        i += 1;
    }

    let browser = find_browser();
    if let Some(out) = check_out {
        let content = format!(
            "app={}\nnode=native\nbrowser={}\nlink={}\nrunning={}\n",
            app.display(),
            browser.as_ref().map(|p| p.display().to_string()).unwrap_or_default(),
            link.as_deref().unwrap_or(""),
            is_server_running()
        );
        if let Some(parent) = out.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Err(e) = fs::write(&out, content) {
            eprintln!("launcher --check write error: {}", e);
            return 1;
        }
        return 0;
    }

    #[cfg(windows)]
    {
        let mut ddir = data_dir();
        if is_portable() {
            ddir = app.join("data");
        }
        if fs::create_dir_all(&ddir).is_err() {
            ddir = app.join("data");
            if fs::create_dir_all(&ddir).is_err() {
                win::msg_box(
                    "Fear & Hunger Together can't save anything in this folder.\n\nUnzip it first, somewhere like your Desktop or Documents, and start it from there.",
                    false,
                    true,
                );
                return 1;
            }
        }
        let log_file = Arc::new(ddir.join("launcher.log"));
        let log_lock = Arc::new(Mutex::new(()));
        let profile = ddir.join("window");

        if let Err(e) = win::register_protocol() {
            note(&log_file, &log_lock, &format!("could not register fhtogether:// links: {}", e));
        }

        let (_mutex, is_first) = win::SingleMutex::acquire();
        if !is_first {
            for _ in 0..40 {
                if is_server_running() {
                    break;
                }
                thread::sleep(Duration::from_millis(500));
            }
            if let Some(l) = link {
                let body = json!({ "link": l }).to_string();
                post_app("/coop/app/offer", &body, &log_file, &log_lock);
            }
            if win::game_window_count() == 0 {
                win::open_app_window(browser.as_deref(), &profile, &log_file, &log_lock);
            } else {
                win::activate_game_window();
            }
            return 0;
        }

        if is_server_running() {
            if let Some(l) = link {
                let body = json!({ "link": l }).to_string();
                post_app("/coop/app/offer", &body, &log_file, &log_lock);
            }
            if win::game_window_count() > 0 {
                win::activate_game_window();
            } else {
                let mut bchild =
                    win::open_app_window(browser.as_deref(), &profile, &log_file, &log_lock);
                if browser.is_none() {
                    return 0;
                }
                thread::sleep(Duration::from_secs(3));
                let mut gone = 0;
                while gone < 2 && is_server_running() {
                    let child_alive = bchild
                        .as_mut()
                        .and_then(|c| c.try_wait().ok())
                        .map(|o| o.is_none())
                        .unwrap_or(false);
                    if child_alive || win::game_window_count() > 0 {
                        gone = 0;
                    } else {
                        gone += 1;
                    }
                    thread::sleep(Duration::from_secs(1));
                }
            }
            post_app("/coop/app/quit", "{}", &log_file, &log_lock);
            return 0;
        }

        let exe = match env::current_exe() {
            Ok(p) => p,
            Err(e) => {
                win::msg_box(&format!("The game could not start.\n\n{}", e), false, true);
                return 1;
            }
        };

        let mut server_child: Option<Child> = None;
        let mut said = String::new();
        for attempt in 0..3 {
            let mut ch = match win::spawn_hidden_serve(
                &exe,
                &app,
                log_file.clone(),
                log_lock.clone(),
            ) {
                Ok(c) => c,
                Err(e) => {
                    win::msg_box(&format!("The game could not start.\n\n{}", e), false, true);
                    return 1;
                }
            };
            let deadline = Instant::now() + Duration::from_secs(40);
            let mut up = false;
            while Instant::now() < deadline {
                if is_server_running() {
                    up = true;
                    break;
                }
                if let Ok(Some(_)) = ch.try_wait() {
                    break;
                }
                thread::sleep(Duration::from_millis(250));
            }
            if up {
                server_child = Some(ch);
                break;
            }
            let _ = ch.wait();
            said = log_tail(&log_file);
            if said.contains("was not found") {
                if attempt == 0
                    && !win::msg_box(
                        "Fear & Hunger wasn't found on this PC.\n\n\
                        Fear & Hunger Together needs your own copy of the game (Fear & Hunger on Steam or itch.io). It looked in Steam and the itch app.\n\n\
                        If the game is installed somewhere else, click OK and pick its folder (the one with Game.exe in it). Otherwise click Cancel, get the game, and start this again.",
                        true,
                        false,
                    )
                {
                    return 1;
                }
                let prompt = if attempt == 0 {
                    "Where is Fear & Hunger? Pick its folder (the one with Game.exe in it)."
                } else {
                    "Fear & Hunger wasn't in that folder. Pick the folder with Game.exe in it."
                };
                let Some(picked) = win::pick_folder(prompt) else {
                    return 1;
                };
                if let Err(e) = set_game(&picked) {
                    note(&log_file, &log_lock, &e);
                }
                continue;
            }
            server_child = Some(ch);
            break;
        }

        let Some(mut server) = server_child else {
            win::msg_box(
                &format!("The game could not start.\n\n{}", said),
                false,
                true,
            );
            return 1;
        };

        if server.try_wait().ok().flatten().is_some() || !is_server_running() {
            let _ = server.kill();
            let msg = if said.contains("was not found") {
                "Fear & Hunger was not found in the folders you picked.".to_string()
            } else if said.contains("already running") {
                format!(
                    "Another program on this PC is using port {}. Close it, or restart the PC, and try again.",
                    PORT
                )
            } else {
                format!(
                    "{}\n\nThe whole of what it said is in {}",
                    said,
                    log_file.display()
                )
            };
            win::msg_box(&format!("The game could not start.\n\n{}", msg), false, true);
            return 1;
        }

        let _job = win::JobGuard::bind(&server);
        if let Some(l) = link {
            let body = json!({ "link": l }).to_string();
            post_app("/coop/app/offer", &body, &log_file, &log_lock);
        }

        if browser.is_none() {
            win::open_app_window(None, &profile, &log_file, &log_lock);
            let _ = server.wait();
            return 0;
        }

        let mut bchild =
            win::open_app_window(browser.as_deref(), &profile, &log_file, &log_lock);
        thread::sleep(Duration::from_secs(3));
        let mut gone = 0;
        while gone < 2 {
            if server.try_wait().ok().flatten().is_some() {
                break;
            }
            let child_alive = bchild
                .as_mut()
                .and_then(|c| c.try_wait().ok())
                .map(|o| o.is_none())
                .unwrap_or(false);
            if child_alive || win::game_window_count() > 0 {
                gone = 0;
            } else {
                gone += 1;
            }
            thread::sleep(Duration::from_secs(1));
        }

        if server.try_wait().ok().flatten().is_none() {
            post_app("/coop/app/quit", "{}", &log_file, &log_lock);
            let until = Instant::now() + Duration::from_secs(6);
            while Instant::now() < until {
                if server.try_wait().ok().flatten().is_some() {
                    break;
                }
                thread::sleep(Duration::from_millis(150));
            }
            if server.try_wait().ok().flatten().is_none() {
                let _ = server.kill();
            }
        }
        0
    }

    #[cfg(not(windows))]
    {
        let _ = link;
        eprintln!("Use --serve on Linux/macOS.");
        1
    }
}
