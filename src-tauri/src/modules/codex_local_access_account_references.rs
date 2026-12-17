// Credential edits change account IDs; preserve scopes without starting a service.
fn replace_collection_account_references(
    collection: &mut CodexLocalAccessCollection,
    old_id: &str,
    new_id: &str,
) -> bool {
    fn replace(value: &mut String, old: &str, new: &str) -> bool {
        if value.trim() != old {
            return false;
        }
        *value = new.to_string();
        true
    }
    fn replace_list(values: &mut [String], old: &str, new: &str) -> bool {
        values
            .iter_mut()
            .fold(false, |changed, value| replace(value, old, new) | changed)
    }
    let mut changed = replace_list(&mut collection.account_ids, old_id, new_id);
    if collection.paused_account_ids.iter().any(|id| id == old_id) {
        // Never let merging a manually paused card into a protected one
        // make the latter resumable from the batch controls (or vice versa).
        let protected = collection.paused_account_ids.iter().any(|id| {
            (id == old_id || id == new_id) && !collection.manual_paused_account_ids.contains(id)
        });
        switch_member_ids(&mut collection.paused_account_ids, old_id, new_id);
        switch_member_ids(&mut collection.manual_paused_account_ids, old_id, new_id);
        if protected {
            collection.manual_paused_account_ids.retain(|id| id != new_id);
        }
        changed = true;
    }
    for pool in &mut collection.account_pools {
        if replace_list(&mut pool.account_ids, old_id, new_id) {
            pool.account_ids = normalize_account_id_list(std::mem::take(&mut pool.account_ids));
            changed = true;
        }
    }
    changed |= replace_list(
        &mut collection.capability_fallback.account_ids,
        old_id,
        new_id,
    );
    let previous_backup_count = collection.capability_fallback.account_ids.len();
    let mut backup_ids = HashSet::new();
    collection
        .capability_fallback
        .account_ids
        .retain(|id| backup_ids.insert(id.clone()));
    changed |= collection.capability_fallback.account_ids.len() != previous_backup_count;
    // A partial/legacy migration may already contain target declarations.
    // Keep those whole model entries, regardless of their ordering, instead
    // of letting source declarations shadow them or create invalid duplicates.
    let target_models: HashSet<String> = collection
        .capability_fallback
        .overrides
        .iter()
        .filter(|entry| entry.account_id.trim() == new_id)
        .map(|entry| entry.model.trim().to_owned())
        .collect();
    collection.capability_fallback.overrides.retain(|entry| {
        let collision = old_id != new_id
            && entry.account_id.trim() == old_id
            && target_models.contains(entry.model.trim());
        changed |= collision;
        !collision
    });
    for entry in &mut collection.capability_fallback.overrides {
        changed |= replace(&mut entry.account_id, old_id, new_id);
    }
    for entry in &mut collection.multi_agent.compat_models {
        changed |= replace(&mut entry.account_id, old_id, new_id);
    }
    let mut multi_agent_seen = HashSet::new();
    collection.multi_agent.compat_models.retain(|entry| {
        let keep = multi_agent_seen.insert((entry.account_id.clone(), entry.model.to_ascii_lowercase()));
        changed |= !keep;
        keep
    });
    changed |= replace_list(&mut collection.image_generation_account_ids, old_id, new_id);
    if let Some(model) = collection.image_generation_account_models.remove(old_id) {
        collection.image_generation_account_models.insert(new_id.to_string(), model);
        changed = true;
    }
    if let Some(id) = &mut collection.bound_oauth_account_id {
        changed |= replace(id, old_id, new_id);
    }
    if let Some(policy) = collection.image_generation_account_policies.remove(old_id) {
        collection
            .image_generation_account_policies
            .insert(new_id.to_string(), policy);
        changed = true;
    }
    for rule in &mut collection.custom_routing_rules {
        changed |= replace(&mut rule.account_id, old_id, new_id);
    }
    for rule in &mut collection.account_model_rules {
        changed |= replace(&mut rule.account_id, old_id, new_id);
    }
    for key in &mut collection.api_keys {
        changed |= replace_list(&mut key.account_ids, old_id, new_id);
        changed |= replace_list(&mut key.priority_account_ids, old_id, new_id);
        if let Some(id) = &mut key.preferred_account_id {
            changed |= replace(id, old_id, new_id);
        }
        if let Some(routing) = &mut key.model_routing {
            for route in &mut routing.routes {
                changed |= replace(&mut route.provider_account_id, old_id, new_id);
            }
        }
    }
    changed
}

pub fn replace_account_references_after_key_edit(old_id: &str, new_id: &str) -> Result<(), String> {
    let old_id = old_id.trim();
    let new_id = new_id.trim();
    if old_id.is_empty() || new_id.is_empty() || old_id == new_id {
        return Ok(());
    }
    let path = local_access_file_path()?;
    // Conditional atomic writes prevent credential edits from overwriting newer settings.
    // Malformed configurations remain in place and the old account remains readable.
    let mut persisted = false;
    for _ in 0..3 {
        let bytes = match fs::read(&path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                persisted = true;
                break;
            }
            Err(error) => return Err(format!("读取账号池引用失败: {}", error)),
        };
        let mut collection: CodexLocalAccessCollection = serde_json::from_slice(&bytes)
            .map_err(|error| format!("解析账号池引用失败: {}", error))?;
        if !replace_collection_account_references(&mut collection, old_id, new_id) {
            persisted = true;
            break;
        }
        collection.updated_at = now_ms();
        let hash = <Sha256 as sha2::Digest>::digest(&bytes).into();
        if write_string_atomic_if_hash_matches(&path, hash, || {
            serde_json::to_string_pretty(&collection).map_err(|error| error.to_string())
        })? {
            persisted = true;
            break;
        }
        std::thread::yield_now();
    }
    if !persisted {
        return Err("账号池配置正在更新，请重试凭据编辑".to_string());
    }
    let reload = tauri::async_runtime::block_on(async {
        let mut runtime = timeout(Duration::from_secs(2), gateway_runtime().lock())
            .await
            .map_err(|_| "账号池运行态繁忙，请重试凭据编辑".to_string())?;
        let changed = runtime.collection.as_mut().is_some_and(|collection| {
            replace_collection_account_references(collection, old_id, new_id)
        });
        if changed {
            runtime.prepared_accounts.remove(old_id);
            runtime.account_health.remove(old_id);
            if let Some(collection) = runtime.collection.as_ref() {
                runtime.desk_pool.sync_members(collection);
            }
        }
        Ok::<_, String>(changed && runtime.running)
    })?;
    if reload {
        trigger_gateway_reload_in_background("API Key 账号引用迁移");
    }
    Ok(())
}

// The merge journal stores scope links, never key values, budgets or counters.
fn duplicate_service_links(collection: &CodexLocalAccessCollection) -> Result<Value, String> {
    let mut fields = serde_json::to_value(collection).map_err(|e| e.to_string())?;
    fields.as_object_mut().unwrap().remove("apiKeys");
    for key in &collection.api_keys {
        let routes: Vec<_> = key.model_routing.iter().flat_map(|model| &model.routes)
            .map(|route| (&route.id, &route.provider_account_id)).collect();
        fields[format!("scope:{}", key.id)] = serde_json::json!([
            key.account_ids, key.priority_account_ids, key.preferred_account_id, routes
        ]);
    }
    Ok(fields)
}

fn remap_service_duplicates(
    next: &mut CodexLocalAccessCollection,
    removed: &[String],
    keep: &CodexAccount,
) -> Result<(), String> {
    let target = &keep.id;
    let mut members: HashSet<_> = desk_service_member_ids(next).collect();
    for old in removed {
        // A separately authorized registration is bound to its original local ID.
        if next.official_account_bindings.contains_key(old)
            || next.official_account_source_ids.values().any(|source| source == old) {
            return Err("该卡片绑定了独立授权，请保留绑定卡片或先解除绑定".into());
        }
        if next.service_account_identity_fingerprints.remove(old).is_some() {
            let identity = crate::modules::chatgpt_plan::source_identity_fingerprint(keep)?;
            next.service_account_identity_fingerprints.insert(target.clone(), identity);
        }
        if next.custom_routing_rules.iter().any(|rule| &rule.account_id == target) {
            next.custom_routing_rules.retain(|rule| &rule.account_id != old);
        }
        for (id, model) in &next.image_generation_account_models {
            if id == old && next.image_generation_account_models.get(target).is_some_and(|m| m != model) {
                return Err("生图模型设置有冲突，请先统一后再合并".into());
            }
        }
        if let Some(floors) = next.account_quota_floors.remove(old) {
            next.account_quota_floors.entry(target.clone()).and_modify(|f| {
                f.hourly_percent = f.hourly_percent.max(floors.hourly_percent);
                f.weekly_percent = f.weekly_percent.max(floors.weekly_percent);
            }).or_insert(floors);
        }
        if let Some(speed) = next.account_speeds.remove(old) {
            next.account_speeds.entry(target.clone()).or_insert(speed);
        }
        // Zero explicitly means unlimited. A card inheriting a stricter
        // service default must keep that protection when two members merge.
        if members.remove(old) {
            let newly_added = members.insert(target.clone());
            let old_limit = effective_account_concurrency_limit(next, old);
            let kept_limit = effective_account_concurrency_limit(next, target);
            if newly_added
                || (old_limit != 0 && (kept_limit == 0 || old_limit < kept_limit)) {
                if let Some(limit) = next.account_concurrency_limits.get(old).copied() {
                    next.account_concurrency_limits.insert(target.clone(), limit);
                } else {
                    next.account_concurrency_limits.remove(target);
                }
            }
        }
        next.account_concurrency_limits.remove(old);
        if let Some(policy) = next.chatgpt_plan_codex_image_policies.remove(old) {
            next.chatgpt_plan_codex_image_policies.entry(target.clone()).or_insert(policy);
        }
        if next.image_generation_account_policies.get(old).zip(next.image_generation_account_policies.get(target))
            .is_some_and(|(a,b)| a != b) {
            return Err("生图授权设置有冲突，请先统一后再合并".into());
        }
        replace_collection_account_references(next, old, target);
        switch_member_ids(&mut next.account_ids, old, target);
        switch_member_ids(&mut next.image_generation_account_ids, old, target);
        for key in &mut next.api_keys {
            switch_member_ids(&mut key.account_ids, old, target);
            switch_member_ids(&mut key.priority_account_ids, old, target);
        }
    }
    next.account_model_rules = normalize_account_model_rules(std::mem::take(&mut next.account_model_rules), &next.account_ids);
    Ok(())
}

pub(crate) fn duplicate_service_patch(
    removed: &[String], keep: &CodexAccount,
) -> Result<codex_account::ReferencePatch, String> {
    let path = local_access_file_path()?;
    if !path.try_exists().map_err(|e| e.to_string())? { return Ok(Default::default()); }
    let mut next: CodexLocalAccessCollection = serde_json::from_slice(&fs::read(path).map_err(|e| e.to_string())?)
        .map_err(|_| "API 服务配置读取失败，已停止合并")?;
    let before = duplicate_service_links(&next)?;
    remap_service_duplicates(&mut next, removed, keep)?;
    Ok(codex_account::ReferencePatch::between(&before, &duplicate_service_links(&next)?))
}

fn patched_service_collection(
    current: &CodexLocalAccessCollection, patch: &codex_account::ReferencePatch, undo: bool,
) -> Result<Option<CodexLocalAccessCollection>, String> {
    let mut fields = duplicate_service_links(current)?;
    if !patch.apply(&mut fields, undo, "API 服务账号绑定")? { return Ok(None); }
    let mut keys = current.api_keys.clone();
    for key in &mut keys {
        let links = fields.as_object_mut().unwrap().remove(&format!("scope:{}", key.id)).ok_or("密钥授权已更改")?;
        let (ids, priority, preferred, routes): (Vec<String>, Vec<String>, Option<String>, Vec<(String,String)>) =
            serde_json::from_value(links).map_err(|e| e.to_string())?;
        key.account_ids = ids;
        key.priority_account_ids = priority;
        key.preferred_account_id = preferred;
        for (route, (id, provider)) in key.model_routing.iter_mut().flat_map(|m| &mut m.routes).zip(routes) {
            if route.id != id { return Err("模型路由已更改".into()); }
            route.provider_account_id = provider;
        }
    }
    let mut next: CodexLocalAccessCollection = serde_json::from_value(fields).map_err(|e| e.to_string())?;
    next.api_keys = keys;
    next.account_pool_revision = current.account_pool_revision.checked_add(1).ok_or("账号池版本已达上限")?;
    next.chatgpt_plan_service_revision = current.chatgpt_plan_service_revision.checked_add(1).ok_or("授权版本已达上限")?;
    next.updated_at = now_ms();
    Ok(Some(next))
}

pub(crate) fn prepare_duplicate_service() -> Result<(), String> {
    if local_access_file_path()?.try_exists().map_err(|e| e.to_string())? {
        tauri::async_runtime::block_on(ensure_runtime_loaded_without_start_with_profile_restore(false))?;
    }
    Ok(())
}

pub(crate) fn update_duplicate_service_links(
    patch: &codex_account::ReferencePatch, removed: &[String], keep: &str, undo: bool, write: bool,
) -> Result<(), String> {
    if patch.is_empty() { return Ok(()); }
    let mut runtime = gateway_runtime().blocking_lock();
    let path = local_access_file_path()?;
    let bytes = fs::read(&path).map_err(|e| e.to_string())?;
    let current: CodexLocalAccessCollection = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    let Some(next) = patched_service_collection(&current, patch, undo)? else { return Ok(()); };
    if !write { return check_duplicate_trial(&runtime, removed, keep); }
    if let Some(live) = runtime.collection.as_ref() {
        if live.account_pool_revision > current.account_pool_revision
            || live.chatgpt_plan_service_revision > current.chatgpt_plan_service_revision {
            return Err("账号池配置已更新，请重新检测".into());
        }
    }
    let _health_guard = merge_duplicate_health(&mut runtime, removed, keep)?;
    let hash = <Sha256 as sha2::Digest>::digest(&bytes).into();
    if !crate::modules::atomic_write::write_secret_string_atomic_if_hash_matches(&path, hash, || {
        serde_json::to_string_pretty(&next).map_err(|e| e.to_string())
    })? { return Err("API 服务配置已变化，请重新检测".into()); }
    if let Some(live) = runtime.collection.as_mut() {
        live.capability_fallback.clone_from(&next.capability_fallback);
        live.multi_agent.clone_from(&next.multi_agent);
        live.account_quota_floors.clone_from(&next.account_quota_floors);
        live.account_speeds.clone_from(&next.account_speeds);
        live.account_concurrency_limits.clone_from(&next.account_concurrency_limits);
    }
    runtime.prepared_accounts.remove(keep);
    for id in removed { runtime.prepared_accounts.remove(id); }
    sync_runtime_collection(&mut runtime, next);
    let running = runtime.running;
    drop(runtime);
    if running { trigger_gateway_reload_in_background("重复账号绑定更新"); }
    Ok(())
}
