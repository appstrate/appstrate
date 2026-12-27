// SPDX-License-Identifier: Apache-2.0

/**
 * A run that asked, as the run that answers it is launched: the same agent at the same version, or
 * the same inline definition, under what the first one was launched with. The caller names none of it.
 */

import { eq, sql } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { packages, runs } from "@appstrate/db/schema";
import {
  collectOverridableDependencyIds,
  parseManifestIntegrations,
} from "@appstrate/core/dependencies";
import type { ConnectionOverrides } from "@appstrate/core/integration";
import { QUESTION_ABANDONED } from "@appstrate/core/run-status";
import { asRecord } from "@appstrate/core/safe-json";
import { AGENT_INTERACTION_META_KEY } from "@appstrate/core/validation";
import type { EnrichedRun, RunQuestion } from "@appstrate/shared-types";
import type { LoadedPackage } from "../types/index.ts";
import type { Actor } from "../lib/actor.ts";
import { runNamed } from "../lib/db-helpers.ts";
import { presentOrUndefined } from "../lib/launch-schemas.ts";
import { continuesRun } from "../lib/run-visibility.ts";
import type { SpaceScope } from "../lib/scope.ts";
import { resolveAgentRunManifest } from "./agent-version-resolver.ts";
import { listReachableConnections } from "./integration-connections.ts";
import { askingColumns, assertAwaits, awaitedAnswerer, mayAnswer } from "./run-answer.ts";
import { openingAnswer } from "./run-opening.ts";
import { questionOf } from "./run-question.ts";
import type { RunTreeScope } from "./run-tree.ts";

export type AskedRun = NonNullable<Awaited<ReturnType<typeof readAskedRun>>>;

export async function readAskedRun(scope: SpaceScope, runId: string) {
  const [run] = await db
    .select({
      ...askingColumns,
      packageId: runs.packageId,
      agentScope: runs.agentScope,
      agentName: runs.agentName,
      versionRef: runs.versionRef,
      modelId: runs.modelId,
      generationConfigOverride: runs.generationConfigOverride,
      connectionOverrides: runs.connectionOverrides,
      dependencyOverrides: runs.dependencyOverrides,
      inline: sql<boolean>`coalesce(${packages.ephemeral}, false)`,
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
 * No input, so no message field either.
 */
export function continuedManifest({
  input: _taken,
  _meta,
  ...manifest
}: Record<string, unknown>): Record<string, unknown> {
  const { [AGENT_INTERACTION_META_KEY]: _field, ...meta } = asRecord(_meta);
  return Object.keys(meta).length > 0 ? { ...manifest, _meta: meta } : manifest;
}

/** What the run or the message that launches holds, read once a choice depends on it. */
type HeldBy = () => Pick<RunTreeScope, "connections">;

/**
 * What `run` was launched with and the run that goes on from it keeps, as a launch body states it. A
 * choice that no longer means anything is left out, as if it had not been made: a connection that is
 * gone or that `heldBy`, the launcher an inline run is held to, is no longer bound to, an integration
 * or a dependency the present draft no longer declares. A model that is gone falls back at the launch.
 */
async function keptOptions(
  { spaceId }: SpaceScope,
  actor: Actor,
  manifest: Record<string, unknown>,
  run: Pick<
    AskedRun,
    "modelId" | "generationConfigOverride" | "connectionOverrides" | "dependencyOverrides"
  >,
  heldBy: HeldBy | undefined,
) {
  const integrations = new Set(parseManifestIntegrations(manifest).map(({ id }) => id));
  const picks = Object.entries(run.connectionOverrides ?? {}).filter(([id]) =>
    integrations.has(id),
  );
  const usable = new Set(
    picks.length === 0
      ? []
      : (
          await listReachableConnections(
            { spaceId, actor },
            "usable",
            picks.map(([id]) => id),
          )
        ).map(({ id }) => id),
  );
  const stands = (integrationId: string, id: string) =>
    usable.has(id) &&
    (!heldBy ||
      !!heldBy().connections?.[integrationId]?.some(({ connectionId }) => connectionId === id));
  const dependencies = collectOverridableDependencyIds(manifest);
  return {
    modelId: run.modelId ?? undefined,
    generation: run.generationConfigOverride ?? undefined,
    connection_overrides: Object.fromEntries(
      picks.filter(([integrationId, ids]) => ids.every((id) => stands(integrationId, id))),
    ),
    dependency_overrides: Object.fromEntries(
      Object.entries(run.dependencyOverrides ?? {}).filter(([id]) => dependencies.has(id)),
    ),
  };
}

/**
 * What the run that answers `asked` launches, for the route and for a run's own launch: `agent`, the
 * saved agent it was, at the version it ran, or without one the inline definition it ran, which a
 * loop that launches it holds to what it holds itself (`heldBy`). Refuses first whoever may not
 * answer, or comes second: they have nothing to fix in the rest.
 */
export async function answeringLaunch(
  scope: SpaceScope,
  by: { actor: Actor; runId: string | null },
  asked: AskedRun,
  agent: LoadedPackage | undefined,
  connectionOverrides: ConnectionOverrides | undefined,
  heldBy: HeldBy | undefined,
) {
  await assertAwaits(db, scope.orgId, asked, by);
  // A system agent ships its definition: it has no version to name.
  const version = agent?.source === "system" ? undefined : asked.versionRef;
  const manifest = agent
    ? (await resolveAgentRunManifest(agent, version)).agent.manifest
    : continuedManifest(asked.manifest);
  const kept = await keptOptions(scope, by.actor, manifest, asked, agent ? undefined : heldBy);
  return {
    version,
    manifest,
    options: {
      ...kept,
      connection_overrides: presentOrUndefined({
        ...kept.connection_overrides,
        ...connectionOverrides,
      }),
    },
  };
}

/** What `run` asked before it ended, for a reader of that run who holds `permissions` in its space. */
export async function readRunQuestion(
  run: Pick<
    EnrichedRun,
    "id" | "orgId" | "spaceId" | "status" | "error" | "answered" | "answered_by_run_id"
  >,
  by: { actor: Actor; runId: string | null },
  permissions: ReadonlySet<string>,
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
  const launches = stored?.inline ? permissions.has("agents:write") : !!stored?.packageId;
  return {
    asked: question ? { call_id: question.callId, questions: question.questions } : null,
    answer: answer ?? null,
    awaiting: awaiting === "message" ? "chat" : awaiting,
    can_answer: settles && permissions.has("agents:run") && launches && question !== undefined,
    can_abandon: settles && permissions.has("runs:cancel"),
  };
}
