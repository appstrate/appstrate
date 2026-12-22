// SPDX-License-Identifier: Apache-2.0

/** The words of an integration's recorded calls: who made one, on what, and how it ended. */

import type { IntegrationCall, IntegrationUsage } from "../hooks/use-integration-usage";
import type { CallOrigin } from "./usage-view";

/** Callers no agent names: with `count`, one call's, or all of an origin's taken together. */
export const CALLER_LABELS: Record<CallOrigin, string> = {
  agent: "integration.usage.caller.agent",
  inline_run: "integration.usage.caller.inlineRun",
  deleted_agent: "integration.usage.caller.deletedAgent",
  chat: "integration.usage.caller.chat",
  api: "integration.usage.caller.api",
};

type Target = Pick<IntegrationUsage["tools"][number], "tool_name" | "method" | "host">;

/** The method and the host of a call over HTTP: its path is not recorded. */
export const requestText = ({ method, host }: Pick<Target, "method" | "host">): string =>
  [method, host].filter((part) => part !== null).join(" ");

/** The tool, else the request. */
export const toolText = (row: Target): string => row.tool_name ?? requestText(row);

/** What a call that went out can end on short of an HTTP status: the proxy's and the MCP doors' codes. */
const PROXY_FAILURES: Record<string, string> = {
  unauthorized_target: "integration.usage.result.unauthorizedTarget",
  blocked_target: "integration.usage.result.blockedTarget",
  credential_unusable: "integration.usage.result.credentialUnusable",
  encryption_key_unavailable: "integration.usage.result.keyUnavailable",
  session_store_unavailable: "integration.usage.result.sessionNotSaved",
  upstream_unresolvable: "integration.usage.result.unresolvable",
  upstream_unreachable: "integration.usage.result.unreachable",
  upstream_timeout: "integration.usage.result.timeout",
  upstream_response_too_large: "integration.usage.result.tooLarge",
  bad_gateway: "integration.usage.result.unreadable",
};

const HTTP_FAILURES: Record<string, string> = {
  "401": "integration.usage.result.unauthenticated",
  "403": "integration.usage.result.forbidden",
  "404": "integration.usage.result.notFound",
  "429": "integration.usage.result.tooMany",
};

function httpFailure(status: string): string {
  if (HTTP_FAILURES[status]) return HTTP_FAILURES[status];
  if (status.startsWith("4")) return "integration.usage.result.refused";
  if (status.startsWith("5")) return "integration.usage.result.serviceError";
  return "integration.usage.result.unexpected";
}

/** The locale key saying how a call ended; it takes `{{status}}`. */
export function resultLabel({
  failed,
  tool_error,
  outcome,
}: Pick<IntegrationCall, "failed" | "tool_error" | "outcome">): string {
  if (outcome === "cancelled") return "integration.usage.result.cancelled";
  if (!failed) return "integration.usage.result.succeeded";
  if (tool_error) return "integration.usage.result.toolError";
  if (/^\d{3}$/.test(outcome)) return httpFailure(outcome);
  return PROXY_FAILURES[outcome] ?? "integration.usage.result.failed";
}
