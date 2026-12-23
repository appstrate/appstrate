// SPDX-License-Identifier: Apache-2.0

/**
 * A saved agent behind the wire format of OpenAI's Responses API: the launch, the reads and the
 * cancel of a run, with their guards, for a client that only knows `baseURL` and an API key. A
 * response is a run and its id is the run's. See `docs/architecture/RESPONSES_API.md`.
 */

import { Hono } from "hono";
import type { Context, MiddlewareHandler } from "hono";
import { z } from "zod";
import { getErrorMessage } from "@appstrate/core/errors";
import { canReadRuns } from "@appstrate/core/permissions";
import { readJsonBody } from "@appstrate/core/request-body";
import { TERMINAL_RUN_STATUSES } from "@appstrate/db/run-status";
import type { EnrichedRun } from "@appstrate/shared-types";
import { ApiError, invalidRequest, notFound } from "../lib/errors.ts";
import { activeSpacesForAgentVersion } from "../lib/launch-spaces.ts";
import { logger } from "../lib/logger.ts";
import { callerPermissions } from "../lib/permissions.ts";
import { dispatchInProcess } from "../lib/platform-app.ts";
import { requireRunsRead, runVisibilityFilter } from "../lib/run-visibility.ts";
import { getSpaceScope } from "../lib/scope.ts";
import { requireActiveAgent, requireAgent } from "../middleware/guards.ts";
import { rateLimit, rateLimitAgentLaunch } from "../middleware/rate-limit.ts";
import { requirePermission } from "../middleware/require-permission.ts";
import { isShuttingDown } from "../middleware/shutdown-gate.ts";
import { authorizationOf } from "../middleware/stream-authorization.ts";
import { launchAgentRun, readRunInRequestSpace } from "../services/agent-run-launch.ts";
import {
  acquireStreamSlot,
  beginStreamAuthorization,
  removeSubscriber,
  type StreamIdentity,
} from "../services/realtime.ts";
import {
  readResponse,
  runEnd,
  streamResponse,
  type RunReader,
} from "../services/responses/follow.ts";
import { holdBody } from "../services/responses/held-body.ts";
import {
  assertSupportedParameters,
  parseCreateRequest,
  parseModel,
  readInput,
  RETRIEVE_PARAMETERS,
  toAgentInput,
} from "../services/responses/request.ts";
import { toResponse } from "../services/responses/response.ts";
import type { ResponseError, ResponseEvent } from "../services/responses/schema.ts";
import { runTranscriptWithheld } from "../services/state/transcript.ts";
import type { AppEnv } from "../types/index.ts";
import { cancelRequestedRun, runLaunchIdempotency } from "./runs.ts";

/** The agent each create request names, read from its body ahead of the guards that judge it. */
const targets = new WeakMap<Context, ReturnType<typeof parseModel>>();
const targetOf = (c: Context) => targets.get(c)!;

const readTarget: MiddlewareHandler<AppEnv> = async (c, next) => {
  const { model } = await readJsonBody(c, z.looseObject({ model: z.string() }));
  targets.set(c, parseModel(model));
  return next();
};

const readCreateRequest = async (c: Context) =>
  parseCreateRequest(await readJsonBody(c, z.looseObject({})));

function runReader(c: Context<AppEnv>, runId: string): RunReader {
  const scope = getSpaceScope(c);
  return {
    runId,
    scope,
    readRun: () => readRunInRequestSpace(c, runId, runVisibilityFilter(c)),
    withheld: () => runTranscriptWithheld(scope, runId, callerPermissions(c)),
  };
}

const callerOf = (c: Context<AppEnv>): StreamIdentity => ({
  userId: c.get("user").id,
  orgId: c.get("orgId"),
  credential: c.get("credential"),
});

/** The requests of {@link judgeAgain}, each with the caller its guards let read the run. */
const judgings = new WeakMap<Request, StreamIdentity | undefined>();

/**
 * Judges `c`'s caller as their new request to read the run would be: who they are now, the expiry of
 * their credential included, or `undefined` when that request is refused or fails.
 */
async function judgeAgain(c: Context<AppEnv>, runId: string): Promise<StreamIdentity | undefined> {
  const { href } = new URL(`/api/responses/${runId}`, c.req.url);
  const request = new Request(href, { headers: c.req.raw.headers });
  judgings.set(request, undefined);
  try {
    await dispatchInProcess(request);
  } catch (err) {
    logger.error("The caller of a held response could not be judged again", {
      runId,
      error: getErrorMessage(err),
    });
  }
  return judgings.get(request);
}

/** Ahead of the rate limit, which a request the caller did not make does not count toward. */
const answerJudging: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!judgings.has(c.req.raw)) return next();
  if (!(await runReader(c, c.req.param("id")!).readRun())) throw notFound("Run not found");
  judgings.set(c.req.raw, callerOf(c));
  return c.body(null, 204);
};

/** Stop the run of a client that left before its end. */
async function cancelAbandonedRun(c: Context<AppEnv>, runId: string): Promise<void> {
  // A platform that stops closes its connections itself, and settles the runs it hosts.
  if (isShuttingDown()) return;
  try {
    await cancelRequestedRun(c, runId);
  } catch (err) {
    if (err instanceof ApiError && err.status < 500) return;
    logger.error("The run of a client that left could not be cancelled", {
      runId,
      error: getErrorMessage(err),
    });
  }
}

/** What is said of a run that was launched and can no longer be read. */
const unreadable = (runId: string): ResponseError["error"] => ({
  message: `The response could not be read to its end: retrieve '${runId}'`,
  type: "server_error",
  param: null,
  code: "internal_error",
});

/** What is said to a caller who may no longer read the run, or whose access could not be judged. */
const withdrawn = (runId: string): ResponseError["error"] => ({
  message: `The access this answer was opened with ended or may have changed. The run goes on: retrieve '${runId}'`,
  type: "invalid_request_error",
  param: null,
  code: "unauthorized",
});

/**
 * Answer with the run as it goes, from here on a 200 whatever happens: a client that is told of a
 * failure launches a second run. Resolves once the answer is over, and never rejects.
 */
function holdAnswer(
  c: Context<AppEnv>,
  run: EnrichedRun,
  body: ReturnType<typeof parseCreateRequest>,
  caller: StreamIdentity,
  connection: AbortSignal,
): Promise<void> {
  const background = body.background === true;
  const stopped = new AbortController();
  const { signal } = stopped;
  const stop = () => {
    stopped.abort();
    held.close();
  };
  const leave = () => {
    if (signal.aborted) return;
    stop();
    if (!background) void cancelAbandonedRun(c, run.id);
  };
  const held = holdBody({ keepAlive: body.stream ? ": keep-alive\n\n" : "\n", onGone: leave });
  let sequence = 0;
  const send = (event: ResponseEvent) => {
    const data = JSON.stringify({ ...event, sequence_number: sequence++ });
    held.write(`event: ${event.type}\ndata: ${data}\n\n`);
  };
  const sendError = (error: ResponseError["error"]) => {
    if (!body.stream) return held.write(JSON.stringify({ error }));
    const { message, code } = error;
    send({ type: "error", message, param: null, code });
  };

  const id = `response-${crypto.randomUUID()}`;
  /** Has the caller judged again by the first signal, since `authorization` began, that names them. */
  const register = async (
    authorization: ReturnType<typeof beginStreamAuthorization>,
    allowed: StreamIdentity,
  ) => {
    if (!authorization.open(id, allowed, () => void judge())) await judge();
  };
  /** The run outlives the access it was launched with, as one launched any other way. */
  const judge = async () => {
    const authorization = beginStreamAuthorization();
    const allowed = await judgeAgain(c, run.id);
    if (allowed && !signal.aborted) return register(authorization, allowed);
    authorization.abandon();
    if (signal.aborted) return;
    sendError(withdrawn(run.id));
    stop();
  };

  const reader = runReader(c, run.id);
  const answer = async () => {
    await register(authorizationOf(c), caller);
    if (body.stream) {
      const { drained } = held;
      return streamResponse(reader, { run, background, send, drained, signal });
    }
    // The headers and a first byte go now: a client that hears nothing gives up on the request.
    held.write("\n");
    await runEnd(reader, signal);
    if (signal.aborted) return;
    const response = await readResponse(reader, background);
    held.write(JSON.stringify(response ?? { error: unreadable(run.id) }));
  };

  connection.addEventListener("abort", leave);
  if (connection.aborted) leave();
  c.res = c.body(held.readable, 200, {
    "Content-Type": body.stream ? "text/event-stream" : "application/json",
    "Cache-Control": "no-cache",
    "X-Accel-Buffering": "no",
  });
  return answer()
    .catch((err: unknown) => {
      logger.error("Response failed", { runId: run.id, error: getErrorMessage(err) });
      sendError(unreadable(run.id));
    })
    .finally(() => {
      connection.removeEventListener("abort", leave);
      removeSubscriber(id);
      stop();
    });
}

/**
 * Turn the launched run into the answer the request asked for: its events, or the response once the
 * run has ended, or at once in the background. It stands ahead of the idempotency, which stores the
 * launch: a retry with the same key gets the same run, followed anew.
 */
const answerWithResponse: MiddlewareHandler<AppEnv> = async (c, next) => {
  // Before the launch: the idempotency replaces the request by one that no client can leave.
  const connection = c.req.raw.signal;
  const body = await readCreateRequest(c);
  const caller = callerOf(c);
  const atOnce = body.background === true && !body.stream;
  const releaseSlot = atOnce ? () => {} : acquireStreamSlot(caller);
  let answer: Promise<void> | undefined;
  try {
    await next();
    if (c.res.status !== 201) return;
    const run = (await c.res.json()) as EnrichedRun;
    if (atOnce && !TERMINAL_RUN_STATUSES.has(run.status)) {
      c.res = c.json(toResponse(run, [], true), 200);
      return;
    }
    answer = holdAnswer(c, run, body, caller, connection);
  } finally {
    if (answer) void answer.then(releaseSlot);
    else releaseSlot();
  }
};

export function createResponsesRouter() {
  const router = new Hono<AppEnv>();

  // POST /api/responses: the launch of `POST /api/agents/{scope}/{name}/run`, behind its guards.
  // Reading runs is asked for as well, before anything starts: the answer is a read of the run.
  router.post(
    "/responses",
    readTarget,
    rateLimitAgentLaunch((c) => targetOf(c).agentId),
    requirePermission("agents", "run"),
    requireRunsRead,
    requireAgent((c) => targetOf(c).agentId),
    requireActiveAgent((c) =>
      activeSpacesForAgentVersion(c, ["agents:run"], targetOf(c).version, undefined),
    ),
    answerWithResponse,
    runLaunchIdempotency(),
    async (c) => {
      const body = await readCreateRequest(c);
      const input = readInput(body.input);
      if (body.previous_response_id && input.earlier.length > 0) {
        throw invalidRequest(
          "`previous_response_id` already holds the conversation: send only the new message in `input`",
          "previous_response_id",
        );
      }
      const { run, warnings } = await launchAgentRun(c, {
        agent: c.get("package"),
        version: targetOf(c).version,
        body: { previous_response_id: body.previous_response_id ?? undefined },
        inputFor: (agent) => toAgentInput(agent, input),
        launchedBy: "application",
      });
      return c.json({ ...run, warnings }, 201);
    },
  );

  // GET /api/responses/:id: the run and its transcript, as their own routes give them.
  router.get("/responses/:id", requireRunsRead, answerJudging, rateLimit(120), async (c) => {
    assertSupportedParameters(c.req.query(), RETRIEVE_PARAMETERS);
    const response = await readResponse(runReader(c, c.req.param("id")!));
    if (!response) throw notFound("Run not found");
    return c.json(response);
  });

  // POST /api/responses/:id/cancel: `POST /api/runs/:id/cancel`. A caller who may cancel the run
  // and not read it is given no output.
  router.post("/responses/:id/cancel", requirePermission("runs", "cancel"), async (c) => {
    const run = await cancelRequestedRun(c, c.req.param("id")!);
    const permissions = callerPermissions(c);
    if (!canReadRuns((permission) => permissions.has(permission))) {
      return c.json(toResponse(run, []));
    }
    const response = await readResponse(runReader(c, run.id));
    if (!response) throw notFound("Run not found");
    return c.json(response);
  });

  return router;
}
