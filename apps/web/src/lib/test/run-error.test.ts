// SPDX-License-Identifier: Apache-2.0

/**
 * A run keeps whatever ended it verbatim; `runErrorText` says it in the reader's language from
 * what the server classified — the run's `status` and its `model_error` — and shows the stored
 * text as written when nothing classified it. It reads that text only for the platform's own marks:
 * a member's cancellation, a question abandoned or lost.
 */

import { describe, expect, it } from "bun:test";
import type { TFunction } from "i18next";
import { CANCELLED_BY_USER, QUESTION_ABANDONED, QUESTION_LOST } from "@appstrate/core/run-status";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import { findRunErrorReason, runErrorText } from "../run-error.ts";

/** Echoes the key and its values, so the test reads which sentence was chosen. */
const t = ((key: string, values?: Record<string, unknown>) =>
  values ? `${key} ${JSON.stringify(values)}` : key) as unknown as TFunction;

type Category =
  | "credential_unavailable"
  | "rate_limited"
  | "upstream_unavailable"
  | "invalid_request"
  | "unknown";
const modelError = (category: Category, status: number | null, message: string | null) => ({
  category,
  retryable: category !== "credential_unavailable" && category !== "invalid_request",
  status,
  message,
});
const failed = (error: string | null, model_error: ReturnType<typeof modelError> | null = null) =>
  runErrorText({ status: "failed", error, model_error }, t);

describe("runErrorText", () => {
  it("words a cancelled run as a member's cancellation, whatever its text", () => {
    expect(runErrorText({ status: "cancelled", error: "Cancelled by user" }, t)).toBe(
      "agents:run.cancelledByUser",
    );
    // The same text on a failed run is not a cancellation.
    expect(failed("Cancelled by user")).toBe("Cancelled by user");
  });

  it("tells who cancelled a child run: a member, or else its parent run", () => {
    const child = { status: "cancelled", root_run_id: "run_root" };
    expect(runErrorText({ ...child, error: CANCELLED_BY_USER }, t)).toBe(
      "agents:run.cancelledByUser",
    );
    for (const error of ["Cancelled by its ancestor run run_root", null]) {
      expect(runErrorText({ ...child, error }, t)).toBe("agents:run.cancelledByParentRun");
    }
  });

  it("tells a question abandoned from a run somebody stopped", () => {
    for (const root_run_id of [null, "run_root"]) {
      const run = { status: "cancelled", root_run_id, error: QUESTION_ABANDONED };
      expect(runErrorText(run, t)).toBe("agents:run.questionAbandoned");
    }
  });

  it("tells a question that could not be recorded, whatever model error came before it", () => {
    expect(failed(QUESTION_LOST)).toBe("agents:run.questionLost");
    expect(failed(QUESTION_LOST, modelError("rate_limited", 429, "slow down"))).toBe(
      "agents:run.questionLost",
    );
    const run = { status: "failed", error: QUESTION_LOST };
    expect(runErrorText(run, t, "quota_exhausted")).toBe("agents:run.questionLost");
  });

  it("names a refused credential or a rate limit by its category", () => {
    expect(failed("401 …", modelError("credential_unavailable", 401, "invalid x-api-key"))).toBe(
      "agents:run.error.modelRefused",
    );
    expect(failed("429 …", modelError("rate_limited", 429, "slow down"))).toBe(
      "agents:run.error.modelRateLimited",
    );
  });

  it("carries the provider's own sentence with its status", () => {
    expect(failed("400 …", modelError("invalid_request", 400, "prompt is too long"))).toBe(
      'agents:run.error.model {"status":400,"message":"prompt is too long"}',
    );
  });

  it("shows the stored text when nothing classified it, or the provider said nothing", () => {
    // Text shaped like a provider refusal is NOT parsed: with no `model_error`, it is shown.
    expect(failed('429 {"error":{"message":"slow down"}}')).toBe(
      '429 {"error":{"message":"slow down"}}',
    );
    expect(failed("400 {}", modelError("invalid_request", 400, null))).toBe("400 {}");
    expect(failed("fetch failed", modelError("unknown", null, null))).toBe("fetch failed");
    expect(failed(null)).toBe("");
  });

  it("names the journal's runtime-version reason before the provider's own sentence", () => {
    const refusal = modelError(
      "invalid_request",
      400,
      "Claude Code 2.1.280 does not support this model",
    );
    const run = { status: "failed", error: "400 …", model_error: refusal };
    expect(
      runErrorText({ ...run, model_error: { ...refusal, reason: "runtime_version_too_old" } }, t),
    ).toBe("agents:run.error.runtimeVersionTooOld");
    expect(runErrorText(run, t, "runtime_version_too_old")).toBe(
      "agents:run.error.runtimeVersionTooOld",
    );
    // A cancellation stays a cancellation, whatever the journal says.
    expect(runErrorText({ status: "cancelled", error: null }, t, "runtime_version_too_old")).toBe(
      "agents:run.cancelledByUser",
    );
  });
});

describe("an exhausted quota", () => {
  const run = (category: "rate_limited" | "credential_unavailable" | "unknown") => ({
    status: "failed",
    error: "raw",
    model_error: {
      category,
      retryable: category !== "credential_unavailable",
      status: 429,
      message: "No.",
      reason: "quota_exhausted" as const,
    },
  });

  it("is told by its own sentence, whatever its category", () => {
    for (const category of ["rate_limited", "credential_unavailable", "unknown"] as const) {
      expect(runErrorText(run(category), t)).toBe("agents:run.error.quotaExhausted");
    }
  });
});

describe("findRunErrorReason", () => {
  const errorStep = (data: Record<string, unknown>, id = "9"): PublicTranscriptEntry => ({
    id,
    turn_id: "trn_1",
    kind: "step",
    type: "error",
    level: "error",
    data,
  });

  it("reads a known reason off the run's error step", () => {
    const entries: PublicTranscriptEntry[] = [
      {
        id: "1",
        turn_id: "trn_1",
        kind: "step",
        type: "log",
        level: "info",
        data: { reason: "runtime_version_too_old" },
      },
      errorStep({
        message: "refused",
        error_category: "invalid_request",
        retryable: false,
        reason: "runtime_version_too_old",
      }),
    ];
    expect(findRunErrorReason(entries)).toBe("runtime_version_too_old");
  });

  it("is null without entries, without a reason, or with a reason it has no sentence for", () => {
    expect(findRunErrorReason(undefined)).toBeNull();
    expect(findRunErrorReason([errorStep({ error_category: "invalid_request" })])).toBeNull();
    expect(findRunErrorReason([errorStep({ reason: "something_else" })])).toBeNull();
    expect(findRunErrorReason([errorStep({ reason: "toString" })])).toBeNull();
    // Only an error step carries the reason.
    expect(
      findRunErrorReason([
        {
          id: "1",
          turn_id: "trn_1",
          kind: "step",
          type: "warning",
          level: "warn",
          data: { reason: "runtime_version_too_old" },
        },
      ]),
    ).toBeNull();
  });

  it("leaves the run's sentence as it is when the transcript names no reason", () => {
    const run = {
      status: "failed",
      error: "400 …",
      model_error: modelError("invalid_request", 400, "prompt is too long"),
    };
    const reason = findRunErrorReason([errorStep({ reason: "something_else" })]);
    expect(runErrorText(run, t, reason)).toBe(
      'agents:run.error.model {"status":400,"message":"prompt is too long"}',
    );
  });
});
