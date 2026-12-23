//! Installs the browser engine bundled with the setup into the folder OpenCode Work reads, so the
//! browser works on first launch without downloading. The engine ships only in OpenCode Work
//! builds (`package.ps1` stages it as `work-engine/` when `OPENCODE_WORK_ENGINE` names a built
//! engine version folder). The target folder mirrors `apps/desktop/src/workspace/system/dirs.rs`
//! `engine()` for bundle id `ai.opencode.work`: `%LOCALAPPDATA%\co.anomaly.opencode.work\browser-engine`.

use std::path::{Path, PathBuf};

/// Folder in the install root that carries the engine versions (`package.ps1` copies them here).
const BUNDLE: &str = "work-engine";

pub(super) fn install(root: &Path, log: &dyn Fn(&str)) -> Result<(), String> {
    let bundle = root.join(BUNDLE);
    if !bundle.is_dir() {
        return Ok(());
    }
    let Some(engine_root) = engine_root() else {
        log("no LOCALAPPDATA; skipping the bundled browser engine");
        return Ok(());
    };
    let entries = std::fs::read_dir(&bundle).map_err(|e| format!("{}: {e}", bundle.display()))?;
    for entry in entries.flatten() {
        if !entry.file_type().map_err(|e| format!("{}: {e}", entry.path().display()))?.is_dir() {
            continue;
        }
        let name = entry.file_name();
        let target = engine_root.join(&name);
        // Keep an engine the user already has; only add what's missing.
        if target.exists() {
            continue;
        }
        std::fs::create_dir_all(&engine_root).map_err(|e| format!("{}: {e}", engine_root.display()))?;
        copy_tree(&entry.path(), &target)?;
        log(&format!("installed bundled browser engine {}", name.to_string_lossy()));
    }
    // The engine now lives in the Work engine folder; drop the copy inside the install folder.
    win_install::remove_dir(&bundle);
    Ok(())
}

/// `%LOCALAPPDATA%\co.anomaly.opencode.work\browser-engine`: the folder every OpenCode Work build
/// reads (`dirs.rs` `engine()`), independent of official OpenCode's shared engine folder.
fn engine_root() -> Option<PathBuf> {
    let local = std::env::var_os("LOCALAPPDATA").filter(|v| !v.is_empty())?;
    Some(PathBuf::from(local).join("co.anomaly.opencode.work").join("browser-engine"))
}

fn copy_tree(from: &Path, to: &Path) -> Result<(), String> {
    std::fs::create_dir_all(to).map_err(|e| format!("{}: {e}", to.display()))?;
    let entries = std::fs::read_dir(from).map_err(|e| format!("{}: {e}", from.display()))?;
    for entry in entries.flatten() {
        let source = entry.path();
        let target = to.join(entry.file_name());
        if source.is_dir() {
            copy_tree(&source, &target)?;
            continue;
        }
        std::fs::copy(&source, &target).map_err(|e| format!("{}: {e}", target.display()))?;
    }
    Ok(())
}