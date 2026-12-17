use cockpit_core::modules::automation_protocol::{Operation, Outcome};
use rmcp::handler::server::common::schema_for_output;
use rmcp::handler::server::{router::tool::ToolRouter, wrapper::Parameters};
use rmcp::model::{CallToolResult, Implementation, ServerCapabilities, ServerConfig};
use rmcp::schemars::{self, JsonSchema};
use rmcp::{tool, tool_handler, tool_router, ServerHandler, ServiceExt};
use serde::Deserialize;
use serde_json::json;

use crate::automation::{self, AccountCommand, ApiServiceCommand, RequestError};

#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct PlatformInput {
    /// Exact platform or target ID returned by list_platforms.
    platform: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct AccountInput {
    /// Exact platform or target ID returned by list_platforms.
    platform: String,
    /// Saved account ID returned by list_accounts for this target.
    account_id: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct SwitchAccountInput {
    /// Exact client target ID from check_connection or list_platforms.
    platform: String,
    /// Saved account ID from list_accounts for that target.
    account_id: String,
    /// Explicitly start or restart the target. When omitted, use the existing platform switch behavior.
    #[serde(default)]
    launch_after_switch: bool,
}

#[derive(JsonSchema)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct ConnectionResult {
    connected: bool,
    protocol_version: u32,
    targets: Vec<ClientTarget>,
}

#[derive(JsonSchema)]
#[allow(dead_code)]
struct ClientTarget {
    id: String,
    launch: LaunchBehavior,
}

#[derive(JsonSchema)]
#[serde(rename_all = "snake_case")]
#[allow(dead_code)]
enum LaunchBehavior {
    /// The client normally starts or restarts as part of switching.
    Native,
    /// Switching follows platform settings. Pass launchAfterSwitch to request a launch.
    Optional,
    /// The target can dispatch a terminal session.
    Terminal,
    /// Desktop or terminal behavior depends on the saved account's sign-in type.
    DependsOnAccount,
}

#[derive(JsonSchema)]
#[serde(rename_all = "snake_case")]
#[allow(dead_code)]
enum SwitchEffect {
    ClientCredentialsApplied,
    ClientStarted,
    CliLaunchDispatched,
    AccountProfilePrepared,
}

#[derive(JsonSchema)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct SwitchResult {
    platform: String,
    account_id: String,
    effect: SwitchEffect,
    /// Warning codes, including client_launch_failed if the account changed but launching failed.
    warnings: Vec<String>,
}

#[derive(JsonSchema)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
struct CodexDefaultStatus {
    instance_id: String,
    /// Configured account binding, which may differ from the process's live login.
    bound_account_id: Option<String>,
    running: bool,
    launch_mode: String,
}

#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct AccountIds {
    /// IDs from list_accounts for the codex platform.
    account_ids: Vec<String>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
struct MemberIds {
    /// accountId values from list_api_service_members.
    member_ids: Vec<String>,
}

struct CockpitMcp {
    tool_router: ToolRouter<Self>,
}

#[tool_router]
impl CockpitMcp {
    fn new() -> Self {
        Self {
            tool_router: Self::tool_router(),
        }
    }

    #[tool(
        description = "Verify the authenticated connection to the Cockpit desktop app in the configured local profile. Returns the supported client targets and how they launch, without listing accounts.",
        output_schema = schema_for_output::<ConnectionResult>(),
        annotations(read_only_hint = true, open_world_hint = false)
    )]
    async fn check_connection(&self) -> CallToolResult {
        tool_result(automation::call(Operation::Health).await, None)
    }

    #[tool(
        description = "List the local CodexDock CLI's supported platform and target IDs.",
        annotations(read_only_hint = true, open_world_hint = false)
    )]
    async fn list_platforms(&self) -> CallToolResult {
        tool_result(
            automation::call_account(AccountCommand::Platforms).await,
            Some("platforms"),
        )
    }

    #[tool(
        description = "List a platform's saved CodexDock accounts with IDs, display information, original plans, and tags.",
        annotations(read_only_hint = true, open_world_hint = false)
    )]
    async fn list_accounts(&self, Parameters(input): Parameters<PlatformInput>) -> CallToolResult {
        tool_result(
            automation::call_account(AccountCommand::List {
                platform: input.platform,
            })
            .await,
            Some("accounts"),
        )
    }

    #[tool(
        description = "Read one account's last saved quota. quota.status describes availability and quota.data is platform-specific.",
        annotations(read_only_hint = true, open_world_hint = false)
    )]
    async fn get_account_quota(
        &self,
        Parameters(input): Parameters<AccountInput>,
    ) -> CallToolResult {
        account_quota(input, false).await
    }

    #[tool(
        description = "Request a live quota refresh for one account, then return its quota and refresh status. May contact the platform.",
        annotations(
            read_only_hint = false,
            destructive_hint = false,
            open_world_hint = true
        )
    )]
    async fn refresh_account_quota(
        &self,
        Parameters(input): Parameters<AccountInput>,
    ) -> CallToolResult {
        account_quota(input, true).await
    }

    #[tool(
        description = "Apply a saved account to the target's default client. Set launchAfterSwitch to explicitly start or restart the client. Omitting it keeps the platform's normal switch behavior, which may already start the client. Use switch_t3code_provider_account for an account inside T3 Code.",
        output_schema = schema_for_output::<SwitchResult>(),
        annotations(
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = false
        )
    )]
    async fn switch_account(
        &self,
        Parameters(input): Parameters<SwitchAccountInput>,
    ) -> CallToolResult {
        tool_result(
            automation::call_account(AccountCommand::Switch {
                platform: input.platform,
                account_id: input.account_id,
                launch: input.launch_after_switch,
            })
            .await,
            None,
        )
    }

    #[tool(
        description = "Read the default Codex instance's configured account binding, process running state and launch mode.",
        output_schema = schema_for_output::<CodexDefaultStatus>(),
        annotations(read_only_hint = true, open_world_hint = false)
    )]
    async fn get_codex_default_status(&self) -> CallToolResult {
        tool_result(automation::call(Operation::CodexDefaultStatus).await, None)
    }

    #[tool(
        description = "List configured Codex API Service members, including member and source account IDs, access mode, and pause state.",
        annotations(read_only_hint = true, open_world_hint = false)
    )]
    async fn list_api_service_members(&self) -> CallToolResult {
        tool_result(
            automation::call_api_service(ApiServiceCommand::Members).await,
            Some("members"),
        )
    }

    #[tool(
        description = "Add saved Codex accounts to the local Codex API Service with its existing access rules. Returns added IDs and skip reasons.",
        annotations(read_only_hint = false, destructive_hint = false)
    )]
    async fn add_api_service_members(
        &self,
        Parameters(input): Parameters<AccountIds>,
    ) -> CallToolResult {
        tool_result(
            automation::call_api_service(ApiServiceCommand::Add {
                account_ids: input.account_ids,
            })
            .await,
            None,
        )
    }

    #[tool(
        description = "Remove specified members from the Codex API Service. Use member accountId values. Saved source accounts are retained.",
        annotations(read_only_hint = false, destructive_hint = true)
    )]
    async fn remove_api_service_members(
        &self,
        Parameters(input): Parameters<MemberIds>,
    ) -> CallToolResult {
        tool_result(
            automation::call_api_service(ApiServiceCommand::Remove {
                account_ids: input.member_ids,
            })
            .await,
            None,
        )
    }
}

#[tool_handler(router = self.tool_router)]
impl ServerHandler for CockpitMcp {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build()).with_server_info(
            Implementation::new("codex-desk", env!("COCKPIT_CLI_VERSION")),
        )
    }
}

async fn account_quota(input: AccountInput, refresh: bool) -> CallToolResult {
    tool_result(
        automation::call_account(AccountCommand::Quota {
            platform: input.platform,
            account_id: input.account_id,
            refresh,
        })
        .await,
        None,
    )
}

fn tool_result(result: Result<Outcome, RequestError>, field: Option<&str>) -> CallToolResult {
    match result {
        Ok(Outcome::Ok { data }) => {
            let data = match field {
                Some(field) => json!({ field: data }),
                None => data,
            };
            CallToolResult::structured(data)
        }
        Ok(Outcome::Error { code, message }) => {
            CallToolResult::structured_error(json!({ "code": code, "message": message }))
        }
        Err(error) => CallToolResult::structured_error(
            json!({ "code": error.code, "message": error.to_string() }),
        ),
    }
}

pub(crate) async fn serve() -> anyhow::Result<()> {
    CockpitMcp::new()
        .serve(rmcp::transport::stdio_pipes())
        .await?
        .waiting()
        .await?;
    Ok(())
}
