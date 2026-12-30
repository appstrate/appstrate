// SPDX-License-Identifier: Apache-2.0

/**
 * Every kind of row and file one person's assistant and conversations leave, as the table of
 * `docs/architecture/ASSISTANT.md` § "When its owner leaves" lists them. What an erasure takes
 * carries `erase:<person>` in a text of the row, what it leaves `keep:<person>`.
 */

import { eq, sql } from "drizzle-orm";
import { db, toRows } from "@appstrate/db/client";
import {
  assistantProposals,
  chatSessions,
  connectionCalls,
  fileLinks,
  files,
  llmUsage,
  notifications,
  organizations,
  packagePersistence,
  packages,
  runReads,
  webhooks,
} from "@appstrate/db/schema";
import { appendTranscriptEntries } from "../../src/services/state/transcript.ts";
import type { TestContext } from "./auth.ts";
import { assistantOf } from "./assistant.ts";
import { said, seedConversation, seedMessage } from "./message-fixtures.ts";
import {
  seedInlineAgent,
  seedPackage,
  seedPackageVersion,
  seedRun,
  seedSchedule,
  seedSpacePackage,
} from "./seed.ts";

export interface PersonData {
  spaceId: string;
  assistantId: string;
  conversations: string[];
  /** The runs an erasure takes, then those it leaves. */
  erasedRuns: string[];
  keptRuns: string[];
  erasedFiles: string[];
  /** Read by a kept run in its own space, or published by one. */
  keptFiles: string[];
}

/** One of everything for `ctx`'s user, whose name in the marks is `person`. */
export async function seedPersonData(ctx: TestContext, person: string): Promise<PersonData> {
  const erase = `erase:${person}`;
  const keep = `keep:${person}`;
  const { orgId, defaultSpaceId: teamId } = ctx;
  const userId = ctx.user.id;
  const { packageId: assistantId, scope } = await assistantOf(ctx);
  const personal = { orgId, spaceId: scope.spaceId, userId, status: "success" as const };
  const file = async (
    mark: string,
    spaceId: string,
    container: { runId: string } | { chatSessionId: string },
    consumerRunId?: string,
  ) => {
    const id = `file_${crypto.randomUUID()}`;
    await db.insert(files).values({
      id,
      orgId,
      spaceId,
      userId,
      ...container,
      purpose: "runId" in container ? "agent_output" : "user_upload",
      storageKey: `files/${id}`,
      name: `${mark}.txt`,
      mime: "text/plain",
      size: 10,
      sha256: "0".repeat(64),
    });
    await db
      .update(organizations)
      .set({ filesBytesUsed: sql`${organizations.filesBytesUsed} + 10` })
      .where(eq(organizations.id, orgId));
    if (consumerRunId) await db.insert(fileLinks).values({ fileId: id, consumerRunId, orgId });
    return id;
  };

  // The assistant itself.
  await db.update(packages).set({ draftContent: erase }).where(eq(packages.id, assistantId));
  await seedPackageVersion({ packageId: assistantId, version: "1.0.0", manifest: { note: erase } });
  await seedSpacePackage(teamId, assistantId);
  await seedSchedule({
    orgId,
    userId,
    packageId: assistantId,
    spaceId: scope.spaceId,
    name: erase,
  });
  await db.insert(packagePersistence).values({
    packageId: assistantId,
    ...scope,
    actorType: "user",
    actorId: userId,
    content: erase,
  });
  await db.insert(webhooks).values({
    id: `wh_${person}`,
    level: "org",
    orgId,
    url: `https://example.com/${keep}`,
    events: ["run.success"],
    packageId: assistantId,
    secret: "whsec_test",
  });

  // Two conversations: one opened in the personal space, one in a team's.
  const conversations = [
    await seedConversation(ctx, { spaceId: scope.spaceId, touched: [teamId] }),
    await seedConversation(ctx),
  ];
  const messages = [];
  for (const chatSessionId of conversations) {
    await appendTranscriptEntries({ orgId }, { chatSessionId, turnId: `run_notice_${person}` }, [
      { kind: "step", type: "turn_end", level: "info", data: { text: erase } },
    ]);
    messages.push(
      await seedMessage(ctx, assistantId, chatSessionId, {
        spaceId: scope.spaceId,
        entries: [said("user", erase), said("assistant", erase)],
      }),
    );
  }
  // On a path of its own, left behind.
  const left = await seedMessage(ctx, assistantId, conversations[0]!, {
    spaceId: scope.spaceId,
    entries: [said("user", erase), said("assistant", erase)],
  });
  await db
    .update(chatSessions)
    .set({ headRunId: messages[0]!.id })
    .where(eq(chatSessions.id, conversations[0]!));
  const message = messages[0]!;
  const other = messages[1]!;
  const conversation = conversations[0]!;
  const inTeam = conversations[1]!;
  await db.insert(assistantProposals).values({
    id: `prp_${person}`,
    orgId,
    runId: message.id,
    changes: [],
    reason: erase,
  });

  // Runs of the assistant that are no message, one deleted since included.
  const scheduled = await seedRun({
    ...personal,
    packageId: assistantId,
    ofAssistant: true,
    input: { text: erase },
  });
  const ofDeleted = await seedRun({
    ...personal,
    packageId: null,
    ofAssistant: true,
    input: { text: erase },
  });

  // Inline runs, composed by a conversation, a scheduled run, one another and the person.
  const inline = async (mark: string, over: Partial<Parameters<typeof seedRun>[0]>) =>
    seedRun({
      ...personal,
      packageId: await seedInlineAgent({
        orgId,
        createdBy: userId,
        manifest: { name: "@inline/x", version: "1.0.0", type: "agent" } as never,
        prompt: mark,
      }),
      input: { text: mark },
      ...over,
    });
  const composed = await inline(erase, {
    originChatSessionId: conversation,
    originRunId: message.id,
  });
  const inlines = [
    composed,
    await inline(erase, { originRunId: scheduled.id }),
    await inline(erase, { originRunId: composed.id, rootRunId: composed.id }),
    await inline(erase, { previousRunId: composed.id, conversationId: composed.id }),
    await inline(erase, {}),
  ];
  await appendTranscriptEntries({ orgId }, { runId: composed.id }, [said("assistant", erase)]);

  // What stays: other agents' runs, and an inline run of a team space.
  const teamAgent = `@${person}/team-agent`;
  await seedPackage({ id: teamAgent, orgId, homeSpaceId: teamId, draftContent: keep });
  const agent = `@${person}/agent`;
  await seedPackage({ id: agent, orgId, homeSpaceId: scope.spaceId, draftContent: keep });
  const launched = { originChatSessionId: conversation, originRunId: message.id };
  const kept = [
    await seedRun({ ...personal, packageId: agent, input: { text: keep }, ...launched }),
    await seedRun({
      ...personal,
      spaceId: teamId,
      packageId: teamAgent,
      input: { text: keep },
      ...launched,
    }),
    await inline(keep, { spaceId: teamId, ...launched }),
    // Launched by the person, not by the assistant.
    await seedRun({ ...personal, packageId: agent, input: { text: keep } }),
  ];
  const inSpace = kept[0]!;
  const inTeamSpace = kept[1]!;

  // A conversation with a team's agent.
  const withAgent = `chs_agent_${person}`;
  await db.insert(chatSessions).values({
    id: withAgent,
    orgId,
    userId,
    spaceId: teamId,
    exchangeId: inTeamSpace.id,
    headRunId: inTeamSpace.id,
    title: erase,
  });

  const erased = [message, other, scheduled, ofDeleted, ...inlines, left];
  const erasedFiles = [
    await file(erase, scope.spaceId, { chatSessionId: conversation }),
    await file(erase, teamId, { chatSessionId: inTeam }),
    // Read by a message, then by a run of another space than the file's: neither keeps it.
    await file(erase, scope.spaceId, { chatSessionId: conversation }, other.id),
    await file(erase, scope.spaceId, { chatSessionId: conversation }, inTeamSpace.id),
    await file(erase, scope.spaceId, { runId: message.id }),
    await file(erase, scope.spaceId, { runId: composed.id }, inlines[2]!.id),
    await file(erase, scope.spaceId, { runId: ofDeleted.id }),
  ];
  const keptFiles = [
    await file(keep, scope.spaceId, { chatSessionId: conversation }, inSpace.id),
    await file(keep, scope.spaceId, { runId: composed.id }, inSpace.id),
    await file(keep, teamId, { runId: inTeamSpace.id }),
  ];

  for (const run of [message, scheduled]) {
    const recipient = { recipientType: "user" as const, recipientId: userId };
    await db.insert(runReads).values({ runId: run.id, ...scope, ...recipient });
    await db
      .insert(notifications)
      .values({ runId: run.id, ...scope, ...recipient, type: "run_failed" });
    await db.insert(llmUsage).values({
      source: "proxy",
      orgId,
      userId,
      runId: run.id,
      chatSessionId: run === message ? conversation : null,
      costUsd: 0.25,
      requestId: `${keep}:${run.id}`,
    });
    await db.insert(connectionCalls).values({
      ...scope,
      integrationId: "@appstrate/gmail",
      actorType: "user",
      actorId: userId,
      authMethod: "session",
      runId: run.id,
      method: "GET",
      outcome: "200",
      durationMs: 1,
      requestId: `${keep}:${run.id}`,
    });
  }

  return {
    spaceId: scope.spaceId,
    assistantId,
    conversations: [...conversations, withAgent],
    erasedRuns: erased.map((run) => run.id),
    keptRuns: kept.map((run) => run.id),
    erasedFiles,
    keptFiles,
  };
}

/**
 * Every row of every table, as `table row`, sorted: what an erasure is judged on, tables to come
 * included. Not the signing keys, which the first request creates.
 */
export async function everyRow(): Promise<string[]> {
  const tables = toRows<{ name: string }>(
    await db.execute(sql`SELECT table_name AS name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name <> 'jwks'`),
  );
  const rows: string[] = [];
  for (const { name } of tables) {
    const found = toRows<{ row: string }>(
      await db.execute(sql`SELECT to_jsonb(t)::text AS row FROM ${sql.identifier(name)} t`),
    );
    rows.push(...found.map(({ row }) => `${name} ${row}`));
  }
  return rows.sort();
}
