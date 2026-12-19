//! WebSocket 服务模块
//! 仅接受本机的 Codex Desk CLI / MCP 自动化请求。

use base64::{engine::general_purpose, Engine as _};
use futures_util::{SinkExt, StreamExt};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::Arc;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{broadcast, oneshot, Mutex, RwLock};
use tokio_tungstenite::tungstenite::Message;

use super::config::{get_preferred_port, init_server_status, PORT_RANGE};
use super::automation_protocol;

const WS_AUTH_TOKEN_BYTES: usize = 32;

/// 消息类型
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", content = "payload")]
pub enum WsMessage {
    // ============ 事件通知（Tools -> 扩展） ============
    /// 服务就绪
    #[serde(rename = "event.ready")]
    Ready { version: String },

    /// 数据已变更，请刷新
    #[serde(rename = "event.data_changed")]
    DataChanged { source: String },

    /// 语言已变更
    #[serde(rename = "event.language_changed")]
    LanguageChanged { language: String, source: String },

    /// 账号切换完成
    #[serde(rename = "event.account_switched")]
    AccountSwitched { account_id: String, email: String },

    /// 切换账号错误
    #[serde(rename = "event.switch_error")]
    SwitchError { message: String },

    /// 唤醒功能互斥开关
    #[serde(rename = "event.wakeup_override")]
    WakeupOverride { enabled: bool },

    /// 触发扩展执行无感切号
    #[serde(rename = "event.plugin_switch_account")]
    PluginSwitchAccountEvent {
        request_id: String,
        target_email: String,
        switch_mode: String,
        trigger_type: String,
        trigger_source: String,
        reason: String,
    },

    #[serde(rename = "request.automation")]
    Automation(automation_protocol::Request),

    #[serde(rename = "response.automation")]
    AutomationReply(automation_protocol::Reply),

    /// Ping（心跳）
    #[serde(rename = "ping")]
    Ping,

    /// Pong（心跳响应）
    #[serde(rename = "pong")]
    Pong,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginSwitchAccountResponsePayload {
    pub execution_id: String,
    pub request_id: Option<String>,
    pub success: bool,
    pub effective_mode: String,
    pub from_email: Option<String>,
    pub to_email: String,
    pub duration_ms: u64,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
    pub finished_at: String,
}

/// 已连接的客户端信息
#[derive(Debug)]
struct Client {
    _addr: SocketAddr,
}

/// WebSocket 服务状态
pub struct WsServer {
    /// 广播发送器
    tx: broadcast::Sender<String>,
    /// 已连接的客户端
    clients: Arc<RwLock<HashMap<SocketAddr, Client>>>,
}

impl WsServer {
    /// 创建新的 WebSocket 服务
    pub fn new() -> Self {
        let (tx, _) = broadcast::channel(100);
        Self {
            tx,
            clients: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    /// 广播消息给所有客户端
    pub fn broadcast(&self, message: WsMessage) {
        if let Ok(json) = serde_json::to_string(&message) {
            let _ = self.tx.send(json);
        }
    }
}

/// 全局 WebSocket 服务实例
static WS_SERVER: std::sync::OnceLock<Arc<WsServer>> = std::sync::OnceLock::new();
static WS_AUTH_TOKEN: std::sync::LazyLock<String> =
    std::sync::LazyLock::new(generate_ws_auth_token);
static PLUGIN_SWITCH_PENDING: std::sync::LazyLock<
    Mutex<HashMap<String, oneshot::Sender<PluginSwitchAccountResponsePayload>>>,
> = std::sync::LazyLock::new(|| Mutex::new(HashMap::new()));
fn generate_ws_auth_token() -> String {
    let mut bytes = [0u8; WS_AUTH_TOKEN_BYTES];
    rand::thread_rng().fill_bytes(&mut bytes);
    general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

fn ws_auth_token() -> &'static str {
    WS_AUTH_TOKEN.as_str()
}

fn require_ws_auth(auth_token: Option<&str>, operation: &str) -> Result<(), String> {
    let Some(token) = auth_token.map(str::trim).filter(|value| !value.is_empty()) else {
        crate::modules::logger::log_warn(&format!("[WS] 拒绝未鉴权高危请求: {}", operation));
        return Err("WebSocket 高危账号操作需要会话鉴权 token".to_string());
    };
    if token != ws_auth_token() {
        crate::modules::logger::log_warn(&format!("[WS] 拒绝鉴权失败高危请求: {}", operation));
        return Err("WebSocket 会话鉴权失败".to_string());
    }
    Ok(())
}

/// 获取全局 WebSocket 服务实例
pub fn get_server() -> &'static Arc<WsServer> {
    WS_SERVER.get_or_init(|| Arc::new(WsServer::new()))
}

/// 广播数据变更通知
pub fn broadcast_data_changed(source: &str) {
    let server = get_server();
    server.broadcast(WsMessage::DataChanged {
        source: source.to_string(),
    });
    crate::modules::logger::log_info(&format!("[WS] 广播数据变更: {}", source));

    // 同时发送 Tauri 事件通知前端刷新
    if let Some(app_handle) = crate::get_app_handle() {
        use tauri::Emitter;
        let _ = app_handle.emit("accounts:refresh", source);
    }
}

/// 广播语言变更
pub fn broadcast_language_changed(language: &str, source: &str) {
    let server = get_server();
    server.broadcast(WsMessage::LanguageChanged {
        language: language.to_string(),
        source: source.to_string(),
    });
    crate::modules::logger::log_info(&format!(
        "[WS] 广播语言变更: {} (source={})",
        language, source
    ));

    if let Some(app_handle) = crate::get_app_handle() {
        use tauri::Emitter;
        let _ = app_handle.emit("settings:language_changed", language);
    }
}

/// 广播账号切换完成
pub fn broadcast_account_switched(account_id: &str, email: &str) {
    let server = get_server();
    server.broadcast(WsMessage::AccountSwitched {
        account_id: account_id.to_string(),
        email: email.to_string(),
    });
    crate::modules::logger::log_info("[WS] 广播账号切换");
}

/// 广播唤醒互斥开关
pub fn broadcast_wakeup_override(enabled: bool) {
    let server = get_server();
    server.broadcast(WsMessage::WakeupOverride { enabled });
    crate::modules::logger::log_info(&format!("[WS] 广播唤醒互斥: enabled={}", enabled));
}

pub async fn connected_client_count() -> usize {
    let server = get_server();
    let clients = server.clients.read().await;
    clients.len()
}

pub async fn wait_for_connected_clients(timeout_ms: u64) -> Result<usize, String> {
    let initial_count = connected_client_count().await;
    if initial_count > 0 {
        return Ok(initial_count);
    }

    let started = std::time::Instant::now();
    let timeout = std::time::Duration::from_millis(timeout_ms);
    while started.elapsed() < timeout {
        let count = connected_client_count().await;
        if count > 0 {
            return Ok(count);
        }
        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    }

    Err(format!("等待扩展连接超时（{}ms）", timeout_ms))
}

pub async fn request_plugin_switch_account(
    target_email: &str,
    switch_mode: &str,
    trigger_type: &str,
    trigger_source: &str,
    reason: &str,
    timeout_ms: u64,
) -> Result<PluginSwitchAccountResponsePayload, String> {
    let email = target_email.trim();
    if email.is_empty() {
        return Err("目标账号邮箱不能为空".to_string());
    }

    let request_id = format!("plugin_switch_{}", uuid::Uuid::new_v4());
    let (tx, rx) = oneshot::channel::<PluginSwitchAccountResponsePayload>();
    {
        let mut pending = PLUGIN_SWITCH_PENDING.lock().await;
        pending.insert(request_id.clone(), tx);
    }

    let msg = WsMessage::PluginSwitchAccountEvent {
        request_id: request_id.clone(),
        target_email: email.to_string(),
        switch_mode: switch_mode.to_string(),
        trigger_type: trigger_type.to_string(),
        trigger_source: trigger_source.to_string(),
        reason: reason.to_string(),
    };

    let server = get_server();
    let json = serde_json::to_string(&msg).map_err(|e| format!("序列化无感切号请求失败: {}", e))?;
    if server.tx.send(json).is_err() {
        let mut pending = PLUGIN_SWITCH_PENDING.lock().await;
        pending.remove(&request_id);
        return Err("扩展未连接，无法执行无感切号".to_string());
    }

    let wait = tokio::time::timeout(std::time::Duration::from_millis(timeout_ms), rx).await;
    match wait {
        Ok(Ok(payload)) => Ok(payload),
        Ok(Err(_)) => Err("扩展已断开，未收到无感切号结果".to_string()),
        Err(_) => {
            let mut pending = PLUGIN_SWITCH_PENDING.lock().await;
            pending.remove(&request_id);
            Err(format!("等待扩展无感切号响应超时（{}ms）", timeout_ms))
        }
    }
}

/// 启动 WebSocket 服务（支持动态端口尝试）
pub async fn start_server() {
    // 从用户配置获取首选端口
    let preferred_port = get_preferred_port();

    // 尝试绑定端口，如果失败则尝试下一个
    let mut port = preferred_port;
    let mut listener = None;

    for attempt in 0..PORT_RANGE {
        let addr = format!("127.0.0.1:{}", port);
        match TcpListener::bind(&addr).await {
            Ok(l) => {
                listener = Some(l);
                if attempt > 0 {
                    crate::modules::logger::log_info(&format!(
                        "[WS] 配置端口 {} 被占用，使用端口: {}",
                        preferred_port, port
                    ));
                }
                break;
            }
            Err(e) => {
                if attempt < PORT_RANGE - 1 {
                    port += 1;
                } else {
                    crate::modules::logger::log_error(&format!(
                        "[WS] 无法绑定端口 ({}-{})，最后错误: {}",
                        preferred_port,
                        preferred_port + PORT_RANGE - 1,
                        e
                    ));
                    return;
                }
            }
        }
    }

    let listener = match listener {
        Some(l) => l,
        None => return,
    };

    // 仅在 Desk 数据目录发布本进程的本地自动化端口和会话凭据。
    if let Err(e) = init_server_status(port, ws_auth_token().to_string()) {
        crate::modules::logger::log_error(&format!("[WS] 保存服务状态失败: {}", e));
        return;
    }

    crate::modules::logger::log_info(&format!(
        "[WS] WebSocket 服务已启动: ws://127.0.0.1:{}",
        port
    ));

    let server = get_server();

    while let Ok((stream, addr)) = listener.accept().await {
        let server_clone = Arc::clone(server);
        tokio::spawn(handle_connection(server_clone, stream, addr));
    }
}

/// 处理单个客户端连接
async fn handle_connection(server: Arc<WsServer>, stream: TcpStream, addr: SocketAddr) {
    let ws_stream = match tokio_tungstenite::accept_async(stream).await {
        Ok(ws) => ws,
        Err(e) => {
            crate::modules::logger::log_error(&format!("[WS] 握手失败 {}: {}", addr, e));
            return;
        }
    };

    crate::modules::logger::log_info(&format!("[WS] 新连接: {}", addr));

    // 添加客户端
    {
        let mut clients = server.clients.write().await;
        clients.insert(addr, Client { _addr: addr });
    }

    let (mut ws_sender, mut ws_receiver) = ws_stream.split();

    // 发送 Ready 消息
    let ready_msg = WsMessage::Ready {
        version: env!("CARGO_PKG_VERSION").to_string(),
    };
    if let Ok(json) = serde_json::to_string(&ready_msg) {
        let _ = ws_sender.send(Message::Text(json.into())).await;
    }

    // No extension subscriptions: a local connection alone grants no access to account events.
    while let Some(message) = ws_receiver.next().await {
        match message {
            Ok(Message::Text(text)) => {
                if let Err(error) = handle_client_message(&mut ws_sender, addr, &text).await {
                    crate::modules::logger::log_warn(&format!("[WS] 自动化请求失败: {error}"));
                    break;
                }
            }
            Ok(Message::Close(_)) => break,
            Err(error) => {
                crate::modules::logger::log_warn(&format!("[WS] 接收失败: {error}"));
                break;
            }
            _ => {}
        }
    }

    // 移除客户端
    {
        let mut clients = server.clients.write().await;
        clients.remove(&addr);
    }

    crate::modules::logger::log_info(&format!("[WS] 连接关闭: {}", addr));
}

/// 处理客户端消息
async fn handle_client_message(
    sender: &mut futures_util::stream::SplitSink<
        tokio_tungstenite::WebSocketStream<TcpStream>,
        Message,
    >,
    peer: SocketAddr,
    text: &str,
) -> Result<(), String> {
    let msg: WsMessage = serde_json::from_str(text).map_err(|e| format!("解析消息失败: {}", e))?;

    match msg {
        WsMessage::Automation(request) => {
            let authorized = peer.ip().is_loopback()
                && require_ws_auth(Some(&request.auth_token), "automation").is_ok();
            let reply = super::automation::handle(request, authorized).await;
            let json = serde_json::to_string(&WsMessage::AutomationReply(reply))
                .map_err(|error| error.to_string())?;
            sender.send(Message::Text(json.into())).await
                .map_err(|error| error.to_string())?;
        }

        WsMessage::Ping => {
            let pong = serde_json::to_string(&WsMessage::Pong).unwrap();
            sender
                .send(Message::Text(pong.into()))
                .await
                .map_err(|e| format!("发送 Pong 失败: {}", e))?;
        }

        _ => return Err("不支持的自动化请求".into()),
    }
    Ok(())
}
