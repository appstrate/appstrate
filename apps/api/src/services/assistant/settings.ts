// SPDX-License-Identifier: Apache-2.0

/** What a person sets on their assistant: read as one state, written as one, judged before the write. */

import { createHash } from "node:crypto";
import type { Context } from "hono";
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { packageDistTags, packages, packageVersions, spacePackages } from "@appstrate/db/schema";
import {
  parseManifestSkills,
  writeManifestSkills,
  type ManifestSkillEntry,
} from "@appstrate/core/dependencies";
import type { ModelGenerationSettings } from "@appstrate/core/model-generation";
import { isModelSelectable } from "@appstrate/core/model-selectable";
import { PACKAGE_CONTENT_ENTRY } from "@appstrate/core/package-files";
import { asRecord } from "@appstrate/core/safe-json";
import { caretRange } from "@appstrate/core/semver";
import type { OrgModelInfo } from "@appstrate/shared-types";
import type { AppEnv } from "../../types/index.ts";
import type { DbOrTx, Tx } from "../../lib/db-helpers.ts";
import { ApiError, conflict, invalidRequest, notFound } from "../../lib/errors.ts";
import { packageAccessSpaces, visibleHomeSpaceId } from "../../lib/package-access.ts";
import { getPackageDisplayName, orgOrSystemFilter } from "../../lib/package-helpers.ts";
import { latestTagJoin } from "../agent-version-resolver.ts";
import { recordAuditFromContext } from "../audit.ts";
import { validateManifestForRoute } from "../authored-manifest.ts";
import { listOrgModels, spaceGenerationForModelPatch } from "../org-models.ts";
import { mutatePackageDraftFiles } from "../package-files.ts";
import { placementRowJoin } from "../package-activation.ts";
import { withPackageDraftLock } from "../package-locks.ts";
import { recordSettingsChanges } from "../package-settings-audit.ts";
import { isPackageActiveHere, updateSpacePackage } from "../space-packages.ts";
import type { Assistant } from "./assistant.ts";
import type { AgentWriter } from "./lock.ts";

export interface AssistantState {
  manifest: Record<string, unknown>;
  instructions: string;
  lockVersion: number;
  modelId: string | null;
  generation: ModelGenerationSettings | null;
  memoryEnabled: boolean;
}

/** `lock`: hold its settings row until the transaction ends, behind the draft's own lock. */
export async function readAssistantState(
  { packageId, scope }: Assistant,
  executor: DbOrTx = db,
  { lock = false } = {},
): Promise<AssistantState> {
  const query = executor
    .select({
      manifest: packages.draftManifest,
      instructions: packages.draftContent,
      lockVersion: packages.lockVersion,
      modelId: spacePackages.modelId,
      generation: spacePackages.generationConfig,
      memoryEnabled: spacePackages.memoryEnabled,
    })
    .from(packages)
    .innerJoin(spacePackages, placementRowJoin(packages.id, scope.spaceId))
    .where(eq(packages.id, packageId));
  const [row] = lock ? await query.for("update", { of: spacePackages }) : await query;
  if (!row) throw notFound("The assistant no longer exists");
  return { ...row, manifest: asRecord(row.manifest), instructions: row.instructions ?? "" };
}

/** The state's version for `ETag` / `If-Match`: its draft's, and its settings, which have none. */
export function assistantVersion(state: AssistantState): string {
  const { lockVersion, modelId, generation, memoryEnabled } = state;
  const settings = JSON.stringify([modelId, generation, memoryEnabled]);
  return `${lockVersion}-${createHash("sha256").update(settings).digest("hex").slice(0, 16)}`;
}

/** What a write changes; an absent field is left as it is. */
export interface AssistantWrite {
  manifest?: Record<string, unknown>;
  instructions?: string;
  modelId?: string | null;
  generation?: ModelGenerationSettings | null;
  memoryEnabled?: boolean;
}

/** The model `userId` may choose, as the chat's own list offers it, or a refusal naming `param`. */
export async function choosableModel(
  orgId: string,
  userId: string,
  modelId: string,
  param: string,
): Promise<OrgModelInfo> {
  const model = (await listOrgModels(orgId, userId)).find(({ id }) => id === modelId);
  if (!model || !isModelSelectable(model)) {
    throw invalidRequest(`Model '${modelId}' is not one this person can choose`, param);
  }
  return model;
}

/**
 * The model the owner chooses, and the generation settings to write, fitted to the model they will
 * run on; a refusal of these names `param`.
 */
export async function fitModel(
  { scope, packageId, userId }: Assistant,
  { modelId, generation }: Pick<AssistantWrite, "modelId" | "generation">,
  param: string,
): Promise<{ model: OrgModelInfo | null; generation: AssistantWrite["generation"] }> {
  const model = modelId ? await choosableModel(scope.orgId, userId, modelId, "model_id") : null;
  const patch = { modelId, generation };
  const fitted = await spaceGenerationForModelPatch(scope, packageId, patch, param);
  return { model, generation: fitted.generation };
}

/** `write`, its manifest through the gate every agent passes. */
export async function judgeAssistantWrite(
  c: Context<AppEnv>,
  { manifest: previous }: AssistantState,
  write: AssistantWrite,
): Promise<AssistantWrite> {
  if (!write.manifest) return write;
  const manifest = await validateManifestForRoute(write.manifest, "agent", c, "author", {
    previous,
  });
  return { ...write, manifest };
}

function assistantChanged(): ApiError {
  return conflict("conflict", "The assistant was changed meanwhile. Reload and try again.");
}

/** Holds the assistant as `state` found it until `tx` ends; 409 `conflict` once any of it moved. */
export async function lockAssistantState(
  tx: Tx,
  assistant: Assistant,
  state: AssistantState,
): Promise<void> {
  await withPackageDraftLock(
    assistant.packageId,
    async (locked) => {
      const now = await readAssistantState(assistant, locked, { lock: true });
      if (assistantVersion(now) !== assistantVersion(state)) throw assistantChanged();
    },
    tx,
  );
}

/** Write a judged `write` on `tx`, all of it or nothing, over the very `state` it was judged on. */
export async function writeAssistant(
  tx: Tx,
  writer: AgentWriter,
  assistant: Assistant,
  state: AssistantState,
  { manifest, instructions, modelId, generation, memoryEnabled }: AssistantWrite,
): Promise<void> {
  const { packageId, scope } = assistant;
  await lockAssistantState(tx, assistant, state);
  if (modelId !== undefined || generation !== undefined || memoryEnabled !== undefined) {
    await updateSpacePackage(
      writer,
      scope,
      packageId,
      { modelId, generationConfig: generation, memoryEnabled },
      { tx },
    );
  }
  if (manifest === undefined && instructions === undefined) return;
  // Last: it uploads the draft's bytes, which no rollback takes back.
  await mutatePackageDraftFiles(
    { id: packageId, type: "agent", orgId: scope.orgId },
    {
      precondition: {
        assertVersion: (current) => {
          if (current !== state.lockVersion) throw assistantChanged();
        },
      },
      ...(manifest ? { manifest } : {}),
      mutate: (files) =>
        instructions === undefined
          ? files
          : {
              ...files,
              [PACKAGE_CONTENT_ENTRY.agent.path]: new TextEncoder().encode(instructions),
            },
    },
    tx,
  );
}

/** The audit of a committed {@link writeAssistant}: the events an ordinary agent's writes record. */
export async function recordAssistantWrite(
  c: Context<AppEnv>,
  { packageId, scope }: Assistant,
  state: AssistantState,
  write: AssistantWrite,
): Promise<void> {
  if (write.manifest !== undefined || write.instructions !== undefined) {
    await recordAuditFromContext(c, {
      action: "package.updated",
      resourceType: "package",
      resourceId: packageId,
      after: { type: "agent" },
    });
  }
  await recordSettingsChanges(c, [
    {
      packageId,
      level: "space",
      spaceId: scope.spaceId,
      changes: {
        modelId: [state.modelId, write.modelId],
        generation: [state.generation, write.generation],
        memoryEnabled: [state.memoryEnabled, write.memoryEnabled],
      },
    },
  ]);
}

export interface SkillFacts {
  id: string;
  display_name: string;
  homeSpaceId: string | null;
  /** The latest published version; `null` when there is none, which no run can load. */
  latestVersion: string | null;
}

/** The skills of `ids` the organization has, by id. Says nothing of who may read them. */
export async function readSkillFacts(
  orgId: string,
  ids: readonly string[],
): Promise<Map<string, SkillFacts>> {
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({
      id: packages.id,
      draftManifest: packages.draftManifest,
      source: packages.source,
      homeSpaceId: packages.homeSpaceId,
      latestVersion: packageVersions.version,
    })
    .from(packages)
    .leftJoin(packageDistTags, latestTagJoin(packages.id))
    .leftJoin(packageVersions, eq(packageVersions.id, packageDistTags.versionId))
    .where(
      and(orgOrSystemFilter(orgId), eq(packages.type, "skill"), inArray(packages.id, [...ids])),
    );
  return new Map(
    rows.map((row) => {
      const shipped = row.source === "system" ? asRecord(row.draftManifest).version : undefined;
      return [
        row.id,
        {
          id: row.id,
          display_name: getPackageDisplayName(row),
          homeSpaceId: row.homeSpaceId,
          latestVersion: typeof shipped === "string" ? shipped : row.latestVersion,
        },
      ];
    }),
  );
}

/**
 * `manifest` declaring exactly the skills `ids`: one it already has keeps its range. One it adds is
 * active in the person's own space, which holds what their teams give them: there, a message and a
 * run both load it.
 */
export async function withSkills(
  { scope }: Assistant,
  manifest: Record<string, unknown>,
  ids: readonly string[],
): Promise<Record<string, unknown>> {
  const declared = new Map(parseManifestSkills(manifest).map((entry) => [entry.id, entry]));
  const added = ids.filter((id) => !declared.has(id));
  const facts = await readSkillFacts(scope.orgId, added);
  for (const id of added) {
    // Before its version, which would say that it exists.
    if (!facts.has(id) || !(await isPackageActiveHere(scope, id))) {
      throw invalidRequest(`No skill '${id}' is within the person's reach`, "skills");
    }
  }
  const entries = [...new Set(ids)].map((id): ManifestSkillEntry => {
    const kept = declared.get(id);
    if (kept) return kept;
    const version = facts.get(id)?.latestVersion;
    if (!version) throw invalidRequest(`Skill '${id}' has no published version to load`, "skills");
    return { id, version: caretRange(version) };
  });
  const next = structuredClone(manifest);
  writeManifestSkills(next, entries);
  return next;
}

/** The sheet of **My assistant**, for its owner. */
export async function assistantWire(
  c: Context<AppEnv>,
  { packageId, scope }: Assistant,
  state: AssistantState,
) {
  const skills = parseManifestSkills(state.manifest);
  const [facts, accessible] = await Promise.all([
    readSkillFacts(
      scope.orgId,
      skills.map(({ id }) => id),
    ),
    packageAccessSpaces(c),
  ]);
  return {
    object: "assistant" as const,
    id: packageId,
    spaceId: scope.spaceId,
    instructions: state.instructions,
    skills: skills.map(({ id, version }) => {
      const skill = facts.get(id);
      return {
        id,
        version,
        display_name: skill?.display_name ?? id,
        /** The space whose people write it; `null` when the caller does not reach it, or for a shipped one. */
        home_space_id: skill ? visibleHomeSpaceId(skill, accessible) : null,
      };
    }),
    model_id: state.modelId,
    generation: state.generation,
    memory_enabled: state.memoryEnabled,
  };
}
