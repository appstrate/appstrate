// SPDX-License-Identifier: Apache-2.0

/** Who may launch a person's assistant: that person, by themselves. */

import { db } from "@appstrate/db/client";
import type { Context } from "hono";
import type { Actor } from "../../lib/actor.ts";
import type { DbOrTx } from "../../lib/db-helpers.ts";
import { conflict, notFound, type ApiError } from "../../lib/errors.ts";
import { dispatchOrigin } from "../../lib/internal-dispatch.ts";
import { calledByLoop } from "../../lib/run-bearer.ts";
import type { AppEnv } from "../../types/index.ts";
import type { LaunchedFrom } from "../platform-ceiling.ts";
import { findAssistant } from "./assistant.ts";
import { assistantOwner } from "./lock.ts";

/**
 * Whether `packageId` is an assistant. It acts for its owner alone: an end-user, or a schedule
 * naming someone else, finds no agent.
 */
export async function assertAssistantActor(
  packageId: string,
  actor: Actor,
  executor: DbOrTx = db,
): Promise<boolean> {
  const owner = await assistantOwner(packageId, executor);
  if (owner === null) return false;
  if (actor.type !== "user" || actor.id !== owner) {
    throw notFound(`Agent '${packageId}' not found`);
  }
  return true;
}

const notLaunchableHere = (detail: string): ApiError =>
  conflict("assistant_not_launchable_here", detail);

/**
 * {@link assertAssistantActor}, and no run or conversation launches it: what a page or another
 * agent wrote would then question the person's memory and bring the answer back.
 */
export async function assertAssistantLaunch(
  packageId: string,
  actor: Actor,
  launchedFrom: LaunchedFrom | undefined,
): Promise<void> {
  if (!(await assertAssistantActor(packageId, actor))) return;
  if (launchedFrom?.kind !== "run" && launchedFrom?.kind !== "chat") return;
  throw notLaunchableHere(
    "The person's assistant is not launched by a run or a conversation. Do the work here, or " +
      "launch another agent.",
  );
}

/**
 * {@link assertAssistantActor}, and no runner outside the platform executes it, its owner's
 * included: it would write the person's memory with nothing on their screen.
 */
export async function assertNoRemoteAssistant(packageId: string, actor: Actor): Promise<void> {
  if (!(await assertAssistantActor(packageId, actor))) return;
  throw notLaunchableHere(
    "A personal assistant runs on the platform alone. Launch it from the dashboard, or write to " +
      "it in the chat.",
  );
}

/** The agent a request's caller is not shown among those to launch: their assistant, for a run or a conversation. */
export async function unofferedAssistant(c: Context<AppEnv>): Promise<string | null> {
  if (!calledByLoop(c) && !dispatchOrigin(c)) return null;
  return (await findAssistant(c.get("orgId"), c.get("user").id))?.packageId ?? null;
}
