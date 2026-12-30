// SPDX-License-Identifier: Apache-2.0

/**
 * What becomes of a person's assistant, conversations and runs when they leave, come back, or have
 * their space converted or emptied: the table of `docs/architecture/ASSISTANT.md` § "When its owner
 * leaves". Each event runs on a base holding one of everything for two people.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { and, eq, inArray, isNull } from "drizzle-orm";
import {
  auditEvents,
  chatSessions,
  files,
  llmUsage,
  organizations,
  packages,
  runs,
  schedules,
  spaces,
  storageDeletionJobs,
  webhooks,
} from "@appstrate/db/schema";
import { db } from "@appstrate/db/client";
import { getTestApp } from "../../helpers/app.ts";
import {
  addOrgMember,
  createTestContext,
  memberContext,
  orgOnlyHeaders,
  type TestContext,
} from "../../helpers/auth.ts";
import { truncateAll } from "../../helpers/db.ts";
import { ensurePersonalSpaceFor } from "../../helpers/personal-space.ts";
import { everyRow, seedPersonData, type PersonData } from "../../helpers/person-data.ts";
import { seedSpace, seedSpacePackage } from "../../helpers/seed.ts";
import { findAssistant } from "../../../src/services/assistant/assistant.ts";
import { deleteConversation } from "../../../src/services/chat-messages/delete.ts";
import { removeMember } from "../../../src/services/organizations.ts";
import {
  personalSpaceSweeperJob,
  sweepOrphanedPersonalSpaces,
} from "../../../src/services/personal-space-sweeper.ts";
import { deleteSpace, PERSONAL_SPACE_GRACE_DAYS } from "../../../src/services/spaces.ts";

const app = getTestApp();

let owner: TestContext;
let leaver: TestContext;
let theirs: PersonData;
let others: PersonData;

beforeEach(async () => {
  await truncateAll();
  owner = await createTestContext({ orgSlug: "leaving" });
  leaver = await memberContext(owner, "member");
  const stayer = await memberContext(owner, "member");
  theirs = await seedPersonData(leaver, "leaver");
  others = await seedPersonData(stayer, "stayer");
});

const leave = () =>
  removeMember(owner.orgId, leaver.user.id, { userId: owner.user.id, firstPartySession: true });

const act = (name: "convert-to-team" | "sweep-now", body?: object) =>
  app.request(`/api/spaces/${theirs.spaceId}/${name}`, {
    method: "POST",
    headers: { ...orgOnlyHeaders(owner), "Content-Type": "application/json" },
    ...(body && { body: JSON.stringify(body) }),
  });
const convert = () => act("convert-to-team", { name: "Former colleague" });

const holding = (rows: readonly string[], text: string) => rows.filter((row) => row.includes(text));

const statuses = async (ids: string[]) =>
  (await db.select({ status: runs.status }).from(runs).where(inArray(runs.id, ids))).map(
    (run) => run.status,
  );

/** The storage keys an erasure handed to the outbox. */
const outbox = async () =>
  (await db.select({ key: storageDeletionJobs.storageKey }).from(storageDeletionJobs)).map(
    (job) => job.key,
  );

const bytesUsed = async () =>
  (await db.select().from(organizations).where(eq(organizations.id, owner.orgId)))[0]!
    .filesBytesUsed;

/** What both erasures promise, whatever becomes of the rest of the space. */
async function expectErased(before: string[]): Promise<void> {
  const after = await everyRow();
  // The marks are on every kind of row: the seed would otherwise prove nothing.
  const kinds = new Set(holding(before, "erase:leaver").map((row) => row.split(" ")[0]));
  expect([...kinds].sort()).toEqual([
    "assistant_proposals",
    "chat_sessions",
    "files",
    "package_persistence",
    "package_schedules",
    "package_versions",
    "packages",
    "runs",
    "transcript_entries",
  ]);
  expect(holding(after, "erase:leaver")).toEqual([]);
  for (const id of [
    ...theirs.conversations,
    ...theirs.erasedRuns,
    theirs.assistantId,
    ...theirs.erasedFiles,
  ]) {
    // Named by nothing but the journals, the outbox and the filter of a webhook that followed it.
    const left = holding(after, id).map((row) => row.split(" ")[0]);
    expect(
      left.filter(
        (table) =>
          ![
            "storage_deletion_jobs",
            "connection_calls",
            "audit_events",
            "llm_usage",
            "webhooks",
          ].includes(table!),
      ),
      id,
    ).toEqual([]);
  }
  // Everything of the other person is as it was, to the byte.
  for (const mark of ["erase:stayer", "keep:stayer", others.spaceId, others.assistantId]) {
    expect(holding(after, mark)).toEqual(holding(before, mark));
  }

  const keys = await outbox();
  expect(keys).toEqual(
    expect.arrayContaining([
      ...theirs.erasedFiles,
      ...theirs.erasedRuns.map((id) => expect.stringContaining(id)),
      expect.stringContaining(`${theirs.assistantId}/1.0.0`),
    ]),
  );
  for (const id of [
    ...others.erasedFiles,
    ...others.keptFiles,
    ...others.erasedRuns,
    others.assistantId,
  ]) {
    expect(keys.filter((key) => key.includes(id))).toEqual([]);
  }

  const ledger = await db
    .select()
    .from(llmUsage)
    .where(and(eq(llmUsage.userId, leaver.user.id), isNull(llmUsage.runId)));
  expect(ledger.map((row) => [row.costUsd, row.chatSessionId])).toEqual([
    [0.25, null],
    [0.25, null],
  ]);
  const [webhook] = await db.select().from(webhooks).where(eq(webhooks.id, "wh_leaver"));
  expect(webhook).toMatchObject({ enabled: false, packageId: theirs.assistantId });
}

describe("a departure", () => {
  it("keeps everything, and a return finds it again with its schedules switched off", async () => {
    const before = holding(await everyRow(), "erase:leaver");
    await leave();
    const gone = holding(await everyRow(), "erase:leaver");
    const schedule = (rows: string[]) => rows.filter((row) => row.startsWith("package_schedules "));
    const rest = (rows: string[]) => rows.filter((row) => !row.startsWith("package_schedules "));
    expect(rest(gone)).toEqual(rest(before));
    expect(schedule(gone)).toHaveLength(1);

    await addOrgMember(owner.orgId, leaver.user.id, "member");
    expect((await ensurePersonalSpaceFor(owner.orgId, leaver.user.id)).id).toBe(theirs.spaceId);
    expect(await findAssistant(owner.orgId, leaver.user.id)).toMatchObject({
      packageId: theirs.assistantId,
    });
    expect(holding(await everyRow(), "erase:leaver")).toEqual(gone);
    const [plan] = await db
      .select()
      .from(schedules)
      .where(eq(schedules.packageId, theirs.assistantId));
    expect(plan).toMatchObject({ enabled: false, disabledReason: "actor_left_org" });
    expect((await convert()).status).toBe(404);
  });

  it("cancels the messages, what the conversations launched and the inline runs, nobody else's", async () => {
    const running = [
      theirs.erasedRuns[0]!,
      theirs.erasedRuns[2]!,
      theirs.erasedRuns.at(-1)!,
      theirs.keptRuns[1]!,
    ];
    const untouched = [theirs.keptRuns[3]!, others.erasedRuns[0]!, others.keptRuns[1]!];
    await db
      .update(runs)
      .set({ status: "running" })
      .where(inArray(runs.id, [...running, ...untouched]));
    await leave();
    expect(await statuses(running)).toEqual(running.map(() => "cancelled"));
    expect(await statuses(untouched)).toEqual(["running", "running", "running"]);
  });

  it("cut short before the cancellations, is taken up by the hourly job", async () => {
    await leave();
    // As a process killed after the commit leaves it, or a launch that crossed the exit.
    const left = [theirs.erasedRuns[0]!, theirs.keptRuns[0]!];
    await db
      .update(runs)
      .set({ status: "running" })
      .where(inArray(runs.id, [...left, others.erasedRuns[0]!]));
    await personalSpaceSweeperJob.run(new AbortController().signal);
    expect(await statuses(left)).toEqual(["cancelled", "cancelled"]);
    expect(await statuses([others.erasedRuns[0]!])).toEqual(["running"]);
    // The window is open: nothing is erased.
    expect(await findSpace()).toBeDefined();
  });
});

describe("an inline run whose conversation was deleted", () => {
  const inline = () => theirs.erasedRuns[4]!;
  beforeEach(async () => {
    await deleteConversation(owner.orgId, theirs.conversations[0]!);
    const [run] = await db.select().from(runs).where(eq(runs.id, inline()));
    expect(run).toMatchObject({ originChatSessionId: null, originRunId: null });
  });

  it("is cancelled at the departure", async () => {
    await db.update(runs).set({ status: "running" }).where(eq(runs.id, inline()));
    await leave();
    expect(await statuses([inline()])).toEqual(["cancelled"]);
  });

  for (const [name, erase, spaceStays] of [
    ["the conversion", () => convert(), true],
    ["the emptying", () => act("sweep-now"), false],
  ] as const) {
    it(`goes with its transcript, files and shadow package at ${name}`, async () => {
      await leave();
      const left = holding(await everyRow(), "erase:leaver").map((row) => row.split(" ")[0]);
      expect(left).toEqual(
        expect.arrayContaining(["files", "packages", "runs", "transcript_entries"]),
      );
      const res = await erase();
      expect(res.status, await res.clone().text()).toBe(200);
      const after = await everyRow();
      expect(holding(after, "erase:leaver")).toEqual([]);
      expect(await statuses([inline()])).toEqual([]);
      expect(await outbox()).toContainEqual(expect.stringContaining(inline()));
      // An ordinary agent's runs, and what they read of that conversation, go only with the space.
      expect(await statuses([theirs.keptRuns[0]!, theirs.keptRuns[3]!])).toHaveLength(
        spaceStays ? 2 : 0,
      );
      const read = await db.select().from(files).where(eq(files.id, theirs.keptFiles[0]!));
      expect(read).toHaveLength(spaceStays ? 1 : 0);
    });
  }
});

const findSpace = async () =>
  (await db.select().from(spaces).where(eq(spaces.id, theirs.spaceId)))[0];

describe("the conversion of the space", () => {
  it("erases what was the person's alone and keeps the rest for the team", async () => {
    await leave();
    const before = await everyRow();
    const bytes = await bytesUsed();
    const res = await convert();
    expect(res.status, await res.clone().text()).toBe(200);

    await expectErased(before);
    const after = await everyRow();
    expect(await findSpace()).toMatchObject({ ownerUserId: null, assistantPackageId: null });
    expect((await statuses(theirs.keptRuns)).length).toBe(theirs.keptRuns.length);
    const survivors = await db.select().from(files).where(inArray(files.id, theirs.keptFiles));
    expect(survivors).toHaveLength(theirs.keptFiles.length);
    for (const id of theirs.keptFiles) expect(await outbox()).not.toContain(`${id}`);
    expect(holding(after, "keep:leaver")).toHaveLength(holding(before, "keep:leaver").length);
    expect(await bytesUsed()).toBe(bytes - 10 * theirs.erasedFiles.length);

    const [audit] = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, "space.converted_to_team"));
    expect(audit!.after).toMatchObject({
      erased: { conversations: 3, runs: theirs.erasedRuns.length },
    });
  });

  it("is refused while a run is in progress", async () => {
    await leave();
    const before = await everyRow();
    // The kept agent's run in the space, a message, the assistant's scheduled run, and an inline run
    // no conversation names.
    for (const id of [
      theirs.keptRuns[0]!,
      theirs.erasedRuns[0]!,
      theirs.erasedRuns[2]!,
      theirs.erasedRuns.at(-1)!,
    ]) {
      await db.update(runs).set({ status: "running" }).where(eq(runs.id, id));
      for (const refused of [await convert(), await act("sweep-now")]) {
        expect(refused.status).toBe(409);
        expect(await refused.json()).toMatchObject({ code: "space_has_active_runs" });
      }
      await db.update(runs).set({ status: "success" }).where(eq(runs.id, id));
    }
    expect(await everyRow()).toEqual(before);
  });

  it("gives an empty assistant to the person who comes back afterwards", async () => {
    await leave();
    expect((await convert()).status).toBe(200);
    await addOrgMember(owner.orgId, leaver.user.id, "member");
    const space = await ensurePersonalSpaceFor(owner.orgId, leaver.user.id);
    expect(space.id).not.toBe(theirs.spaceId);
    expect(await findAssistant(owner.orgId, leaver.user.id)).toBeNull();
    expect(
      await db.select().from(chatSessions).where(eq(chatSessions.userId, leaver.user.id)),
    ).toEqual([]);
  });
});

describe("the emptying of the space", () => {
  const age = (days: number) =>
    db
      .update(spaces)
      .set({ orphanedAt: new Date(Date.now() - days * 86_400_000) })
      .where(eq(spaces.id, theirs.spaceId));

  it("erases the same by hand, and the assistant even where it is placed elsewhere", async () => {
    await leave();
    const before = await everyRow();
    const res = await act("sweep-now");
    expect(res.status, await res.clone().text()).toBe(200);
    await expectErased(before);
    expect(await findSpace()).toBeUndefined();
    // What ran in a team space stays there.
    expect(await statuses(theirs.keptRuns)).toEqual(["success", "success"]);
    const [audit] = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, "space.swept"));
    expect(audit!.after).toMatchObject({
      erased: { conversations: 3, runs: theirs.erasedRuns.length },
    });
  });

  it("erases the same once the 30 days are over, and a second pass finds nothing", async () => {
    await leave();
    await age(PERSONAL_SPACE_GRACE_DAYS + 1);
    const before = await everyRow();
    expect(await sweepOrphanedPersonalSpaces()).toEqual({ sweptSpaces: 1, failedSpaces: 0 });
    await expectErased(before);
    expect(await sweepOrphanedPersonalSpaces()).toEqual({ sweptSpaces: 0, failedSpaces: 0 });
  });

  it("failing at its last step, leaves everything and does it all at the next pass", async () => {
    await leave();
    await age(PERSONAL_SPACE_GRACE_DAYS + 1);
    const before = await everyRow();
    // A package used elsewhere with no default space to go to: refused once the rest is erased.
    await db
      .update(packages)
      .set({ homeSpaceId: theirs.spaceId })
      .where(eq(packages.id, "@leaver/team-agent"));
    const elsewhere = await seedSpace({ orgId: owner.orgId, name: "Elsewhere" });
    await seedSpacePackage(elsewhere.id, "@leaver/team-agent");
    await db.update(spaces).set({ isDefault: false }).where(eq(spaces.id, owner.defaultSpaceId));
    expect(await sweepOrphanedPersonalSpaces()).toEqual({ sweptSpaces: 0, failedSpaces: 1 });
    expect(holding(await everyRow(), "erase:leaver")).toEqual(holding(before, "erase:leaver"));
    expect(await outbox()).toEqual([]);

    await db.update(spaces).set({ isDefault: true }).where(eq(spaces.id, owner.defaultSpaceId));
    expect(await sweepOrphanedPersonalSpaces()).toEqual({ sweptSpaces: 1, failedSpaces: 0 });
    await expectErased(before);
  });

  it("leaves a conversation of someone still there when the space it was opened in goes", async () => {
    const team = await seedSpace({ orgId: owner.orgId, name: "Closing" });
    await db
      .update(chatSessions)
      .set({ spaceId: team.id })
      .where(eq(chatSessions.id, others.conversations[1]!));
    await deleteSpace(owner.orgId, team.id);
    const [kept] = await db
      .select()
      .from(chatSessions)
      .where(eq(chatSessions.id, others.conversations[1]!));
    expect(kept).toMatchObject({ spaceId: null });
  });
});
