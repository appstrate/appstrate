// SPDX-License-Identifier: Apache-2.0

/** Lines unfolding their sub-runs and their conversation in place, over the shared table. */

import { describe, expect, it } from "bun:test";
import type { QueryClient } from "@tanstack/react-query";
import type { EnrichedRun } from "@appstrate/shared-types";
import i18n, { i18nReady } from "../../i18n.ts";
import { runTreeQuery, type TreeRun } from "../../hooks/use-run-tree.ts";
import { runConversationQuery, type MessageRun } from "../../hooks/use-run-conversation.ts";
import { useUnfoldedRuns } from "../../hooks/use-unfolded-runs.ts";
import { runConversationKeys, runTreeKeys } from "../../lib/query-keys.ts";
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
  chat,
}: {
  runs: EnrichedRun[];
  unfolded?: string[];
  oneAgent?: boolean;
  roots?: boolean;
  chat?: boolean;
}) {
  const unfolding = useUnfoldedRuns(runs, { roots, chat });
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
  chat,
  seed,
}: {
  runs?: EnrichedRun[];
  unfolded?: string[];
  oneAgent?: boolean;
  roots?: boolean;
  chat?: boolean;
  seed?: (queryClient: QueryClient) => void;
}) {
  const queryClient = memberSpaceClient([testSpace("spc_a", ["agents:read", "runs:read"])]);
  seed?.(queryClient);
  const html = renderInSpace(<Harness {...{ runs, unfolded, oneAgent, roots, chat }} />, {
    spanning: false,
    queryClient,
    rest: "runs",
  });
  const rows = html.match(/<tr[\s\S]*?<\/tr>/g) ?? [];
  const cell = (id: string, column: string) =>
    rows
      // Its own link comes first, before the one to the run it continues.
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
    conversations: queryClient
      .getQueryCache()
      .findAll({ queryKey: runConversationKeys.all })
      .map((query) => query.queryKey[2]),
  };
}

const treeKey = runTreeQuery(TEST_ORG.id, "root").queryKey;
const loaded = (rows: TreeRun[]) => (queryClient: QueryClient) =>
  queryClient.setQueryData(treeKey, rows);

const failed = (queryKey: readonly unknown[]) => (queryClient: QueryClient) => {
  queryClient.setDefaultOptions({ queries: { retryOnMount: false } });
  queryClient
    .getQueryCache()
    .build(queryClient, { queryKey })
    .setState({ status: "error", error: new Error("boom"), fetchStatus: "idle" });
};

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

  it("unfolds apart from the line of a conversation that continues it, whose key is its id", () => {
    const line = makeRun({
      id: "next",
      agent_name: "Suite",
      ...continuing({ id: "Rapport", runNumber: 7 }),
      conversation_id: "Rapport",
      conversation: makeConversation({ total: 2 }),
    });
    const buttons = (sub: string[]) =>
      table({ runs: [ROOT, line], unfolded: ["root", ...sub], seed: loaded(TREE) }).buttons.slice(
        1,
      );
    expect(buttons(["Rapport"])).toEqual([
      "Sous-runs de Rapport #7: false",
      "Autres messages de la conversation de Suite #42: true",
    ]);
    expect(buttons(["sub:Rapport"])).toEqual([
      "Sous-runs de Rapport #7: true",
      "Autres messages de la conversation de Suite #42: false",
    ]);
  });

  it("leaves a sub-run's trigger empty, and names its agent inside one agent", () => {
    const { cell } = table({ unfolded: ["root"], oneAgent: true, seed: loaded(TREE) });
    expect(cell("Recherche", "trigger")!.replace(/<[^>]*>/g, "")).toBe("");
    expect(cell("root", "trigger")).toContain("Alice");
    expect(cell("Recherche", "run")).toContain(">Recherche<");
    expect(cell("root", "run")).not.toContain(">Veille<");
  });

  it("names the run a sub-run continues where its trigger would be", () => {
    const next = child("Suite", "root", continuing({ id: "Recherche", runNumber: 6 }));
    const { cell } = table({ unfolded: ["root"], seed: loaded([...TREE, next]) });
    const said = cell("Suite", "trigger")!;
    expect(said).toContain('/runs/Recherche"');
    expect(said.replace(/<[^>]*>/g, "")).toBe("Suite #7 Poursuit le run #6");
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
      seed: failed(treeKey),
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

/** A conversation of three messages, opened by `m1`: the list shows the last one. */
const message = (id: string, runNumber: number, over: Partial<EnrichedRun> = {}) =>
  makeRun({ id, runNumber, agent_name: "Assistant", conversation_id: "m1", ...over });
const TALK = message("m3", 53, {
  ...continuing({ id: "m2", runNumber: 52 }),
  conversation_id: "m1",
  conversation: makeConversation({ total: 3, failed: 1, active: 1, cost: 2, unread: true }),
});
const MESSAGES = [
  TALK,
  message("m2", 52, {
    ...continuing({ id: "m1", runNumber: 51 }),
    status: "failed",
    unread: true,
    user_name: "Bruno",
    sub_runs: makeSubRuns(),
  }),
  message("m1", 51, { conversation_id: null, cost: 0.5 }),
];
const talkKey = runConversationQuery(TEST_ORG.id, "m1").queryKey;
const talked =
  (rows: MessageRun[] = MESSAGES) =>
  (queryClient: QueryClient) =>
    queryClient.setQueryData(talkKey, rows);
const text = (html = "") => html.replace(/<[^>]*>/g, "");
const TALK_LABEL = "Run #53 (Assistant), 3 messages, 1 échec, 1 en cours";
const UNREAD = "bg-destructive absolute";

describe("a line that stands for a conversation", () => {
  it("says it instead of the run before, with its cost and its unread state", () => {
    const { labels, buttons, cell, conversations } = table({ runs: [TALK, PLAIN], unfolded: [] });
    expect(labels).toEqual([TALK_LABEL, "Run #9 (Tri)"]);
    expect(buttons).toEqual(["Autres messages de la conversation de Assistant #53: false"]);
    expect(conversations).toEqual([]);
    expect(text(cell("m3", "trigger"))).toBe("Alice");
    expect(text(cell("m3", "cost"))).toStartWith("2,0000");
    expect(cell("m3", "status")).toContain(UNREAD);
  });

  it("has nothing to unfold with one message", () => {
    const alone = message("m1", 51, { conversation: makeConversation({ total: 1 }) });
    expect(table({ runs: [alone], unfolded: [] }).buttons).toEqual([]);
  });
});

describe("an unfolded conversation", () => {
  it("shows the other messages, newest first, each a line that leads to its run", () => {
    const { labels, buttons, cell, rows, conversations } = table({
      runs: [TALK, PLAIN],
      unfolded: ["m1"],
      seed: talked(),
    });
    expect(labels).toEqual([
      TALK_LABEL,
      "Run #52 (Assistant), message de la conversation, 1 sous-run",
      "Run #51 (Assistant), message de la conversation",
      "Run #9 (Tri)",
    ]);
    // A message keeps its sub-runs' pill, and unfolds nothing.
    expect(buttons).toEqual(["Autres messages de la conversation de Assistant #53: true"]);
    expect(conversations).toEqual(["m1"]);
    expect(rows.filter((row) => row.includes('/runs/m3"'))).toHaveLength(1);
    expect(text(cell("m2", "trigger"))).toBe("BrunoAssistant #52 Poursuit le run #51");
    expect(text(cell("m1", "cost"))).toStartWith("0,5000");
    expect(cell("m2", "status")).toContain(UNREAD);
    expect(cell("m1", "status")).not.toContain(UNREAD);
  });

  it("leads with the number inside one agent, as the line above", () => {
    const { cell } = table({ runs: [TALK], unfolded: ["m1"], oneAgent: true, seed: talked() });
    expect(cell("m1", "run")).toContain(">#51<");
    expect(cell("m1", "run")).not.toContain(">Assistant<");
  });

  it("of the reader's chat holds its messages, each a way to it", () => {
    const inChat = { message_session_id: "chs_1", conversation: makeConversation({ total: 3 }) };
    const rows = MESSAGES.map((run) => ({ ...run, message_session_id: "chs_1" }));
    const { cell, conversations } = table({
      runs: [{ ...TALK, ...inChat }],
      unfolded: ["m1"],
      chat: true,
      seed: (queryClient) =>
        queryClient.setQueryData(runConversationQuery(TEST_ORG.id, "m1", true).queryKey, rows),
    });
    expect(conversations).toEqual(["m1"]);
    for (const id of ["m3", "m2", "m1"]) expect(cell(id, "trigger")).toContain("/chat/chs_1");
  });

  it("stays unfolded when a new message takes the line", () => {
    const next = { ...TALK, id: "m4", runNumber: 54 };
    const { labels } = table({ runs: [next], unfolded: ["m1"], seed: talked([next, ...MESSAGES]) });
    expect(labels).toHaveLength(4);
    expect(labels[1]).toBe(
      "Run #53 (Assistant), message de la conversation, 3 messages, 1 échec, 1 en cours",
    );
  });

  it("holds a row per message still to read, three at most", () => {
    const held = (total: number) =>
      table({
        runs: [{ ...TALK, conversation: makeConversation({ total }) }],
        unfolded: ["m1"],
      }).rows.filter((row) => row.includes('aria-hidden="true" class') && !row.includes("/runs/"));
    expect(held(2)).toHaveLength(1);
    expect(held(40)).toHaveLength(3);
    expect(held(40)[0]).toContain("lucide-message-square");
  });

  it("says a failed read under the line, with a retry", () => {
    const { html } = table({ runs: [TALK], unfolded: ["m1"], seed: failed(talkKey) });
    const failure = html.match(/role="alert"[\s\S]*?<\/tr>/)![0];
    expect(failure).toContain("Les messages n’ont pas pu être chargés.");
    expect(failure).toContain("Réessayer");
  });

  it("unfolds in a flat list too, without its sub-runs", () => {
    const { labels, buttons, reads } = table({
      runs: [{ ...TALK, sub_runs: makeSubRuns() }, ROOT],
      unfolded: ["m1"],
      roots: false,
      seed: talked(),
    });
    expect(labels).toHaveLength(4);
    expect(buttons).toEqual(["Autres messages de la conversation de Assistant #53: true"]);
    expect(reads).toBe(0);
  });
});

describe("a line with sub-runs and messages", () => {
  const BOTH = { ...TALK, id: "root", sub_runs: makeSubRuns({ total: 3 }) };
  const messages = [BOTH, ...MESSAGES.slice(1)];

  it("unfolds both with one button: the sub-runs of its run, then the messages under their mark", () => {
    const { labels, buttons, rows } = table({
      runs: [BOTH],
      unfolded: ["m1"],
      seed: (queryClient) => {
        loaded(TREE)(queryClient);
        talked(messages)(queryClient);
      },
    });
    expect(buttons[0]).toBe(
      "Sous-runs de Assistant #53 et autres messages de sa conversation: true",
    );
    expect(labels.map((label) => label!.split(", ")[1])).toEqual([
      "3 sous-runs",
      "sous-run de niveau 1",
      "sous-run de niveau 1",
      "message de la conversation",
      "message de la conversation",
    ]);
    const lead = (row: string) => row.match(/data-column="run"[\s\S]*?<a /)![0];
    const marked = rows.slice(1).map((row) => lead(row).includes("lucide-message-square"));
    expect(marked).toEqual([false, false, false, true, true]);
  });

  it("holds the messages under the sub-runs, whichever is read first", () => {
    const under = (seed: (queryClient: QueryClient) => void) => {
      const { rows } = table({ runs: [BOTH], unfolded: ["m1"], seed });
      return rows.slice(2).map((row) => {
        const kind = row.includes("lucide-message-square") ? "message" : "sub";
        return `${row.includes("/runs/") ? "read" : "held"} ${kind}`;
      });
    };
    expect(under(loaded(TREE))).toEqual(["read sub", "read sub", "held message", "held message"]);
    expect(under(talked(messages))).toEqual([
      ...Array(3).fill("held sub"),
      ...Array(2).fill("read message"),
    ]);
  });
});
