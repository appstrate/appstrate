// SPDX-License-Identifier: Apache-2.0

/**
 * The generated conversation title (#2466): the prompt, the clean-up of the answer, when the
 * model is called at all, what is metered inline, and the guarded write that never overwrites a
 * title changed meanwhile.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { chatSessions } from "@appstrate/db/schema";
import type { CompleteTextInput } from "@appstrate/runner-pi";
import { truncateAll } from "../../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../../helpers/auth.ts";
import { applyGeneratedTitle } from "../../../../src/services/chat-messages/conversation.ts";
import {
  TITLE_MAX_TOKENS,
  TITLE_SYSTEM_PROMPT,
  cleanGeneratedTitle,
  titleFirstTurn,
  titlePrompt,
  type FirstTurnTitleInput,
} from "../../../../src/services/chat-messages/title.ts";
import type { ResolvedPiChatModelBinding } from "@appstrate/runner-pi/model-binding";
import { subscriptionRequests } from "../../../unit/services/chat-messages/subscription-requests.ts";

describe("cleanGeneratedTitle", () => {
  it("keeps a plain title", () => {
    expect(cleanGeneratedTitle("Planifier la semaine")).toBe("Planifier la semaine");
  });

  it("strips quotes, a label, emphasis and closing punctuation", () => {
    expect(cleanGeneratedTitle('Titre : "Planifier la semaine".')).toBe("Planifier la semaine");
    expect(cleanGeneratedTitle("**Title: Weekly planning**")).toBe("Weekly planning");
    expect(cleanGeneratedTitle("« Résumé des courriels »")).toBe("Résumé des courriels");
    expect(cleanGeneratedTitle("# Budget 2027…")).toBe("Budget 2027");
  });

  it("takes the first non-empty line and capitalises it", () => {
    expect(cleanGeneratedTitle("\n  analyse des ventes\nExplication : …")).toBe(
      "Analyse des ventes",
    );
  });

  it("keeps a question mark, which can belong to the title", () => {
    expect(cleanGeneratedTitle("Pourquoi le build échoue ?")).toBe("Pourquoi le build échoue ?");
  });

  it("cuts past 60 characters like a title taken from a message", () => {
    const title = cleanGeneratedTitle(`${"mot ".repeat(30)}`);
    expect(title!.length).toBeLessThanOrEqual(60);
    expect(title!.endsWith("…")).toBe(true);
  });

  it("answers null when nothing is left", () => {
    expect(cleanGeneratedTitle("")).toBeNull();
    expect(cleanGeneratedTitle('  "".  ')).toBeNull();
  });
});

describe("titlePrompt", () => {
  it("carries both sides of the exchange", () => {
    expect(titlePrompt("Bonjour", "Salut !")).toBe(
      "<user_message>\nBonjour\n</user_message>\n\n<assistant_reply>\nSalut !\n</assistant_reply>",
    );
  });

  it("leaves out an empty reply and cuts a long side", () => {
    const prompt = titlePrompt("a".repeat(5_000), "");
    expect(prompt).not.toContain("assistant_reply");
    expect(prompt.length).toBeLessThan(1_100);
    expect(prompt).toContain("…");
  });
});

const platformApp = (async () => new Response()) as unknown as typeof fetch;
const provider = (async () => new Response()) as unknown as typeof fetch;

const proxyBinding = {
  authMode: "proxy",
  model: { id: "preset_1", api: "openai-completions" },
  provider: "openai",
  runtimeApiKey: "proxy",
  dispatch: platformApp,
  metering: { kind: "proxy" },
} as unknown as ResolvedPiChatModelBinding;

const oauthBinding = {
  authMode: "oauth2",
  model: { id: "claude-sonnet", api: "anthropic-messages" },
  provider: "anthropic",
  runtimeApiKey: "sk-ant-oat-token",
  requests: subscriptionRequests("sk-ant-oat-read-again", { fetch: provider }),
  metering: { kind: "inline", cost: null },
} as unknown as ResolvedPiChatModelBinding;

function input(overrides: Partial<FirstTurnTitleInput> = {}): FirstTurnTitleInput {
  return {
    sessionId: "chs_1",
    orgId: "org_1",
    userId: "usr_1",
    derived: "Salut tu peux m'aider",
    userText: "salut tu peux m'aider",
    answerText: "Bien sûr, voici le plan de la semaine.",
    binding: proxyBinding,
    presetId: "preset_1",
    credentialId: "cred_1",
    ...overrides,
  };
}

const usage = { input: 200, output: 5, cacheRead: 0, cacheWrite: 0 };

describe("titleFirstTurn", () => {
  it("names the conversation through llm-proxy and signals it, metering nothing inline", async () => {
    const calls: CompleteTextInput[] = [];
    const recorded: unknown[] = [];
    const notified: unknown[] = [];
    const applied: unknown[] = [];
    const outcome = await titleFirstTurn(input(), {
      readTitle: async () => "Salut tu peux m'aider",
      complete: async (call) => {
        calls.push(call);
        return { text: "Planification de la semaine", usage };
      },
      applyTitle: async (...args) => {
        applied.push(args);
        return true;
      },
      notify: (...args) => notified.push(args),
      recordUsage: async (record) => void recorded.push(record),
    });

    expect(outcome).toBe("titled");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.systemPrompt).toBe(TITLE_SYSTEM_PROMPT);
    expect(calls[0]!.apiKey).toBe("proxy");
    // The bearer never crosses a socket: the binding's own dispatch carries it.
    expect(calls[0]!.headers).toBeUndefined();
    expect(calls[0]!.fetch).toBe(platformApp);
    // Room for a model that reasons before it answers (its thinking counts against the cap).
    expect(calls[0]!.maxTokens).toBe(TITLE_MAX_TOKENS);
    expect(TITLE_MAX_TOKENS).toBeGreaterThanOrEqual(1_000);
    expect(applied).toEqual([["chs_1", "Salut tu peux m'aider", "Planification de la semaine"]]);
    expect(notified).toEqual([["chs_1", "org_1", "usr_1"]]);
    expect(recorded).toEqual([]);
  });

  it("sends a subscription call with the token of the moment, meters it inline and signals the spend", async () => {
    const recorded: Record<string, unknown>[] = [];
    const calls: CompleteTextInput[] = [];
    let notified = 0;
    const outcome = await titleFirstTurn(input({ binding: oauthBinding }), {
      readTitle: async () => "Salut tu peux m'aider",
      complete: async (call) => {
        calls.push(call);
        return { text: "Plan", usage };
      },
      applyTitle: async () => false,
      notify: () => void notified++,
      recordUsage: async (record) => void recorded.push(record as never),
    });
    expect(outcome).toBe("kept");
    // The conversation shows what the title cost, whatever became of the title.
    expect(notified).toBe(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers).toBeUndefined();
    expect(calls[0]!.apiKey).toBe("sk-ant-oat-read-again");
    expect(calls[0]!.fetch).toBe(provider);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({
      chatSessionId: "chs_1",
      presetId: "preset_1",
      credentialId: "cred_1",
      modelId: "claude-sonnet",
      apiShape: "anthropic-messages",
      inputTokens: 200,
      outputTokens: 5,
    });
  });

  it("never calls the model once the title is not the one the first message gave", async () => {
    let called = false;
    const outcome = await titleFirstTurn(input(), {
      readTitle: async () => "Renommée par moi",
      complete: async () => {
        called = true;
        return { text: "x", usage };
      },
    });
    expect(outcome).toBe("skipped");
    expect(called).toBe(false);
  });

  it("keeps a title renamed while the model answered", async () => {
    let notified = false;
    const outcome = await titleFirstTurn(input(), {
      readTitle: async () => "Salut tu peux m'aider",
      complete: async () => ({ text: "Plan", usage }),
      applyTitle: async () => false,
      notify: () => {
        notified = true;
      },
    });
    expect(outcome).toBe("kept");
    expect(notified).toBe(false);
  });

  it("keeps the cut title when the call fails or answers nothing", async () => {
    let applied = false;
    const deps = {
      readTitle: async () => "Salut tu peux m'aider",
      applyTitle: async () => {
        applied = true;
        return false;
      },
    };
    expect(
      await titleFirstTurn(input(), {
        ...deps,
        complete: async () => {
          throw new Error("429 quota");
        },
      }),
    ).toBe("failed");
    expect(
      await titleFirstTurn(input(), { ...deps, complete: async () => ({ text: '""', usage }) }),
    ).toBe("empty");
    expect(applied).toBe(false);
  });
});

describe("applyGeneratedTitle", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "titleorg" });
  });

  async function session(title: string | null): Promise<string> {
    const id = `chs_${crypto.randomUUID().replace(/-/g, "")}`;
    await db.insert(chatSessions).values({ id, orgId: ctx.orgId, userId: ctx.user.id, title });
    return id;
  }

  async function titleOf(id: string) {
    const [row] = await db.select().from(chatSessions).where(eq(chatSessions.id, id));
    return row!;
  }

  it("replaces the title the first message gave, leaving updatedAt alone", async () => {
    const id = await session("Salut");
    const before = await titleOf(id);
    expect(await applyGeneratedTitle(id, "Salut", "Plan de la semaine")).toBe(true);
    const after = await titleOf(id);
    expect(after.title).toBe("Plan de la semaine");
    expect(after.updatedAt).toEqual(before.updatedAt);
  });

  it("writes nothing over a title changed meanwhile", async () => {
    const id = await session("Renommée");
    expect(await applyGeneratedTitle(id, "Salut", "Plan")).toBe(false);
    expect((await titleOf(id)).title).toBe("Renommée");
  });

  it("titles a session the first message left untitled", async () => {
    const id = await session(null);
    expect(await applyGeneratedTitle(id, null, "Analyse du PDF")).toBe(true);
    expect((await titleOf(id)).title).toBe("Analyse du PDF");
  });
});
