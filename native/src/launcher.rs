use crate::cdp::find_browser;
#[cfg(windows)]
use crate::find_game::set_game;
use crate::paths::app_root;
#[cfg(windows)]
use crate::paths::{data_dir, exe_dir, is_portable};
#[cfg(windows)]
use serde_json::json;
#[cfg(windows)]
use std::env;
#[cfg(windows)]
use std::fs::OpenOptions;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
#[cfg(windows)]
use std::process::{Child, Command, Stdio};
#[cfg(windows)]
use std::sync::{Arc, Mutex};
#[cfg(windows)]
use std::thread;
use std::time::Duration;
#[cfg(windows)]
use std::time::Instant;

const PORT: u16 = 8420;
#[cfg(windows)]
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

#[cfg_attr(not(windows), allow(dead_code))]
fn split_win_cmdline(cmdline: &str) -> Vec<String> {
    let mut args = Vec::new();
    let mut cur = String::new();
    let mut in_quotes = false;
    let mut token_started = false;
    let mut backslashes = 0usize;

    for ch in cmdline.chars() {
        if ch == '\\' {
            backslashes += 1;
            token_started = true;
            continue;
        }
        if ch == '"' {
            cur.extend(std::iter::repeat('\\').take(backslashes / 2));
            if backslashes % 2 == 0 {
                in_quotes = !in_quotes;
            } else {
                cur.push('"');
            }
            backslashes = 0;
            token_started = true;
            continue;
        }
        if backslashes > 0 {
            cur.extend(std::iter::repeat('\\').take(backslashes));
            backslashes = 0;
        }
        if !in_quotes && ch.is_whitespace() {
            if token_started {
                args.push(std::mem::take(&mut cur));
                token_started = false;
            }
        } else {
            cur.push(ch);
            token_started = true;
        }
    }
    if backslashes > 0 {
        cur.extend(std::iter::repeat('\\').take(backslashes));
    }
    if token_started {
        args.push(cur);
    }
    args
}

#[cfg_attr(not(windows), allow(dead_code))]
fn norm_profile_path_str(raw: &str) -> String {
    let trimmed = raw.trim().trim_matches('"');
    let stripped = trimmed
        .strip_prefix(r"\\?\")
        .or_else(|| trimmed.strip_prefix("//?/"))
        .unwrap_or(trimmed);
    let unified = stripped.replace('/', "\\");
    unified.trim_end_matches('\\').to_lowercase()
}

#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn cmdline_matches_profile(cmdline: &str, profile: &Path) -> bool {
    let target_lex = norm_profile_path_str(&profile.to_string_lossy());
    if target_lex.is_empty() {
        return false;
    }
    let target_canon = fs::canonicalize(profile)
        .ok()
        .map(|p| norm_profile_path_str(&p.to_string_lossy()));

    let tokens = split_win_cmdline(cmdline);
    let mut i = 0;
    while i < tokens.len() {
        let tok = &tokens[i];
        let val_opt = if tok.len() >= "--user-data-dir=".len()
            && tok[.."--user-data-dir=".len()].eq_ignore_ascii_case("--user-data-dir=")
        {
            Some(tok["--user-data-dir=".len()..].to_string())
        } else if tok.eq_ignore_ascii_case("--user-data-dir") {
            i += 1;
            tokens.get(i).cloned()
        } else {
            None
        };
        if let Some(val) = val_opt {
            let cand_lex = norm_profile_path_str(&val);
            if !cand_lex.is_empty() {
                if cand_lex == target_lex {
                    return true;
                }
                if let Some(ref tc) = target_canon {
                    if &cand_lex == tc {
                        return true;
                    }
                    if let Ok(cc) = fs::canonicalize(Path::new(&val)) {
                        if &norm_profile_path_str(&cc.to_string_lossy()) == tc {
                            return true;
                        }
                    }
                }
            }
        }
        i += 1;
    }
    false
}

#[cfg(windows)]
fn note(log_file: &Path, lock: &Mutex<()>, line: &str) {
    let _g = lock.lock().unwrap();
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(log_file) {
        let _ = writeln!(f, "{}", line);
    }
}

#[cfg(windows)]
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

#[cfg(windows)]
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
    use std::collections::HashMap;
    use std::ffi::{c_void, OsStr, OsString};
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use std::os::windows::io::AsRawHandle;
    use std::os::windows::process::CommandExt;
    use windows_sys::core::{GUID, HRESULT};
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, BOOL, ERROR_ALREADY_EXISTS, HWND, LPARAM, RPC_E_CHANGED_MODE,
    };
    use windows_sys::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
        COINIT_APARTMENTTHREADED,
    };
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_WRITE, REG_SZ,
    };
    use windows_sys::Win32::System::Threading::{
        CreateMutexW, OpenProcess, ReleaseMutex, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    use windows_sys::Win32::UI::Shell::{
        FileOpenDialog, ShellExecuteW, FOS_FORCEFILESYSTEM, FOS_PICKFOLDERS, SIGDN_FILESYSPATH,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetClassNameW, GetWindow, GetWindowThreadProcessId, IsIconic, IsWindowVisible,
        MessageBoxW, SetForegroundWindow, ShowWindow, GW_OWNER, IDCANCEL, IDOK, MB_ICONERROR,
        MB_ICONINFORMATION, MB_OK, MB_OKCANCEL, SW_RESTORE, SW_SHOW,
    };

    #[link(name = "ntdll")]
    extern "system" {
        fn NtQueryInformationProcess(
            ProcessHandle: *mut c_void,
            ProcessInformationClass: u32,
            ProcessInformation: *mut c_void,
            ProcessInformationLength: u32,
            ReturnLength: *mut u32,
        ) -> i32;
    }

    #[repr(C)]
    #[allow(dead_code)]
    struct UnicodeString {
        length: u16,
        maximum_length: u16,
        buffer: *const u16,
    }

    const PROCESS_COMMAND_LINE_INFORMATION: u32 = 60;
    const IID_IFILE_OPEN_DIALOG: GUID = GUID::from_u128(0xd57c7288_d4ad_4768_be02_9d969532d960);

    #[repr(C)]
    struct IShellItem {
        lp_vtbl: *const IShellItemVtbl,
    }

    #[repr(C)]
    #[allow(dead_code)]
    struct IShellItemVtbl {
        query_interface:
            unsafe extern "system" fn(*mut IShellItem, *const GUID, *mut *mut c_void) -> HRESULT,
        add_ref: unsafe extern "system" fn(*mut IShellItem) -> u32,
        release: unsafe extern "system" fn(*mut IShellItem) -> u32,
        bind_to_handler: unsafe extern "system" fn(
            *mut IShellItem,
            *mut c_void,
            *const GUID,
            *const GUID,
            *mut *mut c_void,
        ) -> HRESULT,
        get_parent: unsafe extern "system" fn(*mut IShellItem, *mut *mut IShellItem) -> HRESULT,
        get_display_name:
            unsafe extern "system" fn(*mut IShellItem, i32, *mut *mut u16) -> HRESULT,
        get_attributes: unsafe extern "system" fn(*mut IShellItem, u32, *mut u32) -> HRESULT,
        compare:
            unsafe extern "system" fn(*mut IShellItem, *mut IShellItem, u32, *mut i32) -> HRESULT,
    }

    #[repr(C)]
    struct IFileOpenDialog {
        lp_vtbl: *const IFileOpenDialogVtbl,
    }

    #[repr(C)]
    #[allow(dead_code)]
    struct IFileOpenDialogVtbl {
        query_interface: unsafe extern "system" fn(
            *mut IFileOpenDialog,
            *const GUID,
            *mut *mut c_void,
        ) -> HRESULT,
        add_ref: unsafe extern "system" fn(*mut IFileOpenDialog) -> u32,
        release: unsafe extern "system" fn(*mut IFileOpenDialog) -> u32,
        show: unsafe extern "system" fn(*mut IFileOpenDialog, HWND) -> HRESULT,
        set_file_types:
            unsafe extern "system" fn(*mut IFileOpenDialog, u32, *const c_void) -> HRESULT,
        set_file_type_index: unsafe extern "system" fn(*mut IFileOpenDialog, u32) -> HRESULT,
        get_file_type_index:
            unsafe extern "system" fn(*mut IFileOpenDialog, *mut u32) -> HRESULT,
        advise:
            unsafe extern "system" fn(*mut IFileOpenDialog, *mut c_void, *mut u32) -> HRESULT,
        unadvise: unsafe extern "system" fn(*mut IFileOpenDialog, u32) -> HRESULT,
        set_options: unsafe extern "system" fn(*mut IFileOpenDialog, u32) -> HRESULT,
        get_options: unsafe extern "system" fn(*mut IFileOpenDialog, *mut u32) -> HRESULT,
        set_default_folder:
            unsafe extern "system" fn(*mut IFileOpenDialog, *mut IShellItem) -> HRESULT,
        set_folder: unsafe extern "system" fn(*mut IFileOpenDialog, *mut IShellItem) -> HRESULT,
        get_folder:
            unsafe extern "system" fn(*mut IFileOpenDialog, *mut *mut IShellItem) -> HRESULT,
        get_current_selection:
            unsafe extern "system" fn(*mut IFileOpenDialog, *mut *mut IShellItem) -> HRESULT,
        set_file_name: unsafe extern "system" fn(*mut IFileOpenDialog, *const u16) -> HRESULT,
        get_file_name:
            unsafe extern "system" fn(*mut IFileOpenDialog, *mut *mut u16) -> HRESULT,
        set_title: unsafe extern "system" fn(*mut IFileOpenDialog, *const u16) -> HRESULT,
        set_ok_button_label:
            unsafe extern "system" fn(*mut IFileOpenDialog, *const u16) -> HRESULT,
        set_file_name_label:
            unsafe extern "system" fn(*mut IFileOpenDialog, *const u16) -> HRESULT,
        get_result:
            unsafe extern "system" fn(*mut IFileOpenDialog, *mut *mut IShellItem) -> HRESULT,
        add_place:
            unsafe extern "system" fn(*mut IFileOpenDialog, *mut IShellItem, i32) -> HRESULT,
        set_default_extension:
            unsafe extern "system" fn(*mut IFileOpenDialog, *const u16) -> HRESULT,
        close: unsafe extern "system" fn(*mut IFileOpenDialog, HRESULT) -> HRESULT,
        set_client_guid:
            unsafe extern "system" fn(*mut IFileOpenDialog, *const GUID) -> HRESULT,
        clear_client_data: unsafe extern "system" fn(*mut IFileOpenDialog) -> HRESULT,
        set_filter:
            unsafe extern "system" fn(*mut IFileOpenDialog, *mut c_void) -> HRESULT,
        get_results:
            unsafe extern "system" fn(*mut IFileOpenDialog, *mut *mut c_void) -> HRESULT,
        get_selected_items:
            unsafe extern "system" fn(*mut IFileOpenDialog, *mut *mut c_void) -> HRESULT,
    }

    fn wide(s: &str) -> Vec<u16> {
        OsStr::new(s).encode_wide().chain(Some(0)).collect()
    }

    pub fn msg_box(text: &str, cancel: bool, error: bool) -> bool {
        let wtext = wide(text);
        let wtitle = wide(TITLE);
        let flags = (if cancel { MB_OKCANCEL } else { MB_OK })
            | (if error { MB_ICONERROR } else { MB_ICONINFORMATION });
        let res =
            unsafe { MessageBoxW(std::ptr::null_mut(), wtext.as_ptr(), wtitle.as_ptr(), flags) };
        if cancel {
            res == IDOK && res != IDCANCEL
        } else {
            true
        }
    }

    pub fn pick_folder(prompt: &str) -> Option<PathBuf> {
        unsafe {
            let hr_init = CoInitializeEx(std::ptr::null(), COINIT_APARTMENTTHREADED as u32);
            if hr_init < 0 && hr_init != RPC_E_CHANGED_MODE {
                return None;
            }
            let should_uninit = hr_init >= 0;

            let mut result_path: Option<PathBuf> = None;
            let mut dlg_raw: *mut c_void = std::ptr::null_mut();
            let hr_create = CoCreateInstance(
                &FileOpenDialog,
                std::ptr::null_mut(),
                CLSCTX_ALL,
                &IID_IFILE_OPEN_DIALOG,
                &mut dlg_raw,
            );
            if hr_create >= 0 && !dlg_raw.is_null() {
                let dlg = dlg_raw as *mut IFileOpenDialog;
                let vtbl = &*(*dlg).lp_vtbl;

                let mut opts: u32 = 0;
                let _ = (vtbl.get_options)(dlg, &mut opts);
                if (vtbl.set_options)(dlg, opts | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM) >= 0 {
                    if !prompt.is_empty() {
                        let wprompt = wide(prompt);
                        let _ = (vtbl.set_title)(dlg, wprompt.as_ptr());
                    }
                    if (vtbl.show)(dlg, std::ptr::null_mut()) >= 0 {
                        let mut item: *mut IShellItem = std::ptr::null_mut();
                        if (vtbl.get_result)(dlg, &mut item) >= 0 && !item.is_null() {
                            let item_vtbl = &*(*item).lp_vtbl;
                            let mut psz: *mut u16 = std::ptr::null_mut();
                            if (item_vtbl.get_display_name)(item, SIGDN_FILESYSPATH, &mut psz) >= 0
                                && !psz.is_null()
                            {
                                let mut len = 0usize;
                                while *psz.add(len) != 0 {
                                    len += 1;
                                }
                                if len > 0 {
                                    let os = OsString::from_wide(std::slice::from_raw_parts(
                                        psz, len,
                                    ));
                                    result_path = Some(PathBuf::from(os));
                                }
                                CoTaskMemFree(psz as *const c_void);
                            }
                            let _ = (item_vtbl.release)(item);
                        }
                    }
                }
                let _ = (vtbl.release)(dlg);
            }

            if should_uninit {
                CoUninitialize();
            }
            result_path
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
                return Err(format!("RegCreateKeyExW fhtogether: {}", rc));
            }
            let title_val = wide("URL:Fear & Hunger Together");
            let empty = wide("");
            let proto_name = wide("URL Protocol");
            let rc = RegSetValueExW(
                root_key,
                std::ptr::null(),
                0,
                REG_SZ,
                title_val.as_ptr() as *const u8,
                (title_val.len() * 2) as u32,
            );
            if rc != 0 {
                let _ = RegCloseKey(root_key);
                return Err(format!("RegSetValueExW default: {}", rc));
            }
            let rc = RegSetValueExW(
                root_key,
                proto_name.as_ptr(),
                0,
                REG_SZ,
                empty.as_ptr() as *const u8,
                (empty.len() * 2) as u32,
            );
            if rc != 0 {
                let _ = RegCloseKey(root_key);
                return Err(format!("RegSetValueExW URL Protocol: {}", rc));
            }

            let mut cmd_key: HKEY = std::ptr::null_mut();
            let cmd_sub = wide("shell\\open\\command");
            let rc = RegCreateKeyExW(
                root_key,
                cmd_sub.as_ptr(),
                0,
                std::ptr::null_mut(),
                0,
                KEY_WRITE,
                std::ptr::null(),
                &mut cmd_key,
                std::ptr::null_mut(),
            );
            if rc != 0 {
                let _ = RegCloseKey(root_key);
                return Err(format!("RegCreateKeyExW shell\\open\\command: {}", rc));
            }
            let cmdline = wide(&format!("\"{}\" \"%1\"", exe_s));
            let rc = RegSetValueExW(
                cmd_key,
                std::ptr::null(),
                0,
                REG_SZ,
                cmdline.as_ptr() as *const u8,
                (cmdline.len() * 2) as u32,
            );
            let _ = RegCloseKey(cmd_key);
            let _ = RegCloseKey(root_key);
            if rc != 0 {
                return Err(format!("RegSetValueExW command: {}", rc));
            }
        }
        Ok(())
    }

    pub struct SingleMutex {
        handle: *mut c_void,
        owned: bool,
    }
    impl SingleMutex {
        pub fn acquire() -> (Self, bool) {
            let name = wide("Local\\FearAndHungerTogether");
            unsafe {
                let h = CreateMutexW(std::ptr::null(), 1, name.as_ptr());
                let already = GetLastError() == ERROR_ALREADY_EXISTS;
                let owned = !h.is_null() && !already;
                let is_first = h.is_null() || !already;
                (Self { handle: h, owned }, is_first)
            }
        }
    }
    impl Drop for SingleMutex {
        fn drop(&mut self) {
            if !self.handle.is_null() {
                unsafe {
                    if self.owned {
                        let _ = ReleaseMutex(self.handle);
                    }
                    let _ = CloseHandle(self.handle);
                }
            }
        }
    }

    pub struct JobGuard(*mut c_void);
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

    fn query_process_cmdline(pid: u32) -> Option<String> {
        unsafe {
            let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if h.is_null() {
                return None;
            }
            let mut buf = vec![0u64; 256];
            let mut ret_len: u32 = 0;
            let mut status = NtQueryInformationProcess(
                h,
                PROCESS_COMMAND_LINE_INFORMATION,
                buf.as_mut_ptr() as *mut c_void,
                (buf.len() * std::mem::size_of::<u64>()) as u32,
                &mut ret_len,
            );
            if status < 0
                && ret_len as usize > buf.len() * std::mem::size_of::<u64>()
                && ret_len <= 1024 * 1024
            {
                buf.resize((ret_len as usize + 7) / 8, 0);
                status = NtQueryInformationProcess(
                    h,
                    PROCESS_COMMAND_LINE_INFORMATION,
                    buf.as_mut_ptr() as *mut c_void,
                    (buf.len() * std::mem::size_of::<u64>()) as u32,
                    &mut ret_len,
                );
            }
            let _ = CloseHandle(h);
            let byte_cap = buf.len() * std::mem::size_of::<u64>();
            if status < 0 || byte_cap < std::mem::size_of::<UnicodeString>() {
                return None;
            }
            let us = &*(buf.as_ptr() as *const UnicodeString);
            if us.buffer.is_null() || us.length < 2 {
                return None;
            }
            let base = buf.as_ptr() as usize;
            let end = base.checked_add(byte_cap)?;
            let ptr = us.buffer as usize;
            let byte_len = (us.length as usize) & !1;
            if byte_len < 2
                || ptr % std::mem::align_of::<u16>() != 0
                || ptr < base
                || ptr.checked_add(byte_len)? > end
            {
                return None;
            }
            let slice = std::slice::from_raw_parts(us.buffer, byte_len / 2);
            Some(String::from_utf16_lossy(slice))
        }
    }

    struct EnumState<'a> {
        profile: &'a Path,
        known_pid: Option<u32>,
        pid_cache: HashMap<u32, bool>,
        count: usize,
        activate: bool,
        activated: bool,
        fallback_hwnd: Option<HWND>,
    }

    unsafe fn restore_and_focus(hwnd: HWND) {
        if IsIconic(hwnd) != 0 {
            let _ = ShowWindow(hwnd, SW_RESTORE);
        }
        let _ = SetForegroundWindow(hwnd);
    }

    unsafe extern "system" fn enum_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
        if IsWindowVisible(hwnd) == 0 {
            return 1;
        }
        let mut cls = [0u16; 128];
        let clen = GetClassNameW(hwnd, cls.as_mut_ptr(), cls.len() as i32);
        if clen <= 0 {
            return 1;
        }
        let cls_s = String::from_utf16_lossy(&cls[..clen as usize]);
        if !cls_s.starts_with("Chrome_WidgetWin_") {
            return 1;
        }
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, &mut pid);
        if pid == 0 {
            return 1;
        }
        let st = &mut *(lparam as *mut EnumState<'_>);
        let matches = if Some(pid) == st.known_pid {
            true
        } else if let Some(&cached) = st.pid_cache.get(&pid) {
            cached
        } else {
            let m = query_process_cmdline(pid)
                .map(|cmd| cmdline_matches_profile(&cmd, st.profile))
                .unwrap_or(false);
            st.pid_cache.insert(pid, m);
            m
        };
        if matches {
            st.count += 1;
            if st.activate {
                if GetWindow(hwnd, GW_OWNER).is_null() {
                    restore_and_focus(hwnd);
                    st.activated = true;
                    return 0;
                } else if st.fallback_hwnd.is_none() {
                    st.fallback_hwnd = Some(hwnd);
                }
            }
        }
        1
    }

    pub fn profile_window_count(profile: &Path, known_pid: Option<u32>) -> usize {
        let mut st = EnumState {
            profile,
            known_pid,
            pid_cache: HashMap::new(),
            count: 0,
            activate: false,
            activated: false,
            fallback_hwnd: None,
        };
        unsafe {
            let _ = EnumWindows(Some(enum_cb), &mut st as *mut _ as LPARAM);
        }
        st.count
    }

    pub fn activate_profile_window(profile: &Path, known_pid: Option<u32>) -> bool {
        let mut st = EnumState {
            profile,
            known_pid,
            pid_cache: HashMap::new(),
            count: 0,
            activate: true,
            activated: false,
            fallback_hwnd: None,
        };
        unsafe {
            let _ = EnumWindows(Some(enum_cb), &mut st as *mut _ as LPARAM);
            if !st.activated {
                if let Some(hwnd) = st.fallback_hwnd {
                    restore_and_focus(hwnd);
                    st.activated = true;
                }
            }
        }
        st.activated
    }

    pub fn is_profile_locked(profile: &Path) -> bool {
        let lockfile = profile.join("lockfile");
        match OpenOptions::new().read(true).write(true).open(&lockfile) {
            Ok(_) => false,
            Err(e) => matches!(e.raw_os_error(), Some(32) | Some(33)),
        }
    }

    pub fn wait_for_profile_window_closed<F: Fn() -> bool>(
        profile: &Path,
        mut bchild: Option<Child>,
        keep_alive: F,
    ) {
        let bchild_pid = bchild.as_ref().map(|c| c.id());
        let phase1_deadline = Instant::now() + Duration::from_secs(45);
        let mut dead_unlocked = 0u32;

        // Phase 1: wait up to 45s @ 250ms for the profile's app window to appear.
        while Instant::now() < phase1_deadline {
            if !keep_alive() {
                return;
            }
            let child_alive = bchild
                .as_mut()
                .map(|c| matches!(c.try_wait(), Ok(None)))
                .unwrap_or(false);
            let active_pid = if child_alive { bchild_pid } else { None };
            if profile_window_count(profile, active_pid) > 0 {
                break;
            }
            if !child_alive && !is_profile_locked(profile) {
                dead_unlocked += 1;
                if dead_unlocked >= 4 {
                    return;
                }
            } else {
                dead_unlocked = 0;
            }
            thread::sleep(Duration::from_millis(250));
        }

        // Phase 2: poll every 750ms while the profile window stays open (never OR with child_alive).
        let mut gone = 0u32;
        while keep_alive() {
            let child_alive = bchild
                .as_mut()
                .map(|c| matches!(c.try_wait(), Ok(None)))
                .unwrap_or(false);
            let active_pid = if child_alive { bchild_pid } else { None };
            if profile_window_count(profile, active_pid) > 0 {
                gone = 0;
            } else {
                gone += 1;
                if gone >= 2 {
                    break;
                }
            }
            thread::sleep(Duration::from_millis(750));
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
        fallback_browser: bool,
        log_file: Arc<PathBuf>,
        lock: Arc<Mutex<()>>,
    ) -> std::io::Result<(Child, Vec<thread::JoinHandle<()>>)> {
        let _ = fs::write(
            &*log_file,
            format!(
                "{} starting\n",
                chrono::Local::now().format("%Y-%m-%d %H:%M:%S")
            ),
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
        if fallback_browser {
            cmd.env("FH_APP_FALLBACK", "1");
        }
        let mut child = cmd.spawn()?;
        let mut readers = Vec::with_capacity(2);
        if let Some(out) = child.stdout.take() {
            let lf = log_file.clone();
            let lk = lock.clone();
            readers.push(thread::spawn(move || {
                use std::io::{BufRead, BufReader};
                for line in BufReader::new(out).lines().map_while(Result::ok) {
                    note(&lf, &lk, &line);
                }
            }));
        }
        if let Some(err) = child.stderr.take() {
            let lf = log_file;
            let lk = lock;
            readers.push(thread::spawn(move || {
                use std::io::{BufRead, BufReader};
                for line in BufReader::new(err).lines().map_while(Result::ok) {
                    note(&lf, &lk, &line);
                }
            }));
        }
        Ok((child, readers))
    }

    pub fn stop_and_join_serve(mut ch: Child, readers: Vec<thread::JoinHandle<()>>) {
        if matches!(ch.try_wait(), Ok(None)) {
            let _ = ch.kill();
        }
        let _ = ch.wait();
        for h in readers {
            let _ = h.join();
        }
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
                r#"{"signin":{"allowed":false,"allowed_on_next_startup":false},"sync":{"requested":false},"background_mode":{"enabled":false}}"#,
            ) {
                note(
                    log_file,
                    lock,
                    &format!("could not set up the window profile: {}", e),
                );
            }
        } else if !is_profile_locked(profile) {
            if let Ok(raw) = fs::read_to_string(&prefs) {
                if let Ok(mut val) = serde_json::from_str::<serde_json::Value>(&raw) {
                    let already_off = val
                        .get("background_mode")
                        .and_then(|b| b.get("enabled"))
                        .and_then(|e| e.as_bool())
                        == Some(false);
                    if !already_off {
                        if let Some(obj) = val.as_object_mut() {
                            obj.insert("background_mode".to_string(), json!({ "enabled": false }));
                            if let Ok(updated) = serde_json::to_string(&val) {
                                let _ = fs::write(&prefs, updated);
                            }
                        }
                    }
                }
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
            "--disable-background-mode".to_string(),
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
            browser
                .as_ref()
                .map(|p| p.display().to_string())
                .unwrap_or_default(),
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
            note(
                &log_file,
                &log_lock,
                &format!("could not register fhtogether:// links: {}", e),
            );
        }

        let (_mutex, is_first) = win::SingleMutex::acquire();
        if !is_first {
            for _ in 0..40 {
                if is_server_running() {
                    break;
                }
                thread::sleep(Duration::from_millis(500));
            }
            if !is_server_running() {
                return 0;
            }
            if let Some(l) = link {
                let body = json!({ "link": l }).to_string();
                post_app("/coop/app/offer", &body, &log_file, &log_lock);
            }
            if win::profile_window_count(&profile, None) == 0 {
                let _ = win::open_app_window(browser.as_deref(), &profile, &log_file, &log_lock);
            } else {
                win::activate_profile_window(&profile, None);
            }
            return 0;
        }

        // Migrate legacy saves, settings, and Local Storage before opening any window or server.
        crate::paths::migrate_all_legacy(&ddir);

        if is_server_running() {
            if let Some(l) = link {
                let body = json!({ "link": l }).to_string();
                post_app("/coop/app/offer", &body, &log_file, &log_lock);
            }
            if win::profile_window_count(&profile, None) > 0 {
                win::activate_profile_window(&profile, None);
                return 0;
            }
            let bchild = win::open_app_window(browser.as_deref(), &profile, &log_file, &log_lock);
            if browser.is_none() {
                return 0;
            }
            win::wait_for_profile_window_closed(&profile, bchild, is_server_running);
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

        let work_dir = exe_dir();
        let mut server_proc: Option<(Child, Vec<thread::JoinHandle<()>>)> = None;
        let mut said = String::new();
        for attempt in 0..=3 {
            let (mut ch, readers) = match win::spawn_hidden_serve(
                &exe,
                &work_dir,
                browser.is_none(),
                log_file.clone(),
                log_lock.clone(),
            ) {
                Ok(pair) => pair,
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
                server_proc = Some((ch, readers));
                break;
            }
            win::stop_and_join_serve(ch, readers);
            said = log_tail(&log_file);
            if said.contains("was not found") && attempt < 3 {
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
            break;
        }

        let format_start_err = |said_str: &str| -> String {
            if said_str.contains("was not found") {
                "Fear & Hunger was not found in the folders you picked.".to_string()
            } else if said_str.contains("already running") {
                format!(
                    "Another program on this PC is using port {}. Close it, or restart the PC, and try again.",
                    PORT
                )
            } else {
                format!(
                    "{}\n\nThe whole of what it said is in {}",
                    said_str,
                    log_file.display()
                )
            }
        };

        let Some((mut server, server_readers)) = server_proc else {
            let msg = format_start_err(&said);
            win::msg_box(&format!("The game could not start.\n\n{}", msg), false, true);
            return 1;
        };

        if server.try_wait().ok().flatten().is_some() || !is_server_running() {
            win::stop_and_join_serve(server, server_readers);
            if said.is_empty() {
                said = log_tail(&log_file);
            }
            let msg = format_start_err(&said);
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
            for h in server_readers {
                let _ = h.join();
            }
            return 0;
        }

        let server_monitor = Mutex::new(&mut server);
        let bchild = win::open_app_window(browser.as_deref(), &profile, &log_file, &log_lock);
        win::wait_for_profile_window_closed(&profile, bchild, || {
            let mut g = server_monitor.lock().unwrap();
            g.try_wait().ok().flatten().is_none()
        });
        drop(server_monitor);

        if server.try_wait().ok().flatten().is_none() {
            post_app("/coop/app/quit", "{}", &log_file, &log_lock);
            let until = Instant::now() + Duration::from_secs(6);
            while Instant::now() < until {
                if server.try_wait().ok().flatten().is_some() {
                    break;
                }
                thread::sleep(Duration::from_millis(150));
            }
        }
        win::stop_and_join_serve(server, server_readers);
        0
    }

    #[cfg(not(windows))]
    {
        let _ = (&link, &browser);
        eprintln!("Use --serve on Linux/macOS.");
        1
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cmdline_profile_matching_handles_quotes_spaces_slashes_and_rejects_others() {
        let prof = Path::new(r"C:\Users\John Doe\AppData\Roaming\FearAndHungerTogether\window");

        // Rust Command whole-arg quoting when path contains spaces
        let cmd1 = r#""C:\Program Files\Google\Chrome\Application\chrome.exe" "--app=http://localhost:8420/" "--user-data-dir=C:\Users\John Doe\AppData\Roaming\FearAndHungerTogether\window" --window-size=1280,1000"#;
        assert!(cmdline_matches_profile(cmd1, prof));

        // Inline value quoting + case difference + trailing slash
        let cmd2 = r#"msedge.exe --app=http://localhost:8420/ --user-data-dir="c:/users/john doe/appdata/roaming/fearandhungertogether/window/" --no-first-run"#;
        assert!(cmdline_matches_profile(cmd2, prof));

        // Space-separated flag and value
        let cmd3 = r#"brave.exe --user-data-dir "C:\Users\John Doe\AppData\Roaming\FearAndHungerTogether\window" --no-first-run"#;
        assert!(cmdline_matches_profile(cmd3, prof));

        // Unquoted path without spaces
        let simple_prof = Path::new(r"C:\Users\Alice\AppData\Roaming\FearAndHungerTogether\window");
        let cmd4 = r#"chrome.exe --app=http://localhost:8420/ --user-data-dir=C:\Users\Alice\AppData\Roaming\FearAndHungerTogether\window --disable-sync"#;
        assert!(cmdline_matches_profile(cmd4, simple_prof));

        // Prefix collision must NOT match
        let cmd_prefix = r#"chrome.exe --user-data-dir=C:\Users\Alice\AppData\Roaming\FearAndHungerTogether\window-other"#;
        assert!(!cmdline_matches_profile(cmd_prefix, simple_prof));

        // Normal browser session with no --user-data-dir must NOT match even if URL/title mentions Fear & Hunger
        let cmd_normal = r#""C:\Program Files\Google\Chrome\Application\chrome.exe" "https://fearandhunger.wiki.gg/""#;
        assert!(!cmdline_matches_profile(cmd_normal, prof));
    }
}
