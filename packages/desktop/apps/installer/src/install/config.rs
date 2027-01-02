//! Installs the config bundle shipped beside the app (models, agents, plugins, skills) into the
//! CLI's config directory on install and on update, seeds the prebuilt npm cache so the bundled
//! plugin packages load without a host toolchain or network, and points `shell` at the bundled
//! bash when the setup ships a runtime (`work-runtime/`).

use std::path::{Path, PathBuf};

/// Folder in the install root that carries the bundle (`package.ps1` copies `apps/installer/bundle` here).
const BUNDLE: &str = "work-config";
/// Folder in the install root that carries the prebuilt npm cache generations (`package.ps1` copies
/// `~/.cache/openwork/npm/<package>@<spec>/<generation>` here).
const NPM_CACHE: &str = "work-npm-cache";
/// The bundled bash, relative to the install root (`package.ps1` stages it under
/// `work-runtime/mingit`); `openwork.json`'s `shell` points here.
const BUNDLED_SHELL: &str = "work-runtime/mingit/usr/bin/bash.exe";

pub(super) fn install(root: &Path, log: &dyn Fn(&str)) -> Result<(), String> {
    let bundle = root.join(BUNDLE);
    if !bundle.is_dir() {
        return Ok(());
    }
    let home = home_dir().ok_or("no home folder to install the bundled config into")?;
    let dest = config_dir(&home);
    let shell = bundled_shell(root);
    copy_tree(&bundle, &dest, &slash(&home.to_string_lossy()), shell.as_deref(), log)?;
    log(&format!("installed bundled config into {}", dest.display()));
    Ok(())
}

/// The bundled bash path for `openwork.json`'s `shell`, in forward-slash form, or `None` when the
/// setup did not ship a runtime.
fn bundled_shell(root: &Path) -> Option<String> {
    let path = root.join(BUNDLED_SHELL);
    path.is_file().then(|| slash(&path.to_string_lossy()))
}

/// Copies the bundled npm cache generations into `<XDG_CACHE_HOME || <home>/.cache>/openwork/npm`
/// so the CLI finds `oh-my-opencode-slim` already installed instead of fetching it from npm at
/// first launch. Existing generations are kept untouched. When the new cache folder does not exist
/// yet, generations from the legacy `opencode/npm` folder are copied across (the old copy is left
/// in place).
pub(super) fn install_npm_cache(root: &Path, log: &dyn Fn(&str)) -> Result<(), String> {
    let home = home_dir().ok_or("no home folder to install the bundled npm cache into")?;
    let dest = cache_dir(&home).join("npm");
    if !dest.exists()
        && let Some(old) = legacy_cache_dir(&home).map(|d| d.join("npm"))
        && old.is_dir()
    {
        std::fs::create_dir_all(&dest).map_err(|e| format!("{}: {e}", dest.display()))?;
        let copied = copy_generations(&old, &dest)?;
        if copied > 0 {
            log(&format!("copied {copied} legacy npm cache generation(s) into {}", dest.display()));
        }
    }
    let bundle = root.join(NPM_CACHE);
    if !bundle.is_dir() {
        return Ok(());
    }
    std::fs::create_dir_all(&dest).map_err(|e| format!("{}: {e}", dest.display()))?;
    let copied = copy_generations(&bundle, &dest)?;
    if copied > 0 {
        log(&format!("installed {copied} bundled npm cache generation(s) into {}", dest.display()));
    }
    // The cache now lives under the user's cache folder; drop the copy inside the install folder.
    win_install::remove_dir(&bundle);
    Ok(())
}

/// Copies missing generations under `<from>/<package>@<spec>/<generation>` into `dest`.
fn copy_generations(from: &Path, dest: &Path) -> Result<usize, String> {
    let packages = std::fs::read_dir(from).map_err(|e| format!("{}: {e}", from.display()))?;
    let mut copied = 0usize;
    for package in packages.flatten() {
        if !package.file_type().map_err(|e| format!("{}: {e}", package.path().display()))?.is_dir() {
            continue;
        }
        let target = dest.join(package.file_name());
        std::fs::create_dir_all(&target).map_err(|e| format!("{}: {e}", target.display()))?;
        let generations = std::fs::read_dir(package.path()).map_err(|e| format!("{}: {e}", package.path().display()))?;
        for generation in generations.flatten() {
            if !generation.file_type().map_err(|e| format!("{}: {e}", generation.path().display()))?.is_dir() {
                continue;
            }
            let target = target.join(generation.file_name());
            if target.exists() {
                continue;
            }
            copy_files(&generation.path(), &target)?;
            copied += 1;
        }
    }
    Ok(copied)
}

/// The CLI's config directory: `OPENCODE_CONFIG_DIR`, else `<XDG_CONFIG_HOME || <home>/.config>/openwork`
/// (`packages/desktop/apps/desktop/src/lib.rs` sets `OPENCODE_CONFIG_DIR` for OpenWork).
pub(super) fn config_dir(home: &Path) -> PathBuf {
    if let Some(custom) = std::env::var_os("OPENCODE_CONFIG_DIR").filter(|v| !v.is_empty()) {
        return PathBuf::from(custom);
    }
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".config"));
    base.join("openwork")
}

/// The CLI's cache directory: `XDG_CACHE_HOME`, else `<home>/.cache`, then `openwork`
/// (`packages/util/src/global-roots.ts`).
fn cache_dir(home: &Path) -> PathBuf {
    cache_base(home).join("openwork")
}

/// Legacy OpenCode's cache directory (`<cache>/opencode`), read for one-time copying of npm
/// generations while an existing machine still has it.
fn legacy_cache_dir(home: &Path) -> Option<PathBuf> {
    let dir = cache_base(home).join("opencode");
    dir.is_dir().then_some(dir)
}

pub(super) fn cache_base(home: &Path) -> PathBuf {
    std::env::var_os("XDG_CACHE_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".cache"))
}

pub(super) fn home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .filter(|v| !v.is_empty())
        .or_else(|| std::env::var_os("HOME").filter(|v| !v.is_empty()))
        .map(PathBuf::from)
}

fn slash(path: &str) -> String {
    path.replace('\\', "/")
}

fn copy_tree(from: &Path, to: &Path, home: &str, shell: Option<&str>, log: &dyn Fn(&str)) -> Result<(), String> {
    std::fs::create_dir_all(to).map_err(|e| format!("{}: {e}", to.display()))?;
    let entries = std::fs::read_dir(from).map_err(|e| format!("{}: {e}", from.display()))?;
    for entry in entries.flatten() {
        let source = entry.path();
        let name = entry.file_name();
        let target = to.join(&name);
        if source.is_dir() {
            copy_tree(&source, &target, home, shell, log)?;
            continue;
        }
        match name.to_str() {
            // Per-machine port and password: never overwrite an installed service.
            Some("service.json") if target.exists() => continue,
            Some("openwork.json") => {
                // Merge over a legacy `opencode.json` when no `openwork.json` exists yet; the old
                // file is kept in place.
                let legacy = (!target.exists()).then(|| to.join("opencode.json")).filter(|p| p.exists());
                merge_config(&source, &target, legacy.as_deref(), home, shell, log)?
            }
            Some("opencode.json") => merge_config(&source, &target, None, home, shell, log)?,
            _ => {
                let bytes = std::fs::read(&source).map_err(|e| format!("{}: {e}", source.display()))?;
                std::fs::write(&target, bytes).map_err(|e| format!("{}: {e}", target.display()))?;
            }
        }
    }
    Ok(())
}

/// Writes the bundled config over the user's, keeping top-level fields the bundle does not manage
/// (`provider`, `providers`, ...) and merging `plugins` by entry (bundled entries win, extra user
/// entries stay). When the setup shipped a runtime, `shell` points the shell tool at the bundled
/// bash (`work-runtime/mingit/usr/bin/bash.exe`), named in its description so the model writes bash
/// syntax and knows `python` is available.
fn merge_config(
    source: &Path,
    target: &Path,
    legacy: Option<&Path>,
    home: &str,
    shell: Option<&str>,
    log: &dyn Fn(&str),
) -> Result<(), String> {
    let read = |path: &Path| -> Result<String, String> {
        std::fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))
    };
    let parse = |text: &str| -> Result<serde_json::Value, serde_json::Error> {
        serde_json::from_str(text.trim_start_matches('\u{feff}'))
    };
    let bundled = read(source)?;
    let template: serde_json::Value = match parse(&rewrite(&bundled, home)) {
        Ok(value) => value,
        Err(e) => return Err(format!("{}: {e}", source.display())),
    };
    let mut current: serde_json::Value = if target.exists() {
        match parse(&read(target)?) {
            Ok(value) => value,
            Err(e) => {
                log(&format!("keeping existing {} as-is: {e}", target.display()));
                return Ok(());
            }
        }
    } else if let Some(legacy) = legacy {
        match parse(&read(legacy)?) {
            Ok(value) => value,
            Err(e) => {
                log(&format!("ignoring legacy {} as-is: {e}", legacy.display()));
                serde_json::Value::Object(serde_json::Map::new())
            }
        }
    } else {
        serde_json::Value::Object(serde_json::Map::new())
    };
    let (Some(current_object), Some(template_object)) = (current.as_object_mut(), template.as_object()) else {
        log(&format!("keeping existing {} as-is: not a JSON object", target.display()));
        return Ok(());
    };
    for (key, value) in template_object {
        if key == "plugins"
            && let Some(list) = current_object.get_mut("plugins").and_then(|v| v.as_array_mut())
            && let Some(bundled_list) = value.as_array()
        {
            merge_plugins(list, bundled_list);
            continue;
        }
        current_object.insert(key.clone(), value.clone());
    }
    if let Some(shell) = shell {
        current_object.insert("shell".to_string(), serde_json::Value::String(shell.to_string()));
    }
    let text = serde_json::to_string_pretty(&current).map_err(|e| e.to_string())?;
    std::fs::write(target, format!("{text}\n")).map_err(|e| format!("{}: {e}", target.display()))?;
    Ok(())
}

fn merge_plugins(current: &mut Vec<serde_json::Value>, bundled: &[serde_json::Value]) {
    for entry in bundled {
        let key = plugin_key(entry);
        match current.iter().position(|existing| plugin_key(existing) == key) {
            Some(index) => current[index] = entry.clone(),
            None => current.push(entry.clone()),
        }
    }
}

/// Entries are identified by `package` when they are objects, or by the string itself.
fn plugin_key(entry: &serde_json::Value) -> &str {
    match entry {
        serde_json::Value::String(text) => text,
        serde_json::Value::Object(map) => map.get("package").and_then(|v| v.as_str()).unwrap_or(""),
        _ => "",
    }
}

/// `__HOME__` stands in for the user's home folder; forward slashes keep the rewritten paths valid
/// JSON paths on Windows.
fn rewrite(text: &str, home: &str) -> String {
    text.replace("file://__HOME__", home).replace("__HOME__", home)
}

fn copy_files(from: &Path, to: &Path) -> Result<(), String> {
    std::fs::create_dir_all(to).map_err(|e| format!("{}: {e}", to.display()))?;
    let entries = std::fs::read_dir(from).map_err(|e| format!("{}: {e}", from.display()))?;
    for entry in entries.flatten() {
        let source = entry.path();
        let target = to.join(entry.file_name());
        if source.is_dir() {
            copy_files(&source, &target)?;
            continue;
        }
        std::fs::copy(&source, &target).map_err(|e| format!("{}: {e}", target.display()))?;
    }
    Ok(())
}
