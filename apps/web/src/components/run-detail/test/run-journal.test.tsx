// SPDX-License-Identifier: Apache-2.0

/** The run Journal: the transcript under its toolbar, its kind filter, its entry link, what a part says of its tools. */

import { describe, it, expect } from "bun:test";
import { act, type ComponentProps, type ReactElement } from "react";
import { QUESTION_ABANDONED } from "@appstrate/core/run-status";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import type { EnrichedRun } from "@appstrate/shared-types";
import type { ToolCallItem } from "@appstrate/ui/transcript/rows";
import type { TranscriptReading } from "@appstrate/ui/transcript/use-transcript";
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
const { render } = await import("../../../test/render.tsx");
const { makeRun } = await import("../../../test/run-fixture.ts");
const { message, runPage } = await import("../../../test/run-page.tsx");
const { memberSpaceClient, renderInSpace, testSpace } =
  await import("../../../test/space-context.ts");
const { findElement } = await import("../../../test/testid-walker.tsx");
const { DetailSheet } = await import("../../detail-sheet.tsx");
const { PageActionsMenu } = await import("../../page-actions-menu.tsx");
const { DropdownMenuCheckboxItem } = await import("@appstrate/ui/components/dropdown-menu");
const { useJournalNarrowing } = await import("../../../hooks/use-journal-narrowing.ts");
const { RunActionDetail, RunExecutionView } = await import("../run-execution-view.tsx");

await i18nReady;
await i18n.changeLanguage("fr");
await i18n.loadNamespaces(["chat", "agents"]);

const { view } = runPage(container);

const entries: PublicTranscriptEntry[] = [
  {
    id: "1",
    turn_id: "trn_1",
    kind: "message",
    role: "user",
    parts: [{ type: "text", content: "Résume la boîte" }],
  },
  { id: "2", turn_id: "trn_1", kind: "step", type: "compaction", level: "info", data: {} },
  {
    id: "3",
    turn_id: "trn_1",
    kind: "step",
    type: "retry",
    level: "info",
    data: { message: "lecture" },
  },
  {
    id: "4",
    turn_id: "trn_1",
    kind: "step",
    type: "error",
    level: "error",
    data: { message: "quota dépassé" },
  },
  {
    id: "5",
    turn_id: "trn_1",
    kind: "message",
    role: "assistant",
    parts: [{ type: "text", content: "Fini." }],
  },
];

function reading(over: Partial<TranscriptReading> = {}): TranscriptReading {
  return {
    entries,
    live: [],
    lastId: "5",
    settled: [],
    status: "ready",
    error: null,
    ...over,
  } as TranscriptReading;
}

function journal(transcript: TranscriptReading, opts: { filter?: "errors" } = {}): string {
  const Journal = () => (
    <RunExecutionView
      run={makeRun({ status: "failed" })}
      transcript={transcript}
      agentName="Rapport"
      narrowing={useJournalNarrowing("run_1", opts.filter)}
    />
  );
  return render(<Journal />, { initialEntries: ["/o/acme/s/spc_a/runs/run_1"] });
}

/** The Journal of `run`, mounted over its transcript. */
const opened = async (transcript: unknown[], over: Partial<EnrichedRun> = {}, rest = "#journal") =>
  view([message(1, null, { message_field: null, input: null, ...over })], {
    transcripts: { run_1: transcript },
    rest,
  });

type Page = Awaited<ReturnType<typeof opened>>;

/** « Défilement automatique », in the menu of the actions, and the way back once `scroller` is left. */
function following(page: Page, scroller: ReturnType<Page["elements"]>[number]) {
  const auto = () =>
    findElement<ComponentProps<typeof DropdownMenuCheckboxItem>>(
      page.propsOf(PageActionsMenu)[0]!.children,
      (el) => el.type === DropdownMenuCheckboxItem,
    )!.props;
  return {
    auto: () => auto().checked,
    back: () => page.names().includes("Aller au plus récent"),
    leave: () => {
      const getBoundingClientRect = () => ({ top: 0, left: 0, width: 0, height: 0 });
      Object.assign(scroller, { getBoundingClientRect });
      const elementFromPoint = () => Object.assign(scroller.firstChild!, { getBoundingClientRect });
      Object.assign(document, { elementFromPoint });
      return act(async () => auto().onCheckedChange!(false, null as never));
    },
  };
}

describe("the thread", () => {
  const threadOf = (page: Page) =>
    page.elements().find((at) => at.attributes.get("role") === "log")!;

  it("offers the way back to who left it, while its run goes or waits for an answer", async () => {
    for (const [over, offered] of [
      [{ status: "running" }, true],
      [{ status: "input_required", answered: false }, true],
      [{ status: "input_required", answered: true }, false],
      [{ status: "success" }, false],
    ] as const) {
      const page = await opened(entries, over);
      const { back, leave } = following(page, threadOf(page));
      expect(back()).toBe(false);
      await leave();
      expect(back()).toBe(offered);
    }
  });

  it("is out of sight under a search, and back after it", async () => {
    const page = await opened(entries);
    const hidden = () => threadOf(page).attributes.get("class")!.split(" ").includes("invisible");
    expect(hidden()).toBe(false);
    await page.type("Fini");
    expect(hidden()).toBe(true);
    await page.type("");
    expect(hidden()).toBe(false);
  });
});

describe("RunExecutionView", () => {
  it("draws the transcript, its system steps folded, under the Journal's tools", async () => {
    const page = await opened(entries);
    expect(page.elements().map((at) => at.attributes.get("placeholder"))).toContain(
      "Rechercher dans le journal…",
    );
    expect(page.said()).toMatch(/Message reçu par l’agent.*2 étapes système.*Fini\./);
    expect(page.said()).toContain("quota dépassé");
    expect(page.said()).not.toContain("Résume la boîte");
    expect(page.said()).not.toContain("lecture");
  });

  it("opens on the overview's filter: errors only, nothing folded", () => {
    const html = journal(reading(), { filter: "errors" });
    expect(html).toContain("quota dépassé");
    expect(html).not.toContain("Résume la boîte");
    expect(html).not.toContain("étapes système");
  });

  it("opens the group holding the linked entry and marks it", async () => {
    const page = await opened(entries, {}, "?entry=3#journal");
    expect(page.said()).toContain("lecture");
    expect(page.elements().map((at) => at.attributes.get("data-entry-id"))).toContain("3");
  });

  it("says a run with no transcript has none, and holds its lines' place while they load", async () => {
    const none = await opened([]);
    expect(none.said()).toBe("Aucun transcript n’est conservé pour ce run.");
    const loading = await view([message(1, null)], {
      transcripts: { run_1: () => new Promise(() => {}) },
    });
    expect(loading.said()).toBe("Question 1");
    expect(loading.skeletons()).toBeGreaterThan(0);
    expect(none.skeletons()).toBe(0);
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
    expect(shown.said()).toContain("Le journal n’a pas pu être lu en entier");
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
    expect(page.said()).toContain("Le suivi en direct de ce journal a été refusé");
    expect(page.said()).not.toContain("transcript stream refused");
  });
});

describe("the lines a search or a filter keeps", () => {
  const NARROWED = "?journalFilter=errors";
  const lines = (page: Awaited<ReturnType<typeof opened>>) =>
    page.elements().find((at) => at.attributes.get("data-testid") === "matching-lines");

  it("marks the one the address names", async () => {
    const page = await opened(entries, {}, `${NARROWED}&entry=4#journal`);
    const marked = page
      .elements()
      .filter((at) => at.attributes.has("aria-current") && at.attributes.has("data-entry-id"));
    // In the thread under them too.
    expect(marked.map((at) => lines(page)!.contains(at))).toEqual([false, true]);
  });

  it("is followed as the thread is, with the same way back to its end", async () => {
    const page = await opened(entries, { status: "running" }, `${NARROWED}#journal`);
    const { auto, back, leave } = following(page, lines(page)!);
    expect([auto(), back()]).toEqual([true, false]);
    await leave();
    expect([auto(), back()]).toEqual([false, true]);
    await page.press("Aller au plus récent");
    expect([auto(), back()]).toEqual([true, false]);
    await leave();
    // Nothing to go to.
    await page.type("introuvable");
    expect(page.names()).not.toContain("Aller au plus récent");
  });

  it("show the words searched in what the run was asked", async () => {
    const page = await opened(entries);
    await page.type("Résume");
    expect(lines(page)!.textContent).toContain("Résume la boîte");
  });
});

describe("a run that opens on the answer to a question whose run is gone", () => {
  /** The words of the block that holds `outcome`, the reader's alone; who gave it comes last. */
  const answered = async (outcome: object) => {
    const content = [{ type: "text", text: "Answered.\n1. Which format?\nChosen: PDF" }];
    const response = { content, ...outcome };
    const part = { type: "tool_call_response", id: "c1", name: "ask_user", response };
    const answer = { ...entries[0]!, role: "tool", parts: [{ ...part, is_error: false }] };
    const page = await opened([answer, entries[4]!]);
    return page.said().replace(/Message de l’agent.*/, "");
  };

  it("says each answer as it was given, in the reader's language", async () => {
    expect(await answered({ answers: [{ choices: ["PDF"], text: "en A4" }] })).toBe(
      "PDFen A4Par Alice",
    );
    expect(await answered({ answers: [{ choices: ["Mai", "Juin"] }, {}, { text: "Léa" }] })).toBe(
      "Mai, JuinSans réponseLéaPar Alice",
    );
  });

  it("says one passed, and leaves one answered by a message to the message", async () => {
    expect(await answered({ skipped: true })).toContain("Passé, sans réponse.");
    expect(await answered({ in_message: true })).toBe("");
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

  it("says a call its run did not hand over was interrupted, none a question abandoned since", async () => {
    const labels = async (over: Partial<EnrichedRun>) => {
      const page = await shownWith(over);
      return page.names().concat(page.said()).join(" ");
    };
    expect(await labels({ status: "failed" })).toContain("Appel interrompu");
    expect(await labels({ status: "cancelled", error: QUESTION_ABANDONED })).not.toContain(
      "Appel interrompu",
    );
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

describe("the open line", () => {
  /** The sheet the Journal draws at `search`: a portal renders nothing without a DOM. */
  const sheetAt = (search: string) => {
    let sheet: ComponentProps<typeof DetailSheet> | undefined;
    const Probe = () => {
      const tree = RunExecutionView({
        run: makeRun({ status: "success" }),
        transcript: reading({ entries: [...entries, ...actions], lastId: "7" }),
        agentName: "Rapport",
        narrowing: useJournalNarrowing("run_1", undefined),
      });
      sheet = findElement<ComponentProps<typeof DetailSheet>>(
        tree,
        (el) => el.type === DetailSheet,
      )?.props;
      return tree;
    };
    render(<Probe />, { initialEntries: [`/o/acme/s/spc_a/runs/run_1${search}`] });
    const body = sheet?.children as ReactElement<{ action?: ToolCallItem; value?: unknown }> | null;
    return {
      open: sheet?.open,
      title: sheet?.title,
      action: body?.props.action?.callId,
      raw: body?.props.value,
    };
  };

  it("is the action its link names among those of the entry", () => {
    expect(sheetAt("?entry=6&action=call_1")).toMatchObject({ open: true, action: "call_1" });
    expect(sheetAt("?entry=6&action=call_0").action).toBe("call_0");
    expect(sheetAt("?entry=6&action=call_1").title).toBe("crm__list_deals");
  });

  it("is the entry as it is stored without one, or for an action the entry does not hold", () => {
    for (const search of ["?entry=6", "?entry=6&action=gone", "?entry=5&action=call_1"]) {
      const { open, title, action, raw } = sheetAt(search);
      expect([search, open, title, action]).toEqual([
        search,
        true,
        "Détail de l’événement",
        undefined,
      ]);
      expect(raw).toMatchObject({ kind: "message", role: "assistant" });
    }
    expect(sheetAt("").open).toBe(false);
  });
});

describe("an action's calls", () => {
  const item = (running = false) =>
    transcriptItems(running ? actions.slice(0, 1) : actions, [], { running }).find(
      (candidate): candidate is ToolCallItem =>
        candidate.kind === "tool" && candidate.callId === "call_1",
    )!;
  const draw = (action: ToolCallItem, grants: string[], calls?: unknown[]) => {
    const queryClient = memberSpaceClient(
      [testSpace("spc_a", ["integrations:configure"])].concat(testSpace("spc_b", grants)),
    );
    const node = <RunActionDetail run={{ id: "run_1", spaceId: "spc_b" }} action={action} />;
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

  it("are not asked for without the permission in that space, nor before the action ends", () => {
    const refused = draw(item(), ["integrations:read"]);
    expect(refused.asked).toEqual([]);
    expect(refused.html).toContain("affaires");
    expect(refused.html).not.toContain("<dl");
    expect(draw(item(true), ["integrations:configure"]).asked).toEqual([]);
  });
});
