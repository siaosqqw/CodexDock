//! Real downstream WebSocket, native pool selection and a loopback HTTP/SSE provider.
use super::*;
use futures_util::{SinkExt, StreamExt};
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, Message};

type ClientSocket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn connect(service: &native_api::Handle) -> ClientSocket {
    let mut request = format!("ws://{}/v1/responses", service.addr)
        .into_client_request()
        .unwrap();
    request.headers_mut().insert(
        "authorization",
        "Bearer fixture-primary-key".parse().unwrap(),
    );
    request
        .headers_mut()
        .insert("session-id", "owner-quota-http-session".parse().unwrap());
    request
        .headers_mut()
        .insert("thread-id", "owner-quota-http-thread".parse().unwrap());
    tokio_tungstenite::connect_async(request).await.unwrap().0
}

async fn turn(socket: &mut ClientSocket, body: Value) -> Vec<Value> {
    socket
        .send(Message::Text(body.to_string().into()))
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        let mut events = Vec::new();
        loop {
            match socket
                .next()
                .await
                .expect("socket closed before terminal")
                .unwrap()
            {
                Message::Text(text) => {
                    let event: Value = serde_json::from_str(&text).unwrap();
                    let done = matches!(
                        event["type"].as_str(),
                        Some(
                            "response.completed"
                                | "response.failed"
                                | "response.incomplete"
                                | "error"
                        )
                    );
                    events.push(event);
                    if done {
                        return events;
                    }
                }
                Message::Ping(payload) => socket.send(Message::Pong(payload)).await.unwrap(),
                frame => panic!("unexpected WebSocket frame {frame:?}"),
            }
        }
    })
    .await
    .expect("WebSocket turn timed out")
}

fn prewarm(model: &str) -> Value {
    json!({"type":"response.create", "model":model, "generate":false, "input":[]})
}

#[tokio::test]
async fn pending_websocket_rechecks_rotated_key_after_local_prewarm() {
    for model in [
        "test-model",
        "antigravity/test-model",
        "workbuddy/test-model",
    ] {
        let (root, bridge, request) = pending_fixture();
        let pool = bridge.desk_pool.clone().unwrap();
        let mut gateway = start_owner_quota_http(root.path(), bridge).await;
        let mut socket = connect(&gateway.service).await;
        let warmup = turn(&mut socket, prewarm(&request.model)).await;
        assert_eq!(warmup.last().unwrap()["type"], "response.completed");
        gateway
            .host
            .bridge
            .lock()
            .await
            .collection_override
            .as_mut()
            .unwrap()
            .api_key = "fixture-rotated".into();
        let events = turn(
            &mut socket,
            json!({"type":"response.create", "model":model, "input":"first"}),
        )
        .await;
        assert_eq!(events[0]["status"], 401, "{model}: {events:?}");
        assert_eq!(events[0]["error"]["code"], "invalid_api_key");
        drop(socket);
        gateway
            .service
            .shutdown(Duration::from_secs(3))
            .await
            .unwrap();
        assert!(gateway.host.selections.lock().unwrap().is_empty());
        assert!(gateway.calls.lock().unwrap().is_empty());
        for id in ["pool-a", "pool-b"] {
            assert!(matches!(pool.status(id), DeskOverloadStatus::Ready { .. }));
        }
    }
}

#[tokio::test]
async fn pending_websocket_restart_and_reused_socket_defer_warmup_without_changing_history() {
    let (root, bridge, request) = pending_fixture();
    let pool = bridge.desk_pool.clone().unwrap();
    let mut gateway = start_owner_quota_http(root.path(), bridge).await;
    let user =
        json!({"type":"message","role":"user","content":[{"type":"input_text","text":"first"}]});
    let first: Value = owner_quota_http_request(&gateway.client, &gateway.service, "")
        .json(&json!({"model":request.model,"input":[user],"stream":false}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(pool.status("pool-a"), DeskOverloadStatus::Normal);
    pool.move_members(&["pool-a".into()]).unwrap();
    let mut socket = connect(&gateway.service).await;
    let warmup = turn(&mut socket, prewarm(&request.model)).await;
    assert_eq!(
        warmup.last().unwrap()["type"],
        "response.completed",
        "{warmup:?}"
    );
    assert_eq!(gateway.calls.lock().unwrap().len(), 1);
    assert!(matches!(
        pool.status("pool-b"),
        DeskOverloadStatus::Ready { .. }
    ));
    let input = json!([user, first["output"][0], {"type":"message","role":"user",
        "content":[{"type":"input_text","text":"continue"}]}]);
    let response = turn(
        &mut socket,
        json!({
            "type":"response.create", "model":request.model, "input":input,
            "previous_response_id": warmup.last().unwrap()["response"]["id"]
        }),
    )
    .await;
    assert_eq!(
        response.last().unwrap()["type"],
        "response.completed",
        "{response:?}"
    );
    assert_eq!(pool.status("pool-b"), DeskOverloadStatus::Normal);
    pool.move_members(&["pool-b".into()]).unwrap();
    pool.try_early(&["pool-b".into()]).unwrap();
    let warmup = turn(&mut socket, prewarm(&request.model)).await;
    assert_eq!(
        warmup.last().unwrap()["type"],
        "response.completed",
        "{warmup:?}"
    );
    assert_eq!(gateway.calls.lock().unwrap().len(), 2);
    assert!(matches!(
        pool.status("pool-b"),
        DeskOverloadStatus::Ready { .. }
    ));
    let response = turn(
        &mut socket,
        json!({"type":"response.append","input":"again"}),
    )
    .await;
    assert_eq!(
        response.last().unwrap()["type"],
        "response.completed",
        "{response:?}"
    );
    socket.close(None).await.unwrap();
    gateway
        .service
        .shutdown(Duration::from_secs(3))
        .await
        .unwrap();
    let calls = gateway.calls.lock().unwrap();
    assert_eq!(
        calls.iter().map(|call| call.0.as_str()).collect::<Vec<_>>(),
        ["pool-a", "pool-b", "pool-b"]
    );
    assert_eq!(calls[1].1["input"], input);
    assert_eq!(calls[2].1["input"][0]["content"][0]["text"], "again");
    assert!(calls[2].1.get("previous_response_id").is_none());
    assert_eq!(pool.status("pool-b"), DeskOverloadStatus::Normal);
}

#[tokio::test]
async fn pending_websocket_prewarm_must_not_borrow_another_keys_due_member() {
    let (root, mut bridge, request) = pending_fixture();
    let mut key = build_local_access_api_key(Some("only-a"));
    key.key = "fixture-primary-key".into();
    key.account_ids = vec!["pool-a".into()];
    key.inherit_account_pool = Some(false);
    let collection = bridge.collection_override.as_mut().unwrap();
    collection.api_key = "other-fixture-key".into();
    collection.api_keys = vec![key];
    let pool = bridge.desk_pool.clone().unwrap();
    pool.move_members(&["pool-a".into()]).unwrap();
    let mut gateway = start_owner_quota_http(root.path(), bridge).await;
    let mut socket = connect(&gateway.service).await;
    let events = turn(&mut socket, prewarm(&request.model)).await;
    assert_eq!(
        events[0]["error"]["code"], "overload_pool_full",
        "{events:?}"
    );
    assert!(events[0]["retry_after"].as_f64().unwrap() > 0.0);
    drop(socket);
    gateway
        .service
        .shutdown(Duration::from_secs(3))
        .await
        .unwrap();
    assert!(gateway.calls.lock().unwrap().is_empty());
    assert!(matches!(
        pool.status("pool-b"),
        DeskOverloadStatus::Ready { .. }
    ));
}

#[tokio::test]
async fn pending_websocket_prewarm_does_not_bind_a_healthy_account_ahead_of_a_due_trial() {
    let (root, mut bridge, request) = native_overload_route_tests::overload_fixture();
    let collection = bridge.collection_override.as_mut().unwrap();
    collection.api_keys.clear();
    collection.session_affinity = true;
    let pool = bridge.desk_pool.clone().unwrap();
    pool.move_members(&["pool-a".into()]).unwrap();
    pool.try_early(&["pool-a".into()]).unwrap();
    let mut gateway = start_owner_quota_http(root.path(), bridge).await;
    let mut socket = connect(&gateway.service).await;
    let warmup = turn(&mut socket, prewarm(&request.model)).await;
    assert_eq!(warmup.last().unwrap()["type"], "response.completed");
    assert!(gateway.host.selections.lock().unwrap().is_empty());
    assert!(gateway.calls.lock().unwrap().is_empty());
    assert!(matches!(
        pool.status("pool-a"),
        DeskOverloadStatus::Ready { .. }
    ));
    let response = turn(
        &mut socket,
        json!({
            "type":"response.create", "model":request.model, "input":"first",
            "previous_response_id":warmup.last().unwrap()["response"]["id"]
        }),
    )
    .await;
    assert_eq!(response.last().unwrap()["type"], "response.completed");
    socket.close(None).await.unwrap();
    gateway
        .service
        .shutdown(Duration::from_secs(3))
        .await
        .unwrap();
    let calls = gateway.calls.lock().unwrap();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].0, "pool-a");
    assert_eq!(pool.status("pool-a"), DeskOverloadStatus::Normal);
}

#[tokio::test]
async fn pending_websocket_prewarm_defers_trial_until_real_generation() {
    let (root, bridge, request) = pending_fixture();
    let pool = bridge.desk_pool.clone().unwrap();
    let mut gateway = start_owner_quota_http(root.path(), bridge).await;
    let mut socket = connect(&gateway.service).await;
    let warmup = turn(&mut socket, prewarm(&request.model)).await;
    assert_eq!(warmup.len(), 2, "{warmup:?}");
    assert_eq!(warmup[0]["type"], "response.created");
    assert_eq!(warmup[1]["type"], "response.completed");
    let checkpoint = warmup[1]["response"]["id"].as_str().unwrap();
    assert_eq!(warmup[0]["response"]["id"], checkpoint);
    assert!(gateway.calls.lock().unwrap().is_empty());
    for id in ["pool-a", "pool-b"] {
        assert!(matches!(pool.status(id), DeskOverloadStatus::Ready { .. }));
    }
    let input = json!([{"type":"message", "role":"user", "content":[
        {"type":"input_text", "text":"synthetic first turn"}
    ]}]);
    let response = turn(
        &mut socket,
        json!({
            "type":"response.create", "model":request.model,
            "previous_response_id":checkpoint, "input":input
        }),
    )
    .await;
    assert_eq!(
        response.last().unwrap()["type"],
        "response.completed",
        "{response:?}"
    );
    socket.close(None).await.unwrap();
    gateway
        .service
        .shutdown(Duration::from_secs(3))
        .await
        .unwrap();
    let calls = gateway.calls.lock().unwrap();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].0, "pool-a");
    assert_eq!(calls[0].1["input"], input);
    assert!(calls[0].1.get("previous_response_id").is_none());
    assert_eq!(pool.status("pool-a"), DeskOverloadStatus::Normal);
    assert!(matches!(
        pool.status("pool-b"),
        DeskOverloadStatus::Ready { .. }
    ));
}

#[tokio::test]
async fn pending_websocket_append_after_a_full_create_uses_the_real_turn() {
    let (root, bridge, request) = pending_fixture();
    let mut gateway = start_owner_quota_http(root.path(), bridge).await;
    let mut socket = connect(&gateway.service).await;
    let warmup = turn(&mut socket, prewarm(&request.model)).await;
    assert_eq!(
        warmup.last().unwrap()["type"],
        "response.completed",
        "{warmup:?}"
    );
    let first = turn(
        &mut socket,
        json!({
            "type":"response.create", "model":request.model, "input":"first",
            "instructions":"keep real turn settings"
        }),
    )
    .await;
    assert_eq!(
        first.last().unwrap()["type"],
        "response.completed",
        "{first:?}"
    );
    let next = turn(
        &mut socket,
        json!({"type":"response.append","input":"next"}),
    )
    .await;
    assert_eq!(
        next.last().unwrap()["type"],
        "response.completed",
        "{next:?}"
    );
    socket.close(None).await.unwrap();
    gateway
        .service
        .shutdown(Duration::from_secs(3))
        .await
        .unwrap();
    let calls = gateway.calls.lock().unwrap();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[1].1["instructions"], "keep real turn settings");
    let input = calls[1].1["input"].as_array().unwrap();
    assert_eq!(input[0]["content"][0]["text"], "first");
    assert_eq!(input.last().unwrap()["content"][0]["text"], "next");
}

#[tokio::test]
async fn pending_websocket_prewarm_rejects_a_pool_still_cooling() {
    let (root, bridge, request) = pending_fixture();
    let pool = bridge.desk_pool.clone().unwrap();
    pool.move_members(&["pool-a".into(), "pool-b".into()])
        .unwrap();
    let mut gateway = start_owner_quota_http(root.path(), bridge).await;
    let mut socket = connect(&gateway.service).await;
    let events = turn(&mut socket, prewarm(&request.model)).await;
    assert_eq!(events.len(), 1, "{events:?}");
    assert_eq!(events[0]["type"], "error");
    assert_eq!(events[0]["status"], 503);
    assert_eq!(events[0]["error"]["code"], "overload_pool_full");
    assert!(events[0]["retry_after"].as_f64().unwrap() > 0.0);
    drop(socket);
    gateway
        .service
        .shutdown(Duration::from_secs(3))
        .await
        .unwrap();
    assert!(gateway.calls.lock().unwrap().is_empty());
}

#[tokio::test]
async fn pending_websocket_retries_a_second_due_member_without_prewarm() {
    let (root, bridge, request) = pending_fixture();
    let pool = bridge.desk_pool.clone().unwrap();
    let mut gateway = start_owner_quota_http(root.path(), bridge).await;
    let mut socket = connect(&gateway.service).await;
    let events = turn(
        &mut socket,
        json!({
            "type":"response.create", "model":request.model,
            "instructions":"reject first trial", "input":"synthetic"
        }),
    )
    .await;
    assert_eq!(
        events.last().unwrap()["type"],
        "response.completed",
        "{events:?}"
    );
    socket.close(None).await.unwrap();
    gateway
        .service
        .shutdown(Duration::from_secs(3))
        .await
        .unwrap();
    let calls = gateway.calls.lock().unwrap();
    assert_eq!(calls.len(), 2);
    assert_eq!(calls[0].0, "pool-a");
    assert_eq!(calls[1].0, "pool-b");
    assert_eq!(calls[0].1["input"], calls[1].1["input"]);
    assert!(matches!(
        pool.status("pool-a"),
        DeskOverloadStatus::Cooling { .. }
    ));
    assert_eq!(pool.status("pool-b"), DeskOverloadStatus::Normal);
}
