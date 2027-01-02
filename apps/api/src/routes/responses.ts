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
import { toPgSafe } from "@appstrate/db/pg-safe";
import { TERMINAL_RUN_STATUSES } from "@appstrate/db/run-status";
import type { EnrichedRun } from "@appstrate/shared-types";
import { ApiError, invalidRequest, notFound } from "../lib/errors.ts";
import { activeSpacesForAgentVersion } from "../lib/launch-spaces.ts";
import { logger } from "../lib/logger.ts";
import { callerPermissions } from "../lib/permissions.ts";
import { dispatchInProcess } from "../lib/platform-app.ts";
import { readNamedRun } from "../lib/named-run.ts";
import { requireRunsRead, runVisibilityFilter } from "../lib/run-visibility.ts";
import { getSpaceScope } from "../lib/scope.ts";
import { requireActiveAgent, requireAgent } from "../middleware/guards.ts";
import { rateLimit, rateLimitAgentLaunch } from "../middleware/rate-limit.ts";
import { requirePermission } from "../middleware/require-permission.ts";
import { isShuttingDown } from "../middleware/shutdown-gate.ts";
import { authorizationOf } from "../middleware/stream-authorization.ts";
import { launchAgentRun, readRunInRequestSpace } from "../services/request-run-launch.ts";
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
import { resolveReferences } from "../services/responses/references.ts";
import {
  assertSupportedParameters,
  parseCreateRequest,
  parseModel,
  readInput,
  RETRIEVE_PARAMETERS,
  toAgentRequest,
} from "../services/responses/request.ts";
import { toResponse } from "../services/responses/response.ts";
import type { ResponseEvent } from "../services/responses/schema.ts";
import { readTools } from "../services/responses/tools.ts";
import type { AppEnv } from "../types/index.ts";
import { cancelRequestedRun, runLaunchIdempotency } from "./runs.ts";

/** The agent each create request names, read from its body ahead of the guards that judge it. */
const targets = new WeakMap<Context, ReturnType<typeof parseModel>>();
const targetOf = (c: Context) => targets.get(c)!;

const readTarget: MiddlewareHandler<AppEnv> = async (c, next) => {
  const { model } = await readJsonBody(c, z.object({ model: z.string() }));
  targets.set(c, parseModel(model));
  return next();
};

const readCreateRequest = async (c: Context) =>
  parseCreateRequest(await readJsonBody(c, z.looseObject({}).overwrite(toPgSafe)));

function runReader(c: Context<AppEnv>, runId: string): RunReader {
  return {
    runId,
    scope: getSpaceScope(c),
    readRun: () => readRunInRequestSpace(c, runId, runVisibilityFilter(c)),
  };
}

/** For a door that reads one run the request names: a message of the caller's own is one too. */
const namedRunReader = (c: Context<AppEnv>, runId: string): RunReader => ({
  ...runReader(c, runId),
  readRun: () => readNamedRun(c, (visibility) => readRunInRequestSpace(c, runId, visibility)),
});

const callerOf = (c: Context<AppEnv>): StreamIdentity => ({
  userId: c.get("user").id,
  orgId: c.get("orgId"),
  credential: c.get("credential"),
});

/** The requests of {@link judgeAgain}, each with the caller its guards let read the run. */
const judgings = new WeakMap<Request, StreamIdentity | undefined>();

/**
 * Judges `c`'s caller as their new request to read the run would be: who they are now, the expiry of
 * their credential included, or no one when that request is refused. `failed` when it got no judgment.
 */
async function judgeAgain(
  c: Context<AppEnv>,
  runId: string,
): Promise<{ allowed: StreamIdentity | undefined; failed: boolean }> {
  const { href } = new URL(`/api/responses/${runId}`, c.req.url);
  const request = new Request(href, { headers: c.req.raw.headers });
  judgings.set(request, undefined);
  const { status } = await dispatchInProcess(request);
  return { allowed: judgings.get(request), failed: status >= 500 };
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
const unreadable = (runId: string) => ({
  code: "internal_error",
  message: `The response could not be read to its end: retrieve '${runId}'`,
});

/** What is said to a caller who may no longer read the run. */
const withdrawn = (runId: string) => ({
  code: "unauthorized",
  message: `The access this answer was opened with ended. The run goes on: retrieve '${runId}'`,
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
  /** The run is not followed further: an event, or the response as it was launched with the reason. */
  const sendError = ({ code, message }: { code: string; message: string }) => {
    if (body.stream) return send({ type: "error", code, message, param: null });
    const error = { code: "server_error" as const, message };
    held.write(JSON.stringify({ ...toResponse(run, [], background), error }));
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
    const { allowed, failed } = await judgeAgain(c, run.id);
    if (allowed && !signal.aborted) return register(authorization, allowed);
    authorization.abandon();
    if (signal.aborted) return;
    sendError(failed ? unreadable(run.id) : withdrawn(run.id));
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
    if (!response) throw new Error("The run was deleted");
    held.write(JSON.stringify(response));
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
      const tools = readTools(body.tools ?? []);
      const input = readInput(
        await resolveReferences(body.input, (runId) => runReader(c, runId)),
        !!body.previous_response_id,
      );
      if (body.previous_response_id && input.earlier.length > 0) {
        throw invalidRequest(
          "`previous_response_id` already holds the conversation: send only what is new in `input`, the function call outputs and the message",
          "previous_response_id",
        );
      }
      const { run, warnings } = await launchAgentRun(c, {
        agent: c.get("package"),
        version: targetOf(c).version,
        body: { previous_response_id: body.previous_response_id ?? undefined },
        requestFor: (agent) => toAgentRequest(agent, input),
        launchedBy: "application",
        application: { tools, results: input.results },
      });
      return c.json({ ...run, warnings }, 201);
    },
  );

  // GET /api/responses/:id: the run and its transcript, as their own routes give them.
  router.get("/responses/:id", requireRunsRead, answerJudging, rateLimit(120), async (c) => {
    assertSupportedParameters(c.req.query(), RETRIEVE_PARAMETERS);
    const response = await readResponse(namedRunReader(c, c.req.param("id")!));
    if (!response) throw notFound("Run not found");
    return c.json(response);
  });

  // POST /api/responses/:id/cancel: `POST /api/runs/:id/cancel`, but a response that has ended is
  // answered as it ended, as the format has it. A caller who may cancel the run and not read it is
  // given no output, nor how an ended run ended.
  router.post("/responses/:id/cancel", requirePermission("runs", "cancel"), async (c) => {
    const id = c.req.param("id")!;
    const permissions = callerPermissions(c);
    if (!canReadRuns((permission) => permissions.has(permission))) {
      return c.json(toResponse(await cancelRequestedRun(c, id), []));
    }
    await cancelRequestedRun(c, id).catch((err: unknown) => {
      if (!(err instanceof ApiError && err.code === "not_cancellable")) throw err;
    });
    const response = await readResponse(namedRunReader(c, id));
    if (!response) throw notFound("Run not found");
    return c.json(response);
  });

  return router;
}
