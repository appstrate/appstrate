// SPDX-License-Identifier: Apache-2.0

/**
 * Two events at once on the space of someone who left: which one the lock lets through, and that
 * the other finds a whole state (`docs/architecture/ASSISTANT.md` § "When its owner leaves").
 */

import { afterEach, beforeEach, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { ensurePersonalSpace } from "@appstrate/db/provision-org";
import { chatSessions, packages, runs, spacePackages, spaces } from "@appstrate/db/schema";
import type { Tx } from "../../../src/lib/db-helpers.ts";
import { removeMember } from "../../../src/services/organizations.ts";
import {
  convertPersonalSpaceToTeam,
  deleteSpace,
  emptyAndDeletePersonalSpace,
} from "../../../src/services/spaces.ts";
import {
  claimMessage,
  releaseMessage,
  type MessageClaim,
} from "../../../src/services/chat-messages/claim.ts";
import { deleteConversation } from "../../../src/services/chat-messages/delete.ts";
import { initRunLimits } from "../../../src/services/run-limits.ts";
import { createRun, lockRunAdmission } from "../../../src/services/state/runs.ts";
import { appendTranscriptEntries } from "../../../src/services/state/transcript.ts";
import {
  addOrgMember,
  createTestContext,
  memberContext,
  type TestContext,
} from "../../helpers/auth.ts";
import { truncateAll } from "../../helpers/db.ts";
import { everyRow, seedPersonData, type PersonData } from "../../helpers/person-data.ts";
import { heldTransactions, waitsOn } from "../../helpers/pg-locks.ts";
import { seedPackage, seedSpace, seedSpacePackage } from "../../helpers/seed.ts";
import { describeRequiresPostgres } from "../../helpers/tier.ts";

initRunLimits();

describeRequiresPostgres("an erasure and another event at once", () => {
  let owner: TestContext;
  let leaver: TestContext;
  let theirs: PersonData;

  beforeEach(async () => {
    await truncateAll();
    owner = await createTestContext({ orgSlug: "crossing" });
    leaver = await memberContext(owner, "member");
    theirs = await seedPersonData(leaver, "leaver");
    await removeMember(owner.orgId, leaver.user.id, {
      userId: owner.user.id,
      firstPartySession: true,
    });
  });

  const { holding, releaseAll } = heldTransactions();
  afterEach(releaseAll);

  const convert = () => convertPersonalSpaceToTeam(owner.orgId, theirs.spaceId, "Former colleague");
  const sweep = () => emptyAndDeletePersonalSpace(owner.orgId, theirs.spaceId);
  const privateRows = async () =>
    (await everyRow()).filter((row) => row.includes("erase:leaver")).length;

  /** `act`, stopped once it holds all its locks and before it erases anything. */
  async function stoppedInside<T>(act: () => Promise<T>) {
    const blocker = await holding((tx) =>
      tx.select().from(runs).where(eq(runs.id, theirs.erasedRuns[2]!)).for("update"),
    );
    const acting = act();
    // It rejects here when it was refused before the row it should have waited on.
    await Promise.race([waitsOn(blocker.pid), acting]);
    return { acting, release: blocker.release };
  }

  const rejoin = () => addOrgMember(owner.orgId, leaver.user.id, "member");
  const provision = (tx: Tx) => ensurePersonalSpace(tx, owner.orgId, leaver.user.id);

  const startMessage = async (tx: Tx) => {
    const [conversation] = await tx
      .select({ id: chatSessions.id })
      .from(chatSessions)
      .where(eq(chatSessions.id, theirs.conversations[0]!))
      .for("update");
    if (!conversation) return null;
    await tx.insert(runs).values({
      id: "run_starting",
      orgId: owner.orgId,
      spaceId: theirs.spaceId,
      packageId: theirs.assistantId,
      userId: leaver.user.id,
      status: "running",
      messageSessionId: conversation.id,
      ofAssistant: true,
    });
    return conversation.id;
  };

  it("a return first: the sweep finds the space owned, and takes nothing", async () => {
    const rows = await privateRows();
    await rejoin();
    const returning = await holding(provision);
    const sweeping = sweep();
    sweeping.catch(() => {});
    await waitsOn(returning.pid);
    await returning.release();
    await expect(sweeping).rejects.toMatchObject({ code: "personal_space_not_orphaned" });
    expect(await privateRows()).toBe(rows);
  });

  it("the sweep first: the return waits, then starts from an empty space", async () => {
    const sweeping = await stoppedInside(sweep);
    const returning = rejoin().then(() => db.transaction(provision));
    expect(await Promise.race([returning, Bun.sleep(300).then(() => "waiting" as const)])).toBe(
      "waiting",
    );
    await sweeping.release();
    await sweeping.acting;
    expect((await returning)!.id).not.toBe(theirs.spaceId);
    expect(await privateRows()).toBe(0);
  });

  it("a message starting first: the conversion sees it in progress and refuses", async () => {
    const rows = await privateRows();
    const message = await holding(startMessage);
    const converting = convert();
    converting.catch(() => {});
    await waitsOn(message.pid);
    await message.release();
    await expect(converting).rejects.toMatchObject({ code: "space_has_active_runs" });
    expect(await privateRows()).toBe(rows);
  });

  it("the conversion first: the message waits, then finds no conversation", async () => {
    const converting = await stoppedInside(convert);
    const starting = db.transaction(startMessage);
    expect(await Promise.race([starting, Bun.sleep(300).then(() => "waiting" as const)])).toBe(
      "waiting",
    );
    await converting.release();
    await converting.acting;
    expect(await starting).toBeNull();
    expect(await privateRows()).toBe(0);
  });

  const launch = () =>
    createRun(
      { orgId: owner.orgId, spaceId: theirs.spaceId },
      {
        id: "run_launched",
        packageId: "@leaver/agent",
        actor: { type: "user", id: leaver.user.id },
        input: null,
        modelId: null,
        inferenceRoute: null,
        launchOrigin: { runId: theirs.erasedRuns[0]!, toolCallId: null },
      },
    );

  it("a launch admitted first: the conversion refuses", async () => {
    const admitting = await holding(async (tx) => {
      await lockRunAdmission(tx, owner.orgId);
      await tx.insert(runs).values({
        id: "run_admitted",
        orgId: owner.orgId,
        spaceId: theirs.spaceId,
        packageId: "@leaver/agent",
        status: "pending",
      });
    });
    const converting = convert();
    converting.catch(() => {});
    await waitsOn(admitting.pid);
    await admitting.release();
    await expect(converting).rejects.toMatchObject({ code: "space_has_active_runs" });
  });

  it("the conversion first: a launch from the conversation waits, then names none", async () => {
    const converting = await stoppedInside(convert);
    const launching = launch();
    launching.catch(() => {});
    expect(await Promise.race([launching, Bun.sleep(300).then(() => "waiting" as const)])).toBe(
      "waiting",
    );
    await converting.release();
    await converting.acting;
    await launching.catch(() => {});
    const [launched] = await db.select().from(runs).where(eq(runs.id, "run_launched"));
    expect(launched?.originChatSessionId ?? null).toBeNull();
    expect(await privateRows()).toBe(0);
  });

  it("a conversion and a sweep: one of them does it, the other is told", async () => {
    const [converted, swept] = await Promise.allSettled([convert(), sweep()]);
    expect([converted.status, swept.status].sort()).toEqual(["fulfilled", "rejected"]);
    expect(await privateRows()).toBe(0);
    const left = await db.select().from(spaces).where(eq(spaces.id, theirs.spaceId));
    expect(left).toHaveLength(converted.status === "fulfilled" ? 1 : 0);
  });

  it("the deletion of a space where a conversation was opened: both end, without a deadlock", async () => {
    const closing = await seedSpace({ orgId: owner.orgId, name: "Closing" });
    await seedPackage({ id: "@crossing/placed", orgId: owner.orgId });
    await seedSpacePackage(closing.id, "@crossing/placed");
    await db
      .update(chatSessions)
      .set({ spaceId: closing.id })
      .where(eq(chatSessions.id, theirs.conversations[0]!));
    // The deletion stops between the organization's row and the conversations it detaches.
    const placement = await holding((tx) =>
      tx.select().from(spacePackages).where(eq(spacePackages.spaceId, closing.id)).for("update"),
    );
    const deleting = deleteSpace(owner.orgId, closing.id);
    deleting.catch(() => {});
    await waitsOn(placement.pid);
    const converting = convert();
    converting.catch(() => {});
    await Bun.sleep(300);
    await placement.release();
    await Promise.all([deleting, converting]);
    expect(await privateRows()).toBe(0);
    expect(await db.select().from(packages).where(eq(packages.id, theirs.assistantId))).toEqual([]);
  });

  /** A message of the first conversation, whose last one is `theirs.erasedRuns[0]`. */
  const message = (): MessageClaim => ({
    runId: "run_sent",
    scope: { orgId: owner.orgId, spaceId: theirs.spaceId },
    userId: leaver.user.id,
    chatSessionId: theirs.conversations[0]!,
    read: { spaceId: theirs.spaceId, restricted: false, headRunId: theirs.erasedRuns[0]! },
    previousRunId: theirs.erasedRuns[0]!,
    entries: [],
    packageId: theirs.assistantId,
    agentScope: null,
    agentName: "My assistant",
    model: { modelLabel: "Test", modelSource: "org", modelId: "m1", inferenceRoute: "proxy" },
    ceiling: { permissions: null, spaceIds: null, chatSessionId: theirs.conversations[0]! },
    choices: {},
  });

  /** As the storage of one of its entries does. */
  const holdingFirstMessage = () =>
    holding((tx) =>
      tx.select().from(runs).where(eq(runs.id, theirs.erasedRuns[0]!)).for("key share"),
    );

  // Each of these waited in a circle when an erasure held the conversations before their messages
  // or before the organization's row.
  const erasures: [string, () => Promise<unknown>][] = [
    ["the conversion", convert],
    ["the sweep", sweep],
  ];
  for (const [act, erase] of erasures) {
    it(`${act} and a message sent: the message waits, then finds no conversation`, async () => {
      const { pid, release } = await holdingFirstMessage();
      const erasing = erase();
      erasing.catch(() => {});
      await waitsOn(pid);
      const claiming = claimMessage(message());
      claiming.catch(() => {});
      await Bun.sleep(300);
      await release();
      await erasing;
      expect(await claiming).toEqual({ claimed: false, reason: "moved" });
      expect(await privateRows()).toBe(0);
    });

    it(`${act} and an entry being stored: the entry is stored, then erased`, async () => {
      const runId = theirs.erasedRuns[0]!;
      // Stopped between the message's row and the conversation's.
      const storing = await holding(
        (tx) => tx.select().from(runs).where(eq(runs.id, runId)).for("key share"),
        (tx) =>
          appendTranscriptEntries(
            { orgId: owner.orgId },
            { runId },
            [{ kind: "message", role: "assistant", parts: [{ type: "text", content: "Late." }] }],
            tx,
          ),
      );
      const erasing = erase();
      erasing.catch(() => {});
      await waitsOn(storing.pid);
      await storing.release();
      await erasing;
      expect(await privateRows()).toBe(0);
    });

    it(`${act} and a message taken back: both end`, async () => {
      expect(await claimMessage(message())).toMatchObject({ claimed: true });
      const entry = await holding((tx) =>
        tx.select().from(runs).where(eq(runs.id, "run_sent")).for("key share"),
      );
      const releasing = releaseMessage(message(), theirs.erasedRuns[0]!);
      releasing.catch(() => {});
      await waitsOn(entry.pid);
      const erasing = erase();
      erasing.catch(() => {});
      await Bun.sleep(300);
      await entry.release();
      await releasing;
      await erasing;
      expect(await privateRows()).toBe(0);
    });

    it(`${act} and the deletion of a conversation: both end`, async () => {
      const entry = await holdingFirstMessage();
      const deleting = deleteConversation(owner.orgId, theirs.conversations[0]!);
      deleting.catch(() => {});
      await waitsOn(entry.pid);
      const erasing = erase();
      erasing.catch(() => {});
      await Bun.sleep(300);
      await entry.release();
      await deleting;
      await erasing;
      expect(await db.select().from(chatSessions)).toEqual([]);
    });
  }

  it("a message claimed between the messages' lock and the conversations': refused", async () => {
    // Without a package, as a preview: nothing but the conversation holds it back.
    const preview = await holding(
      (tx) =>
        tx
          .select()
          .from(chatSessions)
          .where(eq(chatSessions.id, theirs.conversations[0]!))
          .for("update"),
      (tx) =>
        tx.insert(runs).values({
          id: "run_preview",
          orgId: owner.orgId,
          spaceId: theirs.spaceId,
          userId: leaver.user.id,
          status: "success",
          messageSessionId: theirs.conversations[0]!,
          ofAssistant: true,
        }),
    );
    const converting = convert();
    converting.catch(() => {});
    await waitsOn(preview.pid);
    await preview.release();
    await expect(converting).rejects.toMatchObject({ code: "space_has_active_runs" });
  });
});
