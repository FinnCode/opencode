//! Moves files written by the pre-rename OpenWork app (`opencode` names) to the paths this build
//! reads (`openwork`), so an upgrade keeps the user's config, session data and desktop database.
//! Existing new files win; old files are removed once their contents have been migrated.

use std::path::{Path, PathBuf};

use super::config;

/// Runs every legacy-path migration for an install or update. Each step logs its own failure and
/// never fails the install: a locked old file must not block an upgrade.
pub(super) fn install(log: &dyn Fn(&str)) {
    let Some(home) = config::home_dir() else { return };
    let steps: [(&str, fn(&Path, &dyn Fn(&str)) -> Result<(), String>); 4] = [
        ("config", migrate_config),
        ("data", migrate_data),
        ("state", migrate_state),
        ("cache", migrate_cache),
    ];
    for (what, step) in steps {
        if let Err(e) = step(&home, log) {
            log(&format!("legacy {what} not migrated: {e}"));
        }
    }
    if let Err(e) = migrate_desktop_db(&home, log) {
        log(&format!("legacy desktop database not migrated: {e}"));
    }
}

/// `opencode.json(c)` in the CLI config folder becomes `openwork.json(c)`. A legacy file next to
/// an existing new file contributes the top-level keys the new file does not set yet.
fn migrate_config(home: &Path, log: &dyn Fn(&str)) -> Result<(), String> {
    let dir = config::config_dir(home);
    let mut moved = 0usize;
    for (old, new) in [("opencode.json", "openwork.json"), ("opencode.jsonc", "openwork.jsonc")] {
        moved += migrate_config_file(&dir, old, new, log);
    }
    if moved > 0 {
        log(&format!("migrated {moved} legacy config file(s) in {}", dir.display()));
    }
    Ok(())
}

fn migrate_config_file(dir: &Path, old: &str, new: &str, log: &dyn Fn(&str)) -> usize {
    let legacy = dir.join(old);
    if !legacy.is_file() {
        return 0;
    }
    let target = dir.join(new);
    if !target.exists() {
        if let Err(e) = rename_or_copy(&legacy, &target) {
            log(&format!("couldn't migrate {}: {e}", legacy.display()));
            return 0;
        }
        return 1;
    }
    // Both exist: merge missing top-level keys from the legacy JSON, then drop it. Files with
    // comments (`jsonc`) are left in place for the config loader's read-only legacy layer.
    let merged = match (read_json(&legacy), read_json(&target)) {
        (Some(serde_json::Value::Object(old)), Some(serde_json::Value::Object(mut current))) => {
            let mut changed = false;
            for (key, value) in old {
                if !current.contains_key(&key) {
                    current.insert(key, value);
                    changed = true;
                }
            }
            if changed {
                let text = serde_json::to_string_pretty(&serde_json::Value::Object(current))
                    .map_err(|e| e.to_string());
                if let Ok(text) = text {
                    if let Err(e) = std::fs::write(&target, text) {
                        log(&format!("couldn't merge {} into {}: {e}", legacy.display(), target.display()));
                        return 0;
                    }
                }
            }
            true
        }
        _ => false,
    };
    if merged {
        if let Err(e) = std::fs::remove_file(&legacy) {
            log(&format!("couldn't remove legacy {}: {e}", legacy.display()));
            return 0;
        }
        return 1;
    }
    0
}

fn read_json(path: &Path) -> Option<serde_json::Value> {
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()
}

/// `~/.local/share/openwork/opencode` (the old pinned data root's app folder) folds into
/// `~/.local/share/openwork`, the data root this build reads.
fn migrate_data(home: &Path, log: &dyn Fn(&str)) -> Result<(), String> {
    let root = home.join(".local").join("share").join("openwork");
    let legacy = root.join("opencode");
    if !legacy.is_dir() {
        return Ok(());
    }
    let moved = merge_dir(&legacy, &root, &mut |name| {
        name.strip_prefix("opencode")
            .filter(|rest| rest.is_empty() || rest.starts_with('.') || rest.starts_with('-'))
            .map(|rest| format!("openwork{rest}"))
    })?;
    remove_dir_if_empty(&legacy);
    log(&format!("migrated {moved} legacy data item(s) from {} into {}", legacy.display(), root.display()));
    Ok(())
}

/// `~/.local/state/openwork/opencode` holds only the old service registration and pty runtime
/// folders; none of it is reusable by the new service, so the stale folder is removed.
fn migrate_state(home: &Path, log: &dyn Fn(&str)) -> Result<(), String> {
    let legacy = home.join(".local").join("state").join("openwork").join("opencode");
    if !legacy.is_dir() {
        return Ok(());
    }
    std::fs::remove_dir_all(&legacy).map_err(|e| format!("{}: {e}", legacy.display()))?;
    log(&format!("removed legacy state folder {}", legacy.display()));
    Ok(())
}

/// Copies OpenWork's prebuilt pty binary from the legacy shared cache (`~/.cache/opencode/bin`)
/// into `~/.cache/openwork/bin`. The legacy cache also belongs to official OpenCode, so it is
/// copied, never moved; npm generations are migrated by `config::install_npm_cache`.
fn migrate_cache(home: &Path, log: &dyn Fn(&str)) -> Result<(), String> {
    let legacy = config::cache_base(home).join("opencode").join("bin").join("opencode-pty");
    if !legacy.is_dir() {
        return Ok(());
    }
    let target = config::cache_base(home).join("openwork").join("bin").join("opencode-pty");
    if target.exists() {
        return Ok(());
    }
    copy_tree(&legacy, &target)?;
    log(&format!("migrated legacy pty cache into {}", target.display()));
    Ok(())
}

/// `%APPDATA%\rune-openwork*\opencode.sqlite*` becomes `openwork.sqlite*`. The app also migrates
/// this on first launch; doing it at install time leaves no old-name files behind for an upgrade.
fn migrate_desktop_db(home: &Path, log: &dyn Fn(&str)) -> Result<(), String> {
    let roaming = std::env::var_os("APPDATA")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join("AppData").join("Roaming"));
    let entries = match std::fs::read_dir(&roaming) {
        Ok(entries) => entries,
        Err(_) => return Ok(()),
    };
    let suffixes = ["", "-wal", "-shm"];
    for entry in entries.flatten() {
        let name = entry.file_name();
        if !name.to_string_lossy().starts_with("rune-openwork") || !entry.path().is_dir() {
            continue;
        }
        let dir = entry.path();
        let mut moved = 0usize;
        for suffix in suffixes {
            let legacy = dir.join(format!("opencode.sqlite{suffix}"));
            if !legacy.exists() {
                continue;
            }
            let target = dir.join(format!("openwork.sqlite{suffix}"));
            let result = if target.exists() {
                std::fs::remove_file(&legacy).map_err(|e| format!("{}: {e}", legacy.display()))
            } else {
                rename_or_copy(&legacy, &target)
            };
            match result {
                Ok(()) => moved += 1,
                Err(e) => log(&format!("couldn't migrate {}: {e}", legacy.display())),
            }
        }
        for name in ["opencode.sqlite-boot", "opencode.sqlite-journal"] {
            let stale = dir.join(name);
            if stale.is_file() {
                if let Err(e) = std::fs::remove_file(&stale) {
                    log(&format!("couldn't remove legacy {}: {e}", stale.display()));
                } else {
                    moved += 1;
                }
            }
        }
        if moved > 0 {
            log(&format!("migrated {moved} legacy desktop database file(s) in {}", dir.display()));
        }
    }
    Ok(())
}

/// Folds `from` into `to`: missing entries move across, existing directories merge recursively,
/// existing files keep the new copy and drop the old one. `rename` maps an old file name to its
/// new name. Returns how many old entries were handled.
fn merge_dir(
    from: &Path,
    to: &Path,
    rename: &mut dyn FnMut(&str) -> Option<String>,
) -> Result<usize, String> {
    if !to.exists() {
        std::fs::create_dir_all(to).map_err(|e| format!("{}: {e}", to.display()))?;
    }
    let entries = std::fs::read_dir(from).map_err(|e| format!("{}: {e}", from.display()))?;
    let mut moved = 0usize;
    for entry in entries.flatten() {
        let source = entry.path();
        let raw = entry.file_name();
        let name = raw.to_string_lossy();
        let target_name = rename(&name).unwrap_or_else(|| name.into_owned());
        let target = to.join(target_name);
        if source.is_dir() {
            moved += merge_dir(&source, &target, &mut |_| None)?;
            remove_dir_if_empty(&source);
            continue;
        }
        if target.exists() {
            std::fs::remove_file(&source).map_err(|e| format!("{}: {e}", source.display()))?;
        } else {
            rename_or_copy(&source, &target)?;
        }
        moved += 1;
    }
    remove_dir_if_empty(from);
    Ok(moved)
}

fn rename_or_copy(from: &Path, to: &Path) -> Result<(), String> {
    if let Some(parent) = to.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("{}: {e}", parent.display()))?;
    }
    if std::fs::rename(from, to).is_ok() {
        return Ok(());
    }
    std::fs::copy(from, to).map_err(|e| format!("{}: {e}", to.display()))?;
    std::fs::remove_file(from).map_err(|e| format!("{}: {e}", from.display()))?;
    Ok(())
}

fn remove_dir_if_empty(dir: &Path) {
    if std::fs::read_dir(dir).is_ok_and(|mut entries| entries.next().is_none()) {
        std::fs::remove_dir(dir).ok();
    }
}

fn copy_tree(from: &Path, to: &Path) -> Result<(), String> {
    std::fs::create_dir_all(to).map_err(|e| format!("{}: {e}", to.display()))?;
    let entries = std::fs::read_dir(from).map_err(|e| format!("{}: {e}", from.display()))?;
    for entry in entries.flatten() {
        let source = entry.path();
        let target = to.join(entry.file_name());
        if source.is_dir() {
            copy_tree(&source, &target)?;
        } else if !target.exists() {
            std::fs::copy(&source, &target).map_err(|e| format!("{}: {e}", target.display()))?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("openwork-migrate-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn data_folder_folds_into_root_keeping_newer_copies() {
        let dir = scratch("data");
        let source = dir.join("opencode");
        let target = dir.join("root");
        std::fs::create_dir_all(source.join("log")).unwrap();
        std::fs::create_dir_all(target.join("log")).unwrap();
        std::fs::write(source.join("log").join("openwork.log"), "old").unwrap();
        std::fs::write(target.join("log").join("openwork.log"), "new").unwrap();
        std::fs::write(source.join("snapshot.git"), "snap").unwrap();
        std::fs::write(source.join("opencode.db"), "db").unwrap();

        let moved = merge_dir(&source, &target, &mut |name| {
            name.strip_prefix("opencode")
                .filter(|rest| rest.is_empty() || rest.starts_with('.') || rest.starts_with('-'))
                .map(|rest| format!("openwork{rest}"))
        })
        .unwrap();

        assert_eq!(moved, 3);
        assert_eq!(std::fs::read_to_string(target.join("log").join("openwork.log")).unwrap(), "new");
        assert_eq!(std::fs::read_to_string(target.join("snapshot.git")).unwrap(), "snap");
        assert_eq!(std::fs::read_to_string(target.join("openwork.db")).unwrap(), "db");
        assert!(!source.exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn config_legacy_file_is_renamed_and_missing_keys_merge() {
        let dir = scratch("config");
        std::fs::write(dir.join("opencode.json"), r#"{"provider":{"a":1}}"#).unwrap();
        assert_eq!(migrate_config_file(&dir, "opencode.json", "openwork.json", &|_| {}), 1);
        assert!(dir.join("openwork.json").exists());
        assert!(!dir.join("opencode.json").exists());

        std::fs::write(dir.join("opencode.json"), r#"{"provider":{"a":2},"agent":{"b":1}}"#).unwrap();
        std::fs::write(dir.join("openwork.json"), r#"{"provider":{"a":1}}"#).unwrap();
        assert_eq!(migrate_config_file(&dir, "opencode.json", "openwork.json", &|_| {}), 1);
        let merged: serde_json::Value = read_json(&dir.join("openwork.json")).unwrap();
        assert_eq!(merged["provider"]["a"], 1);
        assert_eq!(merged["agent"]["b"], 1);
        assert!(!dir.join("opencode.json").exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}