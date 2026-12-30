// SPDX-License-Identifier: Apache-2.0

import type { ApiError } from "../../lib/errors.ts";
import type { ResponseError } from "./schema.ts";

export const RESPONSES_PATH = "/api/responses";

/** Is `path` one of the Responses API, whose clients read OpenAI's error body? */
export function isResponsesPath(path: string): boolean {
  return path === RESPONSES_PATH || path.startsWith(`${RESPONSES_PATH}/`);
}

/** Of a launch, what `input` holds here: the message, its files, the parameters. */
const HELD_BY_INPUT = /^(message|input)(\.|$)/;

/** An integration the agent lacks: no parameter of the request is at fault. */
const LACKED_BY_AGENT = /^integrations\./;

/** The refusal as an OpenAI client reads it; its code stays the platform's. */
export function toResponseError(err: ApiError): ResponseError {
  const fields = err.fieldErrors ?? [];
  const field = err.param ?? fields[0]?.field ?? null;
  const param = field && LACKED_BY_AGENT.test(field) ? null : field;
  const details = fields.map(({ field, message }) => (field ? `${field}: ${message}` : message));
  return {
    error: {
      message: details.length > 0 ? `${err.message} (${details.join("; ")})` : err.message,
      type:
        err.status === 429
          ? "rate_limit_error"
          : err.status >= 500
            ? "server_error"
            : "invalid_request_error",
      param: param && HELD_BY_INPUT.test(param) ? "input" : param,
      code: err.code,
    },
  };
}

/**
 * May the client send the request again by itself? It would on any 409, 429 or 5xx. A create that
 * failed past its checks may have launched its run, and most conflicts stay what they are.
 */
export function isRetryable({ status, code }: ApiError, method: string, path: string): boolean {
  if (status === 429 || status === 503 || code === "idempotency_in_progress") return true;
  return status >= 500 && !(method === "POST" && path === RESPONSES_PATH);
}
