import type { CodexAccount } from "../../types/codex";
import type {
  CodexLocalAccessAccountHealth,
  CodexLocalAccessAccountPoolHealth,
} from "../../types/codexLocalAccess";
import { isBlockingCodexAccountQuotaError } from "../../utils/codexQuotaError";
import type { OverloadMember } from "./codexOverloadPoolModel";

export type HealthIssueKind =
  | "missing"
  | "cooldown"
  | "auth"
  | "quota"
  | "unavailable";

export function issueKindForHealth(
  account: CodexAccount | undefined,
  health: CodexLocalAccessAccountHealth | null,
  official: boolean,
): HealthIssueKind | null {
  if (!account) return "missing";
  if (health?.cooldowns?.length) return "cooldown";
  if (account.service_source_issue && account.service_source_issue !== "unconfirmed") {
    return account.service_source_issue;
  }
  if (
    health?.schedulerReason === "unauthorized" ||
    health?.lastFailureCategory === "auth_unavailable" ||
    health?.lastFailureCategory === "auth_refresh_failed"
  ) {
    return "auth";
  }
  if (
    health?.schedulerReason === "quota" ||
    (!official && isBlockingCodexAccountQuotaError(account))
  ) {
    return "quota";
  }
  if (health?.schedulerAvailable === false || health?.available === false) {
    return "unavailable";
  }
  return null;
}

type PoolMemberStatus =
  CodexLocalAccessAccountPoolHealth["accountStatuses"][number];

export function isRecoverableReason(reason: string | null | undefined): boolean {
  return ![
    "state_refreshing",
    "disabled",
    "missing",
    "quota_reserved",
    "model_excluded",
    "model_disabled",
    "model_not_supported",
    "model_not_available",
    "not_found",
    "image_policy_blocked",
    "pool_unavailable",
    "auth_not_found",
  ].includes(reason?.trim().toLowerCase() ?? "");
}

export function poolMemberIssueKind(member: PoolMemberStatus): HealthIssueKind {
  if (member.available) return "unavailable";
  const code = member.reasonCode.trim().toLowerCase();
  if (code.includes("cooldown")) return "cooldown";
  if (
    code.includes("auth") ||
    code.includes("token") ||
    code.includes("unauthorized")
  ) {
    return "auth";
  }
  if (code.includes("quota")) return "quota";
  if (code === "missing") return "missing";
  return "unavailable";
}

// A pool diagnostic only describes the endpoints explicitly named by that request.
export function endpointRecoveryAction(
  row: OverloadMember,
  suppressed: readonly string[] | undefined,
  pools: readonly Pick<CodexLocalAccessAccountPoolHealth, "accountStatuses">[],
) {
  const { endpoint, health, paused, auth, bound } = row.channels[0];
  if (paused || row.entry || suppressed?.includes(endpoint.id)
    || endpoint.service_source_issue === "unconfirmed") return;
  if (auth) return "reauthorize";
  const statuses = pools.flatMap(pool => pool.accountStatuses.filter(member => member.accountId === endpoint.id));
  if (statuses.length) {
    if (statuses.some(member => !member.available && poolMemberIssueKind(member) === "auth")) return "reauthorize";
    if (statuses.some(member => !member.available && isRecoverableReason(member.reasonCode))) return "reset";
    return;
  }
  if (endpoint.id.startsWith("chatgpt_plan_") || (row.origin && !health)) return;
  const issue = issueKindForHealth(endpoint, health ?? null, bound);
  if (issue === "auth") return "reauthorize";
  if (issue && issue !== "missing" && isRecoverableReason(health?.schedulerReason)) return "reset";
}
