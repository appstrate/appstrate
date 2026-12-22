// SPDX-License-Identifier: Apache-2.0

import type { IntegrationCall } from "../hooks/use-integration-usage.ts";

/** A run's successful call of a remote tool, made for its action `call_1`. */
export const CALL: IntegrationCall = {
  id: 7,
  createdAt: "2026-12-21T14:00:05.000Z",
  spaceId: "spc_a",
  connection_id: "c1",
  integration_package_id: "@acme/crm",
  owner_type: "user",
  owner_id: "u_1",
  actor_type: "user",
  actor_id: "u_1",
  apiKeyId: null,
  auth_method: "run_token",
  runId: "run_1",
  tool_call_id: "call_1",
  chat_session_id: null,
  method: "POST",
  host: "crm.acme.test",
  outcome: "200",
  duration_ms: 340,
  mcp_method: "tools/call",
  tool_name: "list_deals",
  tool_error: false,
  request_id: null,
  called_at: null,
  call_id: null,
  origin: "agent",
  failed: false,
  agent_package_id: "@acme/triage",
  agent_name: "Triage",
  actor_name: null,
  connection_label: "Compte ventes",
};

/** A call over the API: no run, no action, no tool. */
export const API_CALL: IntegrationCall = {
  ...CALL,
  runId: null,
  tool_call_id: null,
  origin: "api",
  agent_package_id: null,
  agent_name: null,
  actor_name: "Marie",
  tool_name: null,
  mcp_method: null,
  method: "GET",
};
