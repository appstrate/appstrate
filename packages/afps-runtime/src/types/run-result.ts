// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

import type { TokenUsage } from "@appstrate/afps-shared/token-usage";
import type { TerminalRunStatus } from "@appstrate/core/run-status";
import type { QuestionAskedStepData } from "@appstrate/core/transcript";

/**
 * Aggregated state at the end of a run.
 *
 * Built by the runtime by reducing the stream of {@link RunEvent} values
 * against the canonical AFPS semantics:
 *
 * - `output.emitted` events replace `output` wholesale (last-write-wins;
 *   the reducer assigns `result.output = event.data`, it does NOT merge)
 *
 * Passed to {@link EventSink.finalize} when the run ends.
 */
export interface RunResult {
  output: unknown | null;
  error?: RunError;
  /**
   * Terminal status, stamped by the runner (events alone cannot tell "success"
   * from "cancelled by signal"). See {@link TerminalRunResult}.
   */
  status?: RunTerminalStatus;
  /** Elapsed wall-clock time in milliseconds. Runners populate this. */
  durationMs?: number;
  /**
   * Authoritative token usage for the run — finalize is self-contained and
   * does not race the side-channel `appstrate.metric` event. Required on a
   * `"success"` finalize; zero input and output tokens fails the run.
   */
  usage?: TokenUsage;
  /**
   * Authoritative LLM cost in USD for the runner-source contribution
   * (i.e. the cost the runner itself observed for its own LLM calls).
   * Travels with the finalize POST so cost accounting does not depend on
   * the `appstrate.metric` event having been ingested before finalize.
   * Combines with proxy + credential-proxy ledgers downstream — does NOT
   * include those, only the runner's view.
   */
  cost?: number;
  /**
   * Terminal summary of the end-of-run `outputs/` sweep — how many deliverables
   * the run published and which were LOST (upload abandoned after retries,
   * or dropped for exceeding the per-file cap). Set by a host that sweeps
   * `outputs/` itself, which persists it on the run row and surfaces a
   * "partial deliverables" warning. Absent when the run had no workspace to
   * sweep; `status === "partial"` iff `failed` is non-empty. Independent of the
   * run's terminal success/failure — a successful run can still lose an artifact.
   */
  artifacts?: RunArtifactsSummary;
}

/**
 * Terminal outcome of a run — the `runs.status` values a runner can report. `input_required`, a run
 * that ended on a question to the person, is believed of the platform's in-process loop alone: a
 * remote runner's finalize body that says it is refused.
 */
export type RunTerminalStatus = TerminalRunStatus;

/** A {@link RunResult} with its terminal `status` stamped — what {@link EventSink.finalize} accepts. */
export interface TerminalRunResult extends RunResult {
  status: RunTerminalStatus;
  /**
   * The run succeeded by handing a call over to the application that launched it: it owes no
   * `output`. The in-process loop alone is believed: the platform never reads it off a remote
   * runner's finalize body.
   */
  handedOver?: true;
  /**
   * The call whose question the run ended `input_required` on; `"lost"`: its entry was not stored,
   * and nobody can answer it. Believed of the in-process loop alone, as {@link handedOver}.
   */
  asked?: QuestionAskedStepData | "lost";
  /**
   * The run succeeded with what it had written when its time ran out: the answer cut there may
   * have reported no usage. Believed of the in-process loop alone, as {@link handedOver}.
   */
  cutAtDeadline?: true;
  /**
   * The last event the sink numbered, stored or not, stamped by the sink. Left out by who holds none:
   * the platform closing a run whose sink another process opened, a result read back from its record.
   */
  lastSequence?: number;
}

/**
 * Snake-case terminal artifacts summary carried on {@link RunResult.artifacts}.
 * `status` is `"partial"` exactly when `failed` is non-empty. `published` counts
 * the deliverables the sweep stored; `failed` lists the ones it could NOT (each
 * with the file name and a stable failure `code` — e.g. `"file_too_large"`,
 * `"upload_failed"`).
 */
export interface RunArtifactsSummary {
  status: "complete" | "partial";
  published: number;
  failed: Array<{ name: string; code: string }>;
}

/**
 * Snake-case token-usage shape carried on {@link RunResult.usage} and the
 * `appstrate.metric` event. Mirrors the platform's `runs.tokenUsage` JSONB
 * column shape so finalize can persist it directly without re-mapping.
 *
 * Canonical definition lives in `@appstrate/afps-shared/token-usage` (imported
 * at the top of this file); re-exported here so existing `@appstrate/afps-runtime`
 * importers keep working.
 */
export type { TokenUsage };

/**
 * Error envelope for a failed run.
 *
 * Shape is **MCP-aligned / JSON-RPC-inspired** — `code` / `message` /
 * supplementary data via `context` mirror the JSON-RPC 2.0 error object so
 * AFPS-runtime consumers can adopt MCP/JSON-RPC tooling with minimal glue.
 * It is NOT a strict JSON-RPC error: `code` here is an
 * optional string identifier (e.g. `"timeout"`, `"manifest_invalid"`),
 * whereas JSON-RPC mandates a required integer code. Runtime callers that
 * need wire-compatible JSON-RPC errors must map `code` themselves.
 *
 * All fields beyond `message` are optional and additive — a runner that
 * emits `{ message, stack? }` round-trips through the type unchanged.
 */
export interface RunError {
  /**
   * Stable error code (e.g. `"timeout"`, `"manifest_invalid"`,
   * `"provider_unauthorized"`). Optional; absent for free-form runner errors.
   * Codes carry stronger semantics than message strings — sinks and webhooks
   * SHOULD branch on `code`, not `message`. Note this is a string identifier,
   * not the integer required by strict JSON-RPC 2.0.
   */
  code?: string;
  /** Human-readable message. Required. */
  message: string;
  /**
   * Stack trace when available. Runners are encouraged to omit this in
   * production builds where it would leak internal paths.
   */
  stack?: string;
  /**
   * Structured supplementary data — provider id, target URI, retry count,
   * upstream status code, etc. Mirrors the JSON-RPC 2.0 `data` slot.
   * Bounded — sinks may truncate large payloads to avoid amplifying retries.
   */
  context?: Record<string, unknown>;
  /** RFC 3339 ISO-8601 UTC timestamp when the error was observed. */
  timestamp?: string;
}
