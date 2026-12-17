//! System and plugin skills are read-only sources, never deployment targets.
//! Only inspect known paths below managed Codex homes, without following links.
use crate::modules::client_extensions::{self, ExtensionClientTarget};
use std::{
    collections::HashSet,
    fs, io,
    path::{Path, PathBuf},
};

pub(super) fn discover_targets() -> Result<(Vec<ExtensionClientTarget>, Vec<String>), String> {
    let mut targets = client_extensions::discover_targets()?;
    let mut warnings = targets.iter().filter_map(|t| {
        t.read_error.as_ref().map(|e| format!("{}: {e}", t.display_name))
    }).collect::<Vec<_>>();
    if let Some(home) = dirs::home_dir() {
        let agents = home.join(".agents");
        let shared = agents.join("skills");
        if directory(&agents, &mut warnings) && directory(&shared, &mut warnings) {
            let mut target = source("agents", "~/.agents/skills".into(), shared);
            target.target_id = "agents".into();
            client_extensions::apply_skills_sharing(std::slice::from_mut(&mut target));
            targets.push(target);
        }
    }
    let sources = read_only_sources(&targets, &mut warnings);
    targets.extend(sources);
    Ok((targets, warnings))
}

fn directory(path: &Path, warnings: &mut Vec<String>) -> bool {
    match fs::symlink_metadata(path) {
        Ok(metadata) => metadata.is_dir(),
        Err(e) if e.kind() == io::ErrorKind::NotFound => false,
        Err(e) => {
            warnings.push(format!("{}: {e}", path.display()));
            false
        }
    }
}

fn read_only_sources(
    targets: &[ExtensionClientTarget],
    warnings: &mut Vec<String>,
) -> Vec<ExtensionClientTarget> {
    let mut visited = HashSet::new();
    let mut sources = vec![];
    for target in targets
        .iter()
        .filter(|t| t.detected && t.platform_key == "codex")
    {
        let Some(home) = target
            .skills_dir_path
            .as_deref()
            .and_then(|p| Path::new(p).parent())
        else {
            continue;
        };
        if !directory(home, warnings) {
            continue;
        }
        let home = match home.canonicalize() {
            Ok(path) => path,
            Err(e) => {
                warnings.push(format!("{}: {e}", home.display()));
                continue;
            }
        };
        if home.components().any(|part| part.as_os_str() == ".agents")
            || !visited.insert(home.clone())
        {
            continue;
        }
        // A shared skills symlink is already covered by the default instance.
        let skills = home.join("skills");
        let system = skills.join(".system");
        if directory(&skills, warnings) && directory(&system, warnings) {
            sources.push(source("codex_system", target.display_name.clone(), system));
        }
        let plugins = home.join("plugins");
        let root = plugins.join("cache");
        if !directory(&plugins, warnings) || !directory(&root, warnings) {
            continue;
        }
        let mut layer = vec![root.clone()];
        // <marketplace>/<package>/<version>/skills, not an arbitrary recursive search.
        for _ in 0..3 {
            let mut children = Vec::new();
            for dir in layer {
                let items = match fs::read_dir(&dir) {
                    Ok(items) => items,
                    Err(e) => {
                        warnings.push(format!("{}: {e}", dir.display()));
                        continue;
                    }
                };
                for item in items {
                    match item {
                        Ok(entry)
                            if !entry.file_name().to_string_lossy().starts_with('.')
                                && directory(&entry.path(), warnings) =>
                        {
                            children.push(entry.path())
                        }
                        Ok(_) => {}
                        Err(e) => warnings.push(format!("{}: {e}", dir.display())),
                    }
                }
            }
            layer = children;
        }
        layer.sort();
        for path in layer {
            let dir = path.join("skills");
            if directory(&dir, warnings) {
                let package = path.strip_prefix(&root).expect("child of plugin cache");
                let label = format!("{} · {}", target.display_name, package.display());
                sources.push(source("plugin_cache", label, dir));
            }
        }
    }
    client_extensions::apply_skills_sharing(&mut sources);
    sources
}

fn source(key: &str, display_name: String, dir: PathBuf) -> ExtensionClientTarget {
    ExtensionClientTarget {
        target_id: format!("{key}:{}", dir.display()),
        platform_key: key.into(),
        display_name,
        is_instance: false,
        is_default_instance: false,
        detected: true,
        read_error: None,
        supports_mcp: false,
        mcp_read_only: true,
        mcp_local_disable: false,
        mcp_config_path: None,
        mcp_format: None,
        supports_skills: true,
        skills_read_only: true,
        skills_dir_path: Some(dir.to_string_lossy().into_owned()),
        resolved_skills_dir_path: None,
        shared_skills_group_key: None,
        shared_skills_target_ids: vec![],
        reads_agent_skills: false,
    }
}

#[cfg(test)]
mod tests {
    use super::super::{
        collect_skill_entries, remove_skill_from_targets, skill_detail_for_targets,
        sync_skill_to_targets, RemoveSkillTargetsRequest, SyncSkillRequest, BUILTIN_SKILL_ID,
    };
    use super::*;
    use client_extensions::{discover_targets_with_instance_roots, CodexInstanceRoot};
    use std::collections::BTreeSet;

    #[test]
    fn managed_system_and_plugin_skills_are_read_only() {
        let temp = tempfile::tempdir().unwrap();
        let default = temp.path().join("default");
        let second = temp.path().join("second");
        for home in [&default, &second] {
            for path in [
                "skills/.system/system",
                "plugins/cache/store/pkg/1.0/skills/plugin",
            ] {
                let dir = home.join(path);
                fs::create_dir_all(&dir).unwrap();
                fs::write(dir.join("SKILL.md"), path).unwrap();
            }
            fs::create_dir_all(home.join("plugins/cache/store/pkg/1.0/nested/skills")).unwrap();
        }
        let mut clients = discover_targets_with_instance_roots(
            &default,
            &[CodexInstanceRoot {
                id: "second".into(),
                name: "Second".into(),
                user_data_dir: second.to_string_lossy().into_owned(),
            }],
        )
        .unwrap();
        clients.push(clients[0].clone());
        let mut warnings = vec![];
        let mut targets = read_only_sources(&clients, &mut warnings);
        assert_eq!(targets.len(), 4);
        let entries = collect_skill_entries(&mut targets, &mut warnings);
        assert!(warnings.is_empty(), "{warnings:?}");
        for id in ["system", "plugin"] {
            let row = entries.iter().find(|e| e.skill_id == id).unwrap();
            assert_eq!(row.placements.len(), 2);
            for site in &row.placements {
                let ids = vec![site.target_id.clone()];
                let mut changed = BTreeSet::new();
                let failed = sync_skill_to_targets(
                    &SyncSkillRequest {
                        skill_id: BUILTIN_SKILL_ID.into(),
                        source_target_id: None,
                        target_ids: ids.clone(),
                        install_only: false,
                    },
                    &targets,
                    &mut warnings,
                    &mut changed,
                )
                .unwrap();
                assert_eq!(failed.len(), 1);
                let failed = remove_skill_from_targets(
                    &RemoveSkillTargetsRequest {
                        skill_id: id.into(),
                        target_ids: ids,
                    },
                    &targets,
                    &mut changed,
                )
                .unwrap();
                assert_eq!(failed.len(), 1);
                assert!(changed.is_empty());
                let detail = skill_detail_for_targets(id, Some(&site.target_id), &targets).unwrap();
                assert!(detail.skill_md_content.ends_with(id));
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn linked_plugin_and_system_directories_are_not_sources() {
        use std::os::unix::fs::symlink;
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("managed");
        let outside = temp.path().join(".codex");
        fs::create_dir_all(outside.join("plugins/cache/store/pkg/1.0/skills/demo")).unwrap();
        fs::create_dir_all(outside.join("skills/.system/demo")).unwrap();
        fs::create_dir_all(home.join("skills")).unwrap();
        symlink(outside.join("skills/.system"), home.join("skills/.system")).unwrap();
        let clients = discover_targets_with_instance_roots(&home, &[]).unwrap();
        for part in [
            "plugins",
            "plugins/cache",
            "plugins/cache/store",
            "plugins/cache/store/pkg/1.0/skills",
        ] {
            let link = home.join(part);
            fs::create_dir_all(link.parent().unwrap()).unwrap();
            symlink(outside.join(part), &link).unwrap();
            assert!(
                read_only_sources(&clients, &mut vec![]).is_empty(),
                "{part}"
            );
            fs::remove_file(link).unwrap();
        }
    }
}
