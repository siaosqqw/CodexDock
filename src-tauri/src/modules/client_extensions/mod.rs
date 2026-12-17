//! CodexDock 受管实例的 MCP / Skills 扩展管理。
//!
//! 本模块只负责“发现目标客户端、解析共享 Skills 目录、聚合扩展条目”，
//! 具体的 MCP / Skills 读写分别位于 [`mcp_manager`] 与 [`skills_manager`]。
//! 所有磁盘与目录扫描逻辑都是同步的，Tauri 命令层会通过
//! `tauri::async_runtime::spawn_blocking` 在后台线程执行它们。

use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};

use crate::modules::{codex_instance, data_paths};

pub mod catalog;
mod config_file;
mod library;
pub mod mcp_manager;
pub mod reload;
pub mod skills_manager;

/// 进程内扩展配置写入互斥锁。
///
/// Serialize library and MCP read/modify/write transactions. Skill staging, hashing,
/// directory replacement and snapshot reads use separate paths without this lock.
pub(crate) fn with_extension_write_lock<T>(
    f: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    static WRITE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    let mutex = WRITE_LOCK.get_or_init(|| Mutex::new(()));
    let _guard = mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    f()
}

/// Codex 默认实例的目标 ID。
pub const CODEX_DEFAULT_TARGET_ID: &str = "codex:__default__";

/// 一个可被 MCP / Skills 管理覆盖的客户端目标。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionClientTarget {
    pub target_id: String,
    pub platform_key: String,
    pub display_name: String,
    pub is_instance: bool,
    pub is_default_instance: bool,
    pub detected: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read_error: Option<String>,
    pub supports_mcp: bool,
    pub mcp_read_only: bool,
    pub mcp_local_disable: bool,
    pub mcp_config_path: Option<String>,
    /// `Some("toml")` 或 `Some("json")`。
    pub mcp_format: Option<String>,
    pub supports_skills: bool,
    pub skills_read_only: bool,
    pub skills_dir_path: Option<String>,
    pub resolved_skills_dir_path: Option<String>,
    pub shared_skills_group_key: Option<String>,
    pub shared_skills_target_ids: Vec<String>,
    #[serde(default)]
    pub reads_agent_skills: bool,
}

/// 供发现逻辑与测试使用的 Codex 多开实例最小信息。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct CodexInstanceRoot {
    pub id: String,
    pub name: String,
    pub user_data_dir: String,
}

/// 默认目标使用官方 Codex 目录，其他目标只从 CodexDock 注册表读取。
pub(crate) fn discover_targets() -> Result<Vec<ExtensionClientTarget>, String> {
    let default = data_paths::default_codex_home();
    let instances = codex_instance::load_instance_store()?
        .instances
        .into_iter()
        .map(|i| CodexInstanceRoot {
            id: i.id,
            name: i.name,
            user_data_dir: i.user_data_dir,
        })
        .collect::<Vec<_>>();
    discover_targets_with_instance_roots(&default, &instances)
}

/// 配置文件和本机库不能重定向到其他客户端。Skills 根目录的共享链接另行校验。
fn private_path(path: PathBuf) -> Result<PathBuf, String> {
    data_paths::validate_desk_path(&path)?;
    unlinked_path(path)
}

fn unlinked_path(path: PathBuf) -> Result<PathBuf, String> {
    if path.is_symlink() {
        return Err(format!(
            "扩展管理不支持指向其他位置的链接：{}",
            path.display()
        ));
    }
    Ok(path)
}

fn discover_targets_with_instance_roots(
    default: &Path,
    instances: &[CodexInstanceRoot],
) -> Result<Vec<ExtensionClientTarget>, String> {
    if default != data_paths::default_codex_home() {
        data_paths::validate_desk_path(default)?;
    }
    let default_skills = default.join("skills");
    let default_can_share = !default.is_symlink() && !default_skills.is_symlink();
    // 升级前的多开可能仍共享旧的默认目录。只有登记为独立实例后才能继续共享。
    let legacy = data_paths::resolve_data_dir()?.join("codex-home");
    let legacy_skills = legacy.join("skills");
    let registered_legacy = instances.iter().any(|i| Path::new(&i.user_data_dir) == legacy)
        && !legacy.is_symlink() && !legacy_skills.is_symlink();
    let mut targets = Vec::with_capacity(instances.len() + 1);
    let target = |id: &str, name: &str, root: &Path| -> Result<ExtensionClientTarget, String> {
        unlinked_path(root.to_owned())?;
        let config = if id == CODEX_DEFAULT_TARGET_ID {
            unlinked_path(default_skills.clone())?;
            unlinked_path(root.join("config.toml"))?
        } else {
            private_path(root.join("config.toml"))?
        };
        let skills = root.join("skills");
        if skills.is_symlink() {
            let linked =
                fs::canonicalize(&skills).map_err(|e| format!("{}: {e}", skills.display()))?;
            let shares = |dir: &Path| fs::canonicalize(dir).is_ok_and(|path| path == linked);
            if !(default_can_share && shares(&default_skills)) && !(registered_legacy && shares(&legacy_skills)) {
                return Err(format!("技能目录没有链接到已登记的共享目录：{}", skills.display()));
            }
        }
        Ok(ExtensionClientTarget {
            target_id: id.to_owned(),
            platform_key: "codex".into(),
            display_name: name.to_owned(),
            is_instance: true,
            is_default_instance: id == CODEX_DEFAULT_TARGET_ID,
            read_error: None,
            detected: root.is_dir(),
            supports_mcp: true,
            mcp_read_only: false,
            mcp_local_disable: false,
            mcp_config_path: Some(config.to_string_lossy().into_owned()),
            mcp_format: Some("toml".into()),
            supports_skills: true,
            skills_read_only: false,
            skills_dir_path: Some(skills.to_string_lossy().into_owned()),
            resolved_skills_dir_path: None,
            shared_skills_group_key: None,
            shared_skills_target_ids: Vec::new(),
            reads_agent_skills: true,
        })
    };
    let mut add = |id: &str, name: &str, root: &Path| {
        // Keep the error in both inventories, without a readable or writable path.
        targets.push(target(id, name, root).unwrap_or_else(|error| ExtensionClientTarget {
            target_id: id.into(),
            platform_key: "codex".into(),
            display_name: name.into(),
            is_instance: true,
            is_default_instance: id == CODEX_DEFAULT_TARGET_ID,
            detected: true,
            read_error: Some(error),
            supports_mcp: false,
            mcp_read_only: true,
            mcp_local_disable: false,
            mcp_config_path: None,
            mcp_format: None,
            supports_skills: false,
            skills_read_only: true,
            skills_dir_path: None,
            resolved_skills_dir_path: None,
            shared_skills_group_key: None,
            shared_skills_target_ids: Vec::new(),
            reads_agent_skills: false,
        }));
    };
    add(CODEX_DEFAULT_TARGET_ID, "Codex", default);
    for instance in instances {
        add(&format!("codex:{}", instance.id), &instance.name, Path::new(&instance.user_data_dir));
    }
    apply_skills_sharing(&mut targets);
    Ok(targets)
}

fn apply_skills_sharing(targets: &mut [ExtensionClientTarget]) {
    for target in targets.iter_mut() {
        if !target.supports_skills {
            continue;
        }
        let Some(dir) = target.skills_dir_path.as_deref().map(PathBuf::from) else {
            continue;
        };
        let (resolved, key) = resolve_skills_dir(&dir);
        target.resolved_skills_dir_path = Some(resolved.to_string_lossy().into_owned());
        target.shared_skills_group_key = Some(key);
    }

    let mut groups = std::collections::HashMap::<String, Vec<String>>::new();
    for target in targets.iter() {
        let Some(key) = target.shared_skills_group_key.as_ref() else {
            continue;
        };
        groups
            .entry(key.clone())
            .or_default()
            .push(target.target_id.clone());
    }

    for target in targets.iter_mut() {
        let Some(key) = target.shared_skills_group_key.as_ref() else {
            continue;
        };
        if let Some(ids) = groups.get(key) {
            target.shared_skills_target_ids = ids.clone();
        }
    }
}

/// 解析 Skills 目录的物理路径与分组键。
fn resolve_skills_dir(dir: &Path) -> (PathBuf, String) {
    if let Ok(canonical) = fs::canonicalize(dir) {
        let key = normalize_group_key(&canonical);
        return (canonical, key);
    }
    if let Ok(link) = fs::read_link(dir) {
        let target = if link.is_absolute() {
            link
        } else {
            dir.parent()
                .map(|parent| parent.join(&link))
                .unwrap_or(link)
        };
        if let Ok(canonical) = fs::canonicalize(&target) {
            let key = normalize_group_key(&canonical);
            return (canonical, key);
        }
        let normalized = lexical_normalize(&target);
        let key = normalize_group_key(&normalized);
        return (normalized, key);
    }
    let normalized = lexical_normalize(dir);
    let key = normalize_group_key(&normalized);
    (normalized, key)
}

fn normalize_group_key(path: &Path) -> String {
    #[cfg(windows)]
    {
        return path.to_string_lossy().replace('\\', "/").to_lowercase();
    }
    #[cfg(not(windows))]
    {
        path.to_string_lossy().into_owned()
    }
}

/// 词法规范化路径（不访问磁盘），用于目录暂不存在或悬空软链接时。
pub(crate) fn lexical_normalize(path: &Path) -> PathBuf {
    let mut result = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                result.pop();
            }
            Component::RootDir | Component::Prefix(_) => result.push(component.as_os_str()),
            Component::Normal(part) => result.push(part),
        }
    }
    result
}

#[cfg(all(test, unix))]
#[test]
fn isolated_matrix_roundtrip() {
    // Do not change HOME in the parallel test runner. Spawn this one test with
    // a synthetic HOME and CodexDock storage and exercise the production paths.
    const KEY: &str = "COCKPIT_MATRIX_TEST_ROOT";
    let Some(root) = std::env::var_os(KEY) else {
        let dir = tempfile::tempdir().unwrap();
        let mut command = std::process::Command::new(std::env::current_exe().unwrap());
        let result = command
            .args([
                "--exact",
                "modules::client_extensions::isolated_matrix_roundtrip",
                "--nocapture",
            ])
            .env_clear()
            .env(KEY, dir.path())
            .env("HOME", dir.path())
            .env("CODEX_DESK_DATA_DIR", dir.path().join(".test"))
            .env("CODEX_HOME", dir.path().join(".codex"))
            .output()
            .unwrap();
        assert!(
            result.status.success() && String::from_utf8_lossy(&result.stdout).contains("1 passed"),
            "{} {}",
            String::from_utf8_lossy(&result.stdout),
            String::from_utf8_lossy(&result.stderr)
        );
        return;
    };
    let home = PathBuf::from(root);
    assert_eq!(dirs::home_dir().unwrap(), home);
    assert!(library::root().unwrap().starts_with(&home));
    let official = home.join(".codex");
    fs::create_dir_all(official.join("skills/official-only")).unwrap();
    fs::write(official.join("skills/official-only/SKILL.md"), "# Private").unwrap();
    fs::write(
        official.join("config.toml"),
        "[mcp_servers.private]\ncommand='private'\n",
    )
    .unwrap();
    let mut store = codex_instance::load_instance_store().unwrap();
    store.instances.push(
        serde_json::from_value(serde_json::json!({
            "id": "second", "name": "Second", "userDataDir": home.join("test-instance"),
            "extraArgs": "", "createdAt": 1
        }))
        .unwrap(),
    );
    crate::modules::instance_store::save_instance_store(
        &crate::modules::account::get_data_dir()
            .unwrap()
            .join("codex_instances.json"),
        "codex_instances.json",
        &store,
    )
    .unwrap();
    let id = "fixture-local";
    let mut spec = mcp_manager::McpServerSpec::default();
    spec.command = Some("fixture-never-run".into());
    spec.env.insert("TEST".into(), "sample".into());
    let mcp = mcp_manager::save_mcp_library(mcp_manager::SaveMcpLibraryRequest {
        server_id: id.into(),
        spec: spec.clone(),
        create: true,
    })
    .unwrap();
    assert!(mcp
        .entries
        .iter()
        .any(|entry| entry.in_library && entry.server_id == id));
    assert!(mcp.changed_target_ids.is_empty());
    let clients = vec![CODEX_DEFAULT_TARGET_ID.to_owned(), "codex:second".into()];
    assert_eq!(
        mcp.targets.iter().map(|t| &t.target_id).collect::<Vec<_>>(),
        clients.iter().collect::<Vec<_>>()
    );
    assert_eq!(
        mcp.targets[0].mcp_config_path.as_deref(),
        official.join("config.toml").to_str()
    );
    assert!(mcp.entries.iter().any(|entry| entry.server_id == "private"));
    assert!(skills_manager::build_snapshot()
        .unwrap()
        .entries
        .iter()
        .any(|entry| entry.skill_id == "official-only"));
    let mcp = mcp_manager::sync_mcp(vec![mcp_manager::SyncMcpRequest {
        server_id: id.into(),
        spec,
        target_ids: clients.clone(),
        from_library: true,
        enable_only: true,
    }])
    .unwrap();
    assert!(mcp.sync_errors.is_empty(), "{:?}", mcp.sync_errors);
    assert_eq!(mcp.changed_target_ids, clients.iter().cloned().collect());
    assert_eq!(
        mcp.entries
            .iter()
            .find(|e| e.server_id == id)
            .unwrap()
            .placements
            .len(),
        2
    );
    for enable in [false, true] {
        let view = mcp_manager::toggle_mcp(mcp_manager::ToggleMcpTargetRequest {
            target_id: "codex:second".into(),
            server_id: id.into(),
            enabled: enable,
        })
        .unwrap();
        assert_eq!(
            view.changed_target_ids,
            ["codex:second".to_owned()].into_iter().collect()
        );
        let row = view.entries.iter().find(|e| e.server_id == id).unwrap();
        assert!(row
            .placements
            .iter()
            .all(|p| p.enabled == (enable || p.target_id != "codex:second")));
    }
    let mcp = mcp_manager::remove_mcp(mcp_manager::RemoveMcpTargetsRequest {
        server_id: id.into(),
        target_ids: clients.clone(),
    })
    .unwrap();
    assert!(mcp.sync_errors.is_empty());
    assert!(mcp_manager::remove_mcp_library(id)
        .unwrap()
        .entries
        .iter()
        .all(|e| e.server_id != id));
    let local = home.join(id);
    fs::create_dir(&local).unwrap();
    fs::write(local.join("SKILL.md"), "# Fixture").unwrap();
    let view = skills_manager::import_skill_directory(&local).unwrap();
    assert!(view
        .entries
        .iter()
        .any(|e| e.skill_id == id && e.in_library));
    let view = skills_manager::sync_skill(vec![skills_manager::SyncSkillRequest {
        skill_id: id.into(),
        source_target_id: Some(library::SOURCE_ID.into()),
        target_ids: clients.clone(),
        install_only: true,
    }])
    .unwrap();
    assert!(view.sync_errors.is_empty(), "{:?}", view.sync_errors);
    assert_eq!(
        view.entries
            .iter()
            .find(|e| e.skill_id == id)
            .unwrap()
            .placements
            .len(),
        2
    );
    let docs = skills_manager::skill_detail(id.into(), Some("codex:second".into())).unwrap();
    assert_eq!(docs.skill_md_content, "# Fixture");
    let view = skills_manager::remove_library_skill(id).unwrap();
    assert!(view
        .entries
        .iter()
        .any(|e| e.skill_id == id && !e.in_library));
    let view = skills_manager::remove_skill(skills_manager::RemoveSkillTargetsRequest {
        skill_id: id.into(),
        target_ids: clients,
    })
    .unwrap();
    assert!(view.sync_errors.is_empty());
    assert!(view.entries.iter().all(|e| e.skill_id != id));
    assert_eq!(
        fs::read_to_string(local.join("SKILL.md")).unwrap(),
        "# Fixture"
    );
    let config = fs::read_to_string(official.join("config.toml")).unwrap();
    assert!(config.contains("[mcp_servers.private]\ncommand='private'"));
    assert!(!config.contains(id));
    assert!(!official.join("skills").join(id).exists());
    assert_eq!(
        fs::read_to_string(official.join("skills/official-only/SKILL.md")).unwrap(),
        "# Private"
    );

    let shared_skill = home.join(".agents/skills/shared-read-only");
    fs::create_dir_all(&shared_skill).unwrap();
    fs::write(shared_skill.join("SKILL.md"), "# Shared").unwrap();
    let view = skills_manager::build_snapshot().unwrap();
    let row = view.entries.iter().find(|entry| entry.skill_id == "shared-read-only").unwrap();
    assert!(view.targets.iter().any(|t| t.target_id == "agents" && t.skills_read_only));
    assert!(row.placements.iter().any(|p| p.target_id == CODEX_DEFAULT_TARGET_ID
        && p.inherited_from.as_deref() == Some("agents")));
    assert!(!official.join("skills/shared-read-only").exists());

    use std::os::unix::fs::symlink;
    let legacy = data_paths::resolve_data_dir().unwrap().join("codex-home");
    let shared = home.join("test-instance/skills");
    fs::remove_dir(&shared).unwrap();
    fs::create_dir_all(legacy.join("skills")).unwrap();
    symlink(legacy.join("skills"), &shared).unwrap();
    let mut roots = vec![CodexInstanceRoot {
        id: "second".into(),
        name: "Second".into(),
        user_data_dir: home.join("test-instance").to_string_lossy().into_owned(),
    }];
    let isolated = discover_targets_with_instance_roots(&official, &roots).unwrap();
    assert!(isolated[0].supports_mcp && isolated[0].supports_skills);
    assert!(isolated[1].read_error.as_ref().unwrap().contains("已登记"));
    assert!(!isolated[1].supports_mcp && !isolated[1].supports_skills);
    assert!(isolated[1].mcp_config_path.is_none() && isolated[1].resolved_skills_dir_path.is_none());
    roots.push(CodexInstanceRoot {
        id: "legacy".into(),
        name: "Legacy".into(),
        user_data_dir: legacy.to_string_lossy().into_owned(),
    });
    let targets = discover_targets_with_instance_roots(&official, &roots).unwrap();
    assert_eq!(targets[1].shared_skills_group_key, targets[2].shared_skills_group_key);
    assert_ne!(targets[1].shared_skills_group_key, targets[0].shared_skills_group_key);
    fs::remove_file(&shared).unwrap();
    symlink(official.join("skills"), &shared).unwrap();
    let targets = discover_targets_with_instance_roots(&official, &roots).unwrap();
    assert_eq!(targets[1].shared_skills_group_key, targets[0].shared_skills_group_key);
    fs::remove_file(official.join("config.toml")).unwrap();
    symlink(legacy.join("config.toml"), official.join("config.toml")).unwrap();
    let targets = discover_targets_with_instance_roots(&official, &roots).unwrap();
    assert!(targets[0].read_error.is_some() && targets[0].mcp_config_path.is_none());
    assert!(targets[2].supports_mcp);
}

#[cfg(all(test, unix))]
#[test]
fn rejects_external_extension_paths() {
    use std::os::unix::fs::symlink;
    let home = tempfile::tempdir().unwrap();
    let managed = home.path().join("codex-home");
    let official = home.path().join(".codex");
    fs::create_dir_all(official.join("skills")).unwrap();
    fs::create_dir(&managed).unwrap();
    fs::write(official.join("config.toml"), "# private").unwrap();
    assert!(discover_targets_with_instance_roots(&official, &[]).is_err());
    assert!(discover_targets_with_instance_roots(Path::new("relative"), &[]).is_err());
    symlink(official.join("config.toml"), managed.join("config.toml")).unwrap();
    let isolated = discover_targets_with_instance_roots(&managed, &[]).unwrap();
    assert!(isolated[0].read_error.is_some() && isolated[0].skills_dir_path.is_none());
    fs::remove_file(managed.join("config.toml")).unwrap();
    symlink(official.join("skills"), managed.join("skills")).unwrap();
    let isolated = discover_targets_with_instance_roots(&managed, &[]).unwrap();
    assert!(isolated[0].read_error.is_some() && isolated[0].skills_dir_path.is_none());
    fs::remove_file(managed.join("skills")).unwrap();
    fs::create_dir(managed.join("skills")).unwrap();
    fs::create_dir(official.join("skills/private")).unwrap();
    fs::write(official.join("skills/private/SKILL.md"), "# private").unwrap();
    symlink(
        official.join("skills/private"),
        managed.join("skills/linked"),
    )
    .unwrap();
    fs::create_dir(managed.join("skills/linked-doc")).unwrap();
    symlink(
        official.join("skills/private/SKILL.md"),
        managed.join("skills/linked-doc/SKILL.md"),
    )
    .unwrap();
    let mut targets = discover_targets_with_instance_roots(&managed, &[]).unwrap();
    let rows = skills_manager::collect_skill_entries(&mut targets, &mut Vec::new());
    assert!(rows.iter().all(|entry| entry.is_builtin));
    for id in ["linked", "linked-doc"] {
        assert!(skills_manager::skill_detail_for_targets(
            id,
            Some(CODEX_DEFAULT_TARGET_ID),
            &targets
        )
        .is_err());
    }
}
