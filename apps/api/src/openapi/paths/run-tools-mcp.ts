// SPDX-License-Identifier: Apache-2.0

/**
 * The parts of the run MCP server's operation (`services/run-tools-mcp.ts`),
 * mounted at `POST /api/runs/{id}/mcp`.
 */

import { RUN_ROUTE_RATE_PER_MIN } from "../../middleware/rate-limit.ts";
import {
  MCP_TRANSPORT_400_DESCRIPTION,
  MCP_UNTRUSTED_ORIGIN_DESCRIPTION,
  mcpTransport400Content,
  mcpTransportResponses,
  mcpUnknownMethod,
  mcpUntrustedOriginContent,
  problemContent,
} from "../responses.ts";

export const RUN_TOOLS_MCP_DESCRIPTION =
  "Model Context Protocol server (Streamable HTTP, stateless) serving the tools of the " +
  "`@appstrate/platform` system integration — `log`, `note`, `pin`, `recall_memory`, " +
  "`run_history`, `notify` — for one run. Each tool writes at call time: `log` appends a run " +
  "log, `note` an archive memory, `pin` a pinned slot and, for the `checkpoint` key, the run's " +
  "checkpoint snapshot that `run_history` returns, `notify` an `agent_message` notification to " +
  "each recipient of the run (whoever launched it, else the org's owners and admins; an " +
  "ephemeral run has none and the tool refuses), once per " +
  `run. Rate-limited to ${RUN_ROUTE_RATE_PER_MIN} ` +
  "requests a minute per run, one JSON-RPC message per request: a batch (a JSON array) " +
  "is refused with 400 (`-32600`).";

const untrustedOrigin = {
  description: `\`application/json\`: ${MCP_UNTRUSTED_ORIGIN_DESCRIPTION}.`,
  content: mcpUntrustedOriginContent,
} as const;

/** What the MCP transport and the platform's request pipeline answer on either mount. */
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
  "403": untrustedOrigin,
  ...mcpTransportResponses,
  "404": {
    description:
      "`application/problem+json`: `not_found` — no run with this id, or a platform-origin run. " +
      `\`application/json\`: ${mcpUnknownMethod.description}`,
    content: { ...mcpUnknownMethod.content, ...problemContent },
  },
  "429": { $ref: "#/components/responses/RateLimited" },
} as const;

/** The GET (and every other non-POST verb) of either mount. */
export const runToolsMcpGetResponses = {
  "403": untrustedOrigin,
  "405": {
    description: "`method_not_allowed` — the stateless server has no GET stream; `Allow: POST`.",
    headers: { Allow: { schema: { type: "string", example: "POST" } } },
    content: problemContent,
  },
} as const;
