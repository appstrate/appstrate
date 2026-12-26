// SPDX-License-Identifier: Apache-2.0

/**
 * Against the REAL platform, the chat bearer (bound to the turn's spaces) reads a file in the one
 * space a call entered, and that space is the one the conversation records: a file of another
 * turn space is the 404 of a missing one there. In its own space, a colleague's private run
 * output stays behind its container ACL.
 */

import { beforeEach, describe, expect, it } from "bun:test";
import type { ExtensionAPI } from "@appstrate/runner-pi";
import { truncateAll } from "../../../helpers/db.ts";
import { createTestContext, memberContext, type TestContext } from "../../../helpers/auth.ts";
import { registerTestPlatformApp } from "../../../helpers/platform-app.ts";
import { seedPackage, seedRun } from "../../../helpers/seed.ts";
import { openConversationBearer } from "../../../../src/lib/run-bearer.ts";
import { createFileFromStream } from "../../../../src/services/files.ts";
import { ensurePersonalSpaceFor } from "../../../helpers/personal-space.ts";
import { parseFileUri } from "@appstrate/core/file-uri";
import { eq, sql } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { chatSessions, files } from "@appstrate/db/schema";
import { touchSessionSpaces, touchedSpaces } from "@appstrate/db/conversation-spaces";
import { fileSpaceId } from "../../../../src/services/chat-messages/conversation.ts";
import { platformMcpAccess } from "../../../../src/services/chat-messages/platform-connection.ts";
import { buildPlatformMcpTools } from "../../../../src/services/chat-messages/platform-tools.ts";
import { authorNow } from "../../../../src/services/chat-messages/author.ts";
import { reachOf } from "../../../../src/services/chat-messages/reach.ts";
import type { TurnSpaces } from "../../../../src/services/chat-messages/turn-spaces.ts";
import { openTurnLargeResults } from "../../../../src/services/chat-messages/large-results.ts";
import { MESSAGE } from "../../../unit/services/chat-messages/turn-fixture.ts";

await registerTestPlatformApp();

interface FileTool {
  name: string;
  execute: (id: string, params: unknown) => Promise<{ content: Array<{ text?: string }> }>;
}

let colleague: TestContext;
let caller: TestContext;

beforeEach(async () => {
  await truncateAll();
  colleague = await createTestContext();
  // An operator: `files:read` in the space, but no `runs:read-all`.
  caller = await memberContext(colleague, "member", "operator");
});

/** A run output of `owner`'s own run in the shared space. */
async function runOutput(owner: TestContext): Promise<string> {
  const scope = { orgId: colleague.orgId, spaceId: colleague.defaultSpaceId };
  const pkg = await seedPackage({ orgId: colleague.orgId });
  const run = await seedRun({ ...scope, packageId: pkg.id, userId: owner.user.id });
  const { row } = await createFileFromStream(
    scope,
    run.id,
    { userId: owner.user.id, endUserId: null },
    null,
    { name: "out.txt", mime: "text/plain", body: new Blob(["x"]).stream() },
  );
  return `appfile://${row.id}`;
}

/** `read` and `read_resource` of a turn over the caller's personal space and the shared space. */
async function fileTools() {
  const sessionId = `chs_${crypto.randomUUID()}`;
  const session = {
    id: sessionId,
    orgId: caller.orgId,
    userId: caller.user.id,
    originSpaceId: null,
  };
  await db
    .insert(chatSessions)
    .values({ id: sessionId, orgId: caller.orgId, userId: caller.user.id });
  const personal = (await ensurePersonalSpaceFor(caller.orgId, caller.user.id)).id;
  const spaceIds = [personal, colleague.defaultSpaceId];
  const { permissions, spaces } = reachOf(
    (await authorNow(caller.orgId, caller.user.id, undefined))!,
    { spaceId: null, restricted: false, selection: { skillDiscovery: true, pinnedSkills: [] } },
  );
  expect(spaces.map((space) => space.id).toSorted()).toEqual(spaceIds.toSorted());
  const organization: TurnSpaces = {
    spaces,
    touch: async (spaceId) => void (await touchSessionSpaces(session, [spaceId])),
    fileSpace: async (uri) => {
      const fileId = parseFileUri(uri);
      return fileId
        ? fileSpaceId(colleague.orgId, fileId, { chatSessionId: sessionId, personalSpaceId: null })
        : undefined;
    },
    lastRuns: async () => [],
  };
  const ceiling = { permissions, spaceIds: null, chatSessionId: sessionId };
  const { authorization } = openConversationBearer({
    run: {
      id: MESSAGE,
      ceiling,
      message: { chatSessionId: sessionId, injectedSkills: { skills: {} } },
    },
    ceiling,
    orgId: caller.orgId,
    spaceId: null,
    user: { id: caller.user.id, email: caller.user.email, name: caller.user.name },
    conversationSpaces: spaceIds,
  });
  const built = await buildPlatformMcpTools({
    largeResults: openTurnLargeResults({ orgId: "org_test", userId: "user_test" }),
    ...platformMcpAccess(caller.orgId, authorization),
    organization,
    fileDelivery: { image: false, pdf: false },
    signal: new AbortController().signal,
    turnBudget: { deadlineAt: Date.now() + 60_000, stepCount: () => 0, runId: MESSAGE },
  });
  const registered = new Map<string, FileTool>();
  const pi = {
    registerTool: (tool: FileTool) => registered.set(tool.name, tool),
  } as unknown as ExtensionAPI;
  for (const factory of built.extensionFactories) factory(pi);
  return {
    built,
    touched: async () => {
      const rows = await db
        .select({ spaceId: sql<string>`touched.space_id` })
        .from(chatSessions)
        .innerJoin(sql`LATERAL ${touchedSpaces} AS touched`, sql`true`)
        .where(eq(chatSessions.id, sessionId))
        .orderBy(sql`touched.touched_at`);
      return rows.map((row) => row.spaceId);
    },
    readFile: (uri: string, spaceId: string) =>
      registered.get("read")!.execute("c1", { uri, space_id: spaceId }),
    readResource: (uri: string) => registered.get("read_resource")!.execute("c2", { uri }),
    personal,
  };
}

describe("a chat call reads a file in the one space it entered", () => {
  it("records that space, and refuses a file of another turn space as missing", async () => {
    const { built, readFile, personal, touched } = await fileTools();
    try {
      const own = await runOutput(caller);
      // Entered from the personal space, a file of the shared space is not reached.
      expect((await readFile(own, personal)).content[0]!.text).toContain("not_found");
      expect(await touched()).toEqual([personal]);
      // Entered in its own space it is read, and that space is the one recorded.
      expect((await readFile(own, colleague.defaultSpaceId)).content[0]!.text).not.toContain(
        "not_found",
      );
      expect(await touched()).toEqual([personal, colleague.defaultSpaceId]);
      // There, a colleague's private output stays behind its container ACL.
      const theirs = await runOutput(colleague);
      expect((await readFile(theirs, colleague.defaultSpaceId)).content[0]!.text).toContain(
        "not_found",
      );
    } finally {
      await built.close();
    }
  });

  it("records the space of a file resource it read, and nothing for one it is refused", async () => {
    const { built, readResource, touched } = await fileTools();
    try {
      // A colleague's private output in a turn space: refused, and its space is not recorded.
      const refused = await readResource(await runOutput(colleague)).then(
        () => null,
        (error: unknown) => error,
      );
      expect(refused).toBeInstanceOf(Error);
      expect(await touched()).toEqual([]);
      const read = await readResource(await runOutput(caller));
      expect(read.content.map((block) => block.text).join("")).toContain("x");
      expect(await touched()).toEqual([colleague.defaultSpaceId]);
    } finally {
      await built.close();
    }
  });
});

describe("fileSpaceId", () => {
  /** A file `chatSessionId` holds in `spaceId`. */
  async function heldFile(spaceId: string, chatSessionId: string): Promise<string> {
    const id = `file_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
    await db.insert(files).values({
      id,
      orgId: colleague.orgId,
      spaceId,
      purpose: "user_upload",
      chatSessionId,
      userId: caller.user.id,
      storageKey: `files/${spaceId}/${id}/a.txt`,
      name: "a.txt",
      mime: "text/plain",
      size: 1,
      sha256: "0".repeat(64),
    });
    return id;
  }

  it("names no space for the conversation's own file in the personal space, and the team space of one held there", async () => {
    const personalSpaceId = (await ensurePersonalSpaceFor(caller.orgId, caller.user.id)).id;
    const chatSessionId = `chs_${crypto.randomUUID()}`;
    await db
      .insert(chatSessions)
      .values({ id: chatSessionId, orgId: colleague.orgId, userId: caller.user.id });
    const conversation = { chatSessionId, personalSpaceId };
    const personal = await heldFile(personalSpaceId, chatSessionId);
    const team = await heldFile(colleague.defaultSpaceId, chatSessionId);
    expect(await fileSpaceId(colleague.orgId, personal, conversation)).toBeUndefined();
    expect(await fileSpaceId(colleague.orgId, team, conversation)).toBe(colleague.defaultSpaceId);
  });
});
