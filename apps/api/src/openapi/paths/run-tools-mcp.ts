// SPDX-License-Identifier: Apache-2.0

/**
 * The parts of the run MCP server's operation (`services/run-tools-mcp.ts`),
 * mounted at `POST /api/runs/{id}/mcp`.
 */

import { RUN_ROUTE_RATE_PER_MIN } from "../../middleware/rate-limit.ts";
import {
  MCP_TRANSPORT_400_DESCRIPTION,
  mcpTransport400Content,
  mcpTransportResponses,
  mcpUnknownMethod,
  problemContent,
} from "../responses.ts";

export const RUN_TOOLS_MCP_DESCRIPTION =
  "Model Context Protocol server (Streamable HTTP, stateless) with the `@appstrate/platform` " +
  "tools of one run: `log`, `note`, `edit_note`, `pin`, `recall_memory`, `run_history`, " +
  "`run_context`, `notify`.\n\n" +
  "`recall_memory`, `run_history` and `run_context` only read. `run_context` returns the facts of " +
  "the run: what launched it, the person it acts for, the organization, the space and the " +
  "conversation. The other tools write when they are called:\n\n" +
  "- `log` appends a run log;\n" +
  "- `note` adds an archive memory;\n" +
  "- `edit_note` replaces or deletes one of the actor's own, or deletes a pinned slot;\n" +
  "- `pin` sets a pinned slot; the `checkpoint` key also sets the run's checkpoint, which " +
  "`run_history` returns;\n" +
  "- `notify` sends an `agent_message` notification to whoever launched the run, else to the " +
  "organization's owners and admins, once per run. An ephemeral run has no recipient and the " +
  "tool refuses.\n\n" +
  `Limited to ${RUN_ROUTE_RATE_PER_MIN} requests a minute per run. One JSON-RPC message per ` +
  "request: a batch (a JSON array) is refused with 400 (`-32600`).";

/** What the MCP transport and the platform's request pipeline answer. */
export const runToolsMcpResponses = {
  "200": {
    description:
      "JSON-RPC response. Served as `text/event-stream` when a request carries " +
      "`params._meta.progressToken`, as `application/json` otherwise.",
    content: {
      "application/json": { schema: { type: "object", additionalProperties: true } },
      "text/event-stream": { schema: { type: "string" } },
    },
  },
  "202": {
    description:
      "The body held only JSON-RPC notifications or responses (e.g. `notifications/initialized`): accepted, no body.",
  },
  "400": {
    description:
      `\`application/json\`: ${MCP_TRANSPORT_400_DESCRIPTION}. \`application/problem+json\`: a ` +
      "request the platform refuses before the transport.",
    content: { ...mcpTransport400Content, ...problemContent },
  },
  ...mcpTransportResponses,
  "404": {
    description:
      "`application/problem+json`: `not_found` — no run with this id, or a platform-origin run. " +
      `\`application/json\`: ${mcpUnknownMethod.description}`,
    content: { ...mcpUnknownMethod.content, ...problemContent },
  },
  "429": { $ref: "#/components/responses/RateLimited" },
} as const;

/** The GET, as every other non-POST verb. */
export const runToolsMcpMethodNotAllowed = {
  description: "`method_not_allowed` — the stateless server has no GET stream; `Allow: POST`.",
  headers: { Allow: { schema: { type: "string", example: "POST" } } },
  content: problemContent,
} as const;
