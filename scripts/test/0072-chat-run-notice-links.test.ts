// SPDX-License-Identifier: Apache-2.0

/**
 * Migration `0072`: the retired run link of a stored chat run notice becomes the run's page in the
 * Work frame. A dry run writes nothing, a second run finds nothing, the rest stays as is.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { chatMessages, chatSessions, type ChatMessageContent } from "@appstrate/db/schema";
import {
  pendingChatRunNoticeLinks,
  readLegacyRunNoticeLink,
  rewriteRunNotice,
  runChatRunNoticeLinks,
} from "../migration/0072-chat-run-notice-links.ts";
import { truncateAll } from "../../apps/api/test/helpers/db.ts";
import { createTestContext, type TestContext } from "../../apps/api/test/helpers/auth.ts";
import { seedPackage, seedRun, seedSpace } from "../../apps/api/test/helpers/seed.ts";

const TAIL =
  "après la fin du tour qui l'avait lancé. Voici ce qu'il a produit :\n\n" +
  "- `out.csv` (12 o) — `appfile://file_1`\n\n" +
  "Ces fichiers sont conservés. Envoyez-moi un message si vous voulez que je les reprenne.";

/** A notice as the retired `runNoticeText` wrote it, its link being `href`. */
const notice = (runId: string, href: string): ChatMessageContent => ({
  role: "assistant",
  parts: [
    { type: "text", text: `📦 Le run [\`${runId}\`](${href}) s'est terminé (success) ${TAIL}` },
  ],
});

const textOf = (content: ChatMessageContent) => (content.parts[0] as { text: string }).text;

const ORG_ID = "6f1c2b9e-3d4a-4f5b-8c7d-0e1f2a3b4c5d";
const target = { orgId: ORG_ID, runSpaceId: "spc_run" };

describe("rewriteRunNotice (0072)", () => {
  it("opens the run in the space the link entered", () => {
    const content = notice("run_1", "/agents/@acme/triage/runs/run_1?enterSpace=spc_link");
    expect(readLegacyRunNoticeLink(content, "run_1")).toEqual({
      packageId: "@acme/triage",
      enterSpace: "spc_link",
    });
    expect(textOf(rewriteRunNotice(content, "run_1", target))).toBe(
      `📦 Le run [\`run_1\`](/o/${ORG_ID}/s/spc_link/agents/@acme/triage/runs/run_1) s'est terminé (success) ${TAIL}`,
    );
  });

  it("opens the run in its own space when the link entered none", () => {
    const content = notice("run_1", "/agents/@acme/triage/runs/run_1");
    expect(textOf(rewriteRunNotice(content, "run_1", target))).toContain(
      `](/o/${ORG_ID}/s/spc_run/agents/@acme/triage/runs/run_1)`,
    );
  });

  it("keeps a package id's scope and name as two literal segments", () => {
    const content = notice("run_1", "/agents/@my-scope/my-agent/runs/run_1?enterSpace=spc_a");
    expect(textOf(rewriteRunNotice(content, "run_1", target))).toContain(
      `](/o/${ORG_ID}/s/spc_a/agents/@my-scope/my-agent/runs/run_1)`,
    );
  });

  it("leaves a link whose space would be no space segment as it is", () => {
    const content = notice("run_1", "/agents/@acme/triage/runs/run_1");
    expect(rewriteRunNotice(content, "run_1", { orgId: ORG_ID, runSpaceId: "bogus" })).toBe(
      content,
    );
  });

  it("leaves an address already rewritten as it is", () => {
    const content = notice("run_1", `/o/${ORG_ID}/s/spc_a/agents/@acme/triage/runs/run_1`);
    expect(readLegacyRunNoticeLink(content, "run_1")).toBeNull();
    expect(rewriteRunNotice(content, "run_1", target)).toBe(content);
  });

  it("never touches a markdown link a model wrote, nor another run's notice", () => {
    const written: ChatMessageContent = {
      role: "assistant",
      parts: [{ type: "text", text: "See [the run](/agents/@acme/triage/runs/run_1)." }],
    };
    expect(rewriteRunNotice(written, "run_1", target)).toBe(written);
    const echoed = { ...notice("run_1", "/agents/@acme/triage/runs/run_1"), role: "user" };
    expect(rewriteRunNotice(echoed, "run_1", target)).toBe(echoed);
    const other = notice("run_2", "/agents/@acme/triage/runs/run_2");
    expect(rewriteRunNotice(other, "run_1", target)).toBe(other);
    const twoParts: ChatMessageContent = {
      role: "assistant",
      parts: [...notice("run_1", "/agents/@a/b/runs/run_1").parts, { type: "text", text: "x" }],
    };
    expect(rewriteRunNotice(twoParts, "run_1", target)).toBe(twoParts);
  });
});

describe("0072 — chat run notices rewritten", () => {
  let ctx: TestContext;
  const lines: string[] = [];
  const run = (apply: boolean) => runChatRunNoticeLinks({ apply, out: (line) => lines.push(line) });

  beforeEach(async () => {
    await truncateAll();
    lines.length = 0;
    ctx = await createTestContext({ orgSlug: "mig0072" });
  });

  it("writes nothing on a dry run, rewrites once on --apply, leaves an orphan, then finds nothing", async () => {
    const sessionId = `chs_${crypto.randomUUID()}`;
    await db.insert(chatSessions).values({ id: sessionId, orgId: ctx.orgId, userId: ctx.user.id });
    await seedPackage({ id: "@mig0072/triage", orgId: ctx.orgId });
    const live = await seedRun({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      packageId: "@mig0072/triage",
    });
    const [kept] = await db
      .insert(chatMessages)
      .values({
        sessionId,
        messageId: `run_notice_${live.id}`,
        content: notice(live.id, `/agents/@mig0072/triage/runs/${live.id}`),
      })
      .returning({ seq: chatMessages.seq });
    const [orphan] = await db
      .insert(chatMessages)
      .values({
        sessionId,
        messageId: "run_notice_run_gone",
        content: notice("run_gone", "/agents/@mig0072/triage/runs/run_gone"),
      })
      .returning({ seq: chatMessages.seq });
    const stored = async (seq: number) =>
      (await db.select().from(chatMessages).where(eq(chatMessages.seq, seq)))[0]!.content;
    const before = JSON.stringify(await stored(kept!.seq));

    expect(await pendingChatRunNoticeLinks()).toEqual({ scanned: 2, rewritten: 1, orphaned: 1 });
    await run(false);
    expect(JSON.stringify(await stored(kept!.seq))).toBe(before);

    await run(true);
    expect(lines).toContain("0072: APPLIED — committed.");
    expect(textOf(await stored(kept!.seq))).toContain(
      `](/o/${ctx.orgId}/s/${ctx.defaultSpaceId}/agents/@mig0072/triage/runs/${live.id})`,
    );
    expect(textOf(await stored(orphan!.seq))).toContain("](/agents/@mig0072/triage/runs/run_gone)");
    const after = JSON.stringify(await stored(kept!.seq));
    lines.length = 0;
    await run(true);
    expect(lines).toContain("left: 0");
    expect(JSON.stringify(await stored(kept!.seq))).toBe(after);
  });

  /** A session of `orgId` owned by `userId`; returns its id. */
  async function session(orgId: string, userId: string) {
    const id = `chs_${crypto.randomUUID()}`;
    await db.insert(chatSessions).values({ id, orgId, userId });
    return id;
  }

  /** The notice of `runId` stored in `sessionId`, its link being `href`; returns its seq. */
  async function storeNotice(sessionId: string, runId: string, href: string) {
    const [row] = await db
      .insert(chatMessages)
      .values({ sessionId, messageId: `run_notice_${runId}`, content: notice(runId, href) })
      .returning({ seq: chatMessages.seq });
    return row!.seq;
  }

  const storedText = async (seq: number) =>
    textOf((await db.select().from(chatMessages).where(eq(chatMessages.seq, seq)))[0]!.content);

  it("rewrites every notice across pages of 100, the keyset carrying past each page", async () => {
    const sessionId = await session(ctx.orgId, ctx.user.id);
    await seedPackage({ id: "@mig0072/triage", orgId: ctx.orgId });
    const seqs: { seq: number; runId: string }[] = [];
    for (let i = 0; i < 205; i++) {
      const { id } = await seedRun({
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        packageId: "@mig0072/triage",
      });
      seqs.push({
        seq: await storeNotice(sessionId, id, `/agents/@mig0072/triage/runs/${id}`),
        runId: id,
      });
    }

    expect(await pendingChatRunNoticeLinks()).toEqual({
      scanned: 205,
      rewritten: 205,
      orphaned: 0,
    });
    await run(true);
    expect(lines).toContain("left: 0");
    expect(lines).toContain(
      "run notices scanned: 205, links rewritten: 205, left as is (run gone): 0",
    );
    for (const { seq, runId } of [seqs[0]!, seqs[99]!, seqs[100]!, seqs[204]!]) {
      expect(await storedText(seq)).toContain(
        `](/o/${ctx.orgId}/s/${ctx.defaultSpaceId}/agents/@mig0072/triage/runs/${runId})`,
      );
    }
    expect(await pendingChatRunNoticeLinks()).toEqual({ scanned: 0, rewritten: 0, orphaned: 0 });
  });

  it("leaves a notice naming a run of another organization as it is", async () => {
    const other = await createTestContext({ orgSlug: "mig0072other" });
    await seedPackage({ id: "@mig0072other/triage", orgId: other.orgId });
    const foreign = await seedRun({
      orgId: other.orgId,
      spaceId: other.defaultSpaceId,
      packageId: "@mig0072other/triage",
    });
    const href = `/agents/@mig0072other/triage/runs/${foreign.id}`;
    const seq = await storeNotice(await session(ctx.orgId, ctx.user.id), foreign.id, href);

    expect(await pendingChatRunNoticeLinks()).toEqual({ scanned: 1, rewritten: 0, orphaned: 1 });
    await run(true);
    expect(await storedText(seq)).toContain(`](${href})`);
    expect(lines).toContain("0072: APPLIED — committed.");
  });

  it("opens the run in the space its link entered rather than the run's own", async () => {
    await seedPackage({ id: "@mig0072/triage", orgId: ctx.orgId });
    const entered = await seedSpace({ orgId: ctx.orgId, name: "Entered" });
    const live = await seedRun({
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      packageId: "@mig0072/triage",
    });
    const seq = await storeNotice(
      await session(ctx.orgId, ctx.user.id),
      live.id,
      `/agents/@mig0072/triage/runs/${live.id}?enterSpace=${entered.id}`,
    );

    await run(true);
    expect(await storedText(seq)).toContain(
      `](/o/${ctx.orgId}/s/${entered.id}/agents/@mig0072/triage/runs/${live.id})`,
    );
  });
});
