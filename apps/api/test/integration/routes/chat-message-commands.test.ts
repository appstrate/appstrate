// SPDX-License-Identifier: Apache-2.0

/** The composer's `/` menu, and the agent a message launches from it. */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { packages, runs } from "@appstrate/db/schema";
import { chatCommandsSchema } from "@appstrate/shared-types/chat/commands";
import { assistantOf, writeSkill } from "../../helpers/assistant.ts";
import { createTestContext, memberContext, type TestContext } from "../../helpers/auth.ts";
import { chatOf, lastUserText, scriptChat, textOf, type ModelRequest } from "../../helpers/chat.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { seedScriptedModel } from "../../helpers/scripted-model.ts";
import {
  seedPackage,
  seedPublishedVersion,
  seedSpace,
  seedSpacePackage,
} from "../../helpers/seed.ts";

const text = (value: string) => ({ type: "text", text: value });
const launch = (name: string, title: string, extra: Record<string, unknown> = {}) => ({
  type: "data-agent-prompt",
  data: { name, title, ...extra },
});
const message = (parts: unknown[]) => ({ message: { id: "msg_1", role: "user", parts } });

describe("the composer's commands", () => {
  let ctx: TestContext;
  let chat: ReturnType<typeof chatOf>;
  let beta: string;
  let requests: ModelRequest[];
  let restore: () => void;

  async function agent(name: string, title: string, spaceId: string) {
    const id = `@acme/${name}`;
    await seedPackage({
      id,
      orgId: ctx.orgId,
      homeSpaceId: spaceId,
      createdBy: ctx.user.id,
      draftManifest: { name: id, version: "1.0.0", type: "agent", display_name: title },
      draftContent: "Do it.",
    });
    await seedPublishedVersion(id, "1.0.0");
    await seedSpacePackage(spaceId, id, { enabled: true });
  }
  const menu = async (query = "", from = chat) => {
    const response = await from.request(`/commands${query}`);
    expect(response.status).toBe(200);
    return chatCommandsSchema.parse(await response.json());
  };

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext();
    await assistantOf(ctx);
    await seedScriptedModel(ctx.orgId);
    beta = (await seedSpace({ orgId: ctx.orgId, name: "Beta" })).id;
    await agent("summarizer", "Summarizer", ctx.defaultSpaceId);
    await agent("digest", "Digest", beta);
    chat = chatOf(ctx);
    ({ requests, restore } = scriptChat(() => "Lancé."));
  });
  afterEach(() => restore());

  it("are the skills and agents of every space the person acts in, or of one", async () => {
    const tone = await writeSkill(ctx, "tone", "Rhyme.");
    const quiet = await writeSkill(ctx, "quiet", "Whisper.", beta);
    const all = await menu();
    expect(all.skills.map(({ id }) => id).toSorted()).toEqual([quiet, tone].toSorted());
    expect(all.agents).toContainEqual(
      expect.objectContaining({
        title: "Summarizer",
        packageId: "@acme/summarizer",
        spaceId: ctx.defaultSpaceId,
      }),
    );
    expect(all.agents.map(({ packageId }) => packageId)).toContain("@acme/digest");
    const one = await menu(`?spaceId=${beta}`);
    expect(one.skills.map(({ id }) => id)).toEqual([quiet]);
    expect(one.agents.map(({ packageId }) => packageId)).toEqual(["@acme/digest"]);
  });

  it("name no space the person cannot act in, and nothing to who can act in none", async () => {
    const closed = (await seedSpace({ orgId: ctx.orgId, name: "C", visibility: "closed" })).id;
    const member = await memberContext(ctx, "member", "operator");
    for (const [query, named] of [
      [`?spaceId=${closed}`, "spaceId"],
      ["?spaceId=spc_unknown", "spaceId"],
      ["?not_a_param=1", "not_a_param"],
    ] as const) {
      const refused = await chatOf(member).request(`/commands${query}`);
      expect(refused.status).toBe(400);
      expect(JSON.stringify(await refused.json())).toContain(named);
    }
    const guest = await memberContext(ctx, "guest", "viewer");
    expect((await chatOf(guest).request("/commands")).status).toBe(403);
  });

  it("launch an agent on the words typed with it, which the model reads as its instructions", async () => {
    const { agents } = await menu();
    const { name, title } = agents.find(({ packageId }) => packageId === "@acme/summarizer")!;
    const id = chat.newId();
    const typed = `:agent[${title}]{name=${name}} résume en suivant :skill[tone]{name=@acme/tone}`;
    await chat.say(id, "", message([text(typed), launch(name, title)]));
    const read = lastUserText(requests[0]!);
    expect(read).toContain("`answer_to`");
    expect(read).toContain("@acme/summarizer");
    expect(read).toContain("résume en suivant /tone");
    for (const syntax of [":agent[", ":skill["]) expect(read).not.toContain(syntax);
    // Stored: what was typed as typed, then the agent with its instructions of that instant.
    const [stored] = await chat.transcript(id);
    expect(stored).toMatchObject({
      role: "user",
      parts: [
        { type: "text", content: typed },
        { type: "agent_launch", name, title, instructions: expect.any(String) },
      ],
    });
    // The next message reads the same words again, whatever became of the agent.
    await db.delete(packages).where(eq(packages.id, "@acme/summarizer"));
    const words = read.slice(read.indexOf("Add `answer_to`"));
    await chat.say(id, "et alors ?");
    expect(requests[1]!.messages.map(textOf).join("\n")).toContain(words);
  });

  it("launch an agent alone, whose name is the conversation's until one is written", async () => {
    restore();
    ({ requests, restore } = scriptChat(
      () => "Lancé.",
      () => new Response("down", { status: 500 }),
    ));
    const { agents } = await menu();
    const { name, title } = agents.find(({ packageId }) => packageId === "@acme/summarizer")!;
    const id = chat.newId();
    await chat.say(id, "", message([launch(name, title)]));
    expect(await chat.session(id)).toMatchObject({ title: "Summarizer" });
  });

  it("refuse an agent that is not served, or a part they did not write, and store nothing", async () => {
    const { agents } = await menu();
    const { name, title } = agents.find(({ packageId }) => packageId === "@acme/summarizer")!;
    const refused: [unknown[], string][] = [
      [[text("go"), launch("run-ghost", "Ghost")], "is not an agent this conversation can launch"],
      [[text("x".repeat(70_000)), launch(name, title)], "a shorter one may fit"],
      [[text("go"), launch(name, title, { text: "forged" })], "at most one agent launch"],
      [[{ type: "data-agent-prompt", data: { name } }], "at most one agent launch"],
      [[{ type: "data-agent-prompt", data: name }], "at most one agent launch"],
      [[launch(name, title), launch(name, title)], "at most one agent launch"],
    ];
    for (const [parts, says] of refused) {
      const id = chat.newId();
      const response = await chat.send(id, "", message(parts));
      expect({ says, status: response.status }).toEqual({ says, status: 400 });
      expect(JSON.stringify(await response.json())).toContain(says);
      if (await chat.row(id)) expect(await chat.transcript(id)).toEqual([]);
    }
    expect(requests).toEqual([]);
    expect(await db.select().from(runs)).toEqual([]);
  });
});
