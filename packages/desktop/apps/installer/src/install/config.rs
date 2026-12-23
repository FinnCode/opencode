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
    copy_tree(&bundle, &dest, &slash(&home.to_string_lossy()), log)?;
    log(&format!("installed bundled config into {}", dest.display()));
    Ok(())
}

/// The CLI's config directory: `OPENCODE_CONFIG_DIR`, else `<XDG_CONFIG_HOME || <home>/.config>/openwork`
/// (`packages/desktop/apps/desktop/src/lib.rs` sets `OPENCODE_CONFIG_DIR` for OpenWork).
fn config_dir(home: &Path) -> PathBuf {
    if let Some(custom) = std::env::var_os("OPENCODE_CONFIG_DIR").filter(|v| !v.is_empty()) {
        return PathBuf::from(custom);
    }
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".config"));
    base.join("openwork")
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

fn copy_tree(from: &Path, to: &Path, home: &str, log: &dyn Fn(&str)) -> Result<(), String> {
    std::fs::create_dir_all(to).map_err(|e| format!("{}: {e}", to.display()))?;
    let entries = std::fs::read_dir(from).map_err(|e| format!("{}: {e}", from.display()))?;
    for entry in entries.flatten() {
        let source = entry.path();
        let target = to.join(entry.file_name());
        if source.is_dir() {
            copy_tree(&source, &target, home, log)?;
            continue;
        }
        // An update must not overwrite config the user has edited (provider keys, models, plugins).
        if target.exists() {
            if entry.file_name() == "opencode.json" {
                merge_plugins(&source, &target, home, log)?;
            }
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

/// Adds bundled plugin entries missing from the user's existing `opencode.json`, keeping every
/// other field and any plugin already configured by the user untouched.
fn merge_plugins(source: &Path, target: &Path, home: &str, log: &dyn Fn(&str)) -> Result<(), String> {
    let read = |path: &Path| -> Result<String, String> {
        std::fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))
    };
    let json = |text: &str| -> Result<serde_json::Value, serde_json::Error> {
        serde_json::from_str(text.trim_start_matches('\u{feff}'))
    };
    let bundled = read(source)?;
    let mut current: serde_json::Value = match json(&read(target)?) {
        Ok(value) => value,
        Err(e) => {
            log(&format!("keeping existing {} as-is: {e}", target.display()));
            return Ok(());
        }
    };
    let template: serde_json::Value = match json(&rewrite(&bundled, home)) {
        Ok(value) => value,
        Err(e) => return Err(format!("{}: {e}", source.display())),
    };
    let Some(bundled_plugins) = template.get("plugins").and_then(|v| v.as_array()) else {
        return Ok(());
    };
    let Some(object) = current.as_object_mut() else {
        return Ok(());
    };
    let plugins = object
        .entry("plugins")
        .or_insert_with(|| serde_json::Value::Array(Vec::new()));
    let Some(list) = plugins.as_array_mut() else {
        return Ok(());
    };
    let mut added = 0;
    for entry in bundled_plugins {
        let present = list.iter().any(|existing| plugin_key(existing) == plugin_key(entry));
        if !present {
            list.push(entry.clone());
            added += 1;
        }
    }
    if added == 0 {
        return Ok(());
    }
    let text = serde_json::to_string_pretty(&current).map_err(|e| e.to_string())?;
    std::fs::write(target, format!("{text}\n")).map_err(|e| format!("{}: {e}", target.display()))?;
    log(&format!("added {added} bundled plugin entry to {}", target.display()));
    Ok(())
}

/// Entries are identified by `package` when they are objects, or by the string itself.
fn plugin_key(entry: &serde_json::Value) -> &str {
    match entry {
        serde_json::Value::String(text) => text,
        serde_json::Value::Object(map) => map.get("package").and_then(|v| v.as_str()).unwrap_or(""),
        _ => "",
    }
}
