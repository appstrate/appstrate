// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

import { McpError, isMcpProtocolError, scrubSecretMaterial } from "@appstrate/mcp-transport";
import type { TokenBudget } from "./token-budget.ts";
import { fitToInlineCap } from "./tool-output-spill.ts";

/**
 * Bound an error thrown by an untrusted upstream before it is re-emitted
 * to the agent as a JSON-RPC error, whose message the runtime turns into
 * tool text. The message is cut like an `isError` result; `data` never
 * reaches the model (the agent runtime reads `message` only), so it is
 * kept only while it fits the inline cap. Cancellations pass untouched.
 */
export function boundUpstreamError(
  err: unknown,
  tokenBudget: TokenBudget,
  signal: AbortSignal | undefined,
): unknown {
  if (signal?.aborted || !(err instanceof Error) || err.name === "AbortError") return err;
  const message = fitToInlineCap(
    scrubSecretMaterial(err.message),
    tokenBudget,
    "upstream error over the inline cap",
  );
  if (isMcpProtocolError(err)) {
    let data = err.data;
    if (data !== undefined) {
      try {
        const json = JSON.stringify(data);
        if (
          !json ||
          tokenBudget.estimate(json) > tokenBudget.inlineCapTokens ||
          scrubSecretMaterial(json) !== json
        )
          data = undefined;
      } catch {
        data = undefined;
      }
    }
    const copy = new McpError(err.code, message, data);
    // Both SDK generations prefix messages in their constructor; the source already includes it.
    copy.message = message;
    return copy;
  }
  return Object.assign(new Error(message), { name: err.name });
}
