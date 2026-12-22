// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

import { estimateTokens } from "@appstrate/core/token-budget";
import { isMcpProtocolError, ProtocolError, scrubSecretMaterial } from "@appstrate/mcp-transport";
import { INLINE_CAP_TOKENS } from "./token-budget.ts";
import { cutToInlineCap } from "./tool-output-spill.ts";

/**
 * Bound an error thrown by an untrusted upstream before it is re-emitted
 * to the agent as a JSON-RPC error, whose message the runtime turns into
 * tool text. The message is cut like an `isError` result; `data` never
 * reaches the model (the agent runtime reads `message` only), so it is
 * kept only while it fits the inline cap. Cancellations pass untouched.
 */
export function boundUpstreamError(err: unknown): unknown {
  if (!(err instanceof Error) || err.name === "AbortError") return err;
  const message = cutToInlineCap(
    scrubSecretMaterial(err.message),
    "upstream error over the inline cap",
  );
  if (isMcpProtocolError(err)) {
    let data = err.data;
    if (data !== undefined) {
      try {
        const json = JSON.stringify(data);
        if (!json || estimateTokens(json) > INLINE_CAP_TOKENS || scrubSecretMaterial(json) !== json)
          data = undefined;
      } catch {
        data = undefined;
      }
    }
    return new ProtocolError(err.code, message, data);
  }
  return Object.assign(new Error(message), { name: err.name });
}
