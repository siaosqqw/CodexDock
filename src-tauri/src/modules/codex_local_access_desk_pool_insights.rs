// A dedicated ACP launch profile has its own authorization and scheduler.
fn desk_pool_independent_acp_key(key: &CodexLocalAccessApiKey) -> bool {
    key.workbuddy_delegate.as_ref().is_some_and(|profile| {
        profile
            .provider_account_id
            .starts_with(ANTIGRAVITY_ACP_SOURCE_PREFIX)
            || profile
                .provider_account_id
                .starts_with(WORKBUDDY_ACP_SOURCE_PREFIX)
    })
}

// A disabled Key retains its grants so re-enabling it cannot silently resume a member.
fn desk_pool_has_shared_grant(collection: &CodexLocalAccessCollection, id: &String) -> bool {
    collection.account_ids.contains(id)
        || collection
            .account_pools
            .iter()
            .any(|pool| pool.account_ids.contains(id))
        || collection.api_keys.iter().any(|key| {
            !desk_pool_independent_acp_key(key)
                && ((key.account_pool_id.is_none()
                    && !api_key_inherits_account_pool(key)
                    && key.account_ids.contains(id))
                    || key
                        .model_routing
                        .iter()
                        .flat_map(|model| &model.routes)
                        .any(|route| route.provider_account_id == *id))
        })
}

fn desk_pool_prune_pauses(collection: &mut CodexLocalAccessCollection) -> bool {
    let mut paused = std::mem::take(&mut collection.paused_account_ids);
    let before = paused.len();
    paused.retain(|id| desk_pool_has_shared_grant(collection, id));
    collection
        .manual_paused_account_ids
        .retain(|id| paused.contains(id));
    collection.paused_account_ids = paused;
    before != collection.paused_account_ids.len()
}

// Delete only from the latest existing configuration under the ordinary writer lock.
// A missing service and a repeated deletion both leave the file untouched.
fn remove_deleted_pool_members_at_path(
    path: &Path,
    remove_ids: &HashSet<String>,
) -> Result<Option<(CodexLocalAccessCollection, Vec<String>)>, String> {
    let mut published = None;
    crate::modules::atomic_write::update_existing_string_atomic(path, usize::MAX, |raw| {
        let mut collection: CodexLocalAccessCollection =
            serde_json::from_str(raw).map_err(|error| format!("读取账号池配置失败: {error}"))?;
        let removed = collection
            .account_ids
            .iter()
            .filter(|id| remove_ids.contains(*id))
            .cloned()
            .collect::<Vec<_>>();
        if !remove_deleted_pool_references(&mut collection, remove_ids)? {
            return Ok(None);
        }
        prune_account_quota_floors(&mut collection);
        prune_account_speeds(&mut collection);
        prune_account_concurrency_limits(&mut collection);
        prune_multi_agent_references(&mut collection);
        collection.updated_at = now_ms().max(collection.updated_at);
        let raw = serde_json::to_string_pretty(&collection)
            .map_err(|error| format!("保存账号池配置失败: {error}"))?;
        published = Some((collection, removed));
        Ok(Some(raw))
    })?;
    Ok(published)
}

// paused_account_ids is read by every gateway path and older versions. Only
// entries owned by this action can be resumed from the batch control.
fn desk_pool_change_pause(
    collection: &mut CodexLocalAccessCollection,
    ids: Vec<String>,
    paused: bool,
    expected_revision: u64,
    expected_pool_revision: u64,
    expected_updated_at: i64,
) -> Result<(), String> {
    if collection.chatgpt_plan_service_revision != expected_revision
        || collection.account_pool_revision != expected_pool_revision
        || collection.updated_at != expected_updated_at
    {
        return Err("账号池或路由已变化，请刷新并重新预览".into());
    }
    let ids = normalize_account_id_list(ids);
    if ids.is_empty()
        || ids.iter().any(|id| {
            (if paused {
                !collection.account_ids.contains(id)
            } else {
                !desk_pool_has_shared_grant(collection, id)
            }) || id.starts_with(codex_account::CHATGPT_PLAN_ACCOUNT_PREFIX)
                || paused == service_account_paused(collection, id)
                || (!paused && !collection.manual_paused_account_ids.contains(id))
        })
    {
        return Err("请选择仍可执行此操作的默认池成员，授权保护暂停请先核对授权".into());
    }
    collection.chatgpt_plan_service_revision = expected_revision
        .checked_add(1)
        .ok_or("CHATGPT_PLAN_SERVICE_CHANGED")?;
    if paused {
        collection.paused_account_ids.extend(ids.iter().cloned());
        collection.manual_paused_account_ids.extend(ids);
    } else {
        collection.paused_account_ids.retain(|id| !ids.contains(id));
        collection
            .manual_paused_account_ids
            .retain(|id| !ids.contains(id));
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn desk_pool_pause_members(
    account_ids: Vec<String>,
    paused: bool,
    expected_revision: u64,
    expected_pool_revision: u64,
    expected_updated_at: i64,
) -> Result<CodexLocalAccessState, String> {
    let _guard = image_configuration_update_lock().lock().await;
    change_named_account_pools(move |collection| {
        desk_pool_change_pause(
            collection,
            account_ids,
            paused,
            expected_revision,
            expected_pool_revision,
            expected_updated_at,
        )
    })
    .await
}

#[cfg(test)]
mod desk_pool_insights_tests {
    use super::*;

    fn members() -> CodexLocalAccessCollection {
        serde_json::from_value(json!({
            "enabled": true, "port": 1455, "apiKey": "fixture",
            "accountIds": ["a", "b", "protected"], "pausedAccountIds": ["protected"],
            "createdAt": 1, "updatedAt": 1,
            "apiKeys": [{"id":"test","key":"fixture","label":"test","accountIds":["a"],
                "inheritAccountPool":false}]
        }))
        .unwrap()
    }

    fn shared_member() -> CodexLocalAccessCollection {
        let mut service = members();
        upsert_named_account_pool(&mut service, None, "shared", vec!["a".into()]).unwrap();
        let pool = service.account_pools[0].id.clone();
        add_key_with_named_account_pool(&mut service, Some("shared"), &pool).unwrap();
        let key = &mut service.api_keys[1];
        key.priority_account_ids = vec!["a".into()];
        key.preferred_account_id = Some("a".into());
        service
    }

    #[test]
    fn desk_pool_default_removal_keeps_named_grants_and_priority_until_permanent_deletion() {
        let mut service = shared_member();
        let removed = HashSet::from(["a".to_owned()]);
        assert!(remove_account_refs_from_collection(&mut service, &removed));
        assert_eq!(native_scoped_account_ids(&service, None), ["b"]);
        assert!(native_scoped_account_ids(&service, Some(&service.api_keys[0])).is_empty());
        let named = &service.api_keys[1];
        assert_eq!(native_scoped_account_ids(&service, Some(named)), ["a"]);
        assert_eq!(named.priority_account_ids, ["a"]);
        assert_eq!(named.preferred_account_id.as_deref(), Some("a"));
        assert!(remove_deleted_pool_references(&mut service, &removed).unwrap());
        normalize_collection_api_keys(&mut service);
        assert_eq!(service.account_pool_revision, 1);
        assert!(service.account_pools[0].account_ids.is_empty());
        let named = &service.api_keys[1];
        assert!(native_scoped_account_ids(&service, Some(named)).is_empty());
        assert!(named.priority_account_ids.is_empty());
        assert!(named.preferred_account_id.is_none());
        assert!(!remove_deleted_pool_references(&mut service, &removed).unwrap());
    }

    #[test]
    fn desk_pool_default_removal_does_not_resume_a_paused_named_account() {
        let mut service = shared_member();
        desk_pool_change_pause(&mut service, vec!["a".into()], true, 0, 0, 1).unwrap();
        remove_account_refs_from_collection(&mut service, &HashSet::from(["a".to_owned()]));
        assert!(native_scoped_account_ids(&service, Some(&service.api_keys[1])).is_empty());
        desk_pool_change_pause(&mut service, vec!["a".into()], false, 1, 0, 1).unwrap();
        assert_eq!(
            native_scoped_account_ids(&service, Some(&service.api_keys[1])),
            ["a"]
        );
    }

    #[test]
    fn desk_pool_permanent_deletion_commits_after_same_revision_priority_and_pool_edit() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("service.json");
        let mut original = shared_member();
        original.account_pool_revision = 12;
        let removed = HashSet::from(["a".to_owned()]);
        assert!(remove_deleted_pool_members_at_path(&path, &removed)
            .unwrap()
            .is_none());
        assert!(!path.exists());
        save_collection_to_path(&path, &original).unwrap();
        // Both users started at revision 12. The other edit wins the writer lock first.
        let pool = original.account_pools[0].id.clone();
        let key = original.api_keys[1].id.clone();
        let edit = save_named_pool_settings_at_path(&path, &original, |c| {
            upsert_named_account_pool(c, Some(&pool), "edited", vec!["a".into(), "b".into()])?;
            apply_named_account_pool_scopes(c);
            apply_account_priority(c, &key, vec!["b".into()], true)
        })
        .unwrap();
        assert_eq!(edit.account_pool_revision, 13);
        let (published, ids) = remove_deleted_pool_members_at_path(&path, &removed)
            .unwrap()
            .unwrap();
        assert_eq!(ids, ["a"]);
        let disk = load_collection_from_path(&path).unwrap().unwrap();
        for c in [&published, &disk] {
            assert_eq!(c.account_pool_revision, 14);
            assert_eq!(c.account_pools[0].label, "edited");
            assert_eq!(c.account_pools[0].account_ids, ["b"]);
            assert_eq!(c.api_keys[1].account_ids, ["b"]);
            assert_eq!(c.api_keys[1].priority_account_ids, ["b"]);
        }
        assert!(save_collection_to_path(&path, &edit).is_err());
        let before = std::fs::read(&path).unwrap();
        assert!(remove_deleted_pool_members_at_path(&path, &removed)
            .unwrap()
            .is_none());
        assert_eq!(std::fs::read(&path).unwrap(), before);
    }

    #[test]
    fn desk_pool_two_permanent_deletions_from_same_revision_do_not_restore_each_other() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("service.json");
        let mut initial = shared_member();
        initial.account_pools[0].account_ids.push("b".into());
        apply_named_account_pool_scopes(&mut initial);
        save_collection_to_path(&path, &initial).unwrap();
        let requests = initial.account_pools[0].account_ids.clone();
        for id in requests {
            remove_deleted_pool_members_at_path(&path, &HashSet::from([id]))
                .unwrap()
                .unwrap();
        }
        let disk = load_collection_from_path(&path).unwrap().unwrap();
        assert_eq!(
            disk.account_pool_revision,
            initial.account_pool_revision + 2
        );
        assert_eq!(disk.account_ids, ["protected"]);
        assert!(disk.account_pools[0].account_ids.is_empty());
        assert!(disk.api_keys[1].account_ids.is_empty());
    }

    #[test]
    fn desk_pool_direct_route_stays_paused_after_default_removal_and_reload() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("service.json");
        let mut service = members();
        service.api_keys[0].model_routing = Some(serde_json::from_value(json!({
            "defaultRoute":"oauth", "failurePolicy":"strict",
            "routes":[{"id":"one","namespace":"direct","providerAccountId":"a",
                "providerGateway":{"baseUrl":"https://example.invalid","apiKey":"fixture","upstreamModel":"test"}}]
        })).unwrap());
        desk_pool_change_pause(&mut service, vec!["a".into()], true, 0, 0, 1).unwrap();
        save_collection_to_path(&path, &service).unwrap();
        let ids = HashSet::from(["a".to_owned()]);
        remove_account_refs_from_collection(&mut service, &ids);
        save_collection_to_path(&path, &service).unwrap();
        let mut disk = load_collection_from_path(&path).unwrap().unwrap();
        for c in [&service, &disk] {
            let route = native_model_route_plan(c, Some(&c.api_keys[0]), "direct/test").unwrap();
            assert!(route.account_ids.is_empty());
            assert_eq!(route.paused_ids, ["a"]);
            assert_eq!(c.manual_paused_account_ids, ["a"]);
        }
        desk_pool_change_pause(&mut disk, vec!["a".into()], false, 1, 0, 1).unwrap();
        assert_eq!(
            native_model_route_plan(&disk, Some(&disk.api_keys[0]), "direct/test")
                .unwrap()
                .account_ids,
            ["a"]
        );
        assert!(desk_pool_change_pause(&mut disk, vec!["a".into()], true, 2, 0, 1).is_err());
        let (deleted, _) = remove_deleted_pool_members_at_path(&path, &ids)
            .unwrap()
            .unwrap();
        assert!(deleted.manual_paused_account_ids.is_empty());
        assert!(
            native_model_route_plan(&deleted, Some(&deleted.api_keys[0]), "direct/test").is_err()
        );
    }

    #[test]
    fn desk_pool_detached_explicit_key_can_resume_only_an_existing_manual_pause() {
        let mut service = shared_member();
        desk_pool_change_pause(&mut service, vec!["a".into()], true, 0, 0, 1).unwrap();
        remove_account_refs_from_collection(&mut service, &HashSet::from(["a".to_owned()]));
        let pool = service.account_pools[0].id.clone();
        delete_named_account_pool(&mut service, &pool).unwrap();
        assert!(!desk_pool_prune_pauses(&mut service));
        assert!(native_scoped_account_ids(&service, Some(&service.api_keys[1])).is_empty());
        desk_pool_change_pause(&mut service, vec!["a".into()], false, 1, 0, 1).unwrap();
        assert_eq!(
            native_scoped_account_ids(&service, Some(&service.api_keys[1])),
            ["a"]
        );
        assert!(desk_pool_change_pause(&mut service, vec!["a".into()], true, 2, 0, 1).is_err());
    }

    #[test]
    fn desk_pool_independent_acp_launch_is_not_a_shared_pause_grant() {
        let mut service = members();
        let id = "workbuddy-oauth:fixture".to_string();
        service.api_keys[0].workbuddy_delegate = Some(serde_json::from_value(json!({
            "providerAccountId":id, "modelId":"one","publicModel":"wb/one","reasoningEffort":"medium"
        })).unwrap());
        service.api_keys[0].account_ids = vec![id.clone()];
        service.paused_account_ids.push(id.clone());
        service.manual_paused_account_ids.push(id.clone());
        assert!(desk_pool_change_pause(&mut service, vec![id.clone()], false, 0, 0, 1).is_err());
        assert!(desk_pool_prune_pauses(&mut service));
        assert_eq!(service.api_keys[0].account_ids, [id]);
    }

    #[test]
    fn desk_pool_manual_pause_persists_and_resumes_without_changing_grants() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("service.json");
        let first = members();
        let next = save_named_pool_settings_at_path(&path, &first, |c| {
            desk_pool_change_pause(c, vec!["a".into(), "a".into()], true, 0, 0, 1)
        })
        .unwrap();
        assert_eq!(next.chatgpt_plan_service_revision, 1);
        assert_eq!(next.account_pool_revision, 1);
        assert_eq!(next.manual_paused_account_ids, ["a"]);
        assert!(save_collection_to_path(&path, &first).is_err());
        let restored: CodexLocalAccessCollection =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(restored.api_keys[0].account_ids, ["a"]);
        assert_eq!(
            active_service_account_ids(&restored, restored.account_ids.clone()),
            ["b"]
        );
        let resumed = save_named_pool_settings_at_path(&path, &restored, |c| {
            desk_pool_change_pause(c, vec!["a".into()], false, 1, 1, next.updated_at)
        })
        .unwrap();
        assert_eq!(resumed.paused_account_ids, ["protected"]);
        assert!(resumed.manual_paused_account_ids.is_empty());
        assert_eq!(resumed.account_ids, first.account_ids);
        assert_eq!(resumed.api_keys[0].account_ids, ["a"]);
    }

    #[test]
    fn desk_pool_batch_rejects_stale_or_unsafe_changes_atomically() {
        let mut service = members();
        for (ids, paused, revision, pool, updated) in [
            (vec!["a", "missing"], true, 0, 0, 1),
            (vec!["a"], true, 1, 0, 1),
            (vec!["a"], true, 0, 1, 1),
            (vec!["a"], true, 0, 0, 2),
            (vec!["protected"], false, 0, 0, 1),
            (vec![], true, 0, 0, 1),
        ] {
            assert!(desk_pool_change_pause(
                &mut service,
                ids.into_iter().map(String::from).collect(),
                paused,
                revision,
                pool,
                updated
            )
            .is_err());
        }
        assert_eq!(service.paused_account_ids, ["protected"]);
        assert!(service.manual_paused_account_ids.is_empty());
        assert_eq!(service.chatgpt_plan_service_revision, 0);
    }

    #[test]
    fn desk_pool_pause_follows_credential_edits_and_protection_wins_on_merge() {
        let mut service = members();
        desk_pool_change_pause(&mut service, vec!["a".into()], true, 0, 0, 1).unwrap();
        assert!(replace_collection_account_references(
            &mut service,
            "a",
            "new"
        ));
        assert_eq!(service.manual_paused_account_ids, ["new"]);
        assert!(service_account_paused(&service, "new"));
        assert!(replace_collection_account_references(
            &mut service,
            "protected",
            "new"
        ));
        assert!(service.manual_paused_account_ids.is_empty());
        assert!(service_account_paused(&service, "new"));
        assert!(desk_pool_change_pause(&mut service, vec!["new".into()], false, 1, 0, 1).is_err());
    }
}
