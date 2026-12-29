//! Where OpenWork reads CLI configuration, finds its background service, and keeps its
//! session data: `~/.config/openwork`, `~/.local/state/openwork` and
//! `~/.local/share/openwork`, beside official OpenCode's `~/.config/opencode`,
//! `~/.local/state/opencode` and `~/.local/share/opencode` instead of inside them.

use std::path::PathBuf;

/// Pins `OPENCODE_CONFIG_DIR` to `~/.config/openwork` unless the environment already names one,
/// so the sidecar, the GUI plugin sources, themes and the app's own config reads all agree. Upstream
/// already resolves that variable for its own process
/// (`workspace/servers/sidecar/shell_env.rs`), so nothing downstream needs to change.
/// `run_native` calls this before any thread or child process exists; a `RUNE_DIRS_ROOT` run, a
/// harness or a test that names its own directory keeps it.
pub fn pin() {
    prepend_bundled_runtime();
    let Some(home) = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")) else {
        return;
    };
    let home = PathBuf::from(home);
    // The background service registers `<state>/opencode/service.json` (`opencode-kit::local_service`),
    // which every OpenCode client reads before anything else. Official OpenCode's app keeps its
    // service there; without a state folder of our own this app would adopt that service (and its
    // `~/.config/opencode`) instead of spawning one for `~/.config/openwork`.
    if std::env::var_os("XDG_STATE_HOME").is_none_or(|v| v.is_empty()) {
        pin_var("XDG_STATE_HOME", &home.join(".local").join("state").join("openwork"));
    }
    // Sessions, message history, attachments and the server's database live under the data root
    // (`<data>/opencode/opencode.db`). Sharing it with official OpenCode means both servers write
    // one database, so Work keeps its own copy of the history instead.
    if std::env::var_os("XDG_DATA_HOME").is_none_or(|v| v.is_empty()) {
        pin_var("XDG_DATA_HOME", &home.join(".local").join("share").join("openwork"));
    }
    // The database file itself is named after OpenCode's channel by default (`opencode.db`), which
    // reads as official OpenCode's database even though it sits under Work's own data root. Name it
    // after OpenWork instead so a glance at the path says whose it is; `OPENCODE_DB` takes an
    // absolute path, so the file lands directly in the data root rather than an `opencode/` folder.
    if std::env::var_os("OPENCODE_DB").is_none_or(|v| v.is_empty()) {
        pin_var(
            "OPENCODE_DB",
            &home.join(".local").join("share").join("openwork").join("openwork.db"),
        );
    }
    if std::env::var_os("OPENCODE_CONFIG_DIR").is_none_or(|v| v.is_empty()) {
        pin_var("OPENCODE_CONFIG_DIR", &home.join(".config").join("openwork"));
    }
    // OpenWork comes from local builds only, so a published release would replace this build
    // with an unmodified one. Turn the updater off for this process and every child (the bundled
    // CLI reads the same variable for its own updater). `apply.rs` has no path to a release here.
    pin_var_always("OPENCODE_DISABLE_AUTOUPDATE", "1");
}

/// Puts the bundled shell runtime beside the app on PATH: the MinGit `usr/bin` folder (bash's
/// coreutils) and the Python embeddable (`python`). `work-config` points the shell tool's `shell`
/// at the bundled bash, and this makes `ls`, `sed` and `python` work inside it on a machine with
/// no host tools. Folders that are not installed are skipped, so dev builds and macOS/Linux are
/// unaffected.
fn prepend_bundled_runtime() {
    let Some(root) = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(std::path::Path::to_path_buf))
    else {
        return;
    };
    let runtime = root.join("work-runtime");
    let mut dirs = vec![
        runtime.join("python"),
        runtime.join("mingit").join("usr").join("bin"),
    ];
    dirs.retain(|dir| dir.is_dir());
    if dirs.is_empty() {
        return;
    }
    if let Some(current) = std::env::var_os("PATH") {
        dirs.extend(std::env::split_paths(&current));
    }
    let Ok(joined) = std::env::join_paths(dirs) else {
        return;
    };
    // SAFETY: `run_native` calls `pin` before the process starts any other thread.
    #[allow(unsafe_code)]
    unsafe {
        std::env::set_var("PATH", joined);
    }
}

/// Sets `key` to `value`, overriding whatever the caller's environment had.
fn pin_var_always(key: &str, value: &str) {
    // SAFETY: `run_native` calls `pin` before the process starts any other thread.
    #[allow(unsafe_code)]
    unsafe {
        std::env::set_var(key, value);
    }
}

/// Sets `key` unless the environment already names it. `run_native` calls this before the process
/// starts any other thread, so the `unsafe` `set_var` has no concurrent reader.
fn pin_var(key: &str, value: &std::path::Path) {
    // SAFETY: `run_native` calls this before the process starts any other thread.
    #[allow(unsafe_code)]
    unsafe {
        std::env::set_var(key, value);
    }
}
