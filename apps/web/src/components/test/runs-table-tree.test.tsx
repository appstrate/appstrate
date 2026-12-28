// SPDX-License-Identifier: Apache-2.0

/** Lines unfolding their sub-runs in place, or opening their conversation, over the shared table. */

import { describe, expect, it } from "bun:test";
import type { QueryClient } from "@tanstack/react-query";
import type { EnrichedRun } from "@appstrate/shared-types";
import i18n, { i18nReady } from "../../i18n.ts";
import { runTreeQuery, type TreeRun } from "../../hooks/use-run-tree.ts";
import { useUnfoldedRuns } from "../../hooks/use-unfolded-runs.ts";
import { runTreeKeys } from "../../lib/query-keys.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";
import { continuing, makeConversation, makeRun, makeSubRuns } from "../../test/run-fixture.ts";
import { memberSpaceClient, renderInSpace, testSpace, TEST_ORG } from "../../test/space-context.ts";
import { useRunColumns } from "../run-columns.tsx";
import { RunsTable } from "../runs-table.tsx";

installSpaStorage();
await i18nReady;
await i18n.changeLanguage("fr");

const child = (id: string, origin_run_id: string | null, over: Partial<EnrichedRun> = {}) =>
  makeRun({ id, origin_run_id, root_run_id: "root", agent_name: id, runNumber: 7, ...over });

const ROOT = makeRun({
  id: "root",
  agent_name: "Veille",
  sub_runs: makeSubRuns({ total: 3, failed: 1 }),
});
const PLAIN = makeRun({ id: "plain", agent_name: "Tri", runNumber: 9, sub_runs: null });
const TREE = [
  child("Rapport", "root", { sub_runs: makeSubRuns(), started_at: "2026-07-01T10:01:00.000Z" }),
  child("Fiche", "Rapport", { package_ephemeral: true, runNumber: 1 }),
  child("Recherche", "root", { status: "failed", started_at: "2026-07-01T10:02:00.000Z" }),
];

const agentName = (run: Pick<EnrichedRun, "agent_name">) => run.agent_name ?? "?";
const agentIdentity = () => ({ icon: null, color: null });

function Harness({
  runs,
  unfolded,
  oneAgent,
  roots = !!unfolded,
}: {
  runs: EnrichedRun[];
  unfolded?: string[];
  oneAgent?: boolean;
  roots?: boolean;
}) {
  const unfolding = useUnfoldedRuns(runs, { roots });
  // No DOM to click in: the rows asked for are unfolded as the harness renders.
  const folded = unfolded?.find((id) => !unfolding.isUnfolded(id));
  if (folded) unfolding.toggle(folded);
  const columns = useRunColumns({ agentName, agentIdentity, oneAgent, unfolding });
  return (
    <RunsTable
      runs={runs}
      columns={columns}
      agentName={agentName}
      unfolding={unfolding}
      empty={null}
    />
  );
}

function table({
  runs = [ROOT, PLAIN],
  unfolded,
  oneAgent,
  roots,
  seed,
}: {
  runs?: EnrichedRun[];
  unfolded?: string[];
  oneAgent?: boolean;
  roots?: boolean;
  seed?: (queryClient: QueryClient) => void;
}) {
  const queryClient = memberSpaceClient([testSpace("spc_a", ["agents:read", "runs:read"])]);
  seed?.(queryClient);
  const html = renderInSpace(<Harness {...{ runs, unfolded, oneAgent, roots }} />, {
    spanning: false,
    queryClient,
    rest: "runs",
  });
  const rows = html.match(/<tr[\s\S]*?<\/tr>/g) ?? [];
  const cell = (id: string, column: string) =>
    rows
      // Its own link comes first, before the one to its conversation.
      .find((row) => row.match(/\/runs\/([^"]+)"/)?.[1] === id)
      ?.match(new RegExp(`<td[^>]*data-column="${column}"[^>]*>([\\s\\S]*?)</td>`))?.[1];
  return {
    html,
    rows,
    cell,
    labels: [...html.matchAll(/<a aria-label="([^"]*)"/g)].map((match) => match[1]),
    buttons: [
      ...html.matchAll(/<button[^>]*aria-expanded="(true|false)"[^>]*aria-label="([^"]*)"/g),
    ].map(([, open, label]) => `${label}: ${open}`),
    reads: queryClient.getQueryCache().findAll({ queryKey: runTreeKeys.all }).length,
    /** Where each line leads. */
    hrefs: [...html.matchAll(/<a aria-label="[^>]*href="([^"]*)"/g)].map((match) => match[1]),
  };
}

const treeKey = runTreeQuery(TEST_ORG.id, "root").queryKey;
const loaded = (rows: TreeRun[]) => (queryClient: QueryClient) =>
  queryClient.setQueryData(treeKey, rows);

describe("a list of roots", () => {
  it("draws one line per root, its sub-runs folded and unread", () => {
    const { labels, buttons, reads } = table({ unfolded: [] });
    expect(labels).toEqual(["Run #42 (Veille), 3 sous-runs, 1 échec", "Run #9 (Tri)"]);
    expect(buttons).toEqual(["Sous-runs de Veille #42: false"]);
    expect(reads).toBe(0);
  });

  it("keeps the button outside the row's link", () => {
    const cell = table({ unfolded: [] }).cell("root", "run")!;
    expect(cell.indexOf("<button")).toBeLessThan(cell.indexOf("<a "));
    expect(cell.slice(cell.indexOf("<a "))).not.toContain("<button");
  });

  it("keeps no room for a button while no root has sub-runs", () => {
    const { html, buttons } = table({ runs: [PLAIN], unfolded: [] });
    expect(buttons).toEqual([]);
    expect(html).not.toContain("size-6");
  });
});

describe("an unfolded root", () => {
  it("shows its direct sub-runs in launch order, a middle run with its own button", () => {
    const { labels, buttons } = table({ unfolded: ["root"], seed: loaded(TREE) });
    expect(labels).toEqual([
      "Run #42 (Veille), 3 sous-runs, 1 échec",
      "Run #7 (Rapport), sous-run de niveau 1, 1 sous-run",
      "Run #7 (Recherche), sous-run de niveau 1",
      "Run #9 (Tri)",
    ]);
    expect(buttons).toEqual(["Sous-runs de Veille #42: true", "Sous-runs de Rapport #7: false"]);
  });

  it("unfolds a second level from the same read, an inline run by its name alone", () => {
    const { labels, reads } = table({ unfolded: ["root", "sub:Rapport"], seed: loaded(TREE) });
    expect(labels[2]).toBe("Fiche, sous-run de niveau 2");
    expect(labels).toHaveLength(5);
    expect(reads).toBe(1);
  });

  it("leaves a sub-run's trigger empty, and names its agent inside one agent", () => {
    const { cell } = table({ unfolded: ["root"], oneAgent: true, seed: loaded(TREE) });
    expect(cell("Recherche", "trigger")!.replace(/<[^>]*>/g, "")).toBe("");
    expect(cell("root", "trigger")).toContain("Alice");
    expect(cell("Recherche", "run")).toContain(">Recherche<");
    expect(cell("root", "run")).not.toContain(">Veille<");
  });

  it("leads a sub-run to its own page, and from there on to its conversation when it has one", () => {
    const next = child("Suite", "root", {
      ...continuing({ id: "Recherche" }),
      agent_name: "Suite",
    });
    const { cell, hrefs } = table({ unfolded: ["root"], seed: loaded([...TREE, next]) });
    expect(hrefs).toContain("/o/acme/s/spc_a/agents/@acme/reporter/runs/Suite");
    const said = cell("Suite", "trigger")!;
    expect(said).toContain('href="/o/acme/s/spc_a/runs/conversations/Recherche?message=Suite"');
    expect(said.replace(/<[^>]*>/g, "")).toBe("Suite #7 Conversation");
  });

  it("holds rows in the shape of the rows while it loads", () => {
    const { html, labels } = table({ unfolded: ["root"], oneAgent: true });
    expect(labels).toHaveLength(2);
    const held = html.match(/<tr[^>]*aria-hidden="true"[\s\S]*?<\/tr>/g)!;
    expect(held).toHaveLength(3);
    // A sub-run keeps its tile where the listed runs have none.
    expect(held[0]).toContain("size-8");
  });

  it("says a failed read under the root, with a retry", () => {
    const { html, labels } = table({
      unfolded: ["root"],
      seed: (queryClient) => {
        queryClient.setDefaultOptions({ queries: { retryOnMount: false } });
        queryClient
          .getQueryCache()
          .build(queryClient, { queryKey: treeKey })
          .setState({ status: "error", error: new Error("boom"), fetchStatus: "idle" });
      },
    });
    const failure = html.match(/role="alert"[\s\S]*?<\/tr>/)![0];
    expect(failure).toContain("Les sous-runs n’ont pas pu être chargés.");
    expect(failure).toContain("Réessayer");
    expect(labels).toHaveLength(2);
  });
});

describe("a flat list", () => {
  it("unfolds nothing and keeps the pill", () => {
    const { html, buttons, labels } = table({});
    expect(buttons).toEqual([]);
    expect(html).toContain("3 sous-runs, 1 échec</span>");
    expect(labels).toHaveLength(2);
  });
});

describe("a line that stands for a conversation", () => {
  /** Its third message, the last one, with sub-runs of its own. */
  const TALK = makeRun({
    ...continuing({ id: "m2", runNumber: 52 }),
    id: "m3",
    runNumber: 53,
    agent_name: "Assistant",
    conversation_id: "m1",
    unread: false,
    sub_runs: makeSubRuns(),
    conversation: makeConversation({ total: 3, failed: 1, active: 1, cost: 2, unread: true }),
  });
  const PAGE = "/o/acme/s/spc_a/runs/conversations/m1?message=m3";
  const text = (html = "") => html.replace(/<[^>]*>/g, "");

  it("opens the conversation on its run, and unfolds nothing beside a run that does", () => {
    const { labels, buttons, hrefs } = table({ runs: [TALK, ROOT], unfolded: [] });
    // Its messages are counted, not the sub-runs of the last one.
    expect(labels).toEqual([
      "Run #53 (Assistant), 3 messages, 1 échec, 1 en cours",
      "Run #42 (Veille), 3 sous-runs, 1 échec",
    ]);
    expect(hrefs).toEqual([PAGE, "/o/acme/s/spc_a/agents/@acme/reporter/runs/root"]);
    expect(buttons).toEqual(["Sous-runs de Veille #42: false"]);
  });

  it("says who launched it, the cost of the whole and that a message is unread", () => {
    const [row] = table({ runs: [TALK], unfolded: [] }).rows.slice(1);
    const cell = (column: string) =>
      row!.match(new RegExp(`<td[^>]*data-column="${column}"[^>]*>([\\s\\S]*?)</td>`))![1];
    expect(text(cell("trigger"))).toBe("Alice");
    expect(text(cell("cost"))).toStartWith("2,0000");
    expect(cell("status")).toContain("bg-destructive absolute");
    expect(text(row)).not.toContain("sous-run");
  });

  it("of the reader's chat opens the chat", () => {
    const { hrefs, buttons } = table({
      runs: [{ ...TALK, message_session_id: "chs_1" }],
      unfolded: [],
    });
    expect(new Set(hrefs)).toEqual(new Set(["/o/acme/s/all/chat/chs_1"]));
    expect(buttons).toEqual([]);
  });

  it("does so from the first message, uncounted, and once its agent is deleted", () => {
    const first = { ...TALK, id: "m1", conversation_id: null, packageId: null };
    const { labels, buttons, hrefs, html } = table({
      runs: [{ ...first, conversation: makeConversation({ total: 1 }) }],
      unfolded: [],
    });
    expect(labels).toEqual(["Run #53 (Assistant)"]);
    expect(hrefs).toEqual(["/o/acme/s/spc_a/runs/conversations/m1?message=m1"]);
    expect(buttons).toEqual([]);
    // No line of the list unfolds: none keeps the room of a button.
    expect(html).not.toContain("size-6");
  });

  it("folds a line once a message takes it", () => {
    const answered = { ...TALK, conversation_id: "root", conversation: makeConversation() };
    const { labels, reads } = table({ runs: [answered], unfolded: ["root"], seed: loaded(TREE) });
    expect(labels).toHaveLength(1);
    expect(reads).toBe(1);
  });
});
