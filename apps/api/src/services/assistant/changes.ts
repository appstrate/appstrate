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
  type ManifestIntegrationEntry,
} from "@appstrate/core/dependencies";
import type { ApiAccess } from "@appstrate/core/api-access";
import { PLATFORM_INTEGRATION_ID, type ConnectionOverrides } from "@appstrate/core/integration";
import type { ModelGenerationSettings } from "@appstrate/core/model-generation";
import { caretRange } from "@appstrate/core/semver";
import type { ScheduleWireDto } from "@appstrate/shared-types";
import type { AgentManifest, LoadedPackage } from "../../types/index.ts";
import { invalidRequest } from "../../lib/errors.ts";
import {
  accountFacts,
  assistantMeans,
  beyondProposal,
  howToGetTools,
  lacksAccount,
  readAddableFacts,
  type AccountFacts,
  type AddableFacts,
  type AddableSight,
} from "../addable-integrations.ts";
import { listReachableConnections } from "../integration-connections.ts";
import {
  readPackageSettingLayers,
  resolvePackageSettings,
  emptySettingLevels,
} from "../package-settings.ts";
import { listOrgModels, requireBoundModel, resolveModelCascade } from "../org-models.ts";
import {
  assertFirable,
  type createScheduleSchema,
  type FiringAgent,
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
import { listToolsToPropose } from "./remote-listing.ts";
import { touchedThing, type ChangeRequest, type RequestOf } from "./change-requests.ts";
import { REQUEST_FIELD } from "./request-field.ts";
import {
  fitModel,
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
      /** It is off in the person's space: accepting switches it on there. */
      switches_on?: true;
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
  firing: FiringAgent;
  accounts: { integrationId: string; connectionId: string }[];
  schedules: ScheduleWrite[];
  shown: ShownChange[];
}

const of = <K extends ChangeRequest["kind"]>(requests: readonly ChangeRequest[], kind: K) =>
  requests.filter((change): change is RequestOf<K> => change.kind === kind);

/** Who a plan is made for: what they know of the person's space, and the run that proposes it. */
export interface PlanReader {
  sight: AddableSight;
  /** In its name, a server whose tools are not known is listed; without one, none is. */
  runId?: string;
}

/**
 * What `requests` would write on the assistant as it stands, and what the card shows of it. Asks
 * nothing of the person's rights ({@link requiredPermissions}); refuses what cannot be applied, in
 * words the model can act on.
 */
export async function planChanges(
  assistant: Assistant,
  requests: readonly ChangeRequest[],
  { sight, runId }: PlanReader,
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
  const integrationChanges = of(requests, "integration");
  const integrations = await planIntegrations(assistant, skills, integrationChanges, sight);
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
    firing: { agent, packageSettings, activating: integrations.activating },
    accounts: integrations.accounts,
    schedules: [],
    shown: [],
  };

  if (integrationChanges.length > 0) {
    const { activating } = integrations;
    const readAfter = () => readAccess(assistant, plan.firing, overridesOf(plan.accounts));
    const [before, planned] = await Promise.all([
      // Activated too, so that an integration switched on since the card changes no line of it.
      readAccess(
        assistant,
        { agent: agentWith(state.manifest, state.instructions), activating },
        null,
      ),
      readAfter(),
    ]);
    let after = planned;
    for (const change of integrationChanges) {
      if (change.action === "set") assertAccountChosen(change, planned, integrations.reachable);
    }
    for (const { code, integrationId: id, connectionId } of planned.errors) {
      const facts = integrations.facts.get(id);
      if (!facts || code !== "needs_reconnection") continue;
      // The one it would use, chosen or alone, whatever others still sign in.
      const accounts = facts.accounts.filter((row) => row.id === connectionId);
      integrations.facts.set(id, { ...facts, account: "needs_reconnection", accounts });
    }
    const unread = [...integrations.facts].filter(
      ([id, facts]) =>
        facts.source === "remote" &&
        !lacksAccount(facts) &&
        facts.pendingTools === 0 &&
        !after.usable.get(id)?.size,
    );
    if (runId && unread.length > 0) {
      await Promise.all(
        unread.map(async ([id, facts]) => {
          const connectionId =
            plan.accounts.find((named) => named.integrationId === id)?.connectionId ??
            after.integrations.get(id)?.accounts[0]?.id;
          const pendingTools = await listToolsToPropose(assistant, facts, connectionId, runId);
          integrations.facts.set(id, { ...facts, pendingTools });
        }),
      );
      after = await readAfter();
    }
    for (const change of integrationChanges) {
      if (change.action === "set") {
        const facts = integrations.facts.get(change.id)!;
        const entry = integrations.current.get(change.id);
        assertToolsUsable(change, facts, after, {
          onList: entry !== undefined,
          means: assistantMeans(runId),
        });
        assertWritingAsked(change, entry, before, after);
      }
      shown.set(change, {
        kind: "integration",
        id: change.id,
        ...(activating.has(change.id) ? { switches_on: true } : {}),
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
  const asked =
    change.reasoning_level === undefined
      ? undefined
      : { ...state.generation, reasoning_level: change.reasoning_level };
  const { model, generation } = await fitModel(
    assistant,
    { modelId: change.model_id, generation: asked },
    "reasoning_level",
  );
  write.modelId = change.model_id;
  write.generation = generation;
  const current = state.modelId
    ? (await listOrgModels(assistant.scope.orgId, assistant.userId)).find(
        ({ id }) => id === state.modelId,
      )
    : undefined;
  return {
    kind: "model",
    before: { id: state.modelId, label: current?.label ?? null, generation: state.generation },
    after: {
      id: change.model_id,
      label: model?.label ?? null,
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
  return withSkills(assistant, manifest, [...ids]);
}

async function planIntegrations(
  assistant: Assistant,
  manifest: Record<string, unknown>,
  changes: RequestOf<"integration">[],
  sight: AddableSight,
) {
  const accounts: ChangePlan["accounts"] = [];
  const activating = new Set<string>();
  /** Of each integration to put on the list, or to change there. */
  const facts = new Map<string, AddableFacts>();
  const current: ReadonlyMap<string, ManifestIntegrationEntry> = new Map(
    parseManifestIntegrations(manifest).map((entry) => [entry.id, entry]),
  );
  if (changes.length === 0)
    return { manifest, accounts, activating, facts, current, reachable: [] };
  const ids = changes.flatMap(({ action, id }) => (action === "set" ? [id] : []));
  const [addable, reachable] = await Promise.all([
    readAddableFacts(assistant.scope, assistant.userId, sight, ids),
    listReachableConnections(
      { spaceId: assistant.scope.spaceId, actor: { type: "user", id: assistant.userId } },
      "usable",
      ids,
    ),
  ]);
  for (const integration of addable) facts.set(integration.integration_package_id, integration);
  const entries = new Map(current);
  for (const change of changes) {
    const { id } = change;
    if (id === PLATFORM_INTEGRATION_ID) {
      throw invalidRequest(
        "The assistant's own tools are not changed here: the person does it on My assistant",
        "id",
      );
    }
    const entry = entries.get(id);
    if (change.action === "remove") {
      if (!entry) throw invalidRequest(`'${id}' is not on the assistant's list`, "id");
      entries.delete(id);
      continue;
    }
    const addable = facts.get(id);
    if (!addable) {
      throw invalidRequest(
        `No integration '${id}' that the person could give you: \`search\` lists those they can`,
        "id",
      );
    }
    if (!addable.active) activating.add(id);
    const api_access: ApiAccess | undefined =
      entry && !change.access
        ? entry.api_access
        : apiAccessFor(change.access ?? "read", entry?.api_access);
    entries.set(id, {
      ...(entry ?? { id, version: caretRange(addable.manifest.version) }),
      tools: change.tools ?? entry?.tools ?? [],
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
  return { manifest: next, accounts, activating, facts, current, reachable };
}

/**
 * Refuses what would leave the integration without a tool for want of a choice of account that
 * another `connection_id` makes. An account to connect or to renew is left to the person, once the
 * integration is on the list.
 */
function assertAccountChosen(
  { id, connection_id }: RequestOf<"integration">,
  { errors, warnings }: AssistantAccess,
  reachable: Awaited<ReturnType<typeof listReachableConnections>>,
): void {
  const verdict = [...errors, ...warnings].find((item) => item.integrationId === id);
  const refuse = (why: string, accounts: readonly AccountFacts[]) =>
    invalidRequest(
      `${why}. ` +
        (accounts.length > 0
          ? "Pass as `connection_id` the one account to use, asking the person when their request " +
            `does not tell which: ${accounts.map((row) => `'${row.id}' (${row.label}${row.needsReconnection ? ", to reconnect first" : ""})`).join(", ")}`
          : "Leave `connection_id` out, or name other tools"),
      "connection_id",
    );
  /** Those that sign in, or will once reconnected. */
  const able = (rows: readonly Parameters<typeof accountFacts>[0][]) =>
    rows.map(accountFacts).filter((row) => !row.needsReconnection || row.renewable);
  const own = able(reachable.filter((row) => row.integrationId === id));
  switch (verdict?.code) {
    case "must_choose_connection": {
      const accounts = verdict.candidateConnections ? able(verdict.candidateConnections) : own;
      if (accounts.length === 0) return;
      throw refuse(`Several accounts could serve '${id}' and none is chosen`, accounts);
    }
    case "needs_reconnection":
      // Without a remedy it is reconnected; imposed on the space, naming another changes nothing.
      if (!verdict.remedy || verdict.remedy === "rebind_by_admin" || own.length === 0) return;
      throw refuse(
        `The account chosen for '${id}' no longer signs in and cannot be reconnected`,
        own,
      );
    case "auth_serves_no_selected_tool":
    case "override_connection_unavailable": {
      const chosen = verdict.connectionId ?? connection_id;
      throw refuse(
        `The account chosen for '${id}' gives none of these tools`,
        own.filter((row) => row.id !== chosen),
      );
    }
    case "override_outranked":
      throw invalidRequest(
        `The person's space imposes the accounts of '${id}', and adds none to them. Leave ` +
          "`connection_id` out",
        "connection_id",
      );
    case "integration_unbound":
      // Imposed on the space, it is no choice of an account.
      if (verdict.source !== "member_pin" && verdict.source !== "org_default") return;
      if (own.length > 0) throw refuse(`'${id}' is set to use no account`, own);
  }
}

const nameList = (names: readonly string[]) => names.slice(0, 40).join(", ") || "none";

/** Each tool named exists and may be used. */
function assertToolsUsable(
  change: RequestOf<"integration">,
  facts: AddableFacts,
  after: AssistantAccess,
  asked: Parameters<typeof howToGetTools>[1],
): void {
  const usable = after.usable.get(change.id) ?? new Map<string, boolean>();
  const named = after.integrations.get(change.id)?.tools ?? [];
  const unknown = named.filter(({ name }) => !usable.has(name)).map(({ name }) => name);
  if (
    usable.size === 0 &&
    (lacksAccount(facts) || beyondProposal({ ...facts, tools: [] }) !== null)
  ) {
    throw invalidRequest(
      `No tool of '${change.id}' can be used yet. ${howToGetTools(facts, asked)}`,
      "id",
    );
  }
  if (named.length === 0 || unknown.length > 0) {
    throw invalidRequest(
      `${named.length === 0 ? "Name the tools" : `Not usable: ${nameList(unknown)}`}. Tools of ` +
        `'${change.id}' usable in the person's space: ${nameList([...usable.keys()])}`,
      "tools",
    );
  }
}

/** Without `access: "write"`, no tool can change anything, but those `entry` keeps that power of. */
function assertWritingAsked(
  { id, access }: RequestOf<"integration">,
  entry: ManifestIntegrationEntry | undefined,
  before: AssistantAccess,
  after: AssistantAccess,
): void {
  if (access === "write") return;
  const had = new Map(before.integrations.get(id)?.tools.map(({ name, writes }) => [name, writes]));
  // A list of all its tools holds those only another account lists.
  const kept = (name: string) => !access && (had.get(name) ?? entry?.tools === "*");
  const writing = (after.integrations.get(id)?.tools ?? []).filter(
    ({ name, writes }) => writes && !kept(name),
  );
  if (writing.length === 0) return;
  throw invalidRequest(
    `These tools can change something: ${nameList(writing.map(({ name }) => name))}. Leave them out, or ` +
      'pass access "write" when the work needs them: the card then says so. With "read", ' +
      "`api_call` is added for GET and HEAD alone",
    "access",
  );
}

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
  const { integrations, errors } = await readAccess(assistant, firing, connections);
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
