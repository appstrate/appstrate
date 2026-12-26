// SPDX-License-Identifier: Apache-2.0

/** The skills of a conversation: pinned, cited or discovered, what each message made of them. */

import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { unzipArtifact } from "@appstrate/core/zip";
import { CHAT_SKILLS_CONTENT_BUDGET_CHARS } from "@appstrate/shared-types/chat/skills";
import { getTestApp } from "../../helpers/app.ts";
import { assistantOf, writeSkill } from "../../helpers/assistant.ts";
import {
  authHeaders,
  createTestContext,
  memberHolding,
  orgOnlyHeaders,
  type TestContext,
} from "../../helpers/auth.ts";
import {
  chatOf,
  lastUserText,
  platformTextOf,
  scriptChat,
  systemTextOf,
  textOf,
  type ModelRequest,
} from "../../helpers/chat.ts";
import { truncateAll } from "../../helpers/db.ts";
import { mcpRpc } from "../../helpers/mcp.ts";
import { seedScriptedModel } from "../../helpers/scripted-model.ts";
import { seedPublishedVersion } from "../../helpers/seed.ts";

const app = getTestApp();
const rpc = mcpRpc(app);

const READER = ["chat:read", "chat:write", "mcp:read", "mcp:invoke", "skills:read"];
const skillMd = (name: string, body: string) =>
  `---\nname: ${name}\ndescription: What ${name} is for.\n---\n${body}`;
const cite = (id: string) => `:skill[${id.split("/")[1]}]{name=${id}}`;
/** The URI the prompt gives of a skill it shows whole. */
const shownUri = (text: string, id: string) =>
  new RegExp(`<skill id="${id}" uri="([^"]+)"`).exec(text)?.[1];

describe("the skills of a conversation", () => {
  let ctx: TestContext;
  let chat: ReturnType<typeof chatOf>;
  let id: string;
  let requests: ModelRequest[];
  let restore: () => void;

  function script(...args: Parameters<typeof scriptChat>) {
    restore();
    ({ requests, restore } = scriptChat(...args));
  }
  async function sent(text: string, extra: Record<string, unknown> = {}, from = chat) {
    expect((await from.say(id, text, extra)).status).toBe("success");
    return requests.at(-1)!;
  }
  const settings = async () => {
    const { skill_discovery, pins } = await chat.session(id);
    return { skill_discovery, pins };
  };
  const edit = async (skillId: string, content: string) => {
    const url = `/api/packages/skills/${skillId}`;
    const read = await app.request(url, { headers: authHeaders(ctx) });
    const response = await app.request(url, {
      method: "PATCH",
      headers: {
        ...authHeaders(ctx),
        "Content-Type": "application/json",
        "If-Match": read.headers.get("ETag")!,
      },
      body: JSON.stringify({ content }),
    });
    expect(response.status).toBe(200);
  };

  beforeEach(async () => {
    restore = () => {};
    await truncateAll();
    ctx = await createTestContext();
    await assistantOf(ctx);
    await seedScriptedModel(ctx.orgId);
    chat = chatOf(ctx);
    id = chat.newId();
    script(() => "Entendu.");
  });
  afterEach(() => restore());

  it("are set by the message that creates it, and by its settings alone afterwards", async () => {
    const tone = await writeSkill(ctx, "tone", "Rhyme.");
    const other = await writeSkill(ctx, "other", "Whisper.");
    const first = await sent("un", { pins: [tone, tone], skill_discovery: false });
    expect(systemTextOf(first)).toContain("Rhyme.");
    const stored = {
      skill_discovery: false,
      pins: [{ id: tone, status: "injected", chars: skillMd("tone", "Rhyme.").length }],
    };
    expect(await settings()).toEqual(stored);
    const second = await sent("deux", { pins: [other], skill_discovery: true });
    expect(systemTextOf(second)).toBe(systemTextOf(first));
    expect(await settings()).toEqual(stored);
  });

  it("say of each pin what the last message made of it, refused messages apart", async () => {
    const name = (skill: string) => `@${ctx.org.slug}/${skill}`;
    const filler = "x".repeat(CHAT_SKILLS_CONTENT_BUDGET_CHARS - 200);
    await writeSkill(ctx, "big", filler);
    await writeSkill(ctx, "over", "y".repeat(400));
    const pins = [name("big"), name("gone"), name("over")];
    const first = await sent("un", { pins });
    const verdicts = [
      { id: name("big"), status: "injected", chars: skillMd("big", filler).length },
      { id: name("gone"), status: "unavailable", chars: null },
      { id: name("over"), status: "over_budget", chars: skillMd("over", "y".repeat(400)).length },
    ];
    expect((await settings()).pins).toEqual(verdicts);
    expect(systemTextOf(first)).not.toContain("yyyy");

    const patched = await chat.request(`/sessions/${id}/skills`, "PATCH", {
      pin: { id: name("tone"), pinned: true },
    });
    expect(patched.status).toBe(200);
    expect((await chat.send(id, "", {})).status).toBe(400);
    expect((await settings()).pins).toEqual([
      ...verdicts,
      { id: name("tone"), status: null, chars: null },
    ]);
  });

  it("changed while a message is answered, are the next one's", async () => {
    const one = await writeSkill(ctx, "one", "Rhyme.");
    const two = await writeSkill(ctx, "two", "Whisper.");
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    script(async () => {
      entered.resolve();
      await gate.promise;
      return "Entendu.";
    });
    await chat.accepted(id, "un", { pins: [one] });
    await entered.promise;
    const patched = await chat.request(`/sessions/${id}/skills`, "PATCH", { pins: [two] });
    expect(patched.status).toBe(200);
    gate.resolve();
    await chat.ended(id);
    expect(systemTextOf(requests[0]!)).toContain("Rhyme.");
    // What that message made of a pin it no longer has says nothing of the ones it has now.
    expect((await settings()).pins).toEqual([{ id: two, status: null, chars: null }]);
    const second = systemTextOf(await sent("deux"));
    expect(second).toContain("Whisper.");
    expect(second).not.toContain("Rhyme.");
  });

  it("cited by a message are given with it, discovery off, a pinned one once", async () => {
    const pin = await writeSkill(ctx, "pin", "Rhyme.");
    const cited = await writeSkill(ctx, "cited", "Whisper.");
    const gone = `@${ctx.org.slug}/gone`;
    const request = await sent(`${cite(cited)} ${cite(pin)} ${cite(gone)} vas-y`, {
      pins: [pin],
      skill_discovery: false,
    });
    expect(platformTextOf(request)).toContain("Whisper.");
    expect(platformTextOf(request)).not.toContain("Rhyme.");
    expect(platformTextOf(request)).toContain(`\`${gone}\``);
    expect(lastUserText(request)).toEndWith("/cited /pin /gone vas-y");
    // The verdicts are the pins' alone, and what was typed is stored as typed.
    expect((await settings()).pins).toMatchObject([{ id: pin, status: "injected" }]);
    expect(JSON.stringify(await chat.transcript(id))).toContain(`${cite(cited)} ${cite(pin)}`);
    // What an earlier message was given is still before the next one.
    const next = await sent("encore");
    expect(next.messages.map(textOf).join("\n")).toContain("Whisper.");
    expect(platformTextOf(next)).not.toContain("Whisper.");
  });

  it("read by the model are read, not pinned", async () => {
    await writeSkill(ctx, "tone", "Rhyme.");
    const uri = `skill://${ctx.defaultSpaceId}/${ctx.org.slug}/tone@draft/tone/SKILL.md`;
    script(({ messages }) =>
      messages.at(-1)!.role === "user" && messages.length < 3
        ? { name: "read_resource", arguments: { uri } }
        : "Entendu.",
    );
    const request = await sent("un");
    expect(textOf(request.messages.at(-1))).toContain("Rhyme.");
    expect(systemTextOf(request)).not.toContain("Rhyme.");
    expect(await settings()).toEqual({ skill_discovery: true, pins: [] });
    const next = await sent("deux");
    expect(next.messages.map(textOf).join("\n")).toContain("Rhyme.");
  });

  it("are all withheld from a message that may not read them", async () => {
    const tone = await writeSkill(ctx, "tone", "Rhyme.");
    const member = await memberHolding(
      ctx,
      READER.filter((permission) => permission !== "skills:read"),
    );
    const request = await sent("un", { pins: [tone] }, chatOf(member));
    const prompt = `${systemTextOf(request)}\n${lastUserText(request)}`;
    expect(prompt).not.toContain("Rhyme.");
    expect(prompt).not.toContain("## Skills");
    expect(prompt).not.toContain("listSkills");
  });

  describe("shown whole while none may be discovered", () => {
    /** Has the model read each of `uris` in turn, after `before`; what each read gave it. */
    async function reads(
      from: ReturnType<typeof chatOf>,
      pin: string,
      uris: (shown: string) => string[],
      before: () => Promise<void> = async () => {},
    ) {
      let queue: string[] | undefined;
      script(async (request) => {
        if (!queue) {
          queue = uris(shownUri(systemTextOf(request), pin)!);
          await before();
        }
        const uri = queue.shift();
        return uri ? { name: "read_resource", arguments: { uri } } : "Entendu.";
      });
      const last = await sent("lis", { pins: [pin], skill_discovery: false }, from);
      const results = last.messages.filter(({ role }) => role === "tool").map(textOf);
      return { system: systemTextOf(last), results };
    }

    it("their files are read back, the author's draft until it changes, and no other skill's", async () => {
      const tone = await writeSkill(ctx, "tone", "Rhyme.");
      const other = await writeSkill(ctx, "other", "Whisper.");
      const uri = `skill://${ctx.defaultSpaceId}/${ctx.org.slug}/tone@draft/tone/SKILL.md`;
      const same = await reads(chat, tone, (shown) => [shown, shown.replaceAll("tone", "other")]);
      expect(same.system).toContain(`<skill id="${tone}" uri="${uri}" definition="draft">`);
      expect(same.results[0]).toContain("Rhyme.");
      expect(same.results[1]).not.toContain("Whisper.");
      expect(same.system).not.toContain(other);

      id = chat.newId();
      const changed = await reads(
        chat,
        tone,
        (shown) => [shown],
        () => edit(tone, skillMd("tone", "Shout.")),
      );
      expect(changed.system).toContain("Rhyme.");
      expect(changed.results[0]).toContain("changed since this conversation turn injected it");
      expect(changed.results[0]).not.toContain("Shout.");
    });

    it("are for a reader the published version: the bytes any client and `code sync` get", async () => {
      const tone = await writeSkill(ctx, "tone", "Draft.");
      await seedPublishedVersion(tone, "1.3.0", {
        content: skillMd("tone", "Rhyme."),
        files: { "references/rules.md": "Two lines a verse." },
      });
      const reader = await memberHolding(ctx, READER);
      const uri = `skill://${ctx.defaultSpaceId}/${ctx.org.slug}/tone/tone/SKILL.md`;
      const { system, results } = await reads(chatOf(reader), tone, (shown) => [
        shown,
        shown.replace("SKILL.md", "references/rules.md"),
        shown.replace("/tone/tone/", "/tone@draft/tone/"),
      ]);
      expect(system).not.toContain("Draft.");
      expect(results[1]).toContain("Two lines a verse.");
      expect(results[2]).not.toContain("Draft.");

      const call = async (method: string, target: string) =>
        (
          await rpc(orgOnlyHeaders(reader), {
            jsonrpc: "2.0",
            id: 1,
            method,
            params: { uri: target },
          })
        ).envelope.result as Record<string, unknown>;
      const archive = await app.request(
        `/api/packages/skills/served/archive?uri=${encodeURIComponent(uri)}`,
        { headers: authHeaders(reader) },
      );
      expect(archive.status).toBe(200);
      const files = unzipArtifact(new Uint8Array(await archive.arrayBuffer()));
      const { resources } = (await call("skills/get", uri)).skill as {
        resources: { uri: string; digest: string; size: number }[];
      };
      const base = uri.slice(0, -"SKILL.md".length);
      expect(resources.map((resource) => resource.uri.slice(base.length)).toSorted()).toEqual(
        Object.keys(files).toSorted(),
      );
      for (const resource of resources) {
        const bytes = files[resource.uri.slice(base.length)]!;
        const [read] = (await call("resources/read", resource.uri)).contents as { text: string }[];
        expect(read!.text).toBe(new TextDecoder().decode(bytes));
        if (resource.uri === uri) {
          expect(system).toContain(
            `<skill id="${tone}" uri="${uri}" version="1.3.0">\n${read!.text}\n</skill>`,
          );
          expect(results[0]).toContain(read!.text);
        }
        expect(resource.size).toBe(bytes.byteLength);
        expect(resource.digest).toBe(`sha256:${createHash("sha256").update(bytes).digest("hex")}`);
      }
    });
  });
});
