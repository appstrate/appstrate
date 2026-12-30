// SPDX-License-Identifier: Apache-2.0

/**
 * A run that asked, as the run that answers it is launched: the same agent at the same version, or
 * the same inline definition, under what the first one was launched with ({@link optionsInForce}).
 */

import { and, eq, sql } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { packages, runs } from "@appstrate/db/schema";
import { readAgentMessage } from "@appstrate/core/agent-message";
import {
  collectOverridableDependencyIds,
  parseManifestIntegrations,
} from "@appstrate/core/dependencies";
import type { ResolvedConnectionMap } from "@appstrate/core/integration";
import { canComposeInline } from "@appstrate/core/permissions";
import { QUESTION_ABANDONED } from "@appstrate/core/run-status";
import { asRecord } from "@appstrate/core/safe-json";
import { AGENT_INTERACTION_META_KEY } from "@appstrate/core/validation";
import type { EnrichedRun, RunQuestion } from "@appstrate/shared-types";
import type { Actor } from "../lib/actor.ts";
import { runNamed } from "../lib/db-helpers.ts";
import { presentOrUndefined } from "../lib/launch-schemas.ts";
import { agentExecutionBlock } from "../lib/package-access.ts";
import { continuesRun } from "../lib/run-visibility.ts";
import type { OrgScope, SpaceScope } from "../lib/scope.ts";
import { VERSION_SELECTOR_DRAFT } from "./agent-version-resolver.ts";
import { askingColumns, awaitedAnswerer, mayAnswer } from "./run-answer.ts";
import { continuedTurn, type RunContinuation } from "./run-continuation.ts";
import type { LaunchOptions } from "./run-launch.ts";
import { openingAnswer } from "./run-opening.ts";
import { questionOf } from "./run-question.ts";

export type AskedRun = NonNullable<Awaited<ReturnType<typeof readAskedRun>>>;

export async function readAskedRun(scope: SpaceScope, runId: string) {
  const [run] = await db
    .select({
      ...askingColumns,
      packageId: runs.packageId,
      agentScope: runs.agentScope,
      agentName: runs.agentName,
      versionRef: runs.versionRef,
      dependencyOverrides: runs.dependencyOverrides,
      inline: sql<boolean>`coalesce(${packages.ephemeral}, false)`,
      system: sql<boolean>`coalesce(${packages.source} = 'system', false)`,
      /** An inline run's own; empty once its details were purged. */
      manifest: sql<Record<string, unknown>>`
        CASE WHEN ${packages.ephemeral} THEN ${packages.draftManifest} ELSE '{}'::jsonb END`,
      prompt: sql<string>`CASE WHEN ${packages.ephemeral} THEN ${packages.draftContent} ELSE '' END`,
    })
    .from(runs)
    .leftJoin(packages, eq(packages.id, runs.packageId))
    .where(runNamed(scope, runId))
    .limit(1);
  return run ?? null;
}

/**
 * The manifest of an inline run that goes on from another: what that one took, the exchange holds.
 * It takes no input, and a message as that one did.
 */
export function continuedManifest(composed: Record<string, unknown>): Record<string, unknown> {
  const { input: _taken, _meta, ...manifest } = composed;
  const { [AGENT_INTERACTION_META_KEY]: _interaction, ...meta } = asRecord(_meta);
  const message = readAgentMessage(composed);
  if (message) meta[AGENT_INTERACTION_META_KEY] = { message };
  return Object.keys(meta).length > 0 ? { ...manifest, _meta: meta } : manifest;
}

/** The version a launch that answers `run` names: a system agent ships its definition, it has none. */
export const askedVersion = ({ system, versionRef }: AskedRun): string | undefined =>
  system ? undefined : versionRef;

/** The connections a run was bound to; an integration bound to none is chosen anew. */
const boundConnections = (resolved: ResolvedConnectionMap | null | undefined) =>
  Object.fromEntries(
    Object.entries(resolved ?? {})
      .filter(([, bound]) => bound.length > 0)
      .map(([id, bound]) => [id, bound.map(({ connectionId }) => connectionId)]),
  );

/**
 * What a launch of `manifest` runs under: what it `stated`, and, when it answers a run that asked,
 * by a reply or by a message, what that run was launched with wherever it states nothing. Run again,
 * an answer keeps what `again` had, the run that gave it. One rule for every door that continues a
 * run, for an answer never to go on under a connection, a model or a version its question was not
 * asked under. Its connections are those it was bound to, whoever chose them; one that can serve no
 * more stays named, for the launch to refuse it. A model that is gone falls back at the launch.
 */
export async function optionsInForce(
  scope: OrgScope,
  continuation: RunContinuation | undefined,
  manifest: Record<string, unknown>,
  stated: LaunchOptions,
  again?: string,
): Promise<LaunchOptions> {
  const turn = continuation && continuedTurn(continuation);
  if (turn?.status !== "input_required") return stated;
  const [kept] = await db
    .select({
      modelId: runs.modelId,
      generation: runs.generationConfigOverride,
      connections: runs.connectionOverrides,
      resolved: runs.resolvedConnections,
      dependencies: runs.dependencyOverrides,
    })
    .from(runs)
    .where(and(eq(runs.id, again ?? turn.runId), eq(runs.orgId, scope.orgId)));
  // What the present draft no longer declares has nothing left to say.
  const integrations = new Set(parseManifestIntegrations(manifest).map(({ id }) => id));
  const dependencies = collectOverridableDependencyIds(manifest);
  const declared = <T>(ids: ReadonlySet<string>, values: Record<string, T> | null | undefined) =>
    Object.fromEntries(Object.entries(values ?? {}).filter(([id]) => ids.has(id)));
  return {
    modelIdOverride: stated.modelIdOverride ?? kept?.modelId ?? undefined,
    generationConfigOverride: stated.generationConfigOverride ?? kept?.generation ?? undefined,
    connectionOverrides: presentOrUndefined({
      // Picked as `[]`: none, still.
      ...declared(integrations, kept?.connections),
      ...declared(integrations, boundConnections(kept?.resolved)),
      ...stated.connectionOverrides,
    }),
    dependencyOverrides: presentOrUndefined({
      ...declared(dependencies, kept?.dependencies),
      ...stated.dependencyOverrides,
    }),
  };
}

/**
 * Whether a launch that answers `run` passes the guards of its door for who holds `permissions` in
 * its space: composing an inline run, or running a saved agent that is active there; and the drafts
 * the run ran, launched again by who may write them alone.
 */
async function launchesAgain(
  scope: SpaceScope,
  run: AskedRun,
  permissions: ReadonlySet<string>,
  mayRunDraft: (packageId: string) => Promise<boolean>,
): Promise<boolean> {
  const { inline, packageId } = run;
  if (packageId === null || !permissions.has("agents:run")) return false;
  if (inline && !canComposeInline((permission) => permissions.has(permission))) return false;
  const versions = Object.entries(run.dependencyOverrides ?? {});
  if (!inline) versions.push([packageId, askedVersion(run) ?? ""]);
  const drafts = versions.filter(([, version]) => version === VERSION_SELECTOR_DRAFT);
  const [block, ...writable] = await Promise.all([
    inline ? null : agentExecutionBlock(scope, packageId),
    ...drafts.map(([id]) => mayRunDraft(id)),
  ]);
  return block === null && writable.every(Boolean);
}

/** What `run` asked before it ended, for a reader of that run who holds `permissions` in its space. */
export async function readRunQuestion(
  run: Pick<
    EnrichedRun,
    "id" | "orgId" | "spaceId" | "status" | "error" | "answered" | "answered_by_run_id"
  >,
  by: { actor: Actor; runId: string | null },
  permissions: ReadonlySet<string>,
  mayRunDraft: (packageId: string) => Promise<boolean>,
): Promise<RunQuestion | null> {
  const abandoned = run.status === "cancelled" && run.error === QUESTION_ABANDONED;
  if (run.status !== "input_required" && !abandoned) return null;
  const scope = { orgId: run.orgId, spaceId: run.spaceId };
  const [question, stored, answer] = await Promise.all([
    questionOf(scope, run.id),
    abandoned ? null : readAskedRun(scope, run.id),
    // Named only to who may read that run.
    run.answered_by_run_id ? openingAnswer(scope, run.answered_by_run_id) : null,
  ]);
  const awaiting = stored && (await awaitedAnswerer(scope, { ...stored, answered: run.answered }));
  const settles =
    awaiting !== null &&
    continuesRun(permissions, by.actor, stored!) &&
    (await mayAnswer(db, scope.orgId, stored!, by));
  return {
    asked: question ? { call_id: question.callId, questions: question.questions } : null,
    answer: answer ?? null,
    awaiting: awaiting === "message" ? "chat" : awaiting,
    can_answer:
      settles &&
      question !== undefined &&
      (await launchesAgain(scope, stored!, permissions, mayRunDraft)),
    can_abandon: settles && permissions.has("runs:cancel"),
  };
}
