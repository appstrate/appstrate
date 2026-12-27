// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import {
  classifyClientTurnError,
  clientTurnErrorFromRateLimit,
  problemRequestId,
  refusalCode,
  turnErrorLogIds,
  turnRefusalOf,
} from "../src/chat/turn-error.ts";

/**
 * The RULES moved to `@appstrate/core/model-error` (tested there, case for
 * case). What is left here is the chat-specific wrapper: unwrapping the error
 * object and handing the engine's own retry verdict to the shared classifier, so
 * only the category crosses to the transcript, never raw provider text.
 */
describe("classifyClientTurnError", () => {
  it("turns an aliased 402 into actionable provider-neutral metadata", () => {
    expect(
      classifyClientTurnError(
        new Error("Upstream model error (status 402). Request ID req_public_123"),
      ),
    ).toEqual({
      category: "credential_unavailable",
      retryable: false,
      requestId: "req_public_123",
    });
  });

  it("classifies throttling as retryable without exposing provider internals", () => {
    expect(classifyClientTurnError("429 rate limit from hidden-backend")).toMatchObject({
      category: "rate_limited",
      retryable: true,
    });
  });

  it("lets an explicit 400 win over the generic upstream wrapper", () => {
    expect(classifyClientTurnError("Upstream model error (status 400)")).toEqual({
      category: "invalid_request",
      retryable: false,
    });
  });

  it("classifies 5xx and unknown failures without retaining raw provider text", () => {
    expect(classifyClientTurnError("provider secret dump status 503")).toEqual({
      category: "upstream_unavailable",
      retryable: true,
    });
    expect(classifyClientTurnError("private opaque backend details")).toEqual({
      category: "unknown",
      retryable: true,
    });
  });

  it("reads the status off the error envelope, not only out of the prose", () => {
    expect(
      classifyClientTurnError(Object.assign(new Error("backend refused"), { status: 429 })),
    ).toMatchObject({ category: "rate_limited" });
  });

  it("reads a plain object's `message`, not only an Error's", () => {
    expect(classifyClientTurnError({ message: "Upstream model error (status 429)" })).toEqual({
      category: "rate_limited",
      retryable: true,
    });
  });

  it("reports a failure that named no request id under the turn's own", () => {
    expect(classifyClientTurnError("private opaque backend details", "req_turn1")).toEqual({
      category: "unknown",
      retryable: true,
      requestId: "req_turn1",
    });
    // An id the upstream envelope exposed is the more specific one: it stays.
    expect(
      classifyClientTurnError("Upstream model error (status 503, req_upstream9)", "req_turn1"),
    ).toMatchObject({ requestId: "req_upstream9" });
  });
});

describe("turnErrorLogIds", () => {
  it("logs the provider's id next to the turn's own: the user may be shown either", () => {
    const shown = classifyClientTurnError(
      "Upstream model error (status 503, req_upstream9)",
      "req_turn1",
    );
    expect(turnErrorLogIds("req_turn1", shown)).toEqual({
      requestId: "req_turn1",
      upstreamRequestId: "req_upstream9",
    });
  });

  it("logs the turn's id alone when the provider named none", () => {
    const shown = classifyClientTurnError("private opaque backend details", "req_turn1");
    expect(turnErrorLogIds("req_turn1", shown)).toEqual({ requestId: "req_turn1" });
    expect(turnErrorLogIds(undefined, undefined)).toEqual({});
  });
});

/**
 * A send refused before any turn started: the error the host's request throws, read
 * structurally (the module does not know the host's error class).
 */
const refused = (fields: Record<string, unknown>) =>
  Object.assign(new Error("Usage not allowed"), fields);

describe("turnRefusalOf", () => {
  it("reads the status, the code and the request id off the thrown error", () => {
    expect(
      turnRefusalOf(refused({ status: 402, code: "quota_exceeded", requestId: "req_abc123" })),
    ).toEqual({ status: 402, code: "quota_exceeded", requestId: "req_abc123" });
  });

  it("keeps what the refusal names, and reads the same off what it kept", () => {
    const errors = [{ field: "integrations.@acme/docs", code: "not_connected" }];
    const refusal = turnRefusalOf(refused({ status: 409, code: "conflict", errors }));
    expect(refusal).toEqual({ status: 409, code: "conflict", errors });
    expect(turnRefusalOf(refusal)).toEqual(refusal!);
    expect(turnRefusalOf(refused({ status: 409, errors: "none" }))).toEqual({ status: 409 });
  });

  it("keeps only a request id's shape, and no empty code", () => {
    expect(
      turnRefusalOf(refused({ status: 500, code: "", requestId: "<b>not an id</b>" })),
    ).toEqual({ status: 500 });
  });

  it("is undefined for an error that carries no status", () => {
    expect(turnRefusalOf(new TypeError("Failed to fetch"))).toBeUndefined();
    expect(turnRefusalOf({ status: "402", code: "quota_exceeded" })).toBeUndefined();
    expect(turnRefusalOf("402")).toBeUndefined();
    expect(turnRefusalOf(undefined)).toBeUndefined();
  });
});

describe("a refused send's 429", () => {
  it("reads as rate limiting, retryable, whatever its code", () => {
    for (const code of ["rate_limited", "chat_capacity", undefined]) {
      expect(clientTurnErrorFromRateLimit(refused({ status: 429, code }))).toEqual({
        category: "rate_limited",
        retryable: true,
      });
    }
    expect(clientTurnErrorFromRateLimit(refused({ status: 402 }))).toBeUndefined();
  });

  it("names the request id the refusal carries", () => {
    expect(problemRequestId(refused({ status: 429, requestId: "req_429" }))).toBe("req_429");
    expect(problemRequestId(refused({ status: 429 }))).toBeUndefined();
  });
});

describe("refusalCode", () => {
  it("recovers the code of a refusal", () => {
    expect(refusalCode(refused({ status: 402, code: "quota_exceeded" }))).toBe("quota_exceeded");
    expect(refusalCode({ status: 409, code: "needs_reconnection" })).toBe("needs_reconnection");
    for (const status of [401, 403]) {
      expect(refusalCode({ status, code: "x" })).toBe("x");
    }
  });

  it("withholds a non-refusal code, which no user action can clear", () => {
    // `beforeUsage` failing closed rejects with 500 — an internal fault, not
    // something to hand the user a sentence about.
    expect(refusalCode(refused({ status: 500, code: "unexpected" }))).toBeUndefined();
    expect(refusalCode(refused({ status: 429, code: "rate_limited" }))).toBeUndefined();
  });

  it("declines anything that is not a refusal", () => {
    expect(refusalCode("Upstream model error (status 503)")).toBeUndefined();
    expect(refusalCode(undefined)).toBeUndefined();
    expect(refusalCode(refused({ status: 402 }))).toBeUndefined();
    expect(refusalCode(refused({ code: "quota_exceeded" }))).toBeUndefined();
  });
});
