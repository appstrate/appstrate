// SPDX-License-Identifier: Apache-2.0

/** What the composer's `/` menu makes of the platform server's answers, a failed one included. */

import { describe, expect, it } from "bun:test";
import { SKILL_DEFINITION_META_KEY, type SkillEntry } from "@appstrate/core/skill-uri";
import { chatCommandsSchema } from "@appstrate/shared-types/chat/commands";
import { readChatCommands } from "../../../../src/services/chat-messages/commands.ts";
import type { OpenCaller } from "../../../../src/services/chat-messages/platform-connection.ts";

const AGENT_META = "dev.appstrate/agent";
const agentMeta = (extra: Record<string, unknown> = {}) => ({
  [AGENT_META]: {
    packageId: "@acme/summarizer",
    spaceId: "spc_a",
    icon: "lucide:bot",
    color: "teal",
    integrations: [],
    ...extra,
  },
});

const skill = (name: string, definition: "draft" | "published" = "published") => {
  const uri = `skill://spc_a/acme/${name}${definition === "draft" ? "@draft" : ""}/${name}/SKILL.md`;
  return {
    uri,
    frontmatter: { name, description: `${name} skill` },
    resources: [{ uri, mimeType: "text/markdown", digest: "sha256:0", size: 400 }],
    _meta: {},
  } as unknown as SkillEntry;
};

/** The platform server, as the menu reads it; `fails` is the listing that does not answer. */
function server(
  opts: {
    prompts?: unknown[];
    fails?: "draft" | "published" | "prompts";
    closed?: () => void;
  } = {},
): OpenCaller {
  const client = {
    listSkills: async (options?: { meta?: Record<string, unknown> }) => {
      const drafts = options?.meta?.[SKILL_DEFINITION_META_KEY] === "draft";
      if (opts.fails === (drafts ? "draft" : "published")) throw new Error("skills/list failed");
      return { skills: drafts ? [skill("fresh", "draft")] : [skill("tone")] };
    },
    listPrompts: async () => {
      if (opts.fails === "prompts") throw new Error("prompts/list failed");
      return { prompts: opts.prompts ?? [{ name: "run-summarizer", _meta: agentMeta() }] };
    },
    close: async () => opts.closed?.(),
  };
  return async () => client as unknown as Awaited<ReturnType<OpenCaller>>;
}
const READS = { readsSkills: true, drafts: true };
/** The menu, held to the schema the composer reads it with. */
const menu = async (open: OpenCaller, reads = READS) =>
  chatCommandsSchema.parse(await readChatCommands(open, reads));

describe("the composer's menu", () => {
  it("draws an agent from its prompt, and leaves out one that does not say what it is", async () => {
    let closed = 0;
    const { agents } = await menu(
      server({
        closed: () => (closed += 1),
        prompts: [
          {
            name: "run-summarizer",
            title: "Summarizer",
            description: "Summarize the inbox",
            _meta: agentMeta({
              integrations: [
                { id: "@acme/gmail", name: "Gmail", icon: "logos:gmail" },
                { id: "", name: "Ghost", icon: null },
                { id: "@acme/broken", icon: 3 },
              ],
            }),
          },
          { name: "run-bare", _meta: agentMeta({ packageId: "@acme/bare", icon: null }) },
          { name: "run-nometa", title: "No meta" },
          { name: "run-bad", _meta: agentMeta({ packageId: 3 }) },
          { name: "run-nospace", _meta: agentMeta({ spaceId: undefined }) },
        ],
      }),
    );
    expect(agents).toEqual([
      {
        name: "run-summarizer",
        title: "Summarizer",
        description: "Summarize the inbox",
        packageId: "@acme/summarizer",
        spaceId: "spc_a",
        icon: "lucide:bot",
        color: "teal",
        integrations: [{ id: "@acme/gmail", name: "Gmail", icon: "logos:gmail" }],
      },
      {
        name: "run-bare",
        title: "run-bare",
        description: "",
        packageId: "@acme/bare",
        spaceId: "spc_a",
        icon: null,
        color: "teal",
        integrations: [],
      },
    ]);
    expect(closed).toBe(1);
  });

  it("keeps what answered beside what did not, and names the latter", async () => {
    const whole = await menu(server());
    expect(whole.skills.map(({ id }) => id)).toEqual(["@acme/fresh", "@acme/tone"]);
    expect(whole.unavailable).toBeUndefined();
    const agentless = await menu(server({ fails: "prompts" }));
    expect(agentless).toEqual({ skills: whole.skills, agents: [], unavailable: ["agents"] });
    const published = await menu(server({ fails: "published" }));
    expect(published).toMatchObject({ agents: whole.agents, unavailable: ["published_skills"] });
    const drafts = await menu(server({ fails: "draft" }));
    expect(drafts).toMatchObject({ agents: whole.agents, unavailable: ["draft_skills"] });
  });

  it("asks for no more than its reader may see", async () => {
    const reader = await menu(server({ fails: "draft" }), { readsSkills: true, drafts: false });
    expect(reader.skills.map(({ id }) => id)).toEqual(["@acme/tone"]);
    expect(reader.unavailable).toBeUndefined();
    const none = await menu(server({ fails: "published" }), { readsSkills: false, drafts: false });
    expect(none).toMatchObject({ skills: [] });
    expect(none.unavailable).toBeUndefined();
  });

  it("is a 502, not an empty menu, when the server cannot be reached", async () => {
    const unreachable = readChatCommands(async () => {
      throw new Error("connect refused");
    }, READS);
    expect(await unreachable.catch((err: { status?: number }) => err.status)).toBe(502);
  });
});
