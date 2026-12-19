//! CodexDock uses a separate data root for each profile, shared by its desktop and CLI.
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

pub const DATA_DIR: &str = ".codex_desk";
pub const DEV_DATA_DIR: &str = ".codex_desk_dev";
static DATA_ROOT_PREFERENCE: OnceLock<Result<Option<PathBuf>, String>> = OnceLock::new();
static DEV_ROOT_PREFERENCE: OnceLock<Result<Option<PathBuf>, String>> = OnceLock::new();

pub fn is_dev_profile() -> bool {
    std::env::var("CODEX_DESK_PROFILE")
        .is_ok_and(|value| value.trim().eq_ignore_ascii_case("dev"))
}

pub fn environment_data_dir() -> Option<PathBuf> {
    // Test fixtures from upstream run in private temporary directories. Production
    // must never inherit the original application's storage overrides.
    let keys = [
        "CODEX_DESK_DATA_DIR",
        #[cfg(test)]
        "COCKPIT_TOOLS_TEST_DATA_DIR",
        #[cfg(test)]
        "COCKPIT_TEST_DATA_DIR",
        #[cfg(test)]
        "COCKPIT_TOOLS_DATA_DIR",
    ];
    keys.into_iter().find_map(|key| {
        let value = std::env::var(key).ok()?;
        let value = value.trim();
        (!value.is_empty()).then(|| PathBuf::from(value))
    })
}

fn data_dir_preference_path(home: &Path, dev: bool) -> PathBuf {
    home.join(if dev {
        ".codex_desk_dev-data-root.json"
    } else {
        ".codex_desk-data-root.json"
    })
}

fn read_data_dir_preference_at(path: &Path) -> Result<Option<PathBuf>, String> {
    let content = match fs::read_to_string(path) {
        Ok(content) => content,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("读取数据目录设置失败 ({}): {error}", path.display())),
    };
    let selected: Option<PathBuf> = serde_json::from_str(&content)
        .map_err(|error| format!("数据目录设置无效 ({}): {error}", path.display()))?;
    if selected.as_ref().is_some_and(|selected| !selected.is_absolute()) {
        return Err(format!("数据目录设置必须是绝对路径: {}", path.display()));
    }
    Ok(selected)
}

pub fn read_data_dir_preference() -> Result<Option<PathBuf>, String> {
    let home = dirs::home_dir().ok_or("无法获取用户主目录")?;
    read_data_dir_preference_at(&data_dir_preference_path(&home, is_dev_profile()))
}

fn active_data_dir_preference() -> Result<Option<PathBuf>, String> {
    let cache = if is_dev_profile() {
        &DEV_ROOT_PREFERENCE
    } else {
        &DATA_ROOT_PREFERENCE
    };
    cache.get_or_init(read_data_dir_preference).clone()
}

pub fn save_data_dir_preference(selected: Option<&Path>) -> Result<(), String> {
    if let Some(directory) = selected {
        validate_desk_path(directory)?;
        validate_desk_path(&directory.join("codex-home"))?;
        let metadata = fs::metadata(directory).map_err(|error| {
            format!("无法访问数据目录 ({}): {error}", directory.display())
        })?;
        if !metadata.is_dir() {
            return Err(format!("选中的路径不是目录: {}", directory.display()));
        }
    }
    let home = dirs::home_dir().ok_or("无法获取用户主目录")?;
    // Pin this process to its original root before changing the next launch's preference.
    let _ = active_data_dir_preference();
    let preference = data_dir_preference_path(&home, is_dev_profile());
    let content = serde_json::to_string(&selected).map_err(|error| error.to_string())?;
    crate::modules::atomic_write::write_string_atomic(&preference, &content)
}

pub fn active_custom_data_dir() -> Result<Option<PathBuf>, String> {
    if let Some(path) = environment_data_dir() {
        return Ok(Some(path));
    }
    active_data_dir_preference()
}

fn default_data_dir(home: &Path, dev: bool) -> PathBuf {
    home.join(if dev { DEV_DATA_DIR } else { DATA_DIR })
}

// New profiles can be nested in directories that don't exist yet. Resolve their
// nearest existing parent so an alias cannot silently redirect into another app.
fn resolved_path(path: &Path) -> Result<PathBuf, String> {
    if !path.is_absolute() || path.components().any(|c| c == std::path::Component::ParentDir) {
        return Err(format!("请使用不含 .. 的绝对目录路径: {}", path.display()));
    }
    for ancestor in path.ancestors() {
        let resolved = match fs::canonicalize(ancestor) {
            Ok(resolved) => resolved,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                if fs::symlink_metadata(ancestor).is_ok() {
                    return Err(format!("数据目录链接不可用: {}", ancestor.display()));
                }
                continue;
            }
            Err(error) => return Err(format!("无法访问目录 ({}): {error}", ancestor.display())),
        };
        let target = resolved.join(path.strip_prefix(ancestor).expect("ancestor of path"));
        return Ok(target);
    }
    Err(format!("找不到可用的父目录: {}", path.display()))
}

fn resolved_desk_path(path: &Path) -> Result<PathBuf, String> {
    let target = resolved_path(path)?;
    if path.components().chain(target.components()).any(|part| {
        matches!(
            part.as_os_str().to_string_lossy().to_ascii_lowercase().as_str(),
            ".codex" | ".cockpit_tools" | ".cockpit_tools_dev" | ".antigravity_cockpit"
                | ".antigravity_cockpit_dev" | "com.antigravity.cockpit-tools"
        )
    }) {
        return Err(format!("不能将原 Codex 或 Cockpit 目录用作 CodexDock 数据目录: {}", path.display()));
    }
    Ok(target)
}

pub fn validate_desk_path(path: &Path) -> Result<(), String> {
    resolved_desk_path(path).map(|_| ())
}

pub fn validate_instance_directory(path: &Path, default: &Path) -> Result<(), String> {
    let target = resolved_desk_path(path)?;
    let default = resolved_path(default)?;
    if target.starts_with(&default) || default.starts_with(&target) {
        return Err("请为新实例选择独立于默认实例的目录".to_string());
    }
    Ok(())
}

pub fn resolve_data_dir() -> Result<PathBuf, String> {
    if let Some(path) = active_custom_data_dir()? {
        validate_desk_path(&path)?;
        return Ok(path);
    }
    let home = dirs::home_dir().ok_or("无法获取用户主目录")?;
    let root = default_data_dir(&home, is_dev_profile());
    validate_desk_path(&root)?;
    Ok(root)
}

pub fn fallback_data_dir() -> PathBuf {
    resolve_data_dir().expect("CodexDock 数据目录不可用，已停止访问")
}

// A shell inside a managed client inherits CODEX_HOME. Never turn that
// profile into the official default just because it launched CodexDock.
fn inherited_profile(path: &Path, app_data: Option<&Path>, root: &Path) -> bool {
    let within = |candidate: &Path, parent: &Path| {
        candidate.starts_with(parent)
            || fs::canonicalize(candidate).is_ok_and(|resolved| {
                fs::canonicalize(parent).is_ok_and(|base| resolved.starts_with(base))
            })
    };
    ["instances/codex", "codex-home", "codex-temp-login"]
        .iter()
        .any(|dir| within(path, &root.join(dir)))
        || app_data.is_some_and(|dir| within(dir, &root.join("instances/codex-app-data")))
}

pub fn default_codex_home() -> PathBuf {
    let home = dirs::home_dir().expect("无法获取用户主目录");
    if let Ok(raw) = std::env::var("CODEX_HOME") {
        let path = Path::new(raw.trim().trim_matches(['"', '\'']).trim());
        let app_data = std::env::var_os("CODEX_ELECTRON_USER_DATA_PATH");
        if path.is_absolute()
            && !inherited_profile(path, app_data.as_deref().map(Path::new), &fallback_data_dir())
        {
            return path.to_owned();
        }
    }
    home.join(".codex")
}

pub fn managed_instances_root_dir(platform: &str) -> Result<PathBuf, String> {
    Ok(resolve_data_dir()?.join("instances").join(platform))
}

/// CodexDock has no legacy directory alias. Preserve links for ownership checks.
pub fn without_compatibility_alias(path: &Path) -> PathBuf {
    path.to_path_buf()
}

#[cfg(test)]
mod desk_path_tests {
    use super::*;

    #[test]
    fn desk_profiles_and_preferences_are_distinct_from_original_stores() {
        let fixture = tempfile::tempdir().unwrap();
        let home = fixture.path();
        for old in [".codex", ".cockpit_tools", ".antigravity_cockpit"] {
            fs::create_dir(home.join(old)).unwrap();
            assert!(validate_desk_path(&home.join(old).join("instances/missing/profile")).is_err());
        }
        let production = default_data_dir(home, false);
        let development = default_data_dir(home, true);
        assert_ne!(production, development);
        assert_ne!(data_dir_preference_path(home, true), data_dir_preference_path(home, false));
        assert!(validate_desk_path(&production.join("codex-home")).is_ok());
        assert!(validate_desk_path(&development.join("instances/codex/test")).is_ok());
        assert!(!production.exists());
        assert!(!development.exists());
    }

    #[test]
    fn instances_cannot_overlap_the_default_profile() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().join("desk");
        let default = root.join("codex-home");
        let nested = default.join("other");
        for path in [fixture.path(), &root, &default, &nested] {
            assert!(validate_instance_directory(path, &default).is_err());
        }
        assert!(validate_instance_directory(&root.join("instances/codex/profile"), &default).is_ok());
        assert!(validate_instance_directory(&fixture.path().join("external"), &default).is_ok());
    }

    #[test]
    fn desk_official_home_cannot_be_used_as_an_extra_instance() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().join("desk");
        let default = fixture.path().join(".codex");
        assert!(validate_instance_directory(&root.join("codex-home"), &default).is_ok());
        for path in [&default, &default.join("sessions"), &fixture.path().to_owned()] {
            assert!(validate_instance_directory(path, &default).is_err());
        }
        assert!(!inherited_profile(&default, None, &root));
        for dir in ["codex-home", "instances/codex/a", "codex-temp-login/a"] {
            assert!(inherited_profile(&root.join(dir), None, &root));
        }
        let app = root.join("instances/codex-app-data/hash");
        assert!(inherited_profile(&fixture.path().join("custom"), Some(&app), &root));
    }

    #[cfg(unix)]
    #[test]
    fn desk_rejects_paths_redirected_into_upstream_profiles() {
        let fixture = tempfile::tempdir().unwrap();
        let old = fixture.path().join(".codex");
        fs::create_dir(&old).unwrap();
        let alias = fixture.path().join("alias");
        std::os::unix::fs::symlink(&old, &alias).unwrap();
        assert!(validate_desk_path(&alias).is_err());
        assert!(validate_desk_path(&alias.join("missing/subdirectory")).is_err());
        assert!(fs::read_dir(&old).unwrap().next().is_none());
    }
}
