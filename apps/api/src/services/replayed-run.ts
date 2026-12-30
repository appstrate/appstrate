// SPDX-License-Identifier: Apache-2.0

/** The run a launch request replays (`rerun_from`). */

import type { Context } from "hono";
import type { QuestionOutcome } from "@appstrate/core/question";
import type { AppEnv } from "../types/index.ts";
import { actorOwns, getActor } from "../lib/actor.ts";
import { conflict, invalidRequest, notFound } from "../lib/errors.ts";
import { callerPermissions } from "../lib/permissions.ts";
import { continuesRun } from "../lib/run-visibility.ts";
import { openingAnswer } from "./run-opening.ts";
import { getRun } from "./state/runs.ts";

/** A run a launch replays: its input, and the run it was itself the continuation of, if any. */
export interface ReplayedRun {
  runId: string;
  /** `undefined`: it recorded none. */
  input: Record<string, unknown> | undefined;
  /** The fields of `input` its record says the caller gave. */
  authoredFields: readonly string[];
  /** How it answered the run it continued, when that one asked. */
  answer: QuestionOutcome | undefined;
  /** `runId` is null once that run is deleted. */
  continued: { runId: string | null } | null;
}

/**
 * Resolve `rerun_from` to what the prior run recorded. Its uploads are recorded as durable
 * `appfile://` files, so the replay never depends on their retention.
 *
 * The new run is given what the prior one was, so the caller must be one who may continue that run
 * (`continuesRun`); any other, another space's included, is answered as for a missing run. The run
 * must also belong to the agent being triggered, whose input schema its input was validated against.
 * A run that opened on an answer is given that answer again.
 */
export async function resolveReplayedRun(
  c: Context<AppEnv>,
  rerunFrom: string | undefined,
  agentPackageId: string,
): Promise<ReplayedRun | undefined> {
  if (rerunFrom === undefined) return undefined;
  if (rerunFrom.length === 0) {
    throw invalidRequest("`rerun_from` must be a run id", "rerun_from");
  }
  const scope = { orgId: c.get("orgId"), spaceId: c.get("spaceId") };
  const actor = getActor(c);
  const prior = await getRun(scope, rerunFrom);
  if (!prior || !continuesRun(callerPermissions(c), actor, prior)) {
    throw notFound("Run not found");
  }
  if (prior.packageId !== agentPackageId) {
    throw conflict(
      "rerun_agent_mismatch",
      `Run '${rerunFrom}' belongs to a different agent — rerun_from can only replay runs of the agent being triggered`,
    );
  }
  if (prior.clientTools !== null) {
    throw conflict(
      "run_has_client_tools",
      `Run '${rerunFrom}' was launched with an application's own tools, or its results of their calls: continue it with \`previous_response_id\`, or send a new request from that application`,
    );
  }
  const input = prior.input;
  if (input !== null && (typeof input !== "object" || Array.isArray(input))) {
    // Defensive: `runs.input` is written from a parsed object, but the column
    // is untyped jsonb — never replay a malformed snapshot.
    throw invalidRequest(`Run '${rerunFrom}' has no replayable input`, "rerun_from");
  }
  const answer = prior.previousRunId === null ? undefined : await openingAnswer(scope, rerunFrom);
  return {
    runId: rerunFrom,
    input: (input as Record<string, unknown> | null) ?? undefined,
    authoredFields: (actorOwns(actor, prior) && prior.authoredFields) || [],
    answer,
    continued: prior.exchangeId === null ? null : { runId: prior.previousRunId },
  };
}
