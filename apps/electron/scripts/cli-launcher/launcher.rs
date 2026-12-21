//! Proma CLI 的原生 launcher（仅用 Rust 标准库）。
//!
//! 安装布局（electron-builder 产物）：
//! - Windows：`<install>/resources/bin/proma.exe` → `<install>/Proma.exe`
//! - macOS：`Proma.app/Contents/Resources/bin/proma` → `Contents/MacOS/Proma`
//! - Linux：`<install>/resources/bin/proma` → `<install>/proma`（AppImage 挂载根同理）
//!
//! launcher 定位同目录的 `proma-cli.mjs`，用安装内的 Electron 主程序并设置
//! `ELECTRON_RUN_AS_NODE=1` 运行该脚本，原样透传全部参数、继承 stdio，
//! 并以子进程的退出码退出。`ELECTRON_RUN_AS_NODE` 只作用于子进程，不污染父环境。

use std::env;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitStatus};

/// 与 launcher 同目录的 JS bundle 文件名（由 build-cli.ts 的 `bun build` 产出）。
const SCRIPT_FILE_NAME: &str = "proma-cli.mjs";
/// 由 launcher 注入给子进程的 Electron 环境变量名。
const RUN_AS_NODE_ENV: &str = "ELECTRON_RUN_AS_NODE";

fn fail(message: &str) -> ! {
    eprintln!("proma launcher: {message}");
    std::process::exit(1);
}

/// 根据安装根目录给出目标平台上的 Electron 主程序候选路径。
fn main_candidates(install_dir: &Path) -> Vec<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        vec![install_dir.join("Proma.exe")]
    }
    #[cfg(target_os = "macos")]
    {
        vec![install_dir.join("MacOS").join("Proma")]
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        vec![install_dir.join("proma"), install_dir.join("Proma")]
    }
}

/// 把子进程退出状态映射为 launcher 自己的退出码；被信号终止时按 shell 约定返回 128+signal。
fn exit_code(status: ExitStatus) -> i32 {
    if let Some(code) = status.code() {
        return code;
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(signal) = status.signal() {
            return 128 + signal;
        }
    }
    1
}

fn main() {
    let exe = env::current_exe()
        .unwrap_or_else(|err| fail(&format!("cannot resolve launcher path: {err}")));
    let bin_dir = exe
        .parent()
        .unwrap_or_else(|| fail("launcher path has no parent directory"));
    let resources_dir = bin_dir
        .parent()
        .unwrap_or_else(|| fail("launcher directory has no parent (expected <install>/resources/bin)"));
    let install_dir = resources_dir
        .parent()
        .unwrap_or_else(|| fail("resources directory has no parent (expected <install>/resources/bin)"));

    let script = bin_dir.join(SCRIPT_FILE_NAME);
    if !script.is_file() {
        fail(&format!(
            "bundled CLI script not found: {}",
            script.display()
        ));
    }

    let candidates = main_candidates(install_dir);
    let Some(electron) = candidates.iter().find(|path| path.is_file()) else {
        let searched = candidates
            .iter()
            .map(|path| path.display().to_string())
            .collect::<Vec<_>>()
            .join(", ");
        fail(&format!(
            "cannot find the Proma Electron executable (searched: {searched})"
        ));
    };

    let args: Vec<OsString> = env::args_os().skip(1).collect();
    let mut command = Command::new(electron);
    command.env(RUN_AS_NODE_ENV, "1");
    command.arg(&script);
    command.args(args);

    match command.status() {
        Ok(status) => std::process::exit(exit_code(status)),
        Err(err) => fail(&format!(
            "failed to spawn {}: {err}",
            electron.display()
        )),
    }
}
