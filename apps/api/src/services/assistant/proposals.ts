// SPDX-License-Identifier: Apache-2.0

/**
 * The changes an assistant proposes of its own settings, and the person's answer. A proposal is
 * stored whole: what was asked, what its card shows, and the fingerprint of each line of that card.
 * Accepting works the card out again from the settings as they stand: the same card is applied, by
 * the ordinary services and in one transaction; any other is out of date, whole.
 */

import type { Context } from "hono";
import { and, asc, eq, gt, ne } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { prefixedId } from "@appstrate/db/ids";
import { assistantProposals, packages, runs } from "@appstrate/db/schema";
import type { AppEnv } from "../../types/index.ts";
import { lockOrganizationRow, type DbOrTx, type Tx } from "../../lib/db-helpers.ts";
import { ApiError, conflict, notFound } from "../../lib/errors.ts";
import { loadSpaceAccess } from "../../lib/space-lookup.ts";
import { resolveSpaceRole, spacePermissions } from "../../lib/space-role.ts";
import { permissionDenied } from "../../middleware/require-permission.ts";
import { pinsBindingActor } from "../admin-pins-in-force.ts";
import {
  recordAuditFromContext,
  recordAuditsFromContext,
  type ContextAuditInput,
} from "../audit.ts";
import { headMoved, onCurrentPath, onPath, pathTo } from "../chat-messages/path.ts";
import { pinAudit, pinAuditResourceId, upsertMemberPin } from "../integration-pins-service.ts";
import { prepareScheduleCreate, prepareScheduleUpdate } from "../schedule-writes.ts";
import {
  deleteScheduleRow,
  insertSchedule,
  removeScheduleJobs,
  syncScheduleJob,
  writeSchedulePatch,
} from "../scheduler.ts";
import { findAssistant, type Assistant } from "./assistant.ts";
import { requiredPermissions, touchedThing, type ChangeRequest } from "./change-requests.ts";
import { planChanges, type ChangePlan, type ShownChange } from "./changes.ts";
import { agentWriter } from "./lock.ts";
import {
  fingerprint,
  judgeAssistantWrite,
  lockAssistantState,
  recordAssistantWrite,
  writeAssistant,
} from "./settings.ts";

type ProposalRow = typeof assistantProposals.$inferSelect;

/** `assistant_proposals.changes`. */
interface StoredChange {
  request: ChangeRequest;
  shown: ShownChange;
}

/** `assistant_proposals.outcome` of an applied one. */
interface AppliedOutcome {
  /** Those the card created, in its order. */
  schedule_ids: string[];
}

const storedChanges = (row: ProposalRow) => row.changes as StoredChange[];

const proposalWire = (row: ProposalRow) => ({
  object: "assistant_proposal" as const,
  id: row.id,
  status: row.status,
  /** The assistant's own words. */
  reason: row.reason,
  changes: storedChanges(row).map(({ shown }) => shown),
  chat_session_id: row.chatSessionId,
  runId: row.runId,
  outcome: row.outcome as AppliedOutcome | null,
  createdAt: row.createdAt.toISOString(),
  decided_at: row.decidedAt?.toISOString() ?? null,
});

export type ProposalWire = ReturnType<typeof proposalWire>;

const basesOf = (requests: readonly ChangeRequest[], { shown }: ChangePlan) =>
  Object.fromEntries(
    requests.map((request, i) => [touchedThing(request, i), fingerprint(shown[i])]),
  );

/**
 * Store what `run`, a message of the person's assistant, proposes in `chatSessionId`. Refused when
 * it cannot be applied or the person may not apply it, so that no card ends on a refusal known now.
 */
export async function createProposal(
  assistant: Assistant,
  message: { runId: string; chatSessionId: string },
  { changes: requests, reason }: { changes: ChangeRequest[]; reason: string },
): Promise<ProposalWire> {
  const held = await personPermissions(assistant);
  const missing = requiredPermissions(requests).filter((permission) => !held.has(permission));
  if (missing.length > 0) {
    throw new ApiError({
      status: 403,
      code: "forbidden",
      title: "Forbidden",
      detail: `The person's role does not let them do this (${missing.join(", ")}): tell them so`,
    });
  }
  const plan = await planChanges(assistant, requests);
  const { orgId } = assistant.scope;
  return db.transaction(async (tx) => {
    // What the insert references, in the order of `docs/architecture/ASSISTANT.md` § "Lock order":
    // its foreign keys take the conversation before the message, which a deletion holds first.
    await lockOrganizationRow(tx, orgId, "key share");
    const [proposing] = await tx
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.id, message.runId), eq(runs.orgId, orgId)))
      .for("key share");
    if (!proposing) throw notFound("Chat session not found");
    const [row] = await tx
      .insert(assistantProposals)
      .values({
        id: prefixedId("prp"),
        orgId,
        userId: assistant.userId,
        packageId: assistant.packageId,
        chatSessionId: message.chatSessionId,
        runId: message.runId,
        changes: requests.map((request, i): StoredChange => ({ request, shown: plan.shown[i]! })),
        bases: basesOf(requests, plan),
        reason,
      })
      .returning();
    return proposalWire(row!);
  });
}

async function personPermissions({ scope, userId }: Assistant): Promise<ReadonlySet<string>> {
  const access = await loadSpaceAccess(scope.spaceId, scope.orgId, userId);
  if (!access?.orgRole) return new Set();
  return spacePermissions(
    resolveSpaceRole(access.orgRole, access.space, access.member, userId, access.personalDefault),
  );
}

export interface ProposalOwner {
  orgId: string;
  userId: string;
}

async function loadProposal(
  { orgId, userId }: ProposalOwner,
  id: string,
  executor: DbOrTx = db,
  { lock = false } = {},
): Promise<ProposalRow> {
  const query = executor
    .select()
    .from(assistantProposals)
    .where(
      and(
        eq(assistantProposals.id, id),
        eq(assistantProposals.orgId, orgId),
        eq(assistantProposals.userId, userId),
      ),
    );
  const [row] = lock ? await query.for("update") : await query;
  if (!row) throw notFound(`Proposal '${id}' not found`);
  return row;
}

export async function getProposal(owner: ProposalOwner, id: string): Promise<ProposalWire> {
  return proposalWire(await loadProposal(owner, id));
}

/** Settles `id` unless it is already, and answers it as it stands: the first answer is the only one. */
async function settle(
  owner: ProposalOwner,
  id: string,
  status: "refused" | "out_of_date",
): Promise<ProposalWire> {
  await db
    .update(assistantProposals)
    .set({ status, decidedAt: new Date() })
    .where(
      and(
        eq(assistantProposals.id, id),
        eq(assistantProposals.orgId, owner.orgId),
        eq(assistantProposals.userId, owner.userId),
        eq(assistantProposals.status, "open"),
      ),
    );
  return getProposal(owner, id);
}

export function refuseProposal(owner: ProposalOwner, id: string): Promise<ProposalWire> {
  return settle(owner, id, "refused");
}

/** The refusals that mean a thing of the card moved between its last check and the write. */
const MOVED: ReadonlySet<string> = new Set([
  "conflict",
  "schedule_modified_concurrently",
  "schedule_governance_changed",
]);

const isRefusal = (err: unknown): err is ApiError => err instanceof ApiError && err.status < 500;

/**
 * Apply proposal `id` for its owner, at their dashboard, in their personal space (the request's).
 * A right they do not hold now, or a choice the ordinary services refuse, is thrown and leaves the
 * card open, as does a conversation that went back above the message proposing it; a thing that
 * changed since makes it out of date. Asked twice, the first answer stands.
 */
export async function acceptProposal(
  c: Context<AppEnv>,
  owner: ProposalOwner,
  id: string,
): Promise<ProposalWire> {
  const proposal = await loadProposal(owner, id);
  if (proposal.status !== "open") return proposalWire(proposal);
  const refuseOffPath = async (executor?: DbOrTx) => {
    const { chatSessionId, runId } = proposal;
    if (!(await onCurrentPath(owner.orgId, chatSessionId, runId, executor))) throw headMoved();
  };
  await refuseOffPath();
  const assistant = await findAssistant(owner.orgId, owner.userId);
  if (assistant?.packageId !== proposal.packageId) return settle(owner, id, "out_of_date");
  const requests = storedChanges(proposal).map(({ request }) => request);
  for (const permission of requiredPermissions(requests)) {
    if (!c.get("permissions")?.has(permission)) throw permissionDenied(c, permission);
  }

  const pins = await readPins(assistant);
  let plan: ChangePlan;
  try {
    plan = await planChanges(assistant, requests);
  } catch (err) {
    if (isRefusal(err)) return settle(owner, id, "out_of_date");
    throw err;
  }
  const bases = proposal.bases as Record<string, string>;
  const now = basesOf(requests, plan);
  if (Object.keys(now).some((thing) => now[thing] !== bases[thing])) {
    return settle(owner, id, "out_of_date");
  }

  const judged = await judgePlan(c, assistant, plan);
  let applied: Awaited<ReturnType<typeof applyPlan>> | null;
  try {
    applied = await db.transaction(async (tx) => {
      // Before the proposal, which an erasure's cascade reaches with the package held.
      await tx
        .select({ id: packages.id })
        .from(packages)
        .where(eq(packages.id, assistant.packageId))
        .for("key share");
      const locked = await loadProposal(owner, id, tx, { lock: true });
      if (locked.status !== "open") return null;
      await refuseOffPath(tx);
      if (!Bun.deepEquals(await readPins(assistant, tx), pins)) {
        throw conflict("conflict", "An account of the assistant was changed meanwhile");
      }
      const done = await applyPlan(c, tx, assistant, plan, judged);
      const outcome: AppliedOutcome = { schedule_ids: done.created };
      await tx
        .update(assistantProposals)
        .set({ status: "applied", decidedAt: new Date(), outcome })
        .where(eq(assistantProposals.id, id));
      return done;
    });
  } catch (err) {
    if (isRefusal(err) && MOVED.has(err.code)) return settle(owner, id, "out_of_date");
    throw err;
  }
  if (applied) {
    await Promise.all(applied.armed.map(syncScheduleJob));
    await removeScheduleJobs(applied.removed);
    await recordAssistantWrite(c, assistant, plan.state, judged.write);
    await recordAuditsFromContext(c, applied.audits);
    await recordAuditFromContext(c, {
      action: "assistant.proposal_accepted",
      resourceType: "assistant_proposal",
      resourceId: id,
      after: { packageId: assistant.packageId, changes: Object.keys(now) },
    });
  }
  return getProposal(owner, id);
}

const readPins = ({ scope, packageId, userId }: Assistant, executor: DbOrTx = db) =>
  pinsBindingActor(executor, scope.spaceId, packageId, userId);

type JudgedPlan = Awaited<ReturnType<typeof judgePlan>>;

/** `plan` through the checks its ordinary routes run, before any lock. */
async function judgePlan(c: Context<AppEnv>, assistant: Assistant, plan: ChangePlan) {
  const { firing } = plan;
  const write = await judgeAssistantWrite(c, assistant, plan.state, plan.write);
  const schedules = await Promise.all(
    plan.schedules.map(async (change) => {
      if (change.action === "remove") return change;
      if (change.action === "create") {
        const { actor, write } = await prepareScheduleCreate(
          c,
          firing.agent,
          change.data,
          firing.packageSettings,
        );
        return { action: change.action, actor, write };
      }
      const { existing, data } = change;
      const { write, audit } = await prepareScheduleUpdate(c, existing, data, firing);
      return { action: change.action, existing, write, audit };
    }),
  );
  return { write, schedules };
}

async function applyPlan(
  c: Context<AppEnv>,
  tx: Tx,
  assistant: Assistant,
  plan: ChangePlan,
  judged: JudgedPlan,
) {
  const { packageId, scope, userId } = assistant;
  const writer = agentWriter(c);
  const armed: Parameters<typeof syncScheduleJob>[0][] = [];
  const created: string[] = [];
  const removed: string[] = [];
  const audits: ContextAuditInput[] = [];

  await lockAssistantState(tx, assistant, plan.state);
  // Before the accounts: a schedule is written under the choices it was judged with.
  for (const change of judged.schedules) {
    if (change.action === "create") {
      const row = await insertSchedule(tx, writer, scope, packageId, change.actor, change.write);
      created.push(row.id);
      armed.push(row);
      audits.push({
        action: "schedule.created",
        resourceType: "schedule",
        resourceId: row.id,
        after: { packageId, name: row.name, cronExpression: row.cronExpression },
      });
    } else if (change.action === "change") {
      armed.push(await writeSchedulePatch(tx, writer, scope, change.existing, change.write));
      if (change.audit) audits.push(change.audit);
    } else {
      const { id } = change.existing;
      if (!(await deleteScheduleRow(tx, writer, scope, id))) {
        throw conflict("conflict", `Schedule '${id}' was removed meanwhile`);
      }
      removed.push(id);
      audits.push({ action: "schedule.deleted", resourceType: "schedule", resourceId: id });
    }
  }
  for (const { integrationId, connectionId } of plan.accounts) {
    const { previous, pin } = await upsertMemberPin(
      writer,
      scope,
      { agentPackageId: packageId, integrationId, connectionIds: [connectionId], userId },
      tx,
    );
    audits.push({
      action: "integration.member_pin.upserted",
      resourceType: "integration_pin",
      resourceId: pinAuditResourceId(packageId, integrationId),
      before: pinAudit(previous),
      after: pinAudit(pin.connection_ids),
    });
  }
  await writeAssistant(tx, writer, assistant, plan.state, judged.write);
  return { armed, created, removed, audits };
}

const OUTCOMES: Record<Exclude<ProposalRow["status"], "open">, string> = {
  applied: "accepted it: it is applied",
  refused: "refused it: nothing changed. Do not propose it again unless they ask",
  out_of_date:
    "accepted it too late: the settings had changed, nothing was applied. Propose it again if it " +
    "is still wanted",
};

/**
 * What the person answered since `after` to the proposals the messages up to `lastRunId` made in a
 * conversation, for the model's next message; `null` when nothing. In the platform's words: neither
 * a card nor a reason is repeated.
 */
export async function describeProposalAnswers(
  owner: ProposalOwner,
  chatSessionId: string,
  lastRunId: string | null,
  after: Date,
): Promise<string | null> {
  const rows = await db
    .select()
    .from(assistantProposals)
    .where(
      and(
        eq(assistantProposals.orgId, owner.orgId),
        eq(assistantProposals.userId, owner.userId),
        eq(assistantProposals.chatSessionId, chatSessionId),
        ne(assistantProposals.status, "open"),
        gt(assistantProposals.decidedAt, after),
        onPath(assistantProposals.runId, pathTo(owner.orgId, lastRunId)),
      ),
    )
    .orderBy(asc(assistantProposals.decidedAt));
  if (rows.length === 0) return null;
  return rows
    .map((row) => {
      const things = storedChanges(row).map(({ request }, i) => touchedThing(request, i));
      const answer = OUTCOMES[row.status as keyof typeof OUTCOMES];
      return `Your proposal ${row.id} (${things.join(", ")}): the person ${answer}.`;
    })
    .join("\n");
}
