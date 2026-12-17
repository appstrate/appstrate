// SPDX-License-Identifier: Apache-2.0

/**
 * The runner protocol gate: a runner outside the platform (the CLI) states the
 * event protocol it speaks in `Appstrate-Runner-Protocol`
 * (`@appstrate/afps-runtime/events`), and a run is launched or fed only when it
 * is this platform's. One version is accepted, never a range: a runner built
 * against another release is refused with the command that updates it
 * (`docs/NO_TRANSITIONAL_CODE.md`).
 *
 * Mounted on `POST /api/runs/remote`, ahead of anything that writes, and asked
 * by the run-sink guard for a run whose `run_origin` is `remote`. A run the
 * platform executes is bound by the image version contract instead, so a deploy
 * never cuts off a run started on the previous image.
 */

import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { RUNNER_PROTOCOL_HEADER, RUNNER_PROTOCOL_VERSION } from "@appstrate/afps-runtime/events";
import { ApiError } from "./errors.ts";
import type { AppEnv } from "../types/index.ts";

/** Throws `400 runner_protocol_mismatch` unless the request speaks this platform's protocol. */
export function assertRunnerProtocol(c: Context<AppEnv>): void {
  const sent = c.req.header(RUNNER_PROTOCOL_HEADER);
  if (sent === RUNNER_PROTOCOL_VERSION) return;
  const stated = sent === undefined ? "no runner protocol version" : `runner protocol ${sent}`;
  throw new ApiError({
    status: 400,
    code: "runner_protocol_mismatch",
    title: "Runner Protocol Mismatch",
    detail:
      `This runner sends ${stated} (${RUNNER_PROTOCOL_HEADER}); this platform requires ` +
      `${RUNNER_PROTOCOL_VERSION}. Update the CLI with \`appstrate self-update\`. If it is ` +
      "already up to date, the platform runs an older release than the CLI.",
    param: RUNNER_PROTOCOL_HEADER,
  });
}

export const requireRunnerProtocol = createMiddleware<AppEnv>(async (c, next) => {
  assertRunnerProtocol(c);
  await next();
});
