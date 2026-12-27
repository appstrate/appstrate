// SPDX-License-Identifier: Apache-2.0

/**
 * The changes an assistant proposes of its own settings, and the person's answer. A proposal is
 * stored whole: what was asked, and what its card shows.
 * Accepting works the card out again from the settings as they stand: the same card is applied, by
 * the ordinary services and in one transaction; any other is out of date, whole.
 */

import type { Context } from "hono";
import { and, asc, eq, getTableColumns, gt, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { isForeignKeyViolation } from "@appstrate/db/errors";
import { prefixedId } from "@appstrate/db/ids";
import { assistantProposals, packages, runs } from "@appstrate/db/schema";
import type { AppEnv } from "../../types/index.ts";
import type { DbOrTx, Tx } from "../../lib/db-helpers.ts";
import { ApiError, conflict, notFound } from "../../lib/errors.ts";
import { placementAccessSpaces } from "../../lib/package-access.ts";
import { personStanding } from "../../lib/person-standing.ts";
import { ceilingReach } from "../../lib/run-bearer.ts";
import { permissionDenied } from "../../middleware/require-permission.ts";
import type { AddableSight } from "../addable-integrations.ts";
import { pinsBindingActor } from "../admin-pins-in-force.ts";
import {
  recordAuditFromContext,
  recordAuditsFromContext,
  type ContextAuditInput,
} from "../audit.ts";
import { headMoved, onCurrentPath, onPath, pathTo } from "../chat-messages/path.ts";
import { pinAudit, pinAuditResourceId, upsertMemberPin } from "../integration-pins-service.ts";
import {
  prepareScheduleCreate,
  prepareScheduleUpdate,
  scheduleCreatedAudit,
} from "../schedule-writes.ts";
import {
  deleteScheduleRow,
  insertSchedule,
  removeScheduleJobs,
  syncScheduleJob,
  toSchedule,
  writeSchedulePatch,
} from "../scheduler.ts";
import { activatePackageWithin } from "../space-packages.ts";
import { findAssistant, type Assistant } from "./assistant.ts";
import { requiredPermissions, touchedThing, type ChangeRequest } from "./change-requests.ts";
import { planChanges, type ChangePlan, type ShownChange } from "./changes.ts";
import { agentWriter } from "./lock.ts";
import {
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

type StoredCard = Pick<ProposalRow, "changes">;

const storedChanges = (row: StoredCard) => row.changes as StoredChange[];
const requestsOf = (row: StoredCard) => storedChanges(row).map(({ request }) => request);
const shownOf = (row: StoredCard) => storedChanges(row).map(({ shown }) => shown);

const proposalWire = (row: ProposalRow & { chatSessionId: string }) => ({
  object: "assistant_proposal" as const,
  id: row.id,
  status: row.status,
  /** The assistant's own words. */
  reason: row.reason,
  changes: shownOf(row),
  required_permissions: requiredPermissions(requestsOf(row)),
  chat_session_id: row.chatSessionId,
  runId: row.runId,
  createdAt: row.createdAt.toISOString(),
  decided_at: row.decidedAt?.toISOString() ?? null,
});

export type ProposalWire = ReturnType<typeof proposalWire>;

/**
 * Store what `run`, a message of the person's assistant, proposes in `chatSessionId`. Refused when
 * it cannot be applied or the person may not apply it, so that no card ends on a refusal known now.
 */
export async function createProposal(
  assistant: Assistant,
  message: { runId: string; chatSessionId: string },
  { changes: requests, reason }: { changes: ChangeRequest[]; reason: string },
): Promise<ProposalWire> {
  const { orgId } = assistant.scope;
  const standing = await personStanding(orgId, assistant.userId);
  const held = standing?.spaces.find(({ personal }) => personal)?.permissions;
  const missing = requiredPermissions(requests).filter((permission) => !held?.has(permission));
  if (missing.length > 0) {
    throw new ApiError({
      status: 403,
      code: "forbidden",
      title: "Forbidden",
      detail: `The person's role does not let them do this (${missing.join(", ")}): tell them so`,
    });
  }
  const plan = await planChanges(assistant, requests, {
    sight: await sightOfRun(assistant, message.runId),
    runId: message.runId,
  });
  // Its foreign keys hold the organization, then the message: `ASSISTANT.md` § "Lock order".
  const [row] = await db
    .insert(assistantProposals)
    .values({
      id: prefixedId("prp"),
      orgId,
      runId: message.runId,
      changes: requests.map((request, i): StoredChange => ({ request, shown: plan.shown[i]! })),
      reason,
    })
    .returning()
    .catch((err: unknown) => {
      throw isForeignKeyViolation(err) ? notFound("Chat session not found") : err;
    });
  return proposalWire({ ...row!, chatSessionId: message.chatSessionId });
}

/**
 * What message `runId` may know of its person's space: what a search it makes there lists. One
 * that holds no tool to search with has no bound but the person's own.
 */
async function sightOfRun(
  { scope: { orgId, spaceId }, userId }: Assistant,
  runId: string,
): Promise<AddableSight> {
  const [run] = await db
    .select({ ceiling: runs.platformCeiling })
    .from(runs)
    .where(and(eq(runs.id, runId), eq(runs.orgId, orgId)));
  const ceiling = run?.ceiling ?? { permissions: null, spaceIds: null, chatSessionId: null };
  // A conversation limited to some spaces still proposes a change of the assistant itself.
  const held = await ceilingReach(orgId, userId, { ...ceiling, spaceIds: null });
  return {
    permissions: held.find((space) => space.spaceId === spaceId)?.permissions ?? new Set(),
    spaces: held.flatMap(({ spaceId: id, permissions }) =>
      !ceiling.spaceIds || ceiling.spaceIds.includes(id) ? [{ id, permissions }] : [],
    ),
  };
}

export interface ProposalOwner {
  orgId: string;
  userId: string;
}

/** The owner's proposals that `which` names, each with what the message proposing it says. */
const proposalsOf = ({ orgId, userId }: ProposalOwner, which: SQL, executor: DbOrTx = db) =>
  executor
    .select({
      ...getTableColumns(assistantProposals),
      /** `null` once that assistant is deleted. */
      packageId: runs.packageId,
      chatSessionId: sql<string>`${runs.messageSessionId}`,
    })
    .from(assistantProposals)
    .innerJoin(
      runs,
      and(eq(runs.id, assistantProposals.runId), eq(runs.orgId, assistantProposals.orgId)),
    )
    .where(and(eq(assistantProposals.orgId, orgId), eq(runs.userId, userId), which));

async function loadProposal(
  owner: ProposalOwner,
  id: string,
  executor: DbOrTx = db,
  { lock = false } = {},
) {
  const query = proposalsOf(owner, eq(assistantProposals.id, id), executor);
  const [row] = lock ? await query.for("update", { of: assistantProposals }) : await query;
  if (!row) throw notFound(`Proposal '${id}' not found`);
  return row;
}

type LoadedProposal = Awaited<ReturnType<typeof loadProposal>>;

export async function getProposal(owner: ProposalOwner, id: string): Promise<ProposalWire> {
  return proposalWire(await loadProposal(owner, id));
}

/** Settles `id` unless it is already, and answers it as it stands: the first answer is the only one. */
async function settle(
  owner: ProposalOwner,
  id: string,
  status: "refused" | "out_of_date",
): Promise<ProposalWire> {
  await db.transaction(async (tx) => {
    const locked = await loadProposal(owner, id, tx, { lock: true }); // Theirs, or not found.
    if (locked.status !== "open") return;
    // Dated behind the lock, which who tells the answers waits for ({@link describeProposalAnswers}).
    await tx
      .update(assistantProposals)
      .set({ status, decidedAt: new Date() })
      .where(eq(assistantProposals.id, id));
  });
  return getProposal(owner, id);
}

export function refuseProposal(owner: ProposalOwner, id: string): Promise<ProposalWire> {
  return settle(owner, id, "refused");
}

/** The refusals that mean a thing the plan read moved before its write. */
const MOVED: ReadonlySet<string> = new Set([
  "conflict",
  "schedule_modified_concurrently",
  "schedule_governance_changed",
]);

const isRefusal = (err: unknown): err is ApiError => err instanceof ApiError && err.status < 500;

async function refuseOffPath(
  { orgId }: ProposalOwner,
  { chatSessionId, runId }: LoadedProposal,
  executor?: DbOrTx,
): Promise<void> {
  if (!(await onCurrentPath(orgId, chatSessionId, runId, executor))) throw headMoved();
}

/**
 * Apply proposal `id` for its owner, at their dashboard, in their personal space (the request's).
 * A right they do not hold now, or a choice the ordinary services refuse, is thrown and leaves the
 * card open, as does a conversation that went back above the message proposing it; a thing of the
 * card that changed since makes it out of date. Asked twice, the first answer stands.
 */
export async function acceptProposal(
  c: Context<AppEnv>,
  owner: ProposalOwner,
  id: string,
): Promise<ProposalWire> {
  const proposal = await loadProposal(owner, id);
  if (proposal.status !== "open") return proposalWire(proposal);
  await refuseOffPath(owner, proposal);
  const assistant = await findAssistant(owner.orgId, owner.userId);
  if (assistant?.packageId !== proposal.packageId) return settle(owner, id, "out_of_date");
  for (const permission of requiredPermissions(requestsOf(proposal))) {
    if (!c.get("permissions")?.has(permission)) throw permissionDenied(c, permission);
  }
  const sight: AddableSight = {
    permissions: c.get("permissions") ?? new Set(),
    spaces: await placementAccessSpaces(c),
  };
  let outcome = await applyCard(c, owner, proposal, assistant, sight);
  // Another card applied at the same moment, say: planned again, this one may still say the truth.
  if (outcome === "moved") outcome = await applyCard(c, owner, proposal, assistant, sight);
  return outcome === "done" ? getProposal(owner, id) : settle(owner, id, "out_of_date");
}

/**
 * One pass over the settings as they stand: `out_of_date` once they no longer make the card stored,
 * `moved` when any of them changed between the plan and its write, of the card or not.
 */
async function applyCard(
  c: Context<AppEnv>,
  owner: ProposalOwner,
  proposal: LoadedProposal,
  assistant: Assistant,
  sight: AddableSight,
): Promise<"done" | "out_of_date" | "moved"> {
  const { id } = proposal;
  const requests = requestsOf(proposal);
  const pins = await readPins(assistant);
  let plan: ChangePlan;
  try {
    plan = await planChanges(assistant, requests, { sight });
  } catch (err) {
    if (isRefusal(err)) return "out_of_date";
    throw err;
  }
  if (!Bun.deepEquals(plan.shown, cardNow(proposal, plan))) return "out_of_date";

  const judged = await judgePlan(c, plan);
  let applied: Awaited<ReturnType<typeof applyPlan>> | null;
  try {
    applied = await db.transaction(async (tx) => {
      // Before the proposal, which an erasure's cascade reaches with the assistant's package held;
      // in id order, with the integrations to switch on, which a personal space's sweep holds too.
      await tx
        .select({ id: packages.id })
        .from(packages)
        .where(inArray(packages.id, [assistant.packageId, ...plan.firing.activating]))
        .orderBy(asc(packages.id))
        .for("key share");
      const locked = await loadProposal(owner, id, tx, { lock: true });
      if (locked.status !== "open") return null;
      await refuseOffPath(owner, proposal, tx);
      if (!Bun.deepEquals(await readPins(assistant, tx), pins)) {
        throw conflict("conflict", "An account of the assistant was changed meanwhile");
      }
      const done = await applyPlan(c, tx, assistant, plan, judged);
      await tx
        .update(assistantProposals)
        .set({ status: "applied", decidedAt: new Date() })
        .where(eq(assistantProposals.id, id));
      return done;
    });
  } catch (err) {
    if (isRefusal(err) && MOVED.has(err.code)) return "moved";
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
      after: { packageId: assistant.packageId, changes: requests.map(touchedThing) },
    });
  }
  return "done";
}

/** The lines of `row`'s card, one saying it switches on an integration already on since left out. */
const cardNow = (row: ProposalRow, { firing }: ChangePlan) =>
  shownOf(row).map((line) => {
    if (line.kind !== "integration" || firing.activating.has(line.id)) return line;
    const { switches_on: _, ...rest } = line;
    return rest;
  });

/**
 * Whether accepting the card gives the assistant more on an integration, by the lines it stores: the
 * integration, a tool, writing with one, an account, or an integration switched on. A card that
 * holds a schedule does not count: its work is the schedule's.
 */
export function givesMoreIntegration(card: StoredCard): boolean {
  const lines = shownOf(card);
  return (
    !lines.some(({ kind }) => kind === "schedule") &&
    lines.some((line) => {
      if (line.kind !== "integration" || !line.after) return false;
      const { before, after } = line;
      if (!before || line.switches_on) return true;
      const wrote = new Map(before.tools.map(({ name, writes }) => [name, writes]));
      const accounts = new Set(before.accounts.map(({ id }) => id));
      return (
        after.tools.some(({ name, writes }) => !wrote.has(name) || (writes && !wrote.get(name))) ||
        after.accounts.some(({ id }) => !accounts.has(id))
      );
    })
  );
}

const readPins = ({ scope, packageId, userId }: Assistant, executor: DbOrTx = db) =>
  pinsBindingActor(executor, scope.spaceId, packageId, userId);

type JudgedPlan = Awaited<ReturnType<typeof judgePlan>>;

/** `plan` through the checks its ordinary routes run, before any lock. */
async function judgePlan(c: Context<AppEnv>, plan: ChangePlan) {
  const { firing } = plan;
  const write = await judgeAssistantWrite(c, plan.state, plan.write);
  const schedules = await Promise.all(
    plan.schedules.map(async (change) => {
      if (change.action === "remove") return change;
      if (change.action === "create") {
        const { actor, write } = await prepareScheduleCreate(c, firing.agent, change.data, firing);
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
  const removed: string[] = [];
  const audits: ContextAuditInput[] = [];

  await lockAssistantState(tx, assistant, plan.state);
  // Before the accounts: a schedule is written under the choices it was judged with.
  for (const change of judged.schedules) {
    if (change.action === "create") {
      const row = await insertSchedule(tx, writer, scope, packageId, change.actor, change.write);
      armed.push(row);
      audits.push(scheduleCreatedAudit(packageId, change.actor, toSchedule(row)));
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
  // Last: an activation locks the space's row of the package, which nothing here waits behind.
  for (const integrationId of [...plan.firing.activating].sort()) {
    const { wasActive } = await activatePackageWithin(tx, scope, integrationId);
    if (wasActive) continue;
    audits.push({
      action: "package.activated",
      resourceType: "package",
      resourceId: integrationId,
      after: { spaceId: scope.spaceId },
    });
  }
  return { armed, removed, audits };
}

const OUTCOMES: Record<Exclude<ProposalRow["status"], "open">, string> = {
  applied: "accepted it: it is applied",
  refused: "refused it: nothing changed. Do not propose it again unless they ask",
  out_of_date:
    "accepted it too late: the settings had changed, nothing was applied. Propose it again if it " +
    "is still wanted",
};

/**
 * What the person answered after `after` and up to `until` to the proposals the messages up to
 * `lastRunId` made in a conversation, for the model's next message; `null` when nothing. In the
 * platform's words: neither a card nor a reason is repeated.
 *
 * `until` is when that message was written, and `after` when the one before it was: each answer is
 * told by one message. An answer is dated behind the lock of its row, and the read waits for that
 * lock: one dated before `until` is committed by the time it is read.
 */
export async function describeProposalAnswers(
  owner: ProposalOwner,
  chatSessionId: string,
  lastRunId: string | null,
  { after, until }: { after: Date; until: Date },
): Promise<string | null> {
  const answered = and(
    eq(runs.messageSessionId, chatSessionId),
    or(isNull(assistantProposals.decidedAt), gt(assistantProposals.decidedAt, after)),
    onPath(assistantProposals.runId, pathTo(owner.orgId, lastRunId)),
  )!;
  const read = await proposalsOf(owner, answered)
    .orderBy(asc(assistantProposals.id))
    .for("share", { of: assistantProposals });
  const rows = read
    .flatMap((row) =>
      row.decidedAt && row.decidedAt <= until ? [{ ...row, decidedAt: row.decidedAt }] : [],
    )
    .toSorted((a, b) => a.decidedAt.getTime() - b.decidedAt.getTime());
  if (rows.length === 0) return null;
  return rows
    .map((row) => {
      const things = requestsOf(row).map(touchedThing);
      const answer = OUTCOMES[row.status as keyof typeof OUTCOMES];
      return `Your proposal ${row.id} (${things.join(", ")}): the person ${answer}.`;
    })
    .join("\n");
}
