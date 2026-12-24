// SPDX-License-Identifier: Apache-2.0

/**
 * Request-Id middleware — generates a unique `req_` prefixed ID for every request.
 * Sets the `Request-Id` response header and stores `requestId` in Hono context.
 *
 * Also extracts and validates the inbound W3C `traceparent` header (RFC editor
 * draft / W3C Trace Context Recommendation). When present and well-formed,
 * the header is echoed on the response, set on the Hono context as
 * `traceparent`, and bound to the request's async chain so its log lines carry
 * the trace ids. Malformed headers are silently dropped — never echoed back,
 * never logged — so a broken upstream cannot pollute the trace correlation
 * surface.
 */

import type { Context, Next } from "hono";
import { parseTraceparent } from "@appstrate/afps-runtime/transport";
import { runWithTraceContext } from "@appstrate/core/logger";
import { isResponsesPath } from "../services/responses/error.ts";
import type { AppEnv } from "../types/index.ts";

/**
 * Generates a `req_` prefixed request ID using crypto.randomUUID(),
 * stores it in Hono context, and adds the `Request-Id` response header.
 * Also propagates the inbound W3C `traceparent` header to context +
 * response when valid.
 */
export function requestId() {
  return async (c: Context<AppEnv>, next: Next) => {
    const id = `req_${crypto.randomUUID()}`;
    c.set("requestId", id);

    const inbound = c.req.header("traceparent");
    const trace = parseTraceparent(inbound);
    if (trace) {
      c.set("traceparent", inbound);
    }

    // Bind the trace context on the async chain so every pino log line
    // emitted while serving this request carries `trace_id` / `span_id`
    // / `trace_flags` per OTel log-correlation conventions. Outside the
    // trace scope (no inbound traceparent), the mixin is a no-op.
    if (trace) {
      await runWithTraceContext(
        {
          traceId: trace.traceId,
          spanId: trace.spanId,
          traceFlags: trace.flags,
        },
        () => next(),
      );
    } else {
      await next();
    }

    c.header("Request-Id", id);
    // Where OpenAI's clients read it.
    if (isResponsesPath(c.req.path)) c.header("x-request-id", id);
    if (trace && inbound) {
      // Echo the validated header back so a curl --verbose round-trip
      // confirms the platform participates in the trace. Routes that
      // make their own outbound calls should use parseTraceparent +
      // nextTraceContext to mint a child span — the response echo is
      // observability, not propagation.
      c.header("traceparent", inbound);
    }
  };
}
