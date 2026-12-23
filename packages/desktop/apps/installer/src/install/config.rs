//! Installs the config bundle shipped beside the app (models, agents, plugins, skills) into the
//! CLI's config directory on install. Updates leave the user's own config alone.

use std::path::{Path, PathBuf};

/// Folder in the install root that carries the bundle (`package.ps1` copies `apps/installer/bundle` here).
const BUNDLE: &str = "work-config";

pub(super) fn install(root: &Path, log: &dyn Fn(&str)) -> Result<(), String> {
    let bundle = root.join(BUNDLE);
    if !bundle.is_dir() {
        return Ok(());
    }
    let home = home_dir().ok_or("no home folder to install the bundled config into")?;
    let dest = config_dir(&home);
    copy_tree(&bundle, &dest, &slash(&home.to_string_lossy()))?;
    log(&format!("installed bundled config into {}", dest.display()));
    Ok(())
}

/// The CLI's config directory: `OPENCODE_CONFIG_DIR`, else `<XDG_CONFIG_HOME || <home>/.config>/opencodework`
/// (`packages/desktop/apps/desktop/src/lib.rs` sets `OPENCODE_CONFIG_DIR` for OpenCode Work).
fn config_dir(home: &Path) -> PathBuf {
    if let Some(custom) = std::env::var_os("OPENCODE_CONFIG_DIR").filter(|v| !v.is_empty()) {
        return PathBuf::from(custom);
    }
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".config"));
    base.join("opencodework")
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .filter(|v| !v.is_empty())
        .or_else(|| std::env::var_os("HOME").filter(|v| !v.is_empty()))
        .map(PathBuf::from)
}

fn slash(path: &str) -> String {
    path.replace('\\', "/")
}

fn copy_tree(from: &Path, to: &Path, home: &str) -> Result<(), String> {
    std::fs::create_dir_all(to).map_err(|e| format!("{}: {e}", to.display()))?;
    let entries = std::fs::read_dir(from).map_err(|e| format!("{}: {e}", from.display()))?;
    for entry in entries.flatten() {
        let source = entry.path();
        let target = to.join(entry.file_name());
        if source.is_dir() {
            copy_tree(&source, &target, home)?;
            continue;
        }
        // An update must not overwrite config the user has edited (provider keys, models, plugins).
        if target.exists() {
            continue;
        }
        let bytes = if entry.file_name() == "opencode.json" {
            let text = std::fs::read_to_string(&source).map_err(|e| format!("{}: {e}", source.display()))?;
            rewrite(&text, home).into_bytes()
        } else {
            std::fs::read(&source).map_err(|e| format!("{}: {e}", source.display()))?
        };
        std::fs::write(&target, bytes).map_err(|e| format!("{}: {e}", target.display()))?;
    }
    Ok(())
}

/// `__HOME__` stands in for the user's home folder; forward slashes keep the rewritten paths valid
/// JSON paths on Windows.
fn rewrite(text: &str, home: &str) -> String {
    text.replace("file://__HOME__", home).replace("__HOME__", home)
}
