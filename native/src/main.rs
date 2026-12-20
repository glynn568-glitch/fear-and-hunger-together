#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

mod assets;
mod brain;
mod cdp;
mod find_game;
mod launcher;
mod partners;
mod paths;
mod relay;
mod room;
mod server;
mod tls;
mod tunnel;
mod version;

use std::env;
use std::path::Path;

#[cfg(windows)]
fn attach_parent_console_if_needed() {
    use windows_sys::Win32::Storage::FileSystem::{GetFileType, FILE_TYPE_UNKNOWN};
    use windows_sys::Win32::System::Console::{
        AttachConsole, GetStdHandle, ATTACH_PARENT_PROCESS, STD_OUTPUT_HANDLE,
    };
    unsafe {
        let h = GetStdHandle(STD_OUTPUT_HANDLE);
        if h.is_null() || h as isize == -1 || GetFileType(h) == FILE_TYPE_UNKNOWN {
            let _ = AttachConsole(ATTACH_PARENT_PROCESS);
        }
    }
}

fn build_rt() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("tokio runtime")
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    let first = args.first().map(|s| s.as_str()).unwrap_or("");

    let is_cli = matches!(
        first,
        "--serve" | "--bot" | "--relay" | "--fingerprint" | "--find-game"
    );
    #[cfg(windows)]
    if is_cli {
        attach_parent_console_if_needed();
    }
    let _ = is_cli;

    let code = match first {
        "--serve" => build_rt().block_on(server::run_server()),
        "--bot" => build_rt().block_on(cdp::run_bot(args.into_iter().skip(1).collect())),
        "--relay" => {
            let port: u16 = args
                .iter()
                .skip(1)
                .find(|a| !a.starts_with('-'))
                .and_then(|s| s.parse().ok())
                .or_else(|| env::var("PORT").ok().and_then(|s| s.parse().ok()))
                .unwrap_or(8421);
            match build_rt().block_on(relay::run_relay(port)) {
                Ok(()) => 0,
                Err(e) => {
                    eprintln!("relay error: {}", e);
                    1
                }
            }
        }
        "--fingerprint" => {
            let game = find_game::find_game();
            if args.iter().any(|a| a == "--hashes") {
                let hashes = version::file_hashes(&game);
                println!("{}", serde_json::to_string_pretty(&hashes).unwrap());
                0
            } else {
                let info = version::fingerprint(&game);
                println!("{}", serde_json::to_string(&info).unwrap());
                0
            }
        }
        "--find-game" => {
            if let Some(pos) = args.iter().position(|a| a == "--set") {
                let Some(dir) = args.get(pos + 1) else {
                    eprintln!("Missing path after --set");
                    std::process::exit(1);
                };
                match find_game::set_game(Path::new(dir)) {
                    Ok(p) => {
                        println!("{}", p.display());
                        0
                    }
                    Err(e) => {
                        eprintln!("{}", e);
                        1
                    }
                }
            } else {
                let g = find_game::find_game();
                if g.as_os_str().is_empty() {
                    1
                } else {
                    println!("{}", g.display());
                    0
                }
            }
        }
        _ => launcher::run_launcher(args),
    };

    if code != 0 {
        std::process::exit(code);
    }
}
