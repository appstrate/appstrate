// SPDX-License-Identifier: Apache-2.0

/**
 * What a journaled call came from: an agent's run, an inline run, a run whose agent (or whose own
 * row) is gone, a chat conversation, or an API or MCP client.
 */
export const CALL_ORIGINS = ["agent", "inline_run", "deleted_agent", "chat", "api"] as const;
export type CallOrigin = (typeof CALL_ORIGINS)[number];
