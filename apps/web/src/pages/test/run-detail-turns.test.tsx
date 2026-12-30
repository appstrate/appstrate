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
const { continuing, makeSubRuns } = await import("../../test/run-fixture.ts");
const { runExchangeKeys, runKeys } = await import("../../lib/query-keys.ts");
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
      exchangeId: null,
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
  /** The runs opening the last of `runs` marks read; each write reads it and those above it. */
  const reads = async (runs: EnrichedRun[], shown: Parameters<typeof view>[1] = {}) => {
    await view(runs, {
      onRead: () => runs.forEach((each) => Object.assign(each, { unread: false })),
      ...shown,
    });
    return markedRead();
  };
  const opener = (over: Partial<EnrichedRun> = {}) => message(1, null, over);
  const last = (over: Partial<EnrichedRun> = {}) => message(3, 2, over);

  it("reads it, and those above it that are not, one another person continued included", async () => {
    const theirs = () => message(2, 1, { userId: "usr_other" });
    expect(await reads([opener(), theirs(), last({ unread: true })])).toEqual(["run_3"]);
    expect(await reads([opener({ unread: true }), theirs(), last()])).toEqual(["run_3"]);
    expect(await reads([opener(), theirs(), last()])).toEqual([]);
    expect(await reads([opener({ unread: true }), theirs(), last({ status: "running" })])).toEqual(
      [],
    );
  });

  it("writes once for a run above that stays unread, and for none past a deleted one", async () => {
    const runs = () => [opener({ unread: true }), message(2, 1), last()];
    expect(await reads(runs(), { onRead: () => {} })).toEqual(["run_3"]);
    const after = last({ previous_response_id: null, previous_run: null });
    expect(await reads([opener({ unread: true }), after])).toEqual([]);
  });

  it("reads the runs above the last one once, from the page of another", async () => {
    const runs = [opener({ unread: true }), message(2, 1), last()];
    expect(await reads(runs, { at: "run_2" })).toEqual(["run_2"]);
    const between = [opener(), message(2, 1, { unread: true }), last()];
    expect(await reads(between, { at: "run_1" })).toEqual(["run_3"]);
  });

  it("leaves those above unread when the exchange cannot be read", async () => {
    const runs = [opener({ unread: true }), message(2, 1), last()];
    expect(await reads(runs, { exchange: "failed" })).toEqual([]);
  });

  it("reads the notice of a failed run each time it is shown, once", async () => {
    for (const status of ["failed", "timeout"] as const) {
      const failed = () => [opener(), message(2, 1), last({ status })];
      expect(await reads(failed())).toEqual(["run_3"]);
      expect(await reads(failed(), { exchange: "failed" })).toEqual(["run_3"]);
      expect(await reads([opener({ status, message_field: null })])).toEqual(["run_1"]);
      expect(await reads([opener({ status, unread: true })])).toEqual(["run_1"]);
    }
    expect(await reads([opener(), message(2, 1), last({ status: "cancelled" })])).toEqual([]);
  });
});

describe("what a conversation cost, in the panel of a run", () => {
  const costOf = async (runs: EnrichedRun[], shown: Parameters<typeof view>[1] = {}) => {
    const text = (await view(runs, shown)).text().replace(/\s/g, " ");
    return /Coût de la conversation(\S+) \$(\*?)/.exec(text)?.slice(1).join("");
  };
  const runs = (over: Partial<EnrichedRun> = {}) => [
    message(1, null, { cost: 0.01 }),
    message(2, 1, { cost: 0.02, sub_runs: makeSubRuns({ cost: 0.3 }) }),
    // Another branch.
    message(3, 1, { cost: 5 }),
    message(4, 2, { cost: 0.04, ...over }),
  ];

  const below = { root_run_id: "run_2", origin_run_id: "run_2", cost: 0.3 };
  const tree = [message(9, null, below)];

  it("is not said while the thread holds one run, or is not read", async () => {
    expect(await costOf([message(1, null)])).toBeUndefined();
    expect(await costOf([message(1, null), message(2, null)])).toBeUndefined();
    for (const exchange of ["held", "failed"] as const) {
      expect(await costOf(runs(), { exchange })).toBeUndefined();
    }
  });

  it("adds up the runs of the thread shown with their sub-runs, whichever is selected", async () => {
    for (const at of ["run_2", "run_4"]) {
      expect(await costOf(runs(), { at, tree })).toBe("0,3700");
    }
    expect(await costOf(runs(), { at: "run_3" })).toBe("5,0100");
  });

  it("is a floor while a run goes, or has no price", async () => {
    expect(await costOf(runs({ status: "running" }))).toBe("0,3700*");
    expect(await costOf(runs({ cost: 0, cost_pricing_status: "unpriced" }))).toBe("0,3300*");
  });

  it("follows the live cost of the run on screen, without a read", async () => {
    const page = await view(runs({ status: "running" }));
    page.reads.length = 0;
    await act(async () =>
      page.queryClient.setQueryData<EnrichedRun>(
        runKeys.detail("org_1", "spc_a", "run_4"),
        (run) => run && { ...run, cost: 0.14 },
      ),
    );
    await page.settle();
    expect(page.text()).toMatch(/Coût de la conversation0,4700/);
    expect(page.reads).toEqual([]);
  });

  it("counts the run on screen, just launched, before its exchange lists it", async () => {
    const page = await view(runs(), { tree });
    await act(async () =>
      page.queryClient.setQueryData<EnrichedRun[]>(runExchangeKeys.of("org_1", "run_1"), (listed) =>
        listed?.filter(({ id }) => id !== "run_4"),
      ),
    );
    await page.settle();
    expect(page.parts()).toHaveLength(3);
    expect(page.text()).toMatch(/Coût de la conversation0,3700/);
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
    const mounted = await page(run({ exchange_id: "run_1" }));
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
