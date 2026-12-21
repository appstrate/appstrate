// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

import { isMcpProtocolError, ProtocolError, scrubSecretMaterial } from "@appstrate/mcp-transport";
import { TokenBudget } from "./token-budget.ts";
import { fitToInlineCap } from "./tool-output-spill.ts";

/**
 * Bound an error thrown by an untrusted upstream before it is re-emitted
 * to the agent as a JSON-RPC error, whose message the runtime turns into
 * tool text. The message is cut like an `isError` result; `data` never
 * reaches the model (the agent runtime reads `message` only), so it is
 * kept only while it fits the inline cap. Cancellations pass untouched. A failure is never charged
 * to the loop's budget.
 */
export function boundUpstreamError(err: unknown, signal?: AbortSignal): unknown {
  if (signal?.aborted || !(err instanceof Error) || err.name === "AbortError") return err;
  const tokenBudget = new TokenBudget();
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
    return new ProtocolError(err.code, message, data);
  }
  return Object.assign(new Error(message), { name: err.name });
}
