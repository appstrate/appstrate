// SPDX-License-Identifier: Apache-2.0

/** A run in its Journal: the way back to its end, a transcript missing or cut, its external tools, its actions' calls. */

import { describe, it, expect } from "bun:test";
import { act } from "react";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import type { EnrichedRun } from "@appstrate/shared-types";
import type { ToolCallItem, TranscriptItem } from "@appstrate/ui/transcript/rows";
import { installPlainDocument } from "../../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../../test/fake-storage.ts";

const container = installPlainDocument();
installSpaStorage({
  location: { pathname: "/", origin: "http://localhost" },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
});

const { transcriptItems } = await import("@appstrate/ui/transcript/rows");
const { ApiError } = await import("../../../api/errors.ts");
const { default: i18n, i18nReady } = await import("../../../i18n.ts");
const { CALL } = await import("../../../test/integration-call-fixture.ts");
const { nameOf } = await import("../../../test/mount-node.tsx");
const { message, runPage } = await import("../../../test/run-page.tsx");
const { memberSpaceClient, renderInSpace, testSpace } =
  await import("../../../test/space-context.ts");
const { ThreadScroller } = await import("../../run-thread/thread-scroller.tsx");
const { RunActionDetail } = await import("../run-action-detail.tsx");

await i18nReady;
await i18n.changeLanguage("fr");
await i18n.loadNamespaces(["chat", "agents"]);

const { view } = runPage(container);

const entries: PublicTranscriptEntry[] = [
  {
    id: "1",
    turn_id: "trn_1",
    kind: "message",
    role: "assistant",
    parts: [{ type: "text", content: "Fini." }],
  },
];

/** The Journal of `run`, mounted over its transcript. */
const opened = (transcript: unknown[], over: Partial<EnrichedRun> = {}) =>
  view([message(1, null, { message_field: null, input: null, ...over })], {
    transcripts: { run_1: transcript },
  });

describe("the way back to the end", () => {
  it("is offered to who left it, while the run goes or waits for an answer", async () => {
    for (const [over, offered] of [
      [{ status: "running" }, true],
      [{ status: "input_required", answered: false }, true],
      [{ status: "input_required", answered: true }, false],
      [{ status: "success" }, false],
    ] as const) {
      const page = await opened(entries, over);
      const back = () => page.names().includes("Aller au plus récent");
      expect(back()).toBe(false);
      const getBoundingClientRect = () => ({ top: 0, left: 0, width: 0, height: 0 });
      const log = page.elements().find((at) => at.attributes.get("role") === "log")!;
      Object.assign(log, { getBoundingClientRect });
      Object.assign(log.firstChild!, { getBoundingClientRect });
      Object.assign(document, { elementFromPoint: () => log.firstChild });
      await act(async () => page.propsOf(ThreadScroller)[0]!.scroll.follow(false));
      expect(back()).toBe(offered);
    }
  });
});

describe("a run's transcript", () => {
  it("says a run with no transcript has none, and holds its lines' place while they load", async () => {
    const none = await opened([]);
    expect(none.said()).toBe("Aucun transcript n’est conservé pour ce run.TracesuccèsRun #14,2 s");
    const loading = await view([message(1, null)], {
      transcripts: { run_1: () => new Promise(() => {}) },
    });
    expect(loading.said()).toBe("Question 1succèsRun #14,2 s");
    expect(loading.skeletons()).toBeGreaterThan(0);
    expect(none.skeletons()).toBe(0);
  });

  it("says how many of its events were lost, where they are missing", async () => {
    const lost = (id: string, count: number) => ({
      id,
      turn_id: "trn_1",
      kind: "step",
      type: "warning",
      level: "warn",
      data: { code: "events_lost", message: "m", count },
    });
    expect((await opened([lost("0", 1), ...entries, lost("2", 3)])).said()).toMatch(
      /1 événement n’a pas pu être enregistré : la trace est peut-être incomplète\..*Fini\..*3 événements n’ont pas pu être enregistrés : la trace est peut-être incomplète\./s,
    );
  });

  it("keeps saying a part while a retry reads again, its retry off until it has read", async () => {
    let page = 0;
    const page1 = { object: "list", data: entries, total: 9, hasMore: true };
    const shown = await view([message(1, null)], {
      transcripts: {
        run_1: () => {
          page += 1;
          if (page === 1) return page1;
          if (page === 2) throw new ApiError("forbidden", "x", 403);
          return new Promise(() => {});
        },
      },
    });
    const retry = () => shown.buttons().find((button) => nameOf(button) === "Réessayer")!;
    expect(shown.said()).toContain("Ce run n’a pas pu être lu en entier");
    expect(retry().hasAttribute("disabled")).toBe(false);
    await shown.press("Réessayer");
    expect(retry().hasAttribute("disabled")).toBe(true);
    expect(shown.said()).toContain("Fini.");
  });

  it("words a refused stream for the reader, never the refusal's own English", async () => {
    const page = await view([message(1, null, { status: "running" })], {
      transcripts: { run_1: [] },
      stream: () => new Response(null, { status: 403 }),
    });
    expect(page.said()).toContain("Le suivi en direct de ce run a été refusé");
    expect(page.said()).not.toContain("transcript stream refused");
  });
});

describe("a run with external tools", () => {
  const entry = (id: string, role: string, parts: unknown[]) => ({
    ...{ id, turn_id: "trn_1", kind: "message" },
    role,
    parts,
  });
  const text = (content: string) => [{ type: "text", content }];
  const received = entry("1", "tool", [
    {
      type: "tool_call_response",
      id: "c0",
      name: "find_slots",
      response: { content: [{ type: "text", text: "Mardi 10 h" }] },
      is_error: false,
    },
  ]);
  const called = entry("4", "assistant", [
    { type: "tool_call", id: "c1", name: "ask_question", arguments: { q: "Où ?" }, client: true },
  ]);
  const transcript = [
    received,
    entry("2", "system", text("Règles")),
    entry("3", "user", text("## Launch")),
    called,
  ];
  const TASK = { message_field: null, input: null } as const;
  /** Run 2, which brings a result to run 1 and calls a tool, then what continues it. */
  const shownWith = (over: Partial<EnrichedRun> = {}, next?: Partial<EnrichedRun>) =>
    view(
      [
        message(1, null, TASK),
        message(2, 1, { ...TASK, client_tools: [], api_key_name: "Kiosque", ...over }),
        ...(next ? [message(3, 2, { ...TASK, ...next })] : []),
      ],
      { at: "run_2", transcripts: { run_1: [], run_2: transcript } },
    );
  const AWAITED = "Résultat attendu";

  it("links the run that called the tool of a result, and names who provides it", async () => {
    const page = await shownWith();
    expect(page.said()).toContain("Appelé au run #1 · fourni par Kiosque");
    expect(page.hrefs().some((href) => href.endsWith("/runs/run_1"))).toBe(true);
  });

  it("names the provider alone once that run is deleted, the API without a key", async () => {
    const page = await shownWith({
      previous_response_id: null,
      previous_run: null,
      api_key_name: null,
    });
    expect(page.said()).toContain("Fourni par API");
    expect(page.said()).not.toContain("Appelé au run");
  });

  it("links the run that received the result of a call", async () => {
    const page = await shownWith({}, { client_tools: [] });
    expect(page.said()).toContain("Résultat reçu au run #3");
    expect(page.hrefs().some((href) => href.endsWith("/runs/run_3"))).toBe(true);
    expect(page.said()).not.toContain(AWAITED);
  });

  it("awaits a result no run brought, one that went on without it included", async () => {
    for (const next of [undefined, { client_tools: null }]) {
      const page = await shownWith({}, next);
      expect(page.said()).toContain(AWAITED);
      expect(page.said()).toContain("Attendu de Kiosque");
    }
  });

  it("claims nothing when the runs that continue it cannot be read", async () => {
    const page = await view([message(1, null, { ...TASK, client_tools: [] })], {
      transcripts: { run_1: [called] },
      exchange: "failed",
    });
    expect(page.said()).toContain("Appelé");
    expect(page.said()).not.toContain(AWAITED);
  });

  it("says a call its run did not hand over was interrupted", async () => {
    const page = await shownWith({ status: "failed" });
    expect(page.names().concat(page.said()).join(" ")).toContain("Appel interrompu");
  });
});

/** One assistant message asking for two actions, the second one answered. */
const actions: PublicTranscriptEntry[] = [
  {
    id: "6",
    turn_id: "trn_1",
    kind: "message",
    role: "assistant",
    parts: [
      { type: "text", content: "Je regarde." },
      { type: "tool_call", id: "call_0", name: "crm__get_me", arguments: { q: "moi" } },
      { type: "tool_call", id: "call_1", name: "crm__list_deals", arguments: { q: "affaires" } },
    ],
  },
  {
    id: "7",
    turn_id: "trn_1",
    kind: "message",
    role: "tool",
    parts: [
      { type: "tool_call_response", id: "call_1", response: { deals: "42" }, is_error: false },
    ],
  },
];

describe("an action's calls", () => {
  const item = (running = false) =>
    transcriptItems(running ? actions.slice(0, 1) : actions, [], { running }).find(
      (candidate): candidate is ToolCallItem =>
        candidate.kind === "tool" && candidate.callId === "call_1",
    )!;
  const draw = (
    action: ToolCallItem,
    grants: string[],
    calls?: unknown[],
    items: readonly TranscriptItem[] = [action],
  ) => {
    const queryClient = memberSpaceClient(
      [testSpace("spc_a", ["integrations:configure"])].concat(testSpace("spc_b", grants)),
    );
    const node = (
      <RunActionDetail run={{ id: "run_1", spaceId: "spc_b" }} action={action} items={items} />
    );
    renderInSpace(node, { spanning: false, queryClient });
    const reads = queryClient
      .getQueryCache()
      .getAll()
      .filter((read) => read.queryKey[1] === "/api/integrations/calls");
    if (calls)
      for (const { queryKey } of reads)
        queryClient.setQueryData(queryKey, { object: "list", data: calls, hasMore: false });
    return {
      html: renderInSpace(node, { spanning: false, queryClient }),
      asked: reads
        .filter((read) => (read.options as { enabled?: boolean }).enabled !== false)
        .map((read) => (read.queryKey[2] as { params: unknown }).params),
    };
  };

  it("are read in the run's space and drawn over what the agent asked and got", () => {
    const { html, asked } = draw(item(), ["integrations:configure"], [CALL]);
    expect(asked).toEqual([
      {
        header: { "X-Org-Id": "org_1", "X-Space-Id": "spc_b" },
        query: { runId: "run_1", tool_call_id: "call_1", limit: 200 },
      },
    ]);
    expect(html).toContain("Compte ventes");
    expect(html.indexOf("Compte ventes")).toBeLessThan(html.indexOf("affaires"));
  });

  it("are its own alone when another action of the run bears its id", () => {
    const bearing = (id: string, name: string): ToolCallItem => ({ ...item(), id, name });
    const deals = bearing("6:0", "acme_crm__list_deals");
    const person = bearing("8:0", "acme_crm__get_me");
    const again = bearing("9:0", "acme_crm__list_deals");
    const calls = [
      { ...CALL, id: 1, tool_name: "get_me", connection_label: "Compte moi" },
      { ...CALL, id: 2 },
    ];
    const page = (action: ToolCallItem, ...others: ToolCallItem[]) =>
      draw(action, ["integrations:configure"], calls, [action, ...others]).html;
    const untold = "on ne peut pas dire lesquels viennent de celle-ci";
    expect(page(deals, person)).toContain("Compte ventes");
    expect(page(deals, person)).not.toContain("Compte moi");
    expect(page(person, deals)).toContain("Compte moi");
    expect(page(person, deals)).not.toContain("Compte ventes");
    expect(page(person, deals)).not.toContain(untold);
    // The same tool twice: neither call is told from the other's.
    expect(page(deals, person, again)).toContain(untold);
    expect(page(deals, person, again)).not.toContain("Compte ventes");
    expect(page(deals, person, again)).toContain("affaires");
    expect(page(person, deals, again)).toContain("Compte moi");
    expect(page(person, deals, again)).not.toContain(untold);
  });

  it("are not asked for without the permission in that space, nor before the action ends", () => {
    const refused = draw(item(), ["integrations:read"]);
    expect(refused.asked).toEqual([]);
    expect(refused.html).toContain("affaires");
    expect(refused.html).not.toContain("<dl");
    expect(draw(item(true), ["integrations:configure"]).asked).toEqual([]);
  });
});
