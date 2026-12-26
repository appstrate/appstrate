// SPDX-License-Identifier: Apache-2.0

/**
 * The changes an assistant asks of its own settings, worked out by the platform.
 * {@link planChanges} turns what the model asked into what would be written and into what
 * the card shows, from the stored settings alone; the model's words reach neither, except as the
 * new values themselves. A change the card cannot show is refused here.
 */

import type { z } from "zod";
import {
  parseManifestIntegrations,
  parseManifestSkills,
  writeManifestIntegrations,
} from "@appstrate/core/dependencies";
import type { ApiAccess } from "@appstrate/core/api-access";
import { PLATFORM_INTEGRATION_ID, type ConnectionOverrides } from "@appstrate/core/integration";
import type { ModelGenerationSettings } from "@appstrate/core/model-generation";
import { caretRange } from "@appstrate/core/semver";
import type { ScheduleWireDto } from "@appstrate/shared-types";
import type { AgentManifest, LoadedPackage } from "../../types/index.ts";
import { invalidRequest } from "../../lib/errors.ts";
import { listActiveIntegrationIds, listReachableConnections } from "../integration-connections.ts";
import { readPublishedIntegrationManifests } from "../integration-service.ts";
import {
  readPackageSettingLayers,
  resolvePackageSettings,
  emptySettingLevels,
  type PackageSettingsInForce,
} from "../package-settings.ts";
import {
  listOrgModels,
  requireBoundModel,
  resolveModelCascade,
  spaceGenerationForModelPatch,
} from "../org-models.ts";
import { isPackageActiveHere } from "../space-packages.ts";
import {
  assertFirable,
  type createScheduleSchema,
  type updateScheduleSchema,
} from "../schedule-writes.ts";
import { loadSchedule } from "../scheduler.ts";
import {
  apiAccessFor,
  readAccess,
  type AssistantAccess,
  type IntegrationAccess,
} from "./access.ts";
import type { Assistant } from "./assistant.ts";
import { touchedThing, type ChangeRequest, type RequestOf } from "./change-requests.ts";
import {
  choosableModel,
  readAssistantState,
  readSkillFacts,
  withSkills,
  type AssistantState,
  type AssistantWrite,
} from "./settings.ts";

interface ModelShown {
  /** `null`: the organization's default. */
  id: string | null;
  label: string | null;
  generation: ModelGenerationSettings | null;
}

interface ScheduleShown {
  name: string | null;
  request: string | null;
  cron_expression: string;
  timezone: string;
  enabled: boolean;
}

/** What a scheduled run gets, beside its schedule. */
interface ScheduledRunShown {
  model: { id: string; label: string };
  integrations: IntegrationAccess[];
}

/** One line of the card: the old and new values, each worked out from what is stored. */
export type ShownChange =
  | { kind: "instructions"; before: string; after: string }
  | {
      kind: "skill";
      action: "add" | "remove";
      id: string;
      display_name: string;
    }
  | { kind: "model"; before: ModelShown; after: ModelShown }
  | {
      kind: "integration";
      id: string;
      before: IntegrationAccess | null;
      after: IntegrationAccess | null;
    }
  | {
      kind: "schedule";
      /** `null` for one to create. */
      id: string | null;
      before: ScheduleShown | null;
      after: ScheduleShown | null;
      run: ScheduledRunShown | null;
    }
  | { kind: "memory"; before: boolean; after: boolean };

type ScheduleWrite =
  | { action: "create"; data: z.output<typeof createScheduleSchema> }
  | {
      action: "change";
      existing: ScheduleWireDto;
      data: z.output<typeof updateScheduleSchema>;
    }
  | { action: "remove"; existing: ScheduleWireDto };

export interface ChangePlan {
  /** The settings the plan was made on: a write lands only while they stand. */
  state: AssistantState;
  write: AssistantWrite;
  /** The assistant as it will be, which its schedules are judged on. */
  firing: { agent: LoadedPackage; packageSettings: PackageSettingsInForce };
  accounts: { integrationId: string; connectionId: string }[];
  schedules: ScheduleWrite[];
  shown: ShownChange[];
}

const of = <K extends ChangeRequest["kind"]>(requests: readonly ChangeRequest[], kind: K) =>
  requests.filter((change): change is RequestOf<K> => change.kind === kind);

/**
 * What `requests` would write on the assistant as it stands, and what the card shows of it. Asks
 * nothing of the person's rights ({@link requiredPermissions}); refuses what cannot be applied, in
 * words the model can act on.
 */
export async function planChanges(
  assistant: Assistant,
  requests: readonly ChangeRequest[],
): Promise<ChangePlan> {
  const things = requests.map(touchedThing);
  const twice = things.find((thing, i) => things.indexOf(thing) !== i);
  if (twice) throw invalidRequest(`Two changes of ${twice}: make it one`, "changes");

  const state = await readAssistantState(assistant);
  const write: AssistantWrite = {};
  const shown = new Map<ChangeRequest, ShownChange>();

  for (const change of of(requests, "instructions")) {
    write.instructions = change.text;
    shown.set(change, { kind: "instructions", before: state.instructions, after: change.text });
  }
  for (const change of of(requests, "memory")) {
    write.memoryEnabled = change.enabled;
    shown.set(change, { kind: "memory", before: state.memoryEnabled, after: change.enabled });
  }
  for (const change of of(requests, "model")) {
    shown.set(change, await planModel(assistant, state, change, write));
  }
  const skills = await planSkills(assistant, state.manifest, of(requests, "skill"), shown);
  const integrations = await planIntegrations(assistant, skills, of(requests, "integration"));
  if (integrations.manifest !== state.manifest) write.manifest = integrations.manifest;

  const agentWith = (manifest: Record<string, unknown>, prompt: string): LoadedPackage => ({
    id: assistant.packageId,
    manifest: manifest as AgentManifest,
    prompt,
    source: "local",
  });
  const agent = agentWith(integrations.manifest, write.instructions ?? state.instructions);
  const layers = await readPackageSettingLayers(assistant.scope, assistant.packageId);
  const space = layers.space ?? emptySettingLevels().space;
  const packageSettings = resolvePackageSettings(
    {
      ...space,
      ...(write.modelId !== undefined ? { modelId: write.modelId } : {}),
      ...(write.generation !== undefined ? { generationConfig: write.generation } : {}),
    },
    layers.organization,
  );
  const plan: ChangePlan = {
    state,
    write,
    firing: { agent, packageSettings },
    accounts: integrations.accounts,
    schedules: [],
    shown: [],
  };

  if (integrations.changes.length > 0) {
    const [before, after] = await Promise.all([
      readAccess(assistant, agentWith(state.manifest, state.instructions), null),
      readAccess(assistant, agent, overridesOf(plan.accounts)),
    ]);
    for (const change of integrations.changes) {
      if (change.action === "set") assertToolsUsable(change, after);
      shown.set(change, {
        kind: "integration",
        id: change.id,
        before: before.integrations.get(change.id) ?? null,
        after: after.integrations.get(change.id) ?? null,
      });
    }
  }
  for (const change of of(requests, "schedule")) {
    shown.set(change, await planSchedule(assistant, plan, change));
  }
  plan.shown = requests.map((change) => shown.get(change)!);
  return plan;
}

const overridesOf = (accounts: ChangePlan["accounts"]): ConnectionOverrides | null =>
  accounts.length === 0
    ? null
    : Object.fromEntries(
        accounts.map(({ integrationId, connectionId }) => [integrationId, [connectionId]]),
      );

async function planModel(
  assistant: Assistant,
  state: AssistantState,
  change: RequestOf<"model">,
  write: AssistantWrite,
): Promise<ShownChange> {
  const { orgId } = assistant.scope;
  const chosen = change.model_id
    ? await choosableModel(orgId, assistant.userId, change.model_id, "model_id")
    : null;
  const asked =
    change.reasoning_level === undefined
      ? undefined
      : { ...state.generation, reasoning_level: change.reasoning_level };
  const { generation } = await spaceGenerationForModelPatch(
    assistant.scope,
    assistant.packageId,
    { modelId: change.model_id, generation: asked },
    "reasoning_level",
  );
  write.modelId = change.model_id;
  write.generation = generation;
  const current = state.modelId
    ? (await listOrgModels(orgId, assistant.userId)).find(({ id }) => id === state.modelId)
    : undefined;
  return {
    kind: "model",
    before: { id: state.modelId, label: current?.label ?? null, generation: state.generation },
    after: {
      id: change.model_id,
      label: chosen?.label ?? null,
      generation: generation === undefined ? state.generation : generation,
    },
  };
}

async function planSkills(
  assistant: Assistant,
  manifest: Record<string, unknown>,
  changes: readonly RequestOf<"skill">[],
  shown: Map<ChangeRequest, ShownChange>,
): Promise<Record<string, unknown>> {
  if (changes.length === 0) return manifest;
  const ids = new Set(parseManifestSkills(manifest).map(({ id }) => id));
  for (const { action, id } of changes) {
    if (action === "remove") {
      if (!ids.delete(id)) throw invalidRequest(`The assistant does not load '${id}'`, "id");
      continue;
    }
    if (ids.has(id)) throw invalidRequest(`The assistant already loads '${id}'`, "id");
    ids.add(id);
  }
  const facts = await readSkillFacts(
    assistant.scope.orgId,
    changes.map(({ id }) => id),
  );
  for (const change of changes) {
    shown.set(change, {
      kind: "skill",
      action: change.action,
      id: change.id,
      display_name: facts.get(change.id)?.display_name ?? change.id,
    });
  }
  // Reached: active in the person's own space, which holds what their teams give them.
  return withSkills(assistant.scope.orgId, manifest, [...ids], (id) =>
    isPackageActiveHere(assistant.scope, id),
  );
}

async function planIntegrations(
  assistant: Assistant,
  manifest: Record<string, unknown>,
  changes: RequestOf<"integration">[],
) {
  const accounts: ChangePlan["accounts"] = [];
  if (changes.length === 0) return { manifest, accounts, changes };
  const { orgId, spaceId } = assistant.scope;
  const ids = changes.map(({ id }) => id);
  const [published, active, reachable] = await Promise.all([
    readPublishedIntegrationManifests(ids, orgId),
    listActiveIntegrationIds(ids, spaceId),
    listReachableConnections(
      { spaceId, actor: { type: "user", id: assistant.userId } },
      "usable",
      ids,
    ),
  ]);
  const entries = new Map(parseManifestIntegrations(manifest).map((entry) => [entry.id, entry]));
  for (const change of changes) {
    const { id } = change;
    if (id === PLATFORM_INTEGRATION_ID) {
      throw invalidRequest(
        "The assistant's own tools are not changed here: the person does it on My assistant",
        "id",
      );
    }
    const current = entries.get(id);
    if (change.action === "remove") {
      if (!current) throw invalidRequest(`'${id}' is not on the assistant's list`, "id");
      entries.delete(id);
      continue;
    }
    const version = published.manifests.get(id)?.version;
    if (!active.has(id) || !version) {
      throw invalidRequest(`No integration '${id}' is active in the person's space`, "id");
    }
    const api_access: ApiAccess | undefined = apiAccessFor(
      change.access ?? "read",
      current?.api_access,
    );
    entries.set(id, {
      ...(current ?? { id, version: caretRange(version) }),
      tools: change.tools ?? current?.tools ?? [],
      api_access,
    });
    if (change.connection_id) {
      const mine = reachable.some(
        (row) => row.id === change.connection_id && row.integrationId === id,
      );
      if (!mine) {
        throw invalidRequest(
          `'${change.connection_id}' is not an account of '${id}' the person can use here`,
          "connection_id",
        );
      }
      accounts.push({ integrationId: id, connectionId: change.connection_id });
    }
  }
  const next = structuredClone(manifest);
  writeManifestIntegrations(next, [...entries.values()]);
  return { manifest: next, accounts, changes };
}

/** Each tool named exists and may be used; under `read`, none can change anything. */
function assertToolsUsable(change: RequestOf<"integration">, after: AssistantAccess): void {
  const usable = after.usable.get(change.id) ?? new Map<string, boolean>();
  const named = after.integrations.get(change.id)?.tools ?? [];
  const list = (names: string[]) => names.slice(0, 40).join(", ") || "none";
  const unknown = named.filter(({ name }) => !usable.has(name)).map(({ name }) => name);
  if (named.length === 0 || unknown.length > 0) {
    throw invalidRequest(
      `${named.length === 0 ? "Name the tools" : `Not usable: ${list(unknown)}`}. Tools of ` +
        `'${change.id}' usable in the person's space: ${list([...usable.keys()])}`,
      "tools",
    );
  }
  const writing = named.filter(({ writes }) => writes).map(({ name }) => name);
  if (change.access !== "write" && writing.length > 0) {
    throw invalidRequest(
      `These tools can change something: ${list(writing)}. Leave them out, or pass access ` +
        '"write" when the work needs them: the card then says so',
      "access",
    );
  }
}

/** The free text a schedule of the assistant carries, in its input. */
const REQUEST_FIELD = "request";

const scheduleShown = (schedule: ScheduleWireDto): ScheduleShown => ({
  name: schedule.name,
  request:
    typeof schedule.input?.[REQUEST_FIELD] === "string" ? schedule.input[REQUEST_FIELD] : null,
  cron_expression: schedule.cron_expression,
  timezone: schedule.timezone,
  enabled: schedule.enabled,
});

async function planSchedule(
  assistant: Assistant,
  plan: ChangePlan,
  change: RequestOf<"schedule">,
): Promise<ShownChange> {
  const { action, id, name, request, cron_expression, timezone, enabled } = change;
  if (action === "create") {
    if (!name || !request || !cron_expression || !timezone || id || enabled !== undefined) {
      throw invalidRequest(
        "A new schedule takes `name`, `request`, `cron_expression` and `timezone`, nothing else",
        "changes",
      );
    }
    assertFirable(cron_expression, timezone);
    const connections = overridesOf(plan.accounts);
    plan.schedules.push({
      action,
      data: {
        name,
        cron_expression,
        timezone,
        input: { [REQUEST_FIELD]: request },
        ...(connections ? { connection_overrides: connections } : {}),
      },
    });
    return {
      kind: "schedule",
      id: null,
      before: null,
      after: { name, request, cron_expression, timezone, enabled: true },
      run: await scheduledRun(assistant, plan, connections, null),
    };
  }

  const existing = id ? await loadSchedule(id, assistant.scope) : null;
  if (!existing || existing.packageId !== assistant.packageId) {
    throw invalidRequest(`No schedule '${id ?? ""}' of the assistant`, "id");
  }
  const before = scheduleShown(existing);
  if (action === "remove") {
    plan.schedules.push({ action, existing });
    return { kind: "schedule", id: existing.id, before, after: null, run: null };
  }

  const data = {
    ...(name !== undefined ? { name } : {}),
    ...(cron_expression !== undefined ? { cron_expression } : {}),
    ...(timezone !== undefined ? { timezone } : {}),
    ...(request !== undefined ? { input: { ...existing.input, [REQUEST_FIELD]: request } } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
  };
  if (Object.keys(data).length === 0) {
    throw invalidRequest(`Nothing to change on schedule '${existing.id}'`, "changes");
  }
  const after = {
    ...before,
    ...(name !== undefined ? { name } : {}),
    ...(request !== undefined ? { request } : {}),
    cron_expression: cron_expression ?? before.cron_expression,
    timezone: timezone ?? before.timezone,
    enabled: enabled ?? before.enabled,
  };
  assertFirable(after.cron_expression, after.timezone);
  const named = overridesOf(plan.accounts);
  const connections = named
    ? { ...existing.connection_overrides, ...named }
    : existing.connection_overrides;
  plan.schedules.push({
    action,
    existing,
    data: { ...data, ...(named ? { connection_overrides: connections } : {}) },
  });
  return {
    kind: "schedule",
    id: existing.id,
    before,
    after,
    run: after.enabled
      ? await scheduledRun(assistant, plan, connections, existing.model_id_override)
      : null,
  };
}

/** What each run of the schedule gets, or the refusal of one that could not start. */
async function scheduledRun(
  assistant: Assistant,
  { firing }: ChangePlan,
  connections: ConnectionOverrides | null,
  modelOverride: string | null,
): Promise<ScheduledRunShown> {
  const cascade = await resolveModelCascade(
    assistant.scope.orgId,
    assistant.packageId,
    [...(modelOverride ? [modelOverride] : []), ...firing.packageSettings.modelIds],
    null,
  );
  if (!cascade) throw invalidRequest("The organization has no model for a scheduled run");
  const model = requireBoundModel(cascade.model, null);
  const { integrations, errors } = await readAccess(assistant, firing.agent, connections);
  if (errors.length > 0) {
    throw invalidRequest(
      `A scheduled run could not start: ${errors.map(({ message }) => message).join(" ")}`,
      "changes",
    );
  }
  return {
    model: { id: model.aliasId, label: model.label },
    integrations: [...integrations.values()],
  };
}
