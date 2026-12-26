// SPDX-License-Identifier: Apache-2.0

/** The run Journal: the transcript under its toolbar, its kind filter, its entry link, its empty state. */

import { describe, it, expect } from "bun:test";
import type { ComponentProps, ReactElement } from "react";
import { QUESTION_ABANDONED } from "@appstrate/core/run-status";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import type { EnrichedRun } from "@appstrate/shared-types";
import { transcriptItems, type ToolCallItem } from "@appstrate/ui/transcript/rows";
import {
  TranscriptStreamRefused,
  type TranscriptReading,
} from "@appstrate/ui/transcript/use-transcript";
import i18n, { i18nReady } from "../../../i18n.ts";
import { render } from "../../../test/render.tsx";
import { CALL } from "../../../test/integration-call-fixture.ts";
import { memberSpaceClient, renderInSpace, testSpace } from "../../../test/space-context.ts";
import { findElement } from "../../../test/testid-walker.tsx";
import { continuing, makeRun } from "../../../test/run-fixture.ts";
import { installSpaStorage } from "../../../test/fake-storage.ts";
import { DetailSheet } from "../../detail-sheet.tsx";
import { RunActionDetail, RunExecutionView } from "../run-execution-view.tsx";

// The Journal links the runs it launched to their pages, which reads the app's config.
installSpaStorage();
await i18nReady;
await i18n.changeLanguage("fr");
await i18n.loadNamespaces(["chat", "agents"]);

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

function journal(
  transcript: TranscriptReading,
  opts: { filter?: "errors"; at?: string; status?: "running" | "success" } = {},
): string {
  return render(
    <RunExecutionView
      run={makeRun({ status: opts.status ?? "failed" })}
      transcript={transcript}
      initialFilter={opts.filter}
    />,
    { initialEntries: [opts.at ?? "/o/acme/s/spc_a/runs/run_1"] },
  );
}

describe("RunExecutionView", () => {
  it("draws the transcript, its system steps folded, under the Journal's tools", () => {
    const html = journal(reading());
    expect(html).toContain("Rechercher dans le journal…");
    expect(html).toContain("Résume la boîte");
    expect(html).toContain("Fini.");
    expect(html).toContain("2 étapes système");
    expect(html).toContain("quota dépassé");
    expect(html).not.toContain("lecture");
  });

  it("opens on the overview's filter: errors only, nothing folded", () => {
    const html = journal(reading(), { filter: "errors" });
    expect(html).toContain("quota dépassé");
    expect(html).not.toContain("Résume la boîte");
    expect(html).not.toContain("étapes système");
  });

  it("opens the group holding the linked entry and marks it", () => {
    const html = journal(reading(), { at: "/o/acme/s/spc_a/runs/run_1?entry=3" });
    expect(html).toContain("lecture");
    expect(html).toContain('data-entry-id="3"');
  });

  it("says a run with no transcript has no journal, and draws rows on their way while it loads", () => {
    expect(journal(reading({ entries: [], lastId: null }))).toContain("Aucun journal pour ce run");
    const loading = journal(reading({ entries: [], lastId: null, status: "loading" }));
    expect(loading).not.toContain("Aucun journal pour ce run");
    expect(loading).toContain('aria-busy="true"');
  });

  it("keeps saying a part while a retry reads again, its retry off until it has read", () => {
    const failed = { status: "error" as const, error: new TypeError("network") };
    const shown = journal(reading({ ...failed, retrying: true }));
    expect(shown).toContain("Le journal n’a pas pu être lu en entier");
    expect(shown).toMatch(/<button[^>]*disabled=""[^>]*>Réessayer/);
    expect(shown).toContain("Fini.");
    expect(journal(reading({ ...failed, retrying: false }))).not.toMatch(
      /<button[^>]*disabled=""[^>]*>Réessayer/,
    );
  });

  it("words a refused stream for the reader, never the refusal's own English", () => {
    const html = journal(
      reading({
        entries: [],
        lastId: null,
        status: "error",
        error: new TranscriptStreamRefused(403),
      }),
    );
    expect(html).toContain("Le suivi en direct de ce journal a été refusé");
    expect(html).not.toContain("transcript stream refused");
  });
});

describe("a run that opens on the answer to a question", () => {
  /** The words of the block that holds `outcome`, the reader's alone; who gave it comes last. */
  const answered = (outcome: object) => {
    const content = [{ type: "text", text: "Answered.\n1. Which format?\nChosen: PDF" }];
    const response = { content, ...outcome };
    const part = { type: "tool_call_response", id: "c1", name: "ask_user", response };
    const answer = { ...entries[0]!, role: "tool", parts: [{ ...part, is_error: false }] };
    const html = journal(reading({ entries: [answer as PublicTranscriptEntry] }));
    expect(html).not.toContain("Which format?");
    const [, block] = /aria-label="Réponse à la question"[^>]*>(.*?)<\/section>/s.exec(html)!;
    return block!
      .replace(/<li>/g, "- ")
      .replace(/<[^>]+>/g, "|")
      .split("|")
      .filter((word) => word.trim());
  };

  it("says each answer as it was given, in the reader's language", () => {
    expect(answered({ answers: [{ choices: ["PDF"], text: "en A4" }] })).toEqual([
      "Réponse à la question",
      "PDF",
      "en A4",
      "Par Alice",
    ]);
    expect(answered({ answers: [{ choices: ["Mai", "Juin"] }, {}, { text: "Léa" }] })).toEqual([
      "Réponse à la question",
      "- ",
      "Mai, Juin",
      "- ",
      "Sans réponse",
      "- ",
      "Léa",
      "Par Alice",
    ]);
  });

  it("says one passed, and one answered by a message", () => {
    expect(answered({ skipped: true })).toContain("Question passée, sans réponse.");
    expect(answered({ in_message: true })).toContain("Répondu par un message.");
  });
});

describe("a run with external tools", () => {
  const message = (id: string, role: string, parts: unknown[]) =>
    ({ id, turn_id: "trn_1", kind: "message", role, parts }) as PublicTranscriptEntry;
  const text = (content: string) => [{ type: "text", content }];
  const received = message("1", "tool", [
    {
      type: "tool_call_response",
      id: "c0",
      name: "find_slots",
      response: { content: [{ type: "text", text: "Mardi 10 h" }] },
      is_error: false,
    },
  ]);
  const called = message("4", "assistant", [
    { type: "tool_call", id: "c1", name: "ask_question", arguments: { q: "Où ?" }, client: true },
  ]);
  const transcript = reading({
    entries: [
      received,
      message("2", "system", text("Règles")),
      message("3", "user", text("## Launch")),
      called,
    ],
    lastId: "4",
  });
  const PATH = "/api/orgs/{orgId}/runs";
  const run = (over: Partial<EnrichedRun> = {}) =>
    makeRun({
      id: "run_1",
      runNumber: 42,
      spaceId: "spc_a",
      runOrigin: "platform",
      client_tools: [],
      api_key_name: "Kiosque",
      ...continuing(),
      ...over,
    });
  /** The Journal once the runs that continue `shown` are read; `null`, before. */
  function shownWith(
    next: EnrichedRun[] | null,
    shown = run(),
    total = next?.length,
    resultsAlone = false,
  ) {
    const queryClient = memberSpaceClient([testSpace("spc_a", ["runs:read", "agents:read"])]);
    const draw = () =>
      renderInSpace(
        <RunExecutionView run={shown} transcript={transcript} resultsAlone={resultsAlone} />,
        { queryClient, spanning: false, rest: "runs" },
      );
    const html = draw();
    if (!next) return html;
    const list = queryClient
      .getQueryCache()
      .getAll()
      .find(({ queryKey }) => queryKey[1] === PATH)!;
    queryClient.setQueryData(list.queryKey, { object: "list", data: next, total, hasMore: false });
    return draw();
  }
  const textOf = (html: string) => html.replace(/<[^>]*>/g, "").replace(/\s+/g, " ");
  const AWAITED = "Résultat attendu";

  it("links the run that called the tool of a result, and names who provides it", () => {
    const html = shownWith([]);
    expect(textOf(html)).toContain("Appelé au run #41 · fourni par Kiosque");
    expect(html).toContain('/runs/run_0"');
  });

  it("names the provider alone once that run is deleted, the API without a key", () => {
    const orphan = textOf(shownWith([], run({ previous_response_id: null, api_key_name: null })));
    expect(orphan).toContain("Fourni par API");
    expect(orphan).not.toContain("run #41");
  });

  it("links the run that received the result of a call", () => {
    const html = shownWith([run({ id: "run_2", runNumber: 43 })]);
    expect(textOf(html)).toContain("Résultat reçu au run #43");
    expect(html).toContain('/runs/run_2"');
    expect(html).not.toContain(AWAITED);
  });

  it("awaits a result no run brought, one that went on without it included", () => {
    for (const next of [[], [run({ id: "run_2", runNumber: 43, client_tools: null })]]) {
      const html = textOf(shownWith(next));
      expect(html).toContain(AWAITED);
      expect(html).toContain("Attendu de Kiosque");
    }
  });

  it("asks for the runs that continue this one, but not where none can: still going, or run elsewhere", () => {
    const asked = (over: Partial<EnrichedRun>) => {
      const queryClient = memberSpaceClient([testSpace("spc_a", ["runs:read", "agents:read"])]);
      renderInSpace(<RunExecutionView run={run(over)} transcript={transcript} />, {
        queryClient,
        spanning: false,
        rest: "runs",
      });
      return queryClient
        .getQueryCache()
        .getAll()
        .filter(({ queryKey, options }) => {
          return queryKey[1] === PATH && (options as { enabled?: boolean }).enabled !== false;
        })
        .map(({ queryKey }) => queryKey[2]);
    };
    expect(asked({})).toMatchObject([{ params: { query: { previous_response_id: run().id } } }]);
    expect(asked({ status: "running" })).toEqual([]);
    expect(asked({ runOrigin: "remote" })).toEqual([]);
  });

  it("claims nothing before the next runs are read, nor when some are left out", () => {
    const others = [run({ id: "run_2", runNumber: 43, client_tools: null })];
    for (const html of [shownWith(null), shownWith(others, run(), 5)]) {
      expect(html).toContain("Appelé<");
      expect(html).not.toContain(AWAITED);
    }
  });

  it("says a call its run did not hand over was interrupted, none a question abandoned since", () => {
    const html = shownWith([], run({ status: "failed" }));
    expect(html).not.toContain(AWAITED);
    expect(html).toContain("Appel interrompu");
    const abandoned = shownWith([], run({ status: "cancelled", error: QUESTION_ABANDONED }));
    expect(abandoned).not.toContain("Appel interrompu");
  });

  it("folds the platform's launch message with the instructions when it was told nothing else", () => {
    expect(shownWith([])).toContain("## Launch");
    expect(shownWith([], run(), 0, true)).not.toContain("## Launch");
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
