// SPDX-License-Identifier: Apache-2.0

/**
 * The integrations an agent may be given in its person's own personal space: those the activation
 * of a package accepts there, on or not, as far as the caller's credential lets it know of them.
 * Everything is read from what the platform stores, in a fixed number of queries.
 */

import type { Context } from "hono";
import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { parseManifestIntegrations } from "@appstrate/core/dependencies";
import {
  displayAccountId,
  isConnectionOptional,
  isRuntimeBoundIntegration,
  isUnauthenticatedIntegration,
  type IntegrationManifest,
  type IntegrationSourceKind,
} from "@appstrate/core/integration";
import { asRecord } from "@appstrate/core/safe-json";
import { db } from "@appstrate/db/client";
import {
  integrationToolApprovals,
  integrationToolSnapshots,
  packages,
  runs,
} from "@appstrate/db/schema";
import {
  packagesInSight,
  placementAccessSpaces,
  type SpacePermissions,
} from "../lib/package-access.ts";
import { notEphemeralFilter, orgOrSystemFilter } from "../lib/package-helpers.ts";
import { personStanding } from "../lib/person-standing.ts";
import type { AppEnv } from "../types/index.ts";
import { listReachableConnections } from "./integration-connections.ts";
import { sourceKindOrNone } from "./integration-manifest-helpers.ts";
import { readPublishedIntegrationManifests } from "./integration-service.ts";
import {
  judgeToolSpacePolicy,
  loadBlockedTools,
  resolveEffectiveToolCatalog,
} from "./integration-tool-catalog.ts";
import { activeHereSql, placedSql } from "./package-activation.ts";
import { loopHoldsIntegration, loopHoldsPlatformTool } from "./run-tree.ts";
import { integrationIdentity, type IntegrationIdentity } from "./tool-presentation.ts";

/** The tool of `@appstrate/platform` by which a personal assistant proposes a change of itself. */
const PROPOSE_TOOL = "propose_settings";

/** An account of the person, as a proposal chooses one. */
export interface AccountFacts {
  id: string;
  label: string;
  needsReconnection: boolean;
  /** False: nothing tells which account it is, so it is replaced, never reconnected in place. */
  renewable: boolean;
}

/** An integration that can be put on an agent's list and switched on in its person's own space. */
export interface AddableFacts extends IntegrationIdentity {
  /** Of the published version a list pins. */
  manifest: IntegrationManifest;
  description: string;
  source: IntegrationSourceKind;
  /** Switched on in the personal space. */
  active: boolean;
  /**
   * `connected`: an account of the person serves it there; `needs_reconnection`: they have some, and
   * none signs in any more; `not_needed`: it is used without one.
   */
  account: "connected" | "needs_reconnection" | "none" | "not_needed";
  /** The accounts of the person there, those that no longer sign in included, as a launch counts them. */
  accounts: AccountFacts[];
  /** The personal space, where an account is connected to serve it; absent: out of the credential's reach. */
  connectIn?: string;
  /** The tools an agent may use, as far as they are known. */
  tools: { name: string; description?: string }[];
  /** How many more its server lists that the organization has yet to approve. */
  pendingTools: number;
}

export interface AddableIntegration extends AddableFacts {
  /** On the list of the agent whose run asks. */
  onList: boolean;
  /** That run holds a tool of it. */
  held: boolean;
}

export interface AddableIntegrations {
  integrations: AddableIntegration[];
  /** Set when the run that asks is of its person's assistant. */
  assistant: AssistantMeans | null;
  /** {@link mayTakeIntegrations}, of that person. */
  takesIntegrations: boolean;
}

/** What an assistant does by itself for an integration it lacks; the person does the rest. */
export interface AssistantMeans {
  /** It holds `propose_settings`. */
  proposes: boolean;
  /** It holds `invoke_operation`, which offers a connection. */
  connects: boolean;
}

/**
 * Whether an assistant is given the integrations of its list, by what its person holds in their own
 * space: what a card that changes that list asks of them too.
 */
export const mayTakeIntegrations = (own: ReadonlySet<string>): boolean => own.has("agents:run");

/** The {@link AssistantMeans} of the assistant's run `runId`; none without a run. */
export function assistantMeans(runId: string | undefined): AssistantMeans {
  const holds = (tool: string) => runId !== undefined && loopHoldsPlatformTool(runId, tool);
  return { proposes: holds(PROPOSE_TOOL), connects: holds("invoke_operation") };
}

/** The {@link AddableIntegrations} of the person of `c`; `runId`: the run that asks, if any. */
export async function readAddableIntegrations(
  c: Context<AppEnv>,
  runId: string | undefined,
): Promise<AddableIntegrations> {
  const orgId = c.get("orgId");
  const userId = c.get("user").id;
  const ceiling = c.get("scopeCeiling");
  // A role preview acts as nobody: it has no personal space.
  const [standing, agent] = await Promise.all([
    c.get("viewAs") ? null : personStanding(orgId, userId),
    readAgentList(orgId, runId),
  ]);
  const assistant = agent.ofAssistant ? assistantMeans(runId) : null;
  const personal = standing?.spaces.find((space) => space.personal);
  const own: ReadonlySet<string> = personal?.permissions ?? new Set();
  // The person's right, as a card asks it of them: the request's limit bears on what it reads alone.
  const takesIntegrations = mayTakeIntegrations(own);
  const permissions = ceiling ? own.intersection(ceiling) : own;
  if (!personal || !permissions.has("integrations:read")) {
    return { integrations: [], assistant, takesIntegrations };
  }
  const facts = await readAddableFacts({ orgId, spaceId: personal.space.id }, userId, {
    permissions,
    spaces: await placementAccessSpaces(c),
  });
  return {
    assistant,
    takesIntegrations,
    integrations: facts.map((integration) => ({
      ...integration,
      onList: agent.list.has(integration.integration_package_id),
      held: runId !== undefined && loopHoldsIntegration(runId, integration.integration_package_id),
    })),
  };
}

/** What a credential lets who holds it know of a person's own personal space. */
export interface AddableSight {
  /** What it holds in that space. */
  permissions: ReadonlySet<string>;
  /** The spaces it reaches: what a team space shares with the personal one is known through it. */
  spaces: readonly SpacePermissions[];
}

/**
 * The integrations the activation of a package accepts in `scope`, the personal space of `userId`,
 * on or not, as far as `sight` lets know of them; of `ids` alone when given.
 */
export async function readAddableFacts(
  { orgId, spaceId }: { orgId: string; spaceId: string },
  userId: string,
  sight: AddableSight,
  ids?: readonly string[],
): Promise<AddableFacts[]> {
  if (!sight.permissions.has("integrations:read") || ids?.length === 0) return [];
  const placed = await db
    .select({
      id: packages.id,
      type: packages.type,
      source: packages.source,
      homeSpaceId: packages.homeSpaceId,
      active: sql<boolean>`${activeHereSql(spaceId)}`,
      /** Placed there by the space itself, not derived from a team space of its owner. */
      own: sql<boolean>`${placedSql(spaceId, { derived: false })}`,
    })
    .from(packages)
    .where(
      and(
        eq(packages.type, "integration"),
        orgOrSystemFilter(orgId),
        notEphemeralFilter(),
        placedSql(spaceId),
        ids && inArray(packages.id, [...ids]),
      ),
    );
  const inSight = await packagesInSight(
    orgId,
    placed.filter((row) => !row.own),
    sight.spaces,
  );
  const known = placed.filter((row) => row.own || inSight.has(row.id));

  // An agent's list pins a published version.
  const { manifests } = await readPublishedIntegrationManifests(
    known.map((row) => row.id),
    orgId,
  );
  const rows = known.flatMap((row) => {
    const manifest = manifests.get(row.id);
    return manifest && !isRuntimeBoundIntegration(manifest) ? [{ ...row, manifest }] : [];
  });
  const connections = (
    await listReachableConnections(
      { spaceId, actor: { type: "user", id: userId } },
      "usable",
      rows.map((row) => row.id),
    )
  ).filter((row) => Object.hasOwn(manifests.get(row.integrationId)?.auths ?? {}, row.authKey));
  const accountsOf = Map.groupBy(connections, (row) => row.integrationId);
  const catalogs = await readToolCatalogs(
    { orgId, spaceId },
    new Map(rows.map((row) => [row.id, row.manifest])),
    connections.filter((row) => !row.needsReconnection).map((row) => row.id),
  );

  const reached = sight.spaces.some((space) => space.id === spaceId);
  return rows.map(({ id, active, manifest }) => {
    const catalog = catalogs.get(id)!;
    const accounts = accountsOf.get(id) ?? [];
    return {
      ...integrationIdentity(id, manifest),
      manifest,
      description: typeof manifest.description === "string" ? manifest.description : "",
      source: sourceKindOrNone(manifest),
      active,
      account:
        accounts.length > 0
          ? accounts.every((row) => row.needsReconnection)
            ? "needs_reconnection"
            : "connected"
          : isUnauthenticatedIntegration(manifest) || isConnectionOptional(manifest)
            ? "not_needed"
            : "none",
      accounts: accounts.map(accountFacts),
      ...(reached ? { connectIn: spaceId } : {}),
      tools: catalog.flatMap(({ name, description, status }) =>
        status === "available" ? [{ name, ...(description ? { description } : {}) }] : [],
      ),
      pendingTools: catalog.filter(({ status }) => status === "pending").length,
    };
  });
}

export const accountFacts = (
  row: Omit<AccountFacts, "renewable"> & { accountId: string },
): AccountFacts => ({
  id: row.id,
  label: row.label,
  needsReconnection: row.needsReconnection,
  renewable: displayAccountId(row.accountId) !== null,
});

const ON_ASSISTANT_PAGE = "on their **My assistant** page";

type Accounts = Pick<AddableFacts, "account" | "accounts">;

/** No account can serve it until the person connects one, or reconnects theirs. */
export const lacksAccount = ({ account }: Pick<AddableFacts, "account">): boolean =>
  account === "none" || account === "needs_reconnection";

const renewableOf = ({ accounts }: Accounts) => accounts.filter((row) => row.renewable);

/** All it has are accounts that can only be replaced. */
const toReplace = (integration: Accounts): boolean =>
  integration.account === "needs_reconnection" && renewableOf(integration).length === 0;

/** What the person does to have an account serve an integration that {@link lacksAccount}. */
function connecting(integration: Accounts): string {
  const { account, accounts } = integration;
  if (account === "none") return "connect one";
  if (toReplace(integration)) return "connect another, as reconnecting is not possible";
  if (accounts.length === 1) return "reconnect it";
  return renewableOf(integration).length === accounts.length
    ? "reconnect the one to use"
    : "reconnect one that can be, or connect another";
}

/** The account a proposal names: every one it has counts, those that no longer sign in included. */
function naming(integration: Accounts): string | null {
  if (toReplace(integration)) {
    return "the `connection_id` of the new account, which another search lists";
  }
  return integration.accounts.length > 1 ? "the `connection_id` of one of its `accounts`" : null;
}

/**
 * Why a proposal of an integration is refused whatever account serves it, no tool of it being known
 * to be usable: those its server lists wait for an approval, or it declares none and only a run
 * lists them. `null`: a proposal may give its tools, a remote server being listed for it.
 */
export function beyondProposal({
  source,
  tools,
  pendingTools,
}: Pick<AddableFacts, "source" | "pendingTools"> & { tools: readonly unknown[] }):
  "to_approve" | "undeclared" | null {
  if (tools.length > 0) return null;
  if (pendingTools > 0) return "to_approve";
  return source === "remote" ? null : "undeclared";
}

export const TELL_TO_APPROVE =
  "tell the person that every tool its server lists waits for the approval of someone who manages the organization's integrations";

const sentence = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;

/** How an assistant gets an account to serve an integration that {@link lacksAccount}. */
function howToConnect(
  integration: Accounts & Pick<AddableFacts, "connectIn"> & { onList?: boolean },
  { connects }: AssistantMeans,
): string {
  const { connectIn, onList = false } = integration;
  const act = connecting(integration);
  if (!connects) {
    // That page shows the integrations of the list alone.
    return `tell the person to ${act} ${onList ? ON_ASSISTANT_PAGE : "on the integration's page in their personal space"}`;
  }
  if (!connectIn) {
    return `this conversation is limited to other spaces, so tell the person to ${act} themselves, on the integration's page in their personal space or in a conversation that is not limited`;
  }
  // Without its id, a second account would stand beside the one that no longer signs in.
  const ids = renewableOf(integration).map(({ id }) => `\`connection_id: "${id}"\``);
  const which =
    ids.length === 0
      ? ""
      : ` and${ids.length < integration.accounts.length ? ", to reconnect," : ""} ${ids.join(" or ")}`;
  return `offer to ${act} (\`initiateIntegrationConnect\`, with \`space_id: "${connectIn}"\`, their personal space${which && `,${which}`})`;
}

/**
 * How an assistant gets an integration that is not on its list, for the search that finds it and
 * for the refusal of a proposal made too early: an account first, so that its tools work as soon
 * as the person accepts the card.
 */
export function howToAdd(
  integration: Accounts & Pick<AddableFacts, "connectIn" | "source" | "tools" | "pendingTools">,
  means: AssistantMeans,
): string {
  const { account, accounts } = integration;
  const beyond = beyondProposal(integration);
  if (beyond === "to_approve") return sentence(TELL_TO_APPROVE);
  if (beyond === "undeclared") {
    return "Its tools are not declared: the person adds it themselves, on the page of their assistant.";
  }
  const { proposes, connects } = means;
  const lacks = lacksAccount(integration);
  const named = naming(integration);
  const gap =
    account === "none"
      ? "No account serves it"
      : accounts.length > 1
        ? "None of its accounts signs in any more"
        : "Its account no longer signs in";
  if (lacks && !proposes && !connects) {
    return `${gap}: tell the person to add it ${ON_ASSISTANT_PAGE} and ${connecting(integration)} there, and what you will do with it.`;
  }
  const add = proposes
    ? `propose adding it with \`${PROPOSE_TOOL}\`${named ? ` and ${named}` : ""}: once the person accepts, its tools are yours from the next message`
    : `tell the person to add it ${ON_ASSISTANT_PAGE}, and what you will do with it`;
  return lacks ? `${gap}: ${howToConnect(integration, means)}, then ${add}.` : sentence(add);
}

type Listed = Accounts &
  Pick<AddableFacts, "active" | "connectIn" | "source" | "tools" | "pendingTools">;

/**
 * What is left to do for an integration of the list once an account can serve it: to choose that
 * account, to switch the integration on. `null`: nothing.
 */
function howToPutBack(integration: Listed, { proposes }: AssistantMeans): string | null {
  const { active } = integration;
  const beyond = beyondProposal(integration);
  if (beyond === "to_approve") return TELL_TO_APPROVE;
  const named = naming(integration);
  if (active && !named) return null;
  if (proposes && beyond === null) {
    return `propose it with \`${PROPOSE_TOOL}\`${named ? ` and ${named}` : ""}: accepting ${active ? "chooses that account" : "switches it on"}, and its tools are yours from the next message`;
  }
  const acts = [
    ...(named ? [`choose the account to use ${ON_ASSISTANT_PAGE}`] : []),
    ...(active ? [] : ["switch it on, on the integration's page in their personal space"]),
  ];
  return `tell the person to ${acts.join(" and to ")}`;
}

/** What an integration of the list lacks to serve: an account, then {@link howToPutBack}, else `last`. */
export function howToServe(
  integration: Listed,
  means: AssistantMeans,
  last: string | null = null,
): string {
  return [
    lacksAccount(integration) ? howToConnect({ ...integration, onList: true }, means) : null,
    howToPutBack(integration, means) ?? last,
  ]
    .filter((step) => step !== null)
    .join(", then ");
}

/** The next step a refused proposal gives, no tool of the integration being usable yet. */
export function howToGetTools(
  facts: AddableFacts,
  { onList, means }: { onList: boolean; means: AssistantMeans },
): string {
  const integration = { ...facts, tools: [] };
  if (!onList) return howToAdd(integration, means);
  const last =
    beyondProposal(integration) === null
      ? "propose this change again"
      : `tell the person to choose its tools ${ON_ASSISTANT_PAGE}`;
  return sentence(howToServe(integration, means, last));
}

/** The integrations the agent of `runId` is given, and whether it is its person's assistant. */
async function readAgentList(orgId: string, runId: string | undefined) {
  const [run] =
    runId === undefined
      ? []
      : await db
          .select({
            ofAssistant: runs.ofAssistant,
            versions: runs.resolvedIntegrationVersions,
            manifest: packages.draftManifest,
          })
          .from(runs)
          .leftJoin(packages, eq(packages.id, runs.packageId))
          .where(and(eq(runs.id, runId), eq(runs.orgId, orgId)))
          .limit(1);
  // The assistant has no version but its draft, the list its owner sees and changes; any other
  // agent runs the list its run was launched with.
  const list = run?.ofAssistant
    ? parseManifestIntegrations(asRecord(run.manifest)).map(({ id }) => id)
    : Object.keys(run?.versions ?? {});
  return { ofAssistant: run?.ofAssistant ?? false, list: new Set(list) };
}

/** The tools of each of `manifests` as the space's policy judges the last stored listings. */
async function readToolCatalogs(
  scope: { orgId: string; spaceId: string },
  manifests: ReadonlyMap<string, IntegrationManifest>,
  connectionIds: readonly string[],
) {
  const ids = [...manifests.keys()];
  if (ids.length === 0) return new Map<string, never[]>();
  const [approvals, blocks, snapshots] = await Promise.all([
    db
      .select({
        packageId: integrationToolApprovals.packageId,
        tool_name: integrationToolApprovals.toolName,
        fingerprint: integrationToolApprovals.fingerprint,
      })
      .from(integrationToolApprovals)
      .where(
        and(
          eq(integrationToolApprovals.orgId, scope.orgId),
          inArray(integrationToolApprovals.packageId, ids),
        ),
      )
      .orderBy(desc(integrationToolApprovals.approvedAt)),
    loadBlockedTools(scope, ids),
    db
      .select({
        packageId: integrationToolSnapshots.packageId,
        connectionId: integrationToolSnapshots.connectionId,
        truncated: integrationToolSnapshots.truncated,
        // A definition's schemas are most of a listing, and none is read here.
        tools: sql`(
          SELECT coalesce(jsonb_agg(
            (tool - 'definition') ||
            jsonb_build_object('definition', jsonb_build_object('description', tool->'definition'->'description'))
          ), '[]'::jsonb)
          FROM jsonb_array_elements(${integrationToolSnapshots.tools}) tool
        )`.mapWith(integrationToolSnapshots.tools),
      })
      .from(integrationToolSnapshots)
      .where(
        and(
          eq(integrationToolSnapshots.orgId, scope.orgId),
          inArray(integrationToolSnapshots.packageId, ids),
          or(
            isNull(integrationToolSnapshots.connectionId),
            connectionIds.length > 0
              ? inArray(integrationToolSnapshots.connectionId, [...connectionIds])
              : undefined,
          ),
        ),
      ),
  ]);
  const approvalsOf = Map.groupBy(approvals, (row) => row.packageId);
  const snapshotsOf = Map.groupBy(snapshots, (row) => row.packageId);
  return new Map(
    [...manifests].map(([id, manifest]) => {
      const listed = snapshotsOf.get(id) ?? [];
      // The shared listing stands in for the accounts only when none of them has one.
      const ofAccounts = listed.filter((row) => row.connectionId !== null);
      return [
        id,
        resolveEffectiveToolCatalog({
          integration: manifest,
          policy: judgeToolSpacePolicy(
            {
              approvals: approvalsOf.get(id) ?? [],
              blocks: blocks.get(id) ?? [],
              organizationBlocks: [],
            },
            manifest,
          ),
          snapshots: ofAccounts.length > 0 ? ofAccounts : listed,
        }),
      ] as const;
    }),
  );
}
