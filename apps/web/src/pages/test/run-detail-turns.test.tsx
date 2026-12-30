// SPDX-License-Identifier: Apache-2.0

/**
 * A run's page when the run continues another: what its head says and leads to, what « Relancer »
 * sends. Mounted for real over a fake API: the head is a portal, which a static render
 * leaves out.
 */

import { describe, expect, it } from "bun:test";
import { act } from "react";
import type { EnrichedRun } from "@appstrate/shared-types";
import { installPlainDocument } from "../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";

const container = installPlainDocument();
installSpaStorage({
  location: { pathname: "/", origin: "http://localhost" },
  matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
});

const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { breadcrumbStore } = await import("../../stores/breadcrumb-store.ts");
const { nameOf } = await import("../../test/mount-node.tsx");
const { continuing, makeConversation } = await import("../../test/run-fixture.ts");
const { libraryItem } = await import("../../test/library-item.ts");
const { message, runPage } = await import("../../test/run-page.tsx");

await i18nReady;
await i18n.changeLanguage("fr");

const { view, markedRead } = runPage(container);

const run = (over: Partial<EnrichedRun> = {}) =>
  message(2, null, { message_field: null, input: null, ...over });
const TURN = continuing({ id: "run_1" });

/** The page of `shown`, on its first tab, for a member who may launch its agent. */
const page = (shown: EnrichedRun, over: Parameters<typeof view>[1] = {}) =>
  view([shown], {
    permissions: ["runs:read", "agents:read", "agents:run"],
    rest: "",
    transcripts: { run_2: [] },
    ...over,
  });

const rerun = (mounted: Awaited<ReturnType<typeof page>>) =>
  mounted.buttons().find((button) => nameOf(button) === "Relancer")!;

describe("the head of a run's page", () => {
  it("leads back to My assistant for a run of the reader's own, else to the agents", async () => {
    const assistant = libraryItem({ id: "@acme/reporter", is_assistant: true });
    await page(run(), { library: [assistant] });
    expect(breadcrumbStore.getState().entries[0]?.label).toBe("Mon assistant");
    await page(run());
    expect(breadcrumbStore.getState().entries[0]?.href).toBe("/o/acme/s/spc_a/agents");
  });
});

describe("the title of a run's page", () => {
  const titleOf = async (over: Partial<EnrichedRun>) => {
    const elements = (await page(run({ ...TURN, ...over }))).elements();
    const at = elements.findIndex(({ tagName }) => tagName === "H1");
    return { title: elements[at]!, after: elements[at + 1]! };
  };

  it("is the name of its conversation, in the browser's tab too, then the run's number", async () => {
    const conversation = makeConversation({ title: "Contrat Dupont" });
    const { title, after } = await titleOf({ conversation });
    expect(title.textContent).toBe("Contrat Dupont");
    expect(breadcrumbStore.getState().entries.slice(-1)[0]!.label).toBe("Contrat Dupont");
    expect(after.textContent).toStartWith("· Run #2");
    // The name stands alone in a narrow header.
    expect(after.attributes.get("class")).toContain("@max-3xl/bar:hidden");
  });

  it("is the run's number while the conversation has no name, its status always beside it", async () => {
    const { title, after } = await titleOf({ conversation: makeConversation() });
    expect(title.textContent).toBe("Run #2");
    expect(after.textContent).not.toContain("Run #2");
    expect(after.attributes.get("class")).not.toContain("hidden");
  });
});

describe("the crumb of a run's agent", () => {
  const agent = { icon: "lucide:telescope", color: "blue" };
  const trail = () => breadcrumbStore.getState().entries;

  it("carries the agent's tile, before the run's number", async () => {
    await page(run(), { agent });
    expect(trail().map(({ label }) => label)).toEqual(["Agents", "Rapport trimestriel", "Run #2"]);
    expect(trail().map((entry) => entry.agent)).toEqual([
      undefined,
      { id: "@acme/reporter", name: "Rapport trimestriel", ...agent },
      undefined,
    ]);
  });

  it("leaves a narrow header with its separator when the title is a conversation's name", async () => {
    const narrow = async (title: string | null) => {
      const mounted = await page(run({ ...TURN, conversation: makeConversation({ title }) }));
      return mounted
        .elements()
        .filter(({ tagName }) => tagName === "LI")
        .map(({ attributes }) => attributes.get("class")!.includes("@max-xl/bar:hidden"));
    };
    // Agents / the agent / the title.
    expect(await narrow(null)).toEqual([true, true, false, false, false]);
    expect(await narrow("Contrat Dupont")).toEqual([true, true, true, true, false]);
  });

  it("is no part of a sub-run's trail, whose title names the agent", async () => {
    await page(run({ root_run_id: "run_1" }), { agent });
    expect(trail().some((entry) => entry.agent !== undefined)).toBe(false);
    expect(trail()[trail().length - 1]!.label).toBe("reporter #2");
  });
});

describe("the way from a run's page to the chat", () => {
  it("is « Répondre » where the server says the reader may: a new conversation opens", async () => {
    for (const can_reply of [undefined, false]) {
      const closed = await page(run({ can_reply }));
      expect(closed.buttons().map(nameOf)).not.toContain("Répondre");
    }
    const sent: unknown[] = [];
    const mounted = await page(run({ can_reply: true }), {
      post: (...request) => {
        sent.push(request);
        return { id: "chs_new" };
      },
    });
    await mounted.press("Répondre");
    await act(() => Bun.sleep(5));
    expect(sent).toEqual([
      [
        "/api/orgs/{orgId}/chat/sessions",
        { params: { path: { orgId: "org_1" } }, body: { reply_to_run_id: "run_2" } },
      ],
    ]);
    expect(window.location.pathname).toBe("/o/acme/s/all/chat/chs_new");
  });

  it("is a message's conversation, in place of « Relancer »", async () => {
    const mounted = await page(run({ message_session_id: "chs_1" }));
    expect(mounted.hrefs().filter((href) => href.includes("/chat/"))).toEqual([
      "/o/acme/s/all/chat/chs_1",
    ]);
    expect(mounted.text()).toContain("Message du chat");
    expect(rerun(mounted)).toBeUndefined();
  });
});

describe("the page of a message still running", () => {
  /** The run's own stream, the one a message's frames reach, saying it ended. */
  const ends = (id: string) => {
    const update = {
      operation: "UPDATE",
      id,
      packageId: "@acme/reporter",
      status: "success",
      userId: "usr_me",
      endUserId: null,
      orgId: "org_1",
      spaceId: "spc_a",
      scheduleId: null,
      rootRunId: null,
      previousResponseId: null,
      conversationId: null,
      error: null,
      modelError: null,
      startedAt: null,
      completedAt: "2026-12-26T08:00:42.000Z",
      duration: 42_000,
    };
    return new Response(`event: run_update\ndata: ${JSON.stringify(update)}\n\n`, {
      headers: { "Content-Type": "text/event-stream" },
    });
  };

  it("leaves « en cours » by itself, and reads again what the end settled", async () => {
    let end = () => {};
    globalThis.fetch = ((url: string) =>
      new Promise((resolve) => {
        if (String(url).startsWith("/api/realtime/runs/run_2?")) end = () => resolve(ends("run_2"));
      })) as unknown as typeof fetch;
    const shown = run({ message_session_id: "chs_1", status: "running" });
    const mounted = await page(shown, { rest: "#results" });
    const reads = () => mounted.reads.filter((read) => read.startsWith("run "));
    expect(mounted.text()).toContain("en cours");
    expect(mounted.text()).not.toContain("Réponse");
    expect(reads()).toEqual(["run run_2"]);

    Object.assign(shown, { status: "success", final_message: "Trois courriels vous attendent." });
    end();
    for (let tries = 0; tries < 200 && !mounted.text().includes("Réponse"); tries++) {
      await act(() => Bun.sleep(5));
    }
    expect(mounted.text()).not.toContain("en cours");
    expect(mounted.text()).toContain("Réponse");
    expect(reads()).toEqual(["run run_2", "run run_2"]);
  });
});

describe("« Relancer » on a run someone else launched", () => {
  const theirs = (over: Partial<EnrichedRun> = {}) => run({ userId: "usr_other", ...over });

  it("is refused before the press to who may not read its input, and says why", async () => {
    // An end-user's run names no user.
    for (const shown of [theirs(), theirs(TURN), theirs({ userId: null, endUserId: "eu_1" })]) {
      const mounted = await page(shown, { permissions: ["runs:read-all", "agents:run"] });
      expect(rerun(mounted).hasAttribute("disabled")).toBe(true);
      expect(mounted.text()).toContain(
        "Ce run a été lancé par quelqu'un d'autre et vous n'avez pas accès à son entrée : vous ne pouvez pas le relancer. Lancez un nouveau run.",
      );
    }
  });

  it("stays open to who reads the agent", async () => {
    const mounted = await page(theirs(), {
      permissions: ["runs:read-all", "agents:read", "agents:run"],
    });
    expect(rerun(mounted).hasAttribute("disabled")).toBe(false);
  });
});

describe("« Relancer » on a run with external tools", () => {
  it("is refused before the press, given the tools or results alone, and says why", async () => {
    const tools = [{ name: "ask_question", parameters: { type: "object" } }];
    for (const client_tools of [tools, []]) {
      for (const shown of [{}, { permissions: ["runs:read", "agents:run"] }]) {
        const mounted = await page(run({ client_tools }), shown);
        expect(rerun(mounted).hasAttribute("disabled")).toBe(true);
        expect(mounted.text()).toContain(
          "Ce run dépend d'outils externes : seul le service qui les fournit peut le relancer. Lancez un nouveau run.",
        );
      }
    }
  });
});

describe("the activity counted on a run's page", () => {
  it("takes the call of an external tool for no error, and its result for no call", async () => {
    const entries = [
      {
        role: "tool",
        parts: [
          { type: "tool_call_response", id: "c0", name: "ask", response: "Bleu", is_error: false },
        ],
      },
      {
        role: "assistant",
        parts: [{ type: "tool_call", id: "c1", name: "ask", arguments: {}, client: true }],
      },
    ].map((entry, id) => ({ id: String(id), turn_id: "run_2", kind: "message", ...entry }));
    const counted = async (status: EnrichedRun["status"]) =>
      (await page(run({ status }), { transcripts: { run_2: entries } })).text();
    expect(await counted("success")).toMatch(/Appels d’outils1.*Erreurs0/);
    expect(await counted("input_required")).toMatch(/Appels d’outils1.*Erreurs0/);
    expect(await counted("failed")).toMatch(/Appels d’outils1.*Erreurs1/);
  });
});

describe("the results of a run that called an external tool", () => {
  it("say what it ended on, a call or a question, unless it failed", async () => {
    const call = { type: "tool_call", id: "c1", name: "ask", arguments: {}, client: true };
    const entry = { id: "0", turn_id: "run_2", kind: "message", role: "assistant", parts: [call] };
    const results = async (status: EnrichedRun["status"]) =>
      (await page(run({ status }), { transcripts: { run_2: [entry] }, rest: "#results" })).text();
    expect(await results("success")).toContain("l’appel d’un outil externe");
    expect(await results("input_required")).toContain("Ce run s’est terminé sur une question");
    expect(await results("failed")).toContain("Ce run n’a produit aucun résultat");
  });
});

describe("opening a run", () => {
  /** The runs opening it marks read; each write leaves `after` of the run. */
  const reads = async (over: Partial<EnrichedRun>, after: Partial<EnrichedRun> = {}) => {
    const shown = run({ ...TURN, ...over });
    await page(shown, { onRead: () => void Object.assign(shown, after) });
    return markedRead();
  };

  it("reads it, and the messages before it that are not", async () => {
    const conversation = makeConversation({ unread: true });
    expect(await reads({ unread: true })).toEqual(["run_2"]);
    // The answer leaves a later message unread: it is not written again.
    expect(await reads({ unread: false, conversation })).toEqual(["run_2"]);
    expect(await reads({ unread: false, conversation: makeConversation() })).toEqual([]);
    expect(await reads({ status: "running", unread: true, conversation })).toEqual([]);
  });

  it("reads the notice of a failed message that a later one read, once", async () => {
    const read = { unread: false, conversation: makeConversation() };
    for (const status of ["failed", "timeout"] as const) {
      expect(await reads({ status, ...read })).toEqual(["run_2"]);
      const unread = { unread: true, conversation: makeConversation({ unread: true }) };
      expect(await reads({ status, ...unread }, read)).toEqual(["run_2"]);
      // A task's notice is read with it.
      expect(await reads({ status, unread: false, conversation: null })).toEqual([]);
    }
    expect(await reads({ status: "cancelled", ...read })).toEqual([]);
  });
});

describe("« Relancer » on a run that continues another", () => {
  it("replays it by its id alone for who may not read its input: the server continues the same run", async () => {
    const sent: unknown[] = [];
    const mounted = await page(run(TURN), {
      permissions: ["runs:read", "agents:run"],
      post: (path, { params, body }) => {
        sent.push([path, { ...params.query, ...body }]);
        return new Promise(() => {});
      },
    });
    await mounted.press("Relancer");
    expect(sent).toEqual([
      ["/api/agents/{scope}/{name}/run", { version: "1.0.0", rerun_from: "run_2" }],
    ]);
  });

  it("gives the same answer again when it answered a question, whatever its reader may do", async () => {
    const previous = { id: "run_1", status: "input_required" } as const;
    const sent: unknown[] = [];
    const mounted = await page(run({ ...TURN, ...continuing(previous) }), {
      post: (_path, { body }) => {
        sent.push(body);
        return new Promise(() => {});
      },
    });
    await mounted.press("Relancer");
    expect(sent).toEqual([{ rerun_from: "run_2" }]);
    // One that asked nothing, or whose question was abandoned, has an input to review.
    for (const status of ["success", "cancelled"] as const) {
      const ordinary = await page(run({ ...TURN, ...continuing({ ...previous, status }) }), {
        post: (_path, { body }) => void sent.push(body),
      });
      await ordinary.press("Relancer");
    }
    expect(sent).toHaveLength(1);
  });

  it("is refused before the press once that run was deleted, and says why", async () => {
    const mounted = await page(run({ conversation_id: "run_1" }));
    expect(rerun(mounted).hasAttribute("disabled")).toBe(true);
    expect(mounted.text()).toContain(
      "Le run que celui-ci poursuivait a été supprimé : il ne peut plus être relancé. Lancez un nouveau run.",
    );
  });

  it("is refused before the press to who may not read that run, whatever else would refuse it", async () => {
    // The server reads the run to continue before it compares versions.
    for (const [over, agent] of [
      [{}, {}],
      [{ version_ref: "draft" }, { home_writable: false }],
    ] as const) {
      const mounted = await page(run({ ...TURN, previous_run: null, ...over }), { agent });
      expect(rerun(mounted).hasAttribute("disabled")).toBe(true);
      expect(mounted.text()).toContain(
        "Ce run poursuit un run auquel vous n'avez pas accès : seul quelqu'un qui y a accès peut le relancer. Lancez un nouveau run.",
      );
    }
  });

  it("is refused before the press to who cannot edit the agent whose draft it ran", async () => {
    // The published version would be sent, which is not the one the previous run executed.
    const agent = { home_writable: false };
    for (const shown of [{ agent }, { agent, permissions: ["runs:read", "agents:run"] }]) {
      const mounted = await page(run({ ...TURN, version_ref: "draft" }), shown);
      expect(rerun(mounted).hasAttribute("disabled")).toBe(true);
      expect(mounted.text()).toContain(
        "Ce run poursuit un run du brouillon de l'agent : seul quelqu'un qui peut modifier l'agent peut le relancer. Lancez un nouveau run.",
      );
    }
  });

  it("stays open on every other run", async () => {
    const draft = { version_ref: "draft" };
    for (const [shown, agent] of [
      [run(TURN), {}],
      [run(), {}],
      [run(TURN), { home_writable: false }],
      [run(draft), { home_writable: false }],
      [run({ ...TURN, ...draft }), {}],
      // One definition, that every run of it executes.
      [run({ ...TURN, ...draft }), { source: "system", home_writable: false }],
    ] as const) {
      const mounted = await page(shown, { agent });
      expect(rerun(mounted).hasAttribute("disabled")).toBe(false);
    }
  });
});
