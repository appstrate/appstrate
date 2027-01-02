// SPDX-License-Identifier: Apache-2.0

/**
 * The Journal of a run's page, the thread of its exchange: what each part shows, what is read for it
 * and when, and what the page does while the exchange goes on.
 */

import { afterEach, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { defaultScheduler, notifyManager } from "@tanstack/react-query";
import { dynamicIconImports } from "lucide-react/dynamic";
import { act, type ReactElement } from "react";
import { QUESTION_ABANDONED } from "@appstrate/core/run-status";
import type { AgentListItem, EnrichedRun, RunUpdateEvent } from "@appstrate/shared-types";
import type { RunPanelPage } from "../../lib/run-panel.ts";
import {
  elementsOf,
  installPlainDocument,
  propsOf,
} from "../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../test/fake-storage.ts";
import { nameOf } from "../../test/mount-node.tsx";

const container = installPlainDocument();
/** From `lg`, where the panel is docked; a phone by default, where it is closed. */
let docked = false;
installSpaStorage({
  location: { pathname: "/", origin: "http://localhost" },
  matchMedia: () => ({ matches: docked, addEventListener() {}, removeEventListener() {} }),
});
afterEach(() => {
  docked = false;
  localStorage.clear();
});

const { ApiError } = await import("../../api/errors.ts");
const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { agentsKeys, paginatedRunsKeys, runExchangeKeys, runKeys } =
  await import("../../lib/query-keys.ts");
const { CopyButton } = await import("@appstrate/ui/components/copy-button");
const { fileFixture } = await import("../../test/render.tsx");
const { message, runPage, said } = await import("../../test/run-page.tsx");
const { handleSSEMessage } = await import("../../hooks/use-global-run-sync.ts");
const { RunLaunchRecovery } = await import("../../components/run-launch-recovery.tsx");
const { MissingConnectionsModal } = await import("../../components/missing-connections-modal.tsx");
const { Modal } = await import("../../components/modal.tsx");
const { ErrorState } = await import("../../components/page-states.tsx");
const { TextSkeleton, ThreadSkeleton } = await import("../../components/loading-skeletons.tsx");
const { ConfirmModal } = await import("../../components/confirm-modal.tsx");
const { RunModal } = await import("../../components/run-modal.tsx");
const { SidePanel } = await import("../../components/side-panel/side-panel.tsx");
const { RunSnapshotInspector } =
  await import("../../components/run-detail/run-snapshot-inspector.tsx");
const { RunTrace } = await import("../../components/run-detail/run-trace.tsx");
const { ThreadScroller } = await import("../../components/run-thread/thread-scroller.tsx");
const { StoredFileThumbnail } = await import("@appstrate/ui/components/file-chip");
const { QuestionForm } = await import("@appstrate/ui/transcript/question-form");
const { TurnFooter } = await import("@appstrate/ui/transcript/turn-footer");

await i18nReady;
await i18n.changeLanguage("fr");

const { view, markedRead } = runPage(container);
type Page = Awaited<ReturnType<typeof view>>;

const WRITER = ["runs:read", "agents:read", "agents:run"];
/** A run given parameters and told nothing. */
const TASK: Partial<EnrichedRun> = { message: null, input: { sujet: "Les baleines" } };
const detailOf = (id: string) => runKeys.detail("org_1", "spc_a", id);
/** The end of the row of a run that ended. */
const ofRun = (number: number) => `4,2 ssuccèsRun #${number}`;
/** What a launch answers of the run it created: nothing of what the run's own read adds. */
const launched = ({ can_message: _may, ...run }: EnrichedRun) => ({
  ...structuredClone(run),
  warnings: [],
});
/** What the organization's stream says of a run that ends. */
const ENDED: Omit<RunUpdateEvent, "id" | "previousResponseId"> = {
  operation: "UPDATE",
  packageId: "@acme/reporter",
  status: "success",
  userId: "usr_me",
  endUserId: null,
  orgId: "org_1",
  spaceId: "spc_a",
  scheduleId: null,
  rootRunId: null,
  exchangeId: "run_1",
  error: null,
  modelError: null,
  startedAt: null,
  completedAt: null,
  duration: null,
};
/** An action, and what it answered. */
const ACTS = [
  {
    ...said("", "2"),
    parts: [{ type: "tool_call", id: "c1", name: "crm__find", arguments: { q: "baleine" } }],
  },
  {
    ...said("", "3"),
    role: "tool",
    parts: [{ type: "tool_call_response", id: "c1", response: "ok", is_error: false }],
  },
];
/** What the side panel shows of the page's run; its sheet, a portal, draws nothing on the plain document. */
const panelOf = (page: Page) => {
  const [panel] = page.propsOf(SidePanel);
  if (!panel?.open) return null;
  const { tab, pages, onTabChange } = (
    panel.children as ReactElement<{
      tab: string;
      pages: { page: RunPanelPage }[];
      onTabChange: (tab: string) => void;
    }>
  ).props;
  return {
    tab,
    page: pages[pages.length - 1]?.page ?? null,
    pick: (next: string) => act(async () => onTabChange(next)),
    close: () => act(async () => panel.onClose()),
  };
};
/** The docked panel closed, on its way out until what this returns is called. */
const slidesOut = async (page: Page) => {
  const { promise, resolve } = Promise.withResolvers<void>();
  const aside = page.elements().find(({ tagName }) => tagName === "ASIDE")!;
  Object.assign(aside, { getAnimations: () => [{ finished: promise }] });
  await panelOf(page)!.close();
  return () => act(async () => resolve());
};
const FORBIDDEN = new ApiError("forbidden", "no", 403);
const agentPage = (id: string) => `/o/acme/s/spc_a/agents/@acme/reporter/runs/${id}`;
const traceOf = (id: string) => `${agentPage(id)}#trace`;

describe("the parts of a thread", () => {
  it.each(["run_1", "run_3", "run_4"])(
    "are every run of the exchange from the start, the one of the address marked (%s)",
    async (at) => {
      const runs = [message(1, null), message(2, 1), message(3, 2), message(4, 3)];
      const page = await view(runs, { at });
      const said = [1, 2, 3, 4].map(
        (n) => `Question ${n}Message de l’agentRéponse ${n}Trace${ofRun(n)}`,
      );
      expect(page.said()).toBe(said.join(""));
      expect(page.parts().map(nameOf)).toEqual(["Run #1", "Run #2", "Run #3", "Run #4"]);
      const marks = page
        .parts()
        .filter(({ attributes }) => attributes.get("aria-current") === "true");
      expect(marks.map(({ attributes }) => attributes.get("id"))).toEqual([`part-${at}`]);
      const coloured = page
        .elements()
        .filter(({ attributes }) => attributes.get("class") === "text-primary");
      expect(coloured.map(nameOf)).toEqual([`Run #${at.slice(-1)}`]);
      // The one marked links to its Trace alone.
      expect(page.hrefs()).toEqual(
        runs.flatMap(({ id }) => (id === at ? [traceOf(id)] : [traceOf(id), agentPage(id)])),
      );
    },
  );

  it("open at their end, on what the run of the address waits for, or on it when others follow", async () => {
    const above = [message(1, null), message(2, 1)];
    for (const [last, at, start] of [
      [message(3, 2), "run_3", "end"],
      [message(3, 2), "run_2", "run"],
      [message(3, 1), "run_2", "end"],
      [message(3, 2, { status: "running" }), "run_2", "run"],
      [message(3, 2, { status: "running" }), "run_3", "end"],
      [asking({}, 3, 2), "run_3", "question"],
      [asking(settled, 3, 2), "run_3", "end"],
    ] as const) {
      const page = await view([...above, last], { at });
      expect(page.propsOf(ThreadScroller)[0]).toMatchObject({ runId: at, start });
    }
  });

  it.each<[string, EnrichedRun[], string, string]>([
    ["a finished run no one continued", [message(1, null)], "run_1", "end"],
    ["a finished run others follow", [message(1, null), message(2, 1)], "run_1", "run"],
    ["the last one, finished", [message(1, null), message(2, 1)], "run_2", "end"],
    [
      "the last one, in progress",
      [message(1, null), message(2, 1, { status: "running" })],
      "run_2",
      "end",
    ],
  ])("open once, when the exchange is read: %s", async (_what, runs, at, start) => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const page = await view(runs, { at, exchange: promise });
    expect(page.propsOf(ThreadSkeleton)).toHaveLength(1);
    expect(page.propsOf(ThreadScroller)).toEqual([]);
    await act(async () => resolve());
    await page.settle();
    expect(page.propsOf(ThreadSkeleton)).toEqual([]);
    expect(page.propsOf(ThreadScroller)[0]).toMatchObject({ runId: at, start });
  });

  it("open on the run of the address when the exchange cannot be read, and stay while it is again", async () => {
    for (const at of ["run_1", "run_2"]) {
      const shown: Parameters<typeof view>[1] = { at, exchange: "failed" };
      const page = await view([message(1, null), message(2, 1)], shown);
      expect(page.propsOf(ThreadScroller)[0]).toMatchObject({ runId: at, start: "run" });
      const [part] = page.parts();
      shown.exchange = "held";
      await page.press("Réessayer");
      expect(page.propsOf(ThreadSkeleton)).toEqual([]);
      expect(page.parts()).toEqual([part!]);
    }
  });

  it("open at once on a first run that goes, or that no one can continue, and stay as it ends", async () => {
    const remote = await view([message(1, null, { runOrigin: "remote" })], { exchange: "held" });
    expect(remote.propsOf(ThreadScroller)[0]?.start).toBe("end");
    const runs = [message(1, null, { status: "running" })];
    const page = await view(runs, { exchange: "held" });
    const [part] = page.parts();
    expect(page.propsOf(ThreadScroller)[0]?.start).toBe("end");
    await page.moves(() => Object.assign(runs[0]!, { status: "success" }));
    expect(page.reads).toContain("exchange");
    expect(page.propsOf(ThreadSkeleton)).toEqual([]);
    expect(page.parts()).toEqual([part!]);
  });

  it.each<[string, EnrichedRun, boolean]>([
    ["a task", message(1, null, TASK), true],
    ["a message", message(1, null), false],
    ["the answer to a task's question", message(2, 1, TASK), false],
  ])("wait under the shape they will have: %s", async (_what, run, wordless) => {
    const page = await view([run], { exchange: "held" });
    expect(page.propsOf(ThreadSkeleton)).toMatchObject([{ wordless }]);
  });

  it("end on which run they are, one alone in its exchange as any other", async () => {
    const runs = [message(1, null)];
    const page = await view(runs);
    const alone = `Question 1Message de l’agentRéponse 1Trace${ofRun(1)}`;
    expect(page.said()).toBe(alone);
    const [part] = page.parts();
    await page.moves(() => runs.push(message(2, 1)));
    expect(page.said()).toStartWith(alone);
    expect(page.parts()).toHaveLength(2);
    expect(page.parts()[0]).toBe(part);
  });

  it("copy what each side said, the person's words as they wrote them", async () => {
    const runs = [message(1, null), message(2, 1, { message: null })];
    const page = await view(runs, {
      transcripts: { run_1: [said("Je cherche."), ...ACTS, said("Voilà.", "4")] },
    });
    const copied = page.propsOf(CopyButton).map(({ getValue }) => getValue?.());
    // The second one's person wrote nothing.
    expect(copied).toEqual(["Question 1", "Je cherche.\n\nVoilà.", "Réponse 2"]);
  });

  it("hold their place for the run a plain press opens, not for one opened in another tab", async () => {
    const page = await view([message(1, null), message(2, 1)]);
    const pick = spyOn(page.propsOf(ThreadScroller)[0]!.scroll, "pick");
    const links = page.links().slice(0, 2);
    expect(links.map(({ attributes }) => attributes.get("href"))).toEqual([
      traceOf("run_1"),
      agentPage("run_1"),
    ]);
    for (const link of links) {
      for (const held of ["metaKey", "ctrlKey", "shiftKey", "altKey"]) {
        propsOf(link).onClick({ button: 0, preventDefault() {}, [held]: true });
      }
    }
    expect(pick).not.toHaveBeenCalled();
    await page.follow("Run #1");
    expect(pick.mock.calls).toEqual([["run_1"]]);
  });

  it("holds a place for the words of a person, not where its agent takes no message", async () => {
    const places = async (takes: AgentListItem["message"]) => {
      const exchange = Promise.withResolvers<void>();
      const held = { run_1: new Promise(() => {}) };
      const page = await view([message(1, null), message(2, 1)], {
        exchange: exchange.promise,
        held,
      });
      const agents = [{ id: "@acme/reporter", message: takes }];
      page.queryClient.setQueryData(agentsKeys.list("org_1", "spc_a"), agents);
      await act(async () => exchange.resolve());
      await page.settle(1);
      return page.skeletons();
    };
    expect(await places(null)).toBeLessThan(await places({ required: false, attachments: false }));
  });

  it("are the agent's side alone, when nothing was said to it", async () => {
    const page = await view([message(1, null, TASK)]);
    expect(page.said()).toBe(`Message de l’agentRéponse 1Trace${ofRun(1)}`);
    expect(page.hrefs()).toEqual([traceOf("run_1")]);
  });

  it("open the Results from the line of their output, another run's by selecting that run", async () => {
    const output = {
      ...{ id: "5", turn_id: "t", kind: "step", type: "output", level: "info" },
      data: { output: { total_ttc: 42 } },
    };
    const page = await view([message(1, null), message(2, 1)], {
      transcripts: { run_1: [said("Fini.", "4"), output] },
    });
    expect(page.said()).toMatch(/Fini\.Sortie enregistrée/);
    expect(page.said()).not.toContain("total_ttc");
    expect(panelOf(page)).toBeNull();
    await page.press("Sortie enregistrée");
    await page.settle();
    expect(page.address()).toBe("PUSH run_1#results");
    expect(panelOf(page)).toMatchObject({ tab: "results", page: null });
  });

  it("are read once near the screen only, and say which run they are until then", async () => {
    const files = { file_counts: { input: 0, output: 1 } };
    const runs = [1, 2, 3, 4, 5].map((n) => message(n, n > 1 ? n - 1 : null, files));
    const page = await view(runs, { at: "run_3", near: [] });
    const read = () => page.reads.filter((each) => each !== "exchange");
    // Of the last one its detail alone, for its read state.
    expect(read()).toEqual(["run run_3", "transcript run_3", "run run_5", "files run_3"]);
    expect(page.questions()).toEqual(["Question 3"]);
    expect(page.said().match(/4,2 ssuccèsRun #\d/g)).toHaveLength(5);
    const drawn = page.parts();
    page.reads.length = 0;
    await page.comeNear("run_2");
    await page.settle();
    expect(read()).toEqual(["run run_2", "transcript run_2", "files run_2"]);
    expect(page.questions()).toEqual(["Question 2", "Question 3"]);
    expect(page.parts().every((part, at) => part === drawn[at])).toBe(true);
  });

  it("start the agent's words and its settled work on the column's edge, without an icon", async () => {
    const transcripts = { run_1: [said("J’ouvre le CRM"), ...ACTS, said("Réponse 1", "4")] };
    const page = await view([message(1, null)], { transcripts });
    expect(page.said()).toMatch(
      /Message de l’agentJ’ouvre le CRM1 action.*Message de l’agentRéponse 1/,
    );
    const drawn = page.elements();
    const icons = drawn
      .slice(drawn.findIndex(({ tagName }) => tagName === "ARTICLE"))
      .flatMap(
        ({ attributes }) => attributes.get("class")?.match(/lucide-(?:bot|sparkles)\b/) ?? [],
      );
    expect(icons).toEqual([]);
  });

  it("draw the same lines whichever run the page is of, none the platform wrote", async () => {
    const lines = [
      { ...said("Tu es un agent.", "0"), role: "system" },
      { ...said("## Launch", "1"), role: "user" },
      ...ACTS,
      said("Fini.", "4"),
    ];
    const drawn = [];
    for (const at of ["run_1", "run_2"]) {
      const page = await view([message(1, null), message(2, 1)], {
        at,
        transcripts: { run_1: lines, run_2: lines },
      });
      expect(page.said()).not.toMatch(/Instructions système|Message reçu par l’agent/);
      drawn.push(page.said());
    }
    expect(drawn[0]).toMatch(
      /Question 1.*1 action.*Fini\..*Question 2.*1 action.*Fini\.Trace4,2 ssuccèsRun #2/,
    );
    expect(drawn[1]).toBe(drawn[0]);
  });

  it("open an action in the panel, another run's by selecting that run", async () => {
    const page = await view([message(1, null), message(2, 1)], {
      transcripts: { run_1: [...ACTS, said("Fini.", "4")] },
    });
    await page.press("1 action");
    const [first] = page.parts();
    await page.press("crm__find");
    await page.settle();
    // It is read over the Trace of its run.
    expect(page.address()).toBe("PUSH run_1#trace");
    expect(page.said()).toContain("Question 2");
    expect(page.parts()[0]).toBe(first);
    const panel = panelOf(page)!;
    expect(panel.page).toEqual({ kind: "line", id: expect.any(String) });
    const line = () =>
      page.elements().find((at) => at.tagName === "BUTTON" && nameOf(at).includes("crm__find"))!;
    expect(line().attributes.get("aria-current")).toBe("true");
    await panel.close();
    expect(panelOf(page)).toBeNull();
    expect(line().attributes.has("aria-current")).toBe(false);
  });

  it("offer nothing the panel cannot open, on a run whose page does not open", async () => {
    const orphan = { ...TASK, packageId: null, file_counts: { input: 0, output: 2 } };
    const file = (id: string, name: string, download: boolean) =>
      fileFixture({
        id,
        name,
        purpose: "agent_output",
        runId: "run_1",
        capabilities: { metadata: true, download, preview: true, keep: false, delete: false },
      });
    const page = await view([message(1, null, orphan), message(2, 1)], {
      files: [file("file_a", "rapport.md", true), file("file_b", "secret.md", false)],
    });
    expect(page.said()).toMatch(/rapport\.md.*secret\.md.*Question 2/);
    const buttons = page.names();
    expect(buttons).toContain("Télécharger: rapport.md");
    expect(buttons.filter((name) => /Ouvrir|secret/.test(name))).toEqual([]);
  });

  it("end on one row each, there before the run is read: that it works, then who answered", async () => {
    const signed = { model_label: "Opus", model_connection_label: "Équipe" };
    const runs = [message(1, null, signed), message(2, 1, { ...signed, status: "running" })];
    const page = await view(runs, { near: [] });
    const rows = () => page.byTestId("turn-row");
    const working = () => page.byTestId("turn-status").length;
    expect([rows().length, working()]).toEqual([2, 1]);
    const [first, second] = rows();
    expect(first!.textContent).toBe(ofRun(1));
    expect(second!.textContent).toEndWith("en coursRun #2");
    await page.comeNear("run_1");
    await page.settle();
    expect(first!.textContent).toContain("Répondu par Opus · Connexion : Équipe");
    await page.moves(() => Object.assign(runs[1]!, { status: "success" }));
    expect(working()).toBe(0);
    expect(rows().map((row, at) => row === [first, second][at])).toEqual([true, true]);
    expect(second!.textContent).toContain("Répondu par Opus");
    const copies = rows()
      .flatMap(elementsOf)
      .filter((at) => nameOf(at) === "Copy");
    expect(copies).toHaveLength(2);
    // The way to each one's Trace, once it ended.
    const traces = (of: Page) =>
      of.links().flatMap(({ attributes }) => attributes.get("aria-label") ?? []);
    expect(traces(page)).toEqual(["Trace · Run #1", "Trace · Run #2"]);
    // Nothing said, nothing to copy; and it says which model failed.
    const failed = message(1, null, { ...signed, status: "failed", error: "x" });
    const mute = await view([failed], { transcripts: { run_1: ACTS } });
    expect(mute.said()).toContain("Échec avec Opus");
    // The person's own words alone.
    expect(mute.names().filter((name) => name === "Copy")).toHaveLength(1);
    expect(traces(mute)).toEqual(["Trace · Run #1"]);
  });

  it("say of a run that has written nothing yet that it starts, then thinks, not that it is empty", async () => {
    const run = [message(1, null, { status: "running" })];
    const ready = { id: "1", turn_id: "trn_1", kind: "step", type: "runtime_ready", level: "info" };
    for (const [entries, says] of [
      [[], "Démarrage…"],
      [[{ ...ready, data: {} }], "Réflexion en cours…"],
    ] as const) {
      const page = await view(run, { transcripts: { run_1: [...entries] } });
      const [status, ...more] = page.byTestId("turn-status");
      expect(more).toEqual([]);
      expect(status!.textContent).toContain(says);
      expect(page.said()).not.toContain("encore rien écrit");
    }
  });

  it("show that a run works on the line it is on, not in the row under it", async () => {
    const page = await view([message(1, null, { status: "running" })], {
      transcripts: { run_1: ACTS.slice(0, 1) },
    });
    const sparks = page.elements().filter((at) => at.attributes.get("class") === "spark");
    expect(sparks).toHaveLength(1);
    const [status] = page.byTestId("turn-status");
    expect(elementsOf(status!)).not.toContain(sparks[0]!);
    expect(status!.textContent).toContain("crm__find");
  });

  it("open one stream, for the run in progress", async () => {
    const above = [message(1, null), message(2, 1)];
    const going = message(3, 2, { status: "running" });
    expect((await view([...above, going])).streams).toEqual(["run_3"]);
    expect((await view(above)).streams).toEqual([]);
  });

  it("say a transcript that cannot be read, without hiding the others", async () => {
    const refused = () => {
      throw new ApiError("forbidden", "no", 403);
    };
    const page = await view([message(1, null), message(2, 1), message(3, 2)], {
      transcripts: { run_1: refused, run_2: [] },
    });
    expect(page.said()).toMatch(
      /Question 1.*Une erreur est survenue.*Réessayer.*Question 2.*Aucun transcript n’est conservé.*Réponse 3/,
    );
  });

  it.each(["read", "refused"])("draw what came of a run once its transcript is %s", async (end) => {
    const transcript = Promise.withResolvers<unknown>();
    const run = message(1, null, { file_counts: { input: 0, output: 1 } });
    const page = await view([run], {
      files: [fileFixture({ name: "bilan.pdf", runId: "run_1" })],
      transcripts: { run_1: () => transcript.promise },
    });
    expect(page.said()).toContain("Question 1");
    expect(page.said()).not.toContain("bilan.pdf");
    await act(async () =>
      end === "read"
        ? transcript.resolve({ data: [said("Réponse 1")], hasMore: false })
        : transcript.reject(new ApiError("forbidden", "no", 403)),
    );
    await page.settle();
    expect(page.said()).toMatch(
      end === "read" ? /Réponse 1.*bilan\.pdf/ : /Une erreur est survenue.*bilan\.pdf/,
    );
  });
});

describe("the side panel of the page", () => {
  const exchange = () => [message(1, null), message(2, 1)];
  const remembered = () => localStorage.getItem("appstrate:web:runPanel");
  const shows = (page: Page) => {
    const panel = panelOf(page);
    return panel && [panel.tab, panel.page?.kind ?? null];
  };

  it("opens on the Overview, or as its reader last left it", async () => {
    docked = true;
    const page = await view(exchange());
    expect(shows(page)).toEqual(["overview", null]);
    await panelOf(page)!.close();
    expect(panelOf(page)).toBeNull();
    expect(panelOf(await view(exchange()))).toBeNull();
    const again = await view(exchange());
    await again.press("Afficher les détails du run");
    expect(shows(again)).toEqual(["overview", null]);
    expect(shows(await view(exchange()))).toEqual(["overview", null]);
  });

  it("has one button, after the title and the page's actions, on a phone too", async () => {
    const inOrder = async () => {
      const page = await view(exchange(), { permissions: WRITER });
      await panelOf(page)?.close();
      return page
        .elements()
        .filter(({ tagName }) => tagName === "H1" || tagName === "BUTTON")
        .map(nameOf)
        .filter((name) => /^Run #2$|Relancer|Afficher les détails/.test(name));
    };
    expect(await inOrder()).toEqual(["Run #2", "Relancer", "Afficher les détails du run"]);
    docked = true;
    expect(await inOrder()).toEqual(["Run #2", "Relancer", "Afficher les détails du run"]);
  });

  it("opens on the tab an address names without that being its reader's choice", async () => {
    docked = true;
    await panelOf(await view(exchange()))!.close();
    const chosen = remembered();
    expect(chosen).not.toBeNull();
    const page = await view(exchange(), { rest: "?entry=1#trace" });
    expect(shows(page)).toEqual(["trace", "line"]);
    expect(remembered()).toBe(chosen);
    // Closed, nothing of the address would open it again.
    await panelOf(page)!.close();
    expect(page.address()).toBe("REPLACE run_2");
    expect(window.location.search).toBe("");
  });

  it("stays on its tab until it has slid out, and reads nothing of another", async () => {
    docked = true;
    const page = await view(exchange(), { rest: "#trace" });
    const before = page.reads.length;
    const gone = await slidesOut(page);
    await page.settle();
    expect(page.propsOf(RunTrace)).toHaveLength(1);
    expect(page.address()).toBe("POP run_2#trace");
    await gone();
    await page.settle();
    expect(page.propsOf(RunTrace)).toHaveLength(0);
    expect(page.address()).toBe("REPLACE run_2");
    expect(page.reads.slice(before)).toEqual([]);
  });

  it("leaves the address alone when it is opened again on its way out", async () => {
    docked = true;
    const page = await view(exchange(), { rest: "#trace" });
    const gone = await slidesOut(page);
    await page.go(`${agentPage("run_1")}#results`);
    await gone();
    expect(page.address()).toBe("PUSH run_1#results");
    expect(shows(page)).toEqual(["results", null]);
  });

  it("leaves the address alone when a link is followed on its way out", async () => {
    docked = true;
    const page = await view(exchange(), { rest: "#trace" });
    const gone = await slidesOut(page);
    // The page the link leads to is still loading: the router shows this one until then.
    const { location } = window;
    Object.assign(window, { location: { ...location, pathname: "/o/acme/s/spc_a/files" } });
    await gone();
    Object.assign(window, { location });
    expect(page.address()).toBe("POP run_2#trace");
  });

  it("goes to a tab again after Back, on the filter asked for", async () => {
    docked = true;
    const page = await view(exchange());
    for (let time = 0; time < 2; time += 1) {
      await panelOf(page)!.pick("trace");
      expect(page.address()).toBe("PUSH run_2#trace");
      await page.go(-1);
      expect(page.address()).toBe("POP run_2");
    }
    const { onSelectTab } = page.propsOf(RunSnapshotInspector)[0]!;
    await act(async () => onSelectTab("trace", "errors"));
    expect(page.address()).toBe("PUSH run_2#trace");
    expect(window.location.search).toBe("?traceFilter=errors");
  });

  it("goes nowhere for the tab it shows, though its address names it", async () => {
    docked = true;
    const page = await view(exchange(), { rest: "#overview" });
    await panelOf(page)!.pick("overview");
    expect(page.address()).toBe("POP run_2#overview");
  });

  it("is closed as a phone opens the page, unless its address names a tab", async () => {
    expect(panelOf(await view(exchange()))).toBeNull();
    const page = await view(exchange(), { rest: "#results" });
    expect(shows(page)).toEqual(["results", null]);
    // Another run chosen in the Journal is what the reader looks at.
    await page.go(agentPage("run_1"));
    expect(panelOf(page)).toBeNull();
    expect(remembered()).toBeNull();
  });

  it("stands as it will be while the run is read", async () => {
    docked = true;
    const held = () => ({ run_2: new Promise(() => {}) });
    const waiting = await view(exchange(), { held: held(), rest: "#results" });
    expect(shows(waiting)).toEqual(["results", null]);
    await panelOf(waiting)!.close();
    const closed = await view(exchange(), { held: held() });
    expect(panelOf(closed)).toBeNull();
    expect(closed.names()).toContain("Afficher les détails du run");
  });

  it("has the memory of the run read for it alone", async () => {
    const permissions = [...WRITER, "persistence:read"];
    const memory = (page: Page) => page.reads.filter((read) => read.startsWith("persistence"));
    const page = await view(exchange(), { permissions });
    expect(memory(page)).toEqual([]);
    await page.press("Afficher les détails du run");
    await page.settle();
    expect(memory(page).sort()).toEqual(["persistence memory", "persistence pinned"]);
  });

  it("leads from an output to the page of its call, over the Trace", async () => {
    docked = true;
    const recorded = [
      {
        ...said("", "4"),
        parts: [{ type: "tool_call", id: "c9", name: "output", arguments: { data: { n: 42 } } }],
      },
      {
        ...{ id: "5", turn_id: "t", kind: "step", type: "output", level: "info" },
        data: { output: { n: 42 } },
      },
      {
        ...said("", "6"),
        role: "tool",
        parts: [{ type: "tool_call_response", id: "c9", response: "ok", is_error: false }],
      },
    ];
    const page = await view([message(1, null)], {
      rest: "#results",
      transcripts: { run_1: recorded },
    });
    await page.follow("Voir le JSON");
    await page.settle();
    expect(page.address()).toBe("PUSH run_1#trace");
    expect(window.location.search).toBe("?entry=4%3A0");
    expect(shows(page)).toEqual(["trace", "line"]);
    await page.press("Retour : Trace");
    expect(shows(page)).toEqual(["trace", null]);
    await page.go(-1);
    expect(shows(page)).toEqual(["results", null]);
    // Closed there, its address names no tab: opened again, the panel shows no page.
    await page.follow("Voir le JSON");
    await panelOf(page)!.close();
    await page.settle();
    await page.press("Afficher les détails du run");
    expect(shows(page)).toEqual(["overview", null]);
  });

  it("keeps its tab on the run selected, whose name and marks follow", async () => {
    docked = true;
    const page = await view(exchange(), { rest: "#results" });
    await page.follow("Run #1");
    await page.settle();
    expect(page.address()).toBe("PUSH run_1#results");
    expect(shows(page)).toEqual(["results", null]);
    expect(page.propsOf(SidePanel)[0]!.subject).toMatchObject({
      props: {
        children: [
          { props: { agent: { label: "Rapport trimestriel" }, children: "Run #1" } },
          expect.anything(),
        ],
      },
    });
    // The way to its Trace is the page's own run's too.
    await page.follow("Trace");
    await page.settle();
    expect(page.address()).toBe("PUSH run_1#trace");
    expect(shows(page)).toEqual(["trace", null]);
  });

  it("stays over the page from run to run, until it is closed", async () => {
    docked = true;
    const page = await view(exchange());
    await act(async () => page.propsOf(SidePanel)[0]!.onEnlargedChange(true));
    await page.go(agentPage("run_1"));
    await page.settle();
    expect(page.propsOf(SidePanel)[0]!.enlarged).toBe(true);
    await panelOf(page)!.close();
    await page.press("Afficher les détails du run");
    expect(page.propsOf(SidePanel)[0]!.enlarged).toBe(false);
  });

  it("opens a file of the Journal over its tab", async () => {
    const files = [
      fileFixture({
        id: "file_out",
        name: "rapport.md",
        purpose: "agent_output",
        runId: "run_1",
        capabilities: { metadata: true, download: true, preview: true, keep: true, delete: true },
      }),
    ];
    const run = message(1, null, { file_counts: { input: 0, output: 1 } });
    const page = await view([run], { files });
    await page.press("Ouvrir: rapport.md");
    expect(panelOf(page)!.page).toMatchObject({ kind: "file", file: { id: "file_out" } });
    expect(page.address()).toBe("POP run_1");
  });
});

describe("an exchange with branches", () => {
  const branches = () => [message(1, null), message(2, 1), message(3, 2), message(4, 1)];

  it("opens the version chosen in place of the page, what is read and drawn kept", async () => {
    const page = await view(branches());
    expect(page.questions()).toEqual(["Question 1", "Question 4"]);
    expect(page.said()).toMatch(/Question 4.*2 \/ 2/);
    const [first] = page.parts();
    await page.press("Version précédente");
    await page.settle();
    expect(page.address()).toBe("REPLACE run_2");
    expect(page.said()).toMatch(
      /Question 1.*Question 2.*1 \/ 2.*Question 3.*Réponse 3Trace4,2 ssuccèsRun #3/,
    );
    expect(page.parts()[0]).toBe(first);
    expect(page.reads.filter((read) => read === "transcript run_1")).toHaveLength(1);
    await page.press("Version suivante");
    await page.settle();
    expect(page.address()).toBe("REPLACE run_4");
    expect(page.reads.filter((read) => read === "transcript run_4")).toHaveLength(1);
  });

  it("says where a run is missing, and why", async () => {
    const deleted = { previous_response_id: null, previous_run: null };
    const page = await view([message(1, null), message(3, 2, deleted)]);
    expect(page.said()).toMatch(/Question 1.*Run supprimé.*Question 3/);
    const unread = await view([message(3, 2, { previous_run: null })]);
    expect(unread.said()).toMatch(/Run que vous ne pouvez pas lire.*Question 3/);
  });

  it("shows the run alone and says so when the others cannot be read", async () => {
    const page = await view([message(1, null), message(2, 1)], { exchange: "failed" });
    expect(page.said()).toMatch(/n’ont pas pu être chargés.*Réessayer.*Réponse 2/);
    expect(page.said()).not.toMatch(/ne pouvez pas lire|supprimé/);
    expect(page.questions()).toEqual(["Question 2"]);
  });
});

describe("the person's side", () => {
  const asked = async (over: Partial<EnrichedRun>, permissions?: string[]) =>
    (await view([message(1, null, over)], permissions && { permissions })).said();

  it("is an inline run's prompt, or said to be kept no longer", async () => {
    const inline = { ...TASK, package_ephemeral: true, packageId: "@inline/x" };
    const said = await asked({ ...inline, inline_prompt: "Donne la météo" });
    expect(said).toContain("Donne la météo");
    expect(said).not.toContain("baleines");
    expect(await asked({ ...inline, inline_prompt: null })).toContain("n’est plus conservé");
  });

  it("is the message of an inline run that took one, not the instructions it runs by", async () => {
    const inline = { package_ephemeral: true, packageId: "@inline/x", inline_prompt: "Sois bref" };
    expect(await asked(inline)).toMatch(/^Question 1Message de l’agentRéponse 1/);
  });

  it("is its message alone, whatever its parameters are called", async () => {
    const input = { message: "Le paramètre", prompt: "L’autre", sujet: "Les baleines" };
    expect(await asked({ input })).toMatch(/^Question 1Message de l’agentRéponse 1/);
    expect(await asked({ message: null, input })).toMatch(/^Message de l’agentRéponse 1/);
  });

  it("has what an application says came before folded above it, apart, never copied with it", async () => {
    const reported_history = [
      { role: "user" as const, content: "Quel tarif ?" },
      { role: "assistant" as const, content: "**12 €**" },
    ];
    const page = await view([message(1, null, { reported_history })]);
    const line = "Échange rapporté par l’application · 2 messages";
    expect(page.said()).toBe(`${line}Question 1Message de l’agentRéponse 1Trace${ofRun(1)}`);
    expect(page.questions()).toEqual(["Question 1"]);
    await page.press(line);
    expect(page.said()).toStartWith(`${line}MessageQuel tarif ?Réponse**12 €**Question 1`);
    expect(page.questions()).toEqual(["Question 1"]);
    expect(page.propsOf(CopyButton)[0]!.getValue?.()).toBe("Question 1");
  });

  it("is said not to be shown to the reader's role, in the place of each", async () => {
    const over = { message: null, message_withheld: true, input: null };
    const runs = [message(1, null, over), message(2, 1, over)];
    const permissions = ["runs:read"];
    const withheld = await view([...runs, message(3, 2)], { permissions });
    expect(withheld.said()).toMatch(
      /Indisponible.*Réponse 1.*Run #1.*Indisponible.*Réponse 2.*Run #2.*Question 3.*Réponse 3/,
    );
    expect(withheld.said().match(/Indisponible/g)).toHaveLength(2);
  });

  it("is shown with what the reader's role does not show of it, in words true of each", async () => {
    const reader = {
      permissions: ["runs:read"],
      spaces: { role: { preset_role: "viewer", name: "viewer" } },
    };
    const refused = "Votre rôle (Lecteur) ne donne pas accès à";
    const history = message(1, null, { message_withheld: true });
    expect((await view([history], reader)).said()).toStartWith(
      `Question 1${refused} l’échange rapporté par l’application avant ce message.`,
    );
    const all = message(1, null, { message: null, message_withheld: true, input: null });
    expect((await view([all], reader)).said()).toStartWith(
      `${refused} ce qui a été dit à l’agent.`,
    );
  });

  it("says nothing of a role that hides no words", async () => {
    const permissions = ["runs:read"];
    expect(await asked({}, permissions)).toMatch(/^Question 1Message.*Réponse 1/);
    // Parameters withheld are said where they are read, in the Overview.
    expect(await asked({ message: null, input: null }, permissions)).toMatch(/^Message.*Réponse 1/);
  });

  it("says above the page's run too which run brought the result of an external tool", async () => {
    const call = { type: "tool_call", id: "c1", name: "ask", arguments: {}, client: true };
    const page = await view([message(1, null), message(2, 1, { client_tools: [] })], {
      transcripts: { run_1: [{ ...said(""), parts: [call] }] },
    });
    expect(page.said()).toContain("Résultat reçu au run #2");
  });
});

describe("what a run came to", () => {
  /** A file of a message, as its run recorded it. */
  const attached = (name: string, mime_type = "text/markdown") => ({
    uri: `appfile://file_0000000${name.charAt(0)}`,
    name,
    mime_type,
    size: 12,
  });
  const listedAs = (name: string) =>
    fileFixture({
      id: `file_0000000${name.charAt(0)}`,
      name,
      purpose: "user_upload",
      runId: null,
      capabilities: { metadata: true, download: true, preview: true, keep: false, delete: false },
    });

  it("shows the files given with the message and those published with the answer", async () => {
    const files = [
      listedAs("notes.md"),
      fileFixture({
        id: "file_out",
        name: "rapport.md",
        purpose: "agent_output",
        runId: "run_1",
        capabilities: { metadata: true, download: true, preview: true, keep: true, delete: true },
      }),
    ];
    const run = message(1, null, {
      message: { text: "Question 1", files: [attached("notes.md")] },
      file_counts: { input: 1, output: 1 },
    });
    const page = await view([run], { files });
    expect(page.said()).toMatch(/^notes\.mdQuestion 1.*Réponse 1.*rapport\.md/);
    expect(page.names()).toContain("Ouvrir: rapport.md");
    const refused = await view([run], { files, permissions: ["runs:read", "agents:read"] });
    expect(refused.reads).not.toContain("files run_1");
    expect(refused.said()).not.toContain("rapport.md");
    expect(refused.said()).toContain("Indisponible");
    // Its message says which files it came with, to who may not open them.
    expect(refused.said()).toStartWith("notes.mdQuestion 1");
    expect(refused.names().filter((name) => name.includes("notes.md"))).toEqual([]);
  });

  it("leaves the files of a run launched with parameters alone to its Trace", async () => {
    const input = { sujet: "Les baleines", notes: "appfile://file_0000000n" };
    const over = { message: null, input, file_counts: { input: 1, output: 0 } };
    const page = await view([message(1, null, over)], { files: [listedAs("notes.md")] });
    expect(page.said()).toMatch(/^Message de l’agentRéponse 1Trace/);
  });

  it("shows the files of a message in the order they were sent, then a field's under its name", async () => {
    // As the API lists them: the latest first.
    const files = ["d.md", "c.csv", "b.md", "a.md"].map(listedAs);
    const run = message(1, null, {
      message: { text: "Lis", files: [attached("a.md"), attached("b.md")] },
      input: {
        releve: "appfile://file_0000000c",
        // Sent inside the input itself: its name alone is kept.
        logo: "data:image/png;name=logo.png;base64,",
        ton: "Sobre",
      },
      context_files: ["appfile://file_0000000d"],
      file_counts: { input: 4, output: 0 },
    });
    const page = await view([run], { files });
    expect(page.said()).toStartWith("a.mdb.mdRelevec.csvLogologo.pngFichiers de contexted.mdLis");
  });

  it("shows the files of a message as it recorded them, until they are listed", async () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    const run = message(1, null, {
      message: { text: "Lis", files: [attached("a.md")] },
      input: { releve: "appfile://file_0000000c" },
      file_counts: { input: 2, output: 0 },
    });
    const page = await view([run], { files: ["c.csv", "a.md"].map(listedAs), filesHeld: promise });
    expect(page.said()).toStartWith("a.mdReleveLis");
    expect(page.skeletons()).toBe(1);
    await act(async () => resolve());
    await page.settle();
    expect(page.said()).toStartWith("a.mdRelevec.csvLis");
    expect(page.skeletons()).toBe(0);
  });

  it("opens no file of a message that the reader's own list does not have", async () => {
    // Who did not launch the run is told neither its name nor its type.
    const run = message(1, null, {
      message: { text: "Lis", files: [attached("file", "application/octet-stream")] },
      userId: "usr_other",
      file_counts: { input: 1, output: 0 },
    });
    const page = await view([run], { files: [] });
    expect(page.said()).toStartWith("fileLis");
    expect(page.names().filter((name) => /Ouvrir|Télécharger/.test(name))).toEqual([]);
  });

  it("says why it failed, or that it was stopped, under what was done", async () => {
    const failed = await view([message(1, null, { status: "failed", error: "Quota épuisé" })]);
    expect(failed.said()).toMatch(/Réponse 1.*échoué.*Quota épuisé/);
    const stopped = await view([message(1, null, { status: "cancelled", error: "x" })]);
    expect(stopped.said()).toMatch(/Réponse 1.*Annulé par l'utilisateur/);
  });

  it("says a failure once, whether or not its transcript closes on it", async () => {
    const step = (id: string, text: string) => ({
      id,
      turn_id: "t",
      kind: "step",
      type: "error",
      level: "error",
      data: { message: text },
    });
    const failed = message(1, null, { status: "failed", error: "Quota épuisé" });
    const text = async (transcript: unknown[]) =>
      (await view([failed], { transcripts: { run_1: transcript } })).said();
    const both = await text([
      step("0", "Outil perdu"),
      said("Je reprends"),
      step("2", "Quota épuisé"),
    ]);
    expect(both).toMatch(/Outil perdu.*Je reprends.*Quota épuisé/);
    expect(both.match(/Quota épuisé/g)).toHaveLength(1);
    // Nothing was done before it: its transcript is not said to be missing either.
    const alone = await text([step("1", "Quota épuisé")]);
    expect(alone.match(/Quota épuisé/g)).toHaveLength(1);
    expect(alone).not.toContain("Aucun transcript");
  });
});

describe("the read state", () => {
  it("reads the run shown once it is over, once", async () => {
    const messages = [message(1, null), message(2, 1, { status: "running" })];
    const page = await view(messages);
    expect(markedRead()).toEqual([]);
    await page.moves(() => Object.assign(messages[1]!, { status: "success", unread: true }));
    await page.moves(() => {});
    expect(markedRead()).toEqual(["run_2"]);
  });

  it("reads the last run of the branch too, once its exchange is, not one of another branch", async () => {
    const runs = [
      message(1, null, { status: "failed", error: "Quota épuisé" }),
      message(2, 1, { unread: true }),
      message(3, 1, { unread: true }),
      message(4, 3, { unread: true }),
    ];
    await view(runs, { at: "run_1" });
    // The one of the address by itself: its notice is not read with a later one.
    expect(markedRead().sort()).toEqual(["run_1", "run_4"]);
    await view(runs, { at: "run_2" });
    expect(markedRead()).toEqual(["run_2"]);
    await view(runs, { at: "run_1", exchange: "held" });
    expect(markedRead()).toEqual(["run_1"]);
  });
});

describe("what is read again as a run ends", () => {
  it("is the page's own run, never those above it, which ended", async () => {
    const messages = [message(1, null), message(2, 1), message(3, 2, { status: "running" })];
    const page = await view(messages);
    page.reads.length = 0;
    await page.moves(() => Object.assign(messages[2]!, { status: "success" }));
    expect(page.reads.filter((read) => read.startsWith("run "))).toEqual(["run run_3"]);
  });

  it("is the one that waits, until it is answered", async () => {
    const waits = asking({ question: question({ can_answer: true }) }, 1, null);
    const page = await view([waits, message(2, 1)]);
    for (const again of [1, 0]) {
      page.reads.length = 0;
      await page.moves(() => Object.assign(waits, settled));
      expect(page.reads.filter((read) => read === "run run_1")).toHaveLength(again);
    }
  });

  it("is the one that goes on under the page's, told by its frame", async () => {
    const next = message(2, 1, { status: "running" });
    const page = await view([message(1, null), next], { at: "run_1" });
    expect(page.streams).toEqual(["run_2"]);
    Object.assign(next, { status: "success", model_label: "Opus" });
    await act(async () =>
      handleSSEMessage(
        page.queryClient,
        { schedule() {}, dispose() {} },
        "org_1",
        JSON.stringify({ ...ENDED, id: "run_2", previousResponseId: "run_1" }),
      ),
    );
    await page.settle();
    expect(page.said()).toMatch(/Réponse 2.*Répondu par Opus/);
  });

  it("is not the run that asked, read for its questions while it is off screen", async () => {
    const page = await view([asking(settled), message(2, 1, { message: null })], {
      transcripts: { run_1: ASKS, run_2: ANSWERS },
      near: [],
    });
    expect(page.said()).toContain("Quel format ?PDFPar Alice");
    expect(page.reads.filter((read) => read.endsWith("run_1"))).toEqual(["run run_1"]);
    page.reads.length = 0;
    await page.moves(() => {});
    expect(page.reads).not.toContain("run run_1");
  });
});

describe("where a thread opens", () => {
  it("is its own space in « Tous les espaces », a run it continues unreadable or not", async () => {
    const page = await view([message(2, 1, { previous_run: null })], { space: "all" });
    expect(page.questions()).toEqual(["Question 2"]);
    expect(page.reads).not.toContain("run run_1");
  });

  it("is the chat for a chat message: its run alone, and the way there", async () => {
    const chat = { message_session_id: "chs_1" };
    const page = await view([message(1, null, chat), message(2, 1, chat)]);
    expect(page.reads).not.toContain("exchange");
    expect(page.parts()).toHaveLength(1);
    // Nothing is said of the one it continues.
    expect(page.said()).toBe(`Message de l’agentRéponse 2Trace${ofRun(2)}`);
    expect(page.hrefs()).toContain("/o/acme/s/all/chat/chs_1");
  });
});

describe("the page of a chat message's run", () => {
  const CHAT = { message_session_id: "chs_1" };
  const sent = (...parts: object[]) => ({ ...said("", "1"), role: "user", parts });
  const text = (content: string) => ({ type: "text", content });
  const file = (name: string) => ({
    type: "file",
    uri: `appfile://file_${name.replace(/\W/g, "_")}`,
    mime_type: "text/csv",
    name,
    size: 12,
    spaceId: "spc_a",
  });
  const reprompt = (reason: string) => ({
    ...{ id: "2", turn_id: "t", kind: "step", type: "reprompt", level: "info" },
    data: { reason },
  });
  const open = (transcript: unknown[], over: Partial<EnrichedRun> = {}, shown = {}) =>
    view([message(1, null, { ...CHAT, ...over })], {
      transcripts: { run_1: transcript },
      ...shown,
    });
  const REPLY = said("Voilà.", "3");
  const SAYS = `Message de l’agentVoilà.Trace${ofRun(1)}`;

  it("says what the person asked, its files first and in their order, off the transcript alone", async () => {
    const page = await open([
      sent(file("ventes.csv"), text("Compare\nles deux"), file("achats.csv")),
      REPLY,
    ]);
    expect(page.said()).toBe(`ventes.csvachats.csvCompare\nles deux${SAYS}`);
    expect([...page.reads].sort()).toEqual(["run run_1", "transcript run_1"]);
    await page.press("Ouvrir: achats.csv");
    expect(panelOf(page)!.page).toEqual({
      kind: "file",
      file: { id: "file_achats_csv", name: "achats.csv", spaceId: "spc_a" },
    });
  });

  it("shows an image it was sent, to who may read it", async () => {
    const image = { ...file("plan.png"), mime_type: "image/png", size: 5_000_000 };
    const shown = async (options = {}) =>
      (await open([sent(image, file("ventes.csv")), REPLY], {}, options))
        .propsOf(StoredFileThumbnail)
        .map(({ mime }) => mime);
    expect(await shown()).toEqual(["image/png"]);
    expect(await shown({ permissions: ["runs:read", "agents:read"] })).toEqual([]);
  });

  it("names its files to who may not read them, without opening them", async () => {
    const permissions = ["runs:read", "agents:read"];
    const page = await open([sent(file("ventes.csv")), REPLY], {}, { permissions });
    expect(page.said()).toBe(`ventes.csv${SAYS}`);
    expect(page.names().filter((name) => name.includes("ventes.csv"))).toEqual([]);
    const titles = page.elements().map(({ attributes }) => attributes.get("title"));
    expect(titles).toContain("Votre rôle ne donne pas accès aux fichiers de Atelier.");
  });

  it("draws the agent and the skill a message names as the chat does, never the launch text", async () => {
    const launch = {
      type: "agent_launch",
      name: "run-bilan",
      title: "Bilan",
      instructions: "SECRET",
    };
    const words = text(":agent[Bilan]{name=run-bilan} de mai, ton :skill[Sobre]{name=@acme/sobre}");
    const page = await open([sent(words, launch), REPLY]);
    expect(page.said()).toBe(`Bilan de mai, ton Sobre${SAYS}`);
    expect(page.byTestId("reference-chip").map((chip) => chip.textContent)).toEqual([
      "Bilan",
      "Sobre",
    ]);
  });

  describe("an agent it names", () => {
    // An icon loads as it is first drawn, which `settle` does not wait for.
    beforeAll(() => Promise.all([dynamicIconImports["chart-bar"](), dynamicIconImports.mail()]));

    const agent = (name: string, icon: string | null) => ({
      ...{ name, title: "Bilan", description: "", packageId: "@acme/bilan", spaceId: "spc_a" },
      ...{ icon, color: null, integrations: [] },
    });
    const words = text(":agent[Bilan]{name=run-bilan} puis :agent[Autre]{name=run-autre}");
    const may = {
      permissions: ["runs:read", "chat:read", "chat:write", "mcp:read"],
      commands: () => [agent("run-bilan", "lucide:chart-bar")],
    };
    /** The glyph of each chip. */
    const glyphs = (page: Awaited<ReturnType<typeof open>>) =>
      page.byTestId("reference-chip").map(
        (chip) =>
          elementsOf(chip)
            .map((at) => /lucide-(bot|chart-bar|mail)/.exec(at.attributes.get("class") ?? "")?.[1])
            .find(Boolean) ?? null,
      );
    const ofCommands = (reads: string[]) => reads.filter((read) => read.startsWith("commands"));

    it("is drawn by its own tile, the commands read once and for it alone", async () => {
      const page = await open([sent(words), REPLY], {}, may);
      expect(glyphs(page)).toEqual(["chart-bar", "bot"]);
      expect(ofCommands(page.reads)).toEqual(["commands null"]);
      // Neither a message that names none, nor a reader who does not write in the chat.
      for (const { reads } of [
        await open([sent(text("Bonjour")), REPLY], {}, may),
        await open([sent(words), REPLY]),
      ]) {
        expect(reads.filter((read) => /^(commands|conversation)/.test(read))).toEqual([]);
      }
    });

    it("follows a package write, as in the chat, whose reading it shares", async () => {
      let icon = "lucide:chart-bar";
      const commands = () => [agent("run-bilan", icon)];
      const page = await open([sent(words), REPLY], {}, { ...may, commands });
      icon = "lucide:mail";
      await act(() => page.queryClient.invalidateQueries({ queryKey: ["packages"] }));
      await page.settle();
      expect(glyphs(page)).toEqual(["mail", "bot"]);
      expect(
        page.queryClient.getQueryData(["packages", "chat-commands", "org_1", null]),
      ).toBeDefined();
    });

    it("is the one of the space its conversation is limited to, for who may write there", async () => {
      const commands = (spaceId: string | null) => [
        agent("run-bilan", spaceId === "spc_b" ? "lucide:mail" : "lucide:chart-bar"),
      ];
      const limited = { ...may, commands, limitedTo: "spc_b" };
      const page = await open([sent(words), REPLY], {}, limited);
      expect(glyphs(page)).toEqual(["mail", "bot"]);
      expect(ofCommands(page.reads)).toEqual(["commands spc_b"]);
      const reader = { ...limited, elsewhere: ["runs:read", "chat:read"] };
      expect(ofCommands((await open([sent(words), REPLY], {}, reader)).reads)).toEqual([]);
    });
  });

  it("says it to a reader of no agent, the assistant's included", async () => {
    for (const over of [{}, { of_assistant: true }]) {
      const page = await open([sent(text("Bonjour")), REPLY], over, { permissions: ["runs:read"] });
      expect(page.said()).toBe(`Bonjour${SAYS}`);
    }
  });

  it.each(["runs_ended", "proposal_answered"])(
    "has nothing on the person's side when the platform opened it (%s)",
    async (reason) => {
      const page = await open([reprompt(reason), REPLY]);
      expect(page.said()).toBe(SAYS);
      expect(page.skeletons()).toBe(0);
    },
  );

  it("says the connection a card resumed it on, not the words the card sent", async () => {
    const resumed = { type: "integration_resumed", packageId: "@acme/gmail", name: "Gmail" };
    const page = await open([sent(resumed, text("Go on.")), REPLY]);
    expect(page.said()).toBe(`Gmail connectée${SAYS}`);
  });

  it("opens on the answer given to an agent, or to the assistant", async () => {
    const toAgent = {
      ...{ type: "agent_answer", runId: "run_9", agent: "Bilan" },
      questions: [{ question: "Quel format ?" }],
      reply: { answers: [{ text: "PDF" }] },
    };
    expect((await open([sent(toAgent), REPLY])).said()).toBe(`Quel format ?PDF${SAYS}`);

    const given = {
      ...said("", "1"),
      role: "tool",
      parts: [
        {
          ...{ type: "tool_call_response", id: "c1", name: "ask_user", is_error: false },
          response: { answers: [{ text: "Word" }] },
        },
      ],
    };
    const page = await open([given, reprompt("question_answered"), REPLY]);
    expect(page.said()).toMatch(/^Word.*Message de l’agentVoilà\.Trace4,2 ssuccèsRun #1/);
  });

  it("answered by a message, says that message", async () => {
    const given = {
      ...said("", "1"),
      role: "tool",
      parts: [
        {
          ...{ type: "tool_call_response", id: "c1", name: "ask_user", is_error: false },
          response: { in_message: true },
        },
      ],
    };
    const page = await open([given, { ...sent(text("En PDF")), id: "2" }, REPLY]);
    expect(page.said()).toBe(`En PDF${SAYS}`);
  });

  it("holds a place for the words until its transcript says whether there are any", async () => {
    const transcripts = { run_1: () => new Promise(() => {}) };
    const places = (await open([], {}, { transcripts })).skeletons();
    const wordless = (await view([message(1, null, TASK)], { transcripts })).skeletons();
    expect(places).toBeGreaterThan(wordless);
  });

  it("holds none for a transcript that cannot be read", async () => {
    const refused = () => {
      throw FORBIDDEN;
    };
    const page = await open([], {}, { transcripts: { run_1: refused } });
    expect(page.skeletons()).toBe(0);
    expect(page.said()).toContain("Une erreur est survenue");
  });

  it("goes without starting: its assistant thinks from the first moment", async () => {
    const running = { status: "running" } as const;
    const page = await open([sent(text("Bonjour"))], running);
    const [status] = page.byTestId("turn-status");
    expect(status!.textContent).toContain("Réflexion en cours…");
    expect(page.said()).toStartWith("Bonjour");
  });
});

const ASKED = [{ question: "Quel format ?", choices: [{ label: "PDF" }, { label: "Word" }] }];
const question = (over: object = {}) => ({
  asked: { call_id: "c1", questions: ASKED },
  answer: null,
  awaiting: "user",
  can_answer: false,
  can_abandon: false,
  ...over,
});
/** Run `n`, which asks. */
const asking = (over: object = {}, n = 1, after: number | null = null) =>
  message(n, after, {
    status: "input_required",
    question: question(),
    ...over,
  } as Partial<EnrichedRun>);
/** The step naming the call its run ended on: `c1` of the entry `entry_id`. */
const askedStep = (id: string, entry_id: string) => ({
  id,
  turn_id: "trn_1",
  kind: "step",
  type: "question_asked",
  level: "info",
  data: { entry_id, tool_call_id: "c1" },
});
/** The transcript of a run that asks, then of the one its answer opens. */
const ASKS = [
  said("Je m’en occupe."),
  {
    ...said("", "2"),
    parts: [
      {
        type: "tool_call",
        id: "c1",
        name: "ask_user",
        arguments: { questions: ASKED },
        question: true,
      },
    ],
  },
  askedStep("3", "2"),
];
const answered = (response: object) => ({
  ...said(""),
  role: "tool",
  parts: [{ type: "tool_call_response", id: "c1", name: "ask_user", response, is_error: false }],
});
const ANSWERS = [answered({ answers: [{ choices: ["PDF"] }] }), said("Réponse 2", "2")];
const settled = {
  answered: true,
  answered_by_run_id: "run_2",
  question: question({ awaiting: null, answer: { answers: [{ choices: ["PDF"] }] } }),
};

describe("a question", () => {
  /** What the cards of the questions say, and what they are filled with once out of use. */
  const cards = (page: Page) =>
    page.byTestId("run-question").map((at) => {
      const within = elementsOf(at);
      const controls = within.filter(({ tagName }) => ["BUTTON", "TEXTAREA"].includes(tagName));
      return {
        says: at.textContent,
        taken: within
          .filter(({ tagName }) => tagName === "LABEL")
          .filter((label) =>
            elementsOf(label).some((node) => node.attributes.get("aria-checked") === "true"),
          )
          .map(({ textContent }) => textContent),
        inUse: controls.filter((node) => !node.attributes.has("disabled")).length,
      };
    });
  const NOTE =
    "C’est l’agent qui a écrit cette question. N’y répondez jamais par un mot de passe, une clé ou un code.";
  const FORM = `L’agent pose une questionQuel format ?PDFWord${NOTE}`;
  const BUTTONS = "RépondrePasserAbandonner";
  const CARD = { says: FORM + BUTTONS, taken: ["PDF"], inUse: 0 };
  const transcripts = { run_1: ASKS, run_2: ANSWERS };

  it.each(["spc_a", "all"] as const)(
    "ends the run that asked, its answer opening the next (%s), each run read once",
    async (space) => {
      const page = await view([asking(settled), message(2, 1, { message: null })], {
        space,
        transcripts,
      });
      expect(cards(page)).toEqual([CARD]);
      expect(page.said()).toMatch(
        /Question 1.*Je m’en occupe\..*Quel format \?PDFWord.*question poséeRun #1.*Quel format \?PDFPar Alice.*Réponse 2.*Run #2/,
      );
      // Out of a space, the page's own run is first read to know which it is in.
      const located = space === "all" ? ["run run_2"] : [];
      expect([...page.reads].sort()).toEqual([
        "exchange",
        "run run_1",
        "run run_2",
        ...located,
        "transcript run_1",
        "transcript run_2",
      ]);
    },
  );

  it("answered by a message, has it open the next run, and nothing more said", async () => {
    const inMessage = question({ awaiting: null, answer: { in_message: true } });
    const page = await view([asking({ ...settled, question: inMessage }), message(2, 1)], {
      transcripts: { run_1: ASKS, run_2: [answered({ in_message: true }), said("Bien.", "2")] },
    });
    expect(cards(page)).toEqual([{ ...CARD, taken: [] }]);
    expect(page.said()).toMatch(
      /Run #1[^Q]*Question 2Message de l’agentBien\.Trace4,2 ssuccèsRun #2/,
    );
  });

  it("answered with a message beside it, has the next run open on both", async () => {
    const page = await view([asking(settled), message(2, 1)], { transcripts });
    expect(page.said()).toMatch(/Run #1.*Quel format \?PDFPar AliceQuestion 2.*Réponse 2/);
  });

  it("answered twice, has the versions under the answer", async () => {
    const again = message(3, 1, { message: null });
    const page = await view([asking(settled), message(2, 1, { message: null }), again], {
      transcripts: { ...transcripts, run_3: [answered({ skipped: true }), said("Réponse 3", "2")] },
    });
    expect(cards(page)).toEqual([CARD]);
    expect(page.said()).toMatch(
      /Passé, sans réponse\.Par Alice2 \/ 2.*Réponse 3Trace4,2 ssuccèsRun #3/,
    );
    await page.press("Version précédente");
    await page.settle();
    expect(page.address()).toBe("REPLACE run_2");
    expect(page.said()).toMatch(
      /Quel format \?PDFPar Alice1 \/ 2.*Réponse 2Trace4,2 ssuccèsRun #2/,
    );
  });

  it("of an inline run, does not have its prompt said again with the answer", async () => {
    const inline = {
      package_ephemeral: true,
      packageId: "@inline/x",
      inline_prompt: "Range tout",
      message: null,
    };
    const runs = [asking({ ...settled, ...inline }), message(2, 1, inline)];
    const waits = await view(runs, {
      transcripts: { ...transcripts, run_2: () => new Promise(() => {}) },
    });
    expect(waits.said()).toMatch(/Range tout.*PDFWord.*Abandonner[^P]*$/);
    expect(waits.said().match(/Range tout/g)).toHaveLength(1);
    expect(waits.skeletons()).toBeGreaterThan(0);
    const page = await view(runs, { transcripts });
    expect(page.said().match(/Range tout/g)).toHaveLength(1);
    expect(page.said()).toMatch(/Range tout.*Quel format \?PDFPar Alice.*Réponse 2/);
  });

  it("whose run is not there leaves its answer to open the next", async () => {
    const deleted = { previous_response_id: null, previous_run: null, message: null };
    const answers = [{ choices: ["PDF", "Word"], text: "en A4" }, {}];
    const page = await view([message(2, 1, deleted)], {
      transcripts: { run_2: [answered({ answers }), said("Réponse 2", "2")] },
    });
    expect(page.said()).toMatch(/^Run supprimé.*PDF, Worden A4Sans réponsePar Alice.*Réponse 2/);
  });

  it("answered by a run its reader is not told of, says so", async () => {
    const unknown = {
      answered: true,
      answered_by_run_id: null,
      question: question({ awaiting: null }),
    };
    const transcripts = { run_1: ASKS };
    const elsewhere = await view([asking(unknown)], { transcripts });
    const says = (who: string) => [{ says: FORM + who + BUTTONS, taken: [], inUse: 0 }];
    expect(cards(elsewhere)).toEqual(says("Répondu dans un run que vous ne pouvez pas lire"));
    // Only the chat answers the assistant.
    const assistant = await view([asking({ ...unknown, of_assistant: true })], { transcripts });
    expect(cards(assistant)).toEqual(says("Répondu dans une conversation avec l’assistant"));
  });

  it("gives who is expected the form, and tells anyone else who that is", async () => {
    const transcripts = { run_1: ASKS };
    const expected = await view([asking({ question: question({ can_answer: true }) })], {
      transcripts,
    });
    expect(expected.names().filter((name) => name === "Répondre")).toHaveLength(1);
    expect(expected.names()).toContain("Passer");
    expect(expected.said()).toContain("N’y répondez jamais par un mot de passe");
    const other = await view([asking({ userId: "usr_other" })], { transcripts });
    expect(cards(other)).toEqual([
      { says: `${FORM}C’est à Alice d’y répondre.${BUTTONS}`, taken: [], inUse: 0 },
    ]);
  });

  it("keeps what is being written with its version", async () => {
    const free = { asked: { call_id: "c1", questions: [{ question: "Quel nom ?" }] } };
    const waits = asking({ question: question({ ...free, can_answer: true }) }, 2, 1);
    const page = await view([message(1, null), waits, message(3, 1)], { at: "run_2" });
    await page.type("factures.pdf", page.area());
    await page.press("Version suivante");
    await page.settle();
    expect(page.address()).toBe("REPLACE run_3");
    await page.press("Version précédente");
    await page.settle();
    expect(page.written()).toEqual(["factures.pdf"]);
  });

  it("refused by the platform, was never asked: no card, no line", async () => {
    const [words, call] = ASKS;
    const content = [{ type: "text", text: "Too many questions" }];
    const refused = {
      type: "tool_call_response",
      id: "c1",
      response: { content },
      is_error: true,
    };
    const refusal = { ...said("", "3"), role: "tool", parts: [refused] };
    const page = await view([message(1, null)], {
      transcripts: { run_1: [words, call, refusal, said("Je choisis.", "4")] },
    });
    expect(cards(page)).toEqual([]);
    expect(page.said()).toBe(
      `Question 1Message de l’agentJe m’en occupe.Message de l’agentJe choisis.Trace${ofRun(1)}`,
    );
  });

  it("whose refusal was lost, was never asked: no card, no line", async () => {
    const [words, call] = ASKS;
    const page = await view([message(1, null)], {
      transcripts: { run_1: [words, call, said("Je choisis.", "4")] },
    });
    expect(cards(page)).toEqual([]);
    expect(page.said()).toBe(
      `Question 1Message de l’agentJe m’en occupe.Message de l’agentJe choisis.Trace${ofRun(1)}`,
    );
  });

  it("keeps its card when its run ends before the last entries are read", async () => {
    const encoder = new TextEncoder();
    let stream: ReadableStreamDefaultController<Uint8Array>;
    const run = message(1, null, { status: "running" });
    const page = await view([run], {
      transcripts: { run_1: ASKS.slice(0, 2) },
      stream: () =>
        new Response(
          new ReadableStream<Uint8Array>({ start: (opened) => void (stream = opened) }),
          {
            headers: { "Content-Type": "text/event-stream" },
          },
        ),
    });
    const [card] = page.byTestId("run-question");
    expect(card).toBeDefined();
    await page.moves(() =>
      Object.assign(run, asking({ question: question({ can_answer: true }) })),
    );
    expect(page.byTestId("run-question")[0] === card).toBe(true);
    expect(page.names()).toContain("Passer");
    await act(async () => {
      const last = `event: entry\ndata: ${JSON.stringify(ASKS[2])}\n\nevent: end\ndata: {}\n\n`;
      stream.enqueue(encoder.encode(last));
      stream.close();
    });
    await page.settle();
    expect(page.byTestId("run-question")[0] === card).toBe(true);
    expect(cards(page)).toHaveLength(1);
  });

  it("asked beside one whose refusal was lost, is the one card", async () => {
    const [words, call, asked] = ASKS;
    const page = await view([asking({ question: question({ can_answer: true }) })], {
      transcripts: { run_1: [words, { ...call, id: "1.5" }, call, asked] },
    });
    expect(cards(page)).toHaveLength(1);
  });
});

describe("going to another run of the exchange by its link", () => {
  const free = { asked: { call_id: "c1", questions: [{ question: "Quel nom ?" }] } };
  const runs = () => [
    message(1, null),
    asking({ question: question({ ...free, can_answer: true }) }, 2, 1),
    message(3, 1),
  ];

  it.each(["spc_a", "all"] as const)(
    "keeps the page (%s): its parts, what was read, what is being written",
    async (space) => {
      const page = await view(runs(), { at: "run_2", space, near: [] });
      const opening = page.waits();
      await page.type("factures.pdf", page.area());
      const [first] = page.parts();

      await page.follow("Run #1");
      expect(page.parts()[0] === first).toBe(true);
      await page.settle();
      expect(page.address()).toBe("PUSH run_1");
      // The side of the answer being written.
      expect(page.questions()).toEqual(["Question 1", "Question 2"]);

      await page.press("Version suivante");
      expect(page.parts()[0] === first).toBe(true);
      await page.settle();
      expect(page.address()).toBe("REPLACE run_3");
      expect(page.said()).toMatch(/Réponse 1.*Réponse 3/);
      expect(page.parts()[0] === first).toBe(true);

      await page.press("Version précédente");
      await page.settle();
      expect(page.written()).toEqual(["factures.pdf"]);
      expect(page.waits()).toBe(opening);
      expect(page.reads.filter((read) => read === "transcript run_1")).toHaveLength(1);
      expect(page.reads.filter((read) => read === "exchange")).toHaveLength(1);
    },
  );

  it("ends on the page's own refusal when it cannot be read", async () => {
    const page = await view(runs(), {
      at: "run_1",
      unread: { run_3: FORBIDDEN },
    });
    await page.follow("Run #3");
    await page.settle();
    expect(page.address()).toBe("PUSH run_3");
    expect(page.parts()).toEqual([]);
    expect(page.text()).toContain("Élément introuvable ou inaccessible.");
  });
});

/** The runs list the reader came from, which holds `rows`. */
const listed = (page: Page, ...rows: EnrichedRun[]) => {
  const key = [...paginatedRunsKeys.inSpace("org_1", "spc_a"), "a list"];
  page.queryClient.setQueryData(key, {
    pages: [{ object: "list", data: rows, total: rows.length, hasMore: false }],
    pageParams: [0],
  });
  return () => page.queryClient.getQueryState(key)!.isInvalidated;
};

describe("a run on screen", () => {
  it("stands until the one gone to is read, a list's row of it included", async () => {
    const page = await view([message(1, null), message(2, 1), message(3, 2)], {
      at: "run_1",
      near: [],
    });
    listed(page, message(2, 1));
    const before = page.said();
    await page.follow("Run #2");
    expect(page.said()).toBe(before);
    await page.settle();
    expect(page.said()).toMatch(/Réponse 1.*Run #1.*Réponse 2.*Run #2/);
  });

  it.each([
    ["ended", "its exchange", { start: "run", at: "exchange" }],
    ["ended", "itself", { start: "run", at: "exchange" }],
    ["goes", "itself", { start: "end", at: "run" }],
  ] as const)(
    "opens where it stays, from a list's row that says it goes: it %s, first read %s",
    async (state, first, { start, at }) => {
      const reads = {
        run: Promise.withResolvers<void>(),
        exchange: Promise.withResolvers<void>(),
      };
      const goes = message(1, null, { status: "running" });
      const elsewhere = message(9, null, { runOrigin: "remote" });
      const page = await view(
        state === "goes" ? [goes, elsewhere] : [message(1, null), message(2, 1), elsewhere],
        { held: { run_1: reads.run.promise }, exchange: reads.exchange.promise },
      );
      listed(page, goes);
      await page.go(agentPage("run_1"));
      const order =
        first === "itself" ? (["run", "exchange"] as const) : (["exchange", "run"] as const);
      for (const [index, read] of order.entries()) {
        expect(page.propsOf(ThreadSkeleton)).toHaveLength(1);
        reads[read].resolve();
        await page.settle(1 - index);
        if (read === at) break;
      }
      const scroller = { runId: "run_1", start };
      expect(page.propsOf(ThreadSkeleton)).toEqual([]);
      expect(page.propsOf(ThreadScroller)[0]).toMatchObject(scroller);
      reads.run.resolve();
      reads.exchange.resolve();
      await page.settle();
      expect(page.propsOf(ThreadScroller)[0]).toMatchObject(scroller);
      expect(page.parts()).toHaveLength(state === "goes" ? 1 : 2);
    },
  );

  it.each(["spc_a", "all"] as const)(
    "outlives a read that fails (%s), with what is being written, never one that is refused",
    async (space) => {
      const unread: Record<string, Error> = {};
      const waits = asking({ question: question({ can_answer: true }) });
      const page = await view([waits], { space, unread, transcripts: { run_1: ASKS } });
      await page.type("En A4", page.area());
      for (const failure of [new ApiError("internal_error", "no", 502), new TypeError("network")]) {
        await page.moves(() => void (unread.run_1 = failure));
        expect(page.written()).toEqual(["En A4"]);
      }
      await page.moves(() => void (unread.run_1 = FORBIDDEN));
      expect(page.parts().length).toBe(0);
      expect(page.text()).toContain("Élément introuvable ou inaccessible.");
    },
  );
});

describe("what the page holds of the run shown", () => {
  it("leaves with it: a message refused is not said under another branch", async () => {
    const page = await view([message(1, null), message(2, 1), message(3, 1)], {
      permissions: WRITER,
      post: () => {
        throw new ApiError("rate_limited", "no", 429);
      },
    });
    await page.type("Et là ?", page.area());
    await page.submit();
    await page.settle();
    expect(page.text()).toContain("Trop de requêtes");
    await page.press("Version précédente");
    await page.settle();
    expect(page.address()).toBe("REPLACE run_2");
    expect(page.text()).not.toContain("Trop de requêtes");
    expect(page.written()).toEqual(["Et là ?"]);
  });

  it("leaves with it: the connections a re-run asked for, and which of its results was shown", async () => {
    docked = true;
    const results = { final_message: "Fini.", result: { output: { total_ttc: 42 } } };
    const task = { ...TASK, ...results };
    const page = await view([message(1, null, task), message(2, 1, task)], {
      permissions: WRITER,
      post: () => {
        throw new ApiError("missing_integration_connection", "no", 409);
      },
    });
    const refused = () =>
      page.propsOf(RunLaunchRecovery).some(({ launcher }) => launcher.refusal !== null);
    const resultsOf = (id: string) => `${agentPage(id)}#results`;
    await page.go(resultsOf("run_2"));
    await page.settle();
    await page.press("Sortie structurée");
    expect(page.text()).toContain("total_ttc");
    await page.press("Relancer");
    await page.settle();
    expect(page.propsOf(RunModal).map(({ open }) => open)).toEqual([true]);
    await act(async () => page.propsOf(RunModal)[0]!.onSubmit({}));
    await page.settle();
    expect(refused()).toBe(true);
    await page.go(resultsOf("run_1"));
    await page.settle();
    expect(page.names()).toContain("Sortie structurée");
    expect(page.text()).not.toContain("total_ttc");
    expect(refused()).toBe(false);
    expect(page.propsOf(RunModal)).toEqual([]);
  });

  it("is told of each file the next run publishes, however many the one before had", async () => {
    const published = (id: string) => ({
      id,
      turn_id: "t",
      kind: "step",
      type: "file_published",
      level: "info",
      data: { name: `${id}.md` },
    });
    const files = { file_counts: { input: 0, output: 2 } };
    const next = message(2, 1, { status: "running" });
    const page = await view([message(1, null, files), next], {
      at: "run_1",
      near: [],
      transcripts: { run_1: [published("1"), published("2")], run_2: [said("Je cherche")] },
      stream: () =>
        new Response(`event: entry\ndata: ${JSON.stringify(published("9"))}\n\n`, {
          headers: { "Content-Type": "text/event-stream" },
        }),
    });
    // As a launch leaves it.
    page.queryClient.setQueryData(detailOf("run_2"), next);
    page.reads.length = 0;
    await page.follow("Run #2");
    await page.settle();
    expect(page.said()).toContain("9.md");
    // Read again for the file.
    expect(page.reads.filter((read) => read === "run run_2")).toHaveLength(1);
  });
});

describe("going on from the Journal", () => {
  it.each(["spc_a", "all"] as const)(
    "takes an answer to its run (%s): the parts on screen stay, none is read again",
    async (space) => {
      const runs = [asking({ question: question({ can_answer: true }) })];
      const next = message(2, 1, { message: null, status: "running" });
      const page = await view(runs, {
        space,
        transcripts: { run_1: ASKS, run_2: [ANSWERS[0]] },
        post: () => {
          Object.assign(runs[0]!, settled);
          runs.push(next);
          return launched(next);
        },
      });
      const [part] = page.parts();
      const opening = page.waits();
      const before = page.reads.length;
      await page.press("Passer");
      expect(page.skeletons()).toBe(0);
      expect(await page.settle()).toBe(0);
      expect(page.address()).toBe("REPLACE run_2");
      expect(page.parts()).toHaveLength(2);
      expect(page.parts()[0]).toBe(part);
      expect(page.waits()).toBe(opening);
      expect(page.reads.filter((read) => read === "transcript run_1")).toHaveLength(1);
      // Its detail says that it was answered.
      expect(page.reads.slice(before).filter((read) => read === "run run_1")).toHaveLength(1);
      expect(page.said()).toMatch(
        /Quel format \?PDFWord.*Run #1.*Quel format \?PDFPar Alice.*Run #2/,
      );
    },
  );

  it("takes the answer to a question asked under the page's run", async () => {
    const waits = asking({ question: question({ can_answer: true }) }, 2, 1);
    const page = await view([message(1, null), waits], {
      at: "run_1",
      transcripts: { run_2: ASKS },
      post: () => launched(message(3, 2, { message: null })),
    });
    await page.press("Passer");
    await page.settle();
    expect(page.address()).toBe("REPLACE run_3");
    expect(page.parts()).toHaveLength(3);
  });

  it("sends a message from its box, which stays while the run goes", async () => {
    const runs = [message(1, null), message(2, 1)];
    const sent: unknown[] = [];
    const page = await view(runs, {
      permissions: WRITER,
      post: (path, { body }) => {
        sent.push([path, body]);
        const next = message(3, 2, { status: "running" });
        runs.push(next);
        return launched(next);
      },
    });
    const [part] = page.parts();
    const field = page.area();
    await page.type("Question 3", field);
    // What the launch tells the page it was sent from is drawn before the next page comes.
    notifyManager.setScheduler((notify) => notify());
    try {
      await page.submit();
    } finally {
      notifyManager.setScheduler(defaultScheduler);
    }
    expect(await page.settle()).toBe(0);
    expect(sent).toMatchObject([
      [
        "/api/agents/{scope}/{name}/run",
        { message: { text: "Question 3" }, previous_response_id: "run_2" },
      ],
    ]);
    expect(page.address()).toBe("REPLACE run_3");
    // The run it was sent from stays above.
    expect(page.said()).toMatch(/^Question 1.*Run #1.*Question 2.*Run #2.*Question 3.*Run #3/);
    expect(page.parts()[0]).toBe(part);
    expect(page.area()).toBe(field);
    expect(page.written()).toEqual([""]);
    expect(page.queryClient.getQueryData(detailOf("run_3"))).toBeDefined();
  });

  it("leaves a reader who went elsewhere meanwhile where they are", async () => {
    for (const run of [asking({ question: question({ can_answer: true }) }), message(1, null)]) {
      const answer = Promise.withResolvers<void>();
      const next = message(2, 1);
      const page = await view([run], {
        permissions: WRITER,
        post: () => answer.promise.then(() => launched(next)),
      });
      if (run.question) await page.press("Passer");
      else {
        await page.type("Question 2", page.area());
        await page.submit();
      }
      await page.go("/o/acme/s/spc_a/dashboard");
      answer.resolve();
      await page.settle();
      expect(page.address()).toBe("PUSH dashboard");
      // Its page would open drawn.
      expect(page.queryClient.getQueryData(detailOf("run_2"))).toBeDefined();
    }
  });

  it("has no box where a message cannot follow", async () => {
    const boxed = async (runs: EnrichedRun[], shown: Parameters<typeof view>[1] = {}) =>
      (await view(runs, { permissions: WRITER, ...shown })).byTestId("exchange-message").length > 0;
    expect(await boxed([message(1, null)])).toBe(true);
    const no = { can_message: false };
    const elsewhere: [EnrichedRun[], Parameters<typeof view>[1]?][] = [
      [[message(1, null, no)]],
      [[asking(no)]],
      [[message(1, null)], { permissions: ["runs:read", "agents:read"] }],
      // The last run of the exchange says it, whichever the page is of.
      [[message(1, null), message(2, 1, no)], { at: "run_1" }],
    ];
    for (const [runs, shown] of elsewhere) expect(await boxed(runs, shown)).toBe(false);
    expect(await boxed([message(1, null, no), message(2, 1)], { at: "run_1" })).toBe(true);
  });
});

describe("the message box", () => {
  /** The box while `page` does something: the same one all along. */
  const boxOf = (page: Page) => page.byTestId("exchange-message")[0];
  const sending = (page: Page) =>
    !elementsOf(boxOf(page)!)
      .find(({ tagName }) => tagName === "BUTTON")!
      .attributes.has("disabled");
  const field = (page: Page) =>
    elementsOf(boxOf(page)!).find(({ tagName }) => tagName === "TEXTAREA")!;
  const note = (page: Page) => boxOf(page)!.textContent;
  /** What its main action is called. */
  const action = (page: Page) =>
    nameOf(elementsOf(boxOf(page)!).find(({ attributes }) => attributes.get("type") === "submit")!);
  /** The key, in the field; `page.submit` is the button. */
  const enter = (page: Page) =>
    act(async () => {
      const { onKeyDown } = propsOf(field(page)) as unknown as {
        onKeyDown: (event: object) => void;
      };
      onKeyDown({ nativeEvent: { key: "Enter" }, preventDefault() {} });
    });
  /** Its button, where a question's form is drawn too. */
  const submitBox = (page: Page) =>
    page.submit(
      1,
      page
        .elements()
        .filter(({ tagName }) => tagName === "FORM")
        .indexOf(boxOf(page)!),
    );
  const MOVED = "La conversation a changé pendant que vous écriviez.";
  const CLOSED = "Ce run ne prend plus de message. Votre texte reste ici.";

  it("stands under the last run of the thread, which it follows, whichever the page is of", async () => {
    const runs = [message(1, null), message(2, 1)];
    const sent: unknown[] = [];
    const page = await view(runs, {
      at: "run_1",
      permissions: WRITER,
      post: (_path, { body }) => {
        sent.push(body.previous_response_id);
        const next = message(3, 2, { status: "running" });
        runs.push(next);
        return launched(next);
      },
    });
    expect(note(page)).toBe("");
    expect(action(page)).toBe("Envoyer");
    await page.type("Question 3", page.area());
    expect(sending(page)).toBe(true);
    await page.submit();
    await page.settle();
    expect(sent).toEqual(["run_2"]);
    // The page goes to the new run.
    expect(page.address()).toBe("REPLACE run_3");
    expect(page.questions()).toEqual(["Question 1", "Question 2", "Question 3"]);
  });

  describe("keeps to the side being read while something is written", () => {
    /** The page of run 1, which runs 2 then 3 go on from, all drawn; what was sent, and after which run. */
    const reading = async (last = message(3, 2), held: Record<string, Promise<unknown>> = {}) => {
      const runs = [message(1, null), message(2, 1), last];
      const sent: unknown[] = [];
      const page = await view(runs, {
        at: "run_1",
        permissions: WRITER,
        held,
        transcripts: last.question ? { run_3: ASKS } : {},
        post: (path, { params, body }) => {
          sent.push(body.previous_response_id ?? [path, params.path]);
          return new Promise(() => {});
        },
      });
      /** Runs `[n, the one it continues]`, found by one read. */
      const arrive = (...rows: [number, number][]) =>
        page.moves(() => void runs.push(...rows.map(([n, after]) => message(n, after))));
      return { ...page, runs, sent, arrive };
    };

    it.each<[string, [number, number][][], string, string]>([
      ["a run beside it", [[[4, 2]]], "run_3", "run_4"],
      ["a run after it", [[[4, 3]]], "run_4", "run_4"],
      ["a second run after its end", [[[4, 3]], [[5, 3]]], "run_4", "run_5"],
      [
        "two runs after its end, in one read",
        [
          [
            [4, 3],
            [5, 3],
          ],
        ],
        "run_5",
        "run_5",
      ],
      ["runs on both", [[[4, 2]], [[5, 3]], [[6, 4]], [[7, 3]]], "run_5", "run_7"],
    ])("%s: the message goes after its last run", async (_what, reads, written, unwritten) => {
      for (const [draft, after] of [
        ["Et là ?", written],
        ["  ", unwritten],
      ] as const) {
        const page = await reading();
        await page.type(draft, field(page));
        for (const rows of reads) await page.arrive(...rows);
        await page.type("Et là ?", field(page));
        await page.submit();
        expect(page.sent).toEqual([after]);
      }
    });

    it("until it is erased", async () => {
      const page = await reading();
      await page.type("Et là ?", field(page));
      await page.arrive([4, 2]);
      expect(page.questions()).toEqual(["Question 1", "Question 2", "Question 3"]);
      await page.type("", field(page));
      await page.settle();
      expect(page.questions()).toEqual(["Question 1", "Question 2", "Question 4"]);
    });

    it.each(["read again", "forgotten"])(
      "with the Trace shown meanwhile, the runs %s then",
      async (how) => {
        const page = await reading();
        await page.type("Et là ?", field(page));
        await page.go(traceOf("run_1"));
        await page.settle();
        page.runs.push(message(4, 2));
        const of = { queryKey: runExchangeKeys.all };
        if (how === "forgotten") page.queryClient.removeQueries(of);
        else await act(() => page.queryClient.refetchQueries({ ...of, type: "all" }));
        await page.go(agentPage("run_1"));
        await page.settle();
        expect(page.questions()).toEqual(["Question 1", "Question 2", "Question 3"]);
        await page.submit();
        expect(page.sent).toEqual(["run_3"]);
      },
    );

    it("unless its reader goes to a run that is not on it, whose side is then kept", async () => {
      const page = await reading();
      await page.type("Et là ?", field(page));
      await page.arrive([4, 2]);
      await page.follow("Run #2");
      await page.settle();
      expect(page.questions()).toEqual(["Question 1", "Question 2", "Question 3"]);
      await page.press("Version suivante");
      await page.settle();
      expect(page.address()).toBe("REPLACE run_4");
      expect(page.written()).toEqual(["Et là ?"]);
      await page.arrive([5, 3]);
      await page.follow("Run #1");
      await page.settle();
      expect(page.questions()).toEqual(["Question 1", "Question 2", "Question 4"]);
      await page.submit();
      expect(page.sent).toEqual(["run_4"]);
    });

    type Reading = Awaited<ReturnType<typeof reading>>;
    const mute = (n: number, after: number) => message(n, after, { can_message: false });
    const without = (page: Reading, ...ids: string[]) =>
      page.moves(() => {
        for (const id of ids)
          page.runs.splice(
            page.runs.findIndex((run) => run.id === id),
            1,
          );
      });
    const toTrace = async (page: Reading) => {
      await page.go(traceOf("run_1"));
      await page.settle();
    };
    const toJournal = async (page: Reading) => {
      await page.go(agentPage("run_1"));
      await page.settle();
    };
    /** Nothing leaves by the key; the button names run `n`, and sends after it. */
    const asksFor = async (page: Reading, n: number) => {
      expect(note(page)).toContain(MOVED);
      expect(action(page)).toBe(`Envoyer après le run #${n}`);
      await enter(page);
      expect(page.sent).toEqual([]);
      expect(page.written()).toEqual(["Et là ?"]);
      await page.submit();
      expect(page.sent).toEqual([`run_${n}`]);
    };

    it.each<[string, (page: Reading) => Promise<unknown>, number]>([
      ["gone on from", (page) => page.arrive([4, 3]), 4],
      [
        "deleted beside another branch",
        async (page) => {
          await page.arrive([4, 2]);
          await without(page, "run_3");
        },
        4,
      ],
      ["deleted, the one above it left", (page) => without(page, "run_3"), 2],
      [
        "deleted, then the next one too",
        async (page) => {
          await page.arrive([4, 2]);
          await without(page, "run_3");
          await without(page, "run_4");
        },
        2,
      ],
      [
        "deleted, a run then going on from the other",
        async (page) => {
          await without(page, "run_3");
          await page.arrive([4, 2]);
        },
        4,
      ],
      [
        "deleted, its reader then on another run of the branch",
        async (page) => {
          await without(page, "run_3");
          await page.follow("Run #2");
          await page.settle();
        },
        2,
      ],
      [
        "deleted, its reader then on another tab and back",
        async (page) => {
          await without(page, "run_3");
          await toTrace(page);
          await toJournal(page);
        },
        2,
      ],
      [
        "deleted while its reader is on another tab",
        async (page) => {
          await toTrace(page);
          page.runs.splice(2, 1);
          const { queryClient } = page;
          await act(() =>
            queryClient.refetchQueries({ queryKey: runExchangeKeys.all, type: "all" }),
          );
          await toJournal(page);
        },
        2,
      ],
    ])("unless its last run is %s: a click then sends", async (_what, change, after) => {
      const page = await reading();
      await page.type("Et là ?", field(page));
      await change(page);
      await asksFor(page, after);
    });

    it.each<[string, (page: Reading) => Promise<unknown>, number]>([
      [
        "its reader chooses another version",
        async (page) => {
          await page.arrive([4, 2]);
          await page.follow("Run #2");
          await page.settle();
          await page.press("Version suivante");
          await page.settle();
        },
        4,
      ],
      [
        "its reader leaves a run that takes none for another version",
        async (page) => {
          await page.arrive([4, 2]);
          await page.moves(() => void page.runs.push(mute(5, 3)));
          expect(note(page)).toContain(CLOSED);
          await page.press("Version suivante");
          await page.settle();
        },
        4,
      ],
      [
        "its reader chooses a version after it moved",
        async (page) => {
          await page.arrive([4, 2], [5, 2]);
          await without(page, "run_3");
          expect(note(page)).toContain(MOVED);
          await page.press("Version précédente");
          await page.settle();
        },
        4,
      ],
      [
        "it is erased, then written again",
        async (page) => {
          await without(page, "run_3");
          await page.type(" ", field(page));
          await page.type("Et là ?", field(page));
        },
        2,
      ],
      [
        "nothing was written as its last run was deleted",
        async (page) => {
          await page.type("", field(page));
          await without(page, "run_3");
          await page.type("Et là ?", field(page));
        },
        2,
      ],
    ])("and leaves by the key when %s", async (_what, change, after) => {
      const page = await reading();
      await page.type("Et là ?", field(page));
      await change(page);
      expect(note(page)).not.toContain(MOVED);
      expect(action(page)).toBe("Envoyer");
      await enter(page);
      expect(page.sent).toEqual([`run_${after}`]);
    });

    it("says nothing of the run it launches, drawn before its launch is answered", async () => {
      const page = await reading();
      await page.type("Et là ?", field(page));
      await page.submit();
      await page.arrive([4, 3]);
      expect(page.questions()).toContain("Question 4");
      expect(note(page)).not.toContain(MOVED);
      expect(action(page)).toBe("Envoyer");
    });

    it("asks for no click when its reader answered the card meanwhile, until another run follows", async () => {
      const asks = asking({ question: question({ can_answer: true }) });
      const runs = [asks];
      const answer = Promise.withResolvers<unknown>();
      const page = await view(runs, {
        permissions: WRITER,
        transcripts: { run_1: ASKS },
        post: () => answer.promise,
      });
      await page.type("Et là ?", field(page));
      await page.press("Passer");
      const next = message(2, 1);
      // Its frame may come before the launch is answered.
      await page.moves(() => {
        Object.assign(asks, settled);
        runs.push(next);
      });
      await act(async () => answer.resolve(launched(next)));
      await page.settle();
      expect(page.address()).toBe("REPLACE run_2");
      expect(page.written().slice(-1)).toEqual(["Et là ?"]);
      expect(action(page)).toBe("Envoyer");
      await page.moves(() => void runs.push(message(3, 2)));
      expect(note(page)).toContain(MOVED);
      expect(action(page)).toBe("Envoyer après le run #3");
    });

    it("asks for the click before it answers a question that took the place of its last run", async () => {
      const page = await reading();
      await page.type("Oui, envoie", field(page));
      const asks = asking({ question: question({ can_answer: true }) }, 4, 2);
      await page.moves(() => void page.runs.splice(2, 1, asks));
      expect(note(page)).toContain(MOVED);
      expect(action(page)).toBe("Envoyer après le run #4");
      await enter(page);
      expect(page.sent).toEqual([]);
      await submitBox(page);
      expect(page.sent).toEqual(["run_4"]);
    });

    it("asks for no click for the message after the one that moved", async () => {
      const runs = [message(1, null), message(2, 1), message(3, 2)];
      const sent: unknown[] = [];
      const page = await view(runs, {
        at: "run_1",
        permissions: WRITER,
        post: (_path, { body }) => {
          sent.push(body.previous_response_id);
          const next = message(3 + sent.length, 2);
          runs.push(next);
          return launched(next);
        },
      });
      await page.type("Et là ?", field(page));
      await page.moves(() => void runs.splice(2, 1));
      expect(note(page)).toContain(MOVED);
      await page.submit();
      await page.settle();
      await page.type("Et après ?", field(page));
      expect(note(page)).not.toContain(MOVED);
      await enter(page);
      expect(sent).toEqual(["run_2", "run_4"]);
    });

    it("unless no message may follow its last run: it waits where one may", async () => {
      const page = await reading();
      await page.type("Et là ?", field(page));
      await page.moves(() => void page.runs.push(mute(4, 3)));
      // Nowhere else to go.
      expect(page.questions()).toEqual(["Question 1", "Question 2", "Question 3", "Question 4"]);
      expect(page.written()).toEqual(["Et là ?"]);
      expect(note(page)).toContain(CLOSED);
      expect(sending(page)).toBe(false);
      await page.arrive([5, 2]);
      expect(page.questions()).toEqual(["Question 1", "Question 2", "Question 5"]);
      expect(page.written()).toEqual(["Et là ?"]);
      await page.arrive([6, 4]);
      await asksFor(page, 5);
    });

    it("until its last run, once read, says that no message may follow", async () => {
      const read = Promise.withResolvers<void>();
      const page = await reading(message(3, 2), { run_4: read.promise });
      await page.type("Et là ?", field(page));
      page.runs.push(mute(4, 3));
      const { queryClient } = page;
      const exchange = { queryKey: runExchangeKeys.all };
      await act(() => queryClient.invalidateQueries(exchange));
      page.runs.push(message(5, 2));
      await act(() => queryClient.invalidateQueries(exchange));
      await page.settle(1);
      expect(page.said()).toContain("Run #4");
      expect(sending(page)).toBe(false);
      read.resolve();
      await page.settle();
      await asksFor(page, 5);
    });

    it("without its last run read again for it", async () => {
      const page = await reading();
      await page.queryClient.invalidateQueries({ queryKey: runKeys.all, refetchType: "none" });
      page.reads.length = 0;
      await page.type("E", field(page));
      await page.settle();
      expect(page.reads).toEqual([]);
    });

    it("while its reader is on another of its runs, until the one it launched is read", async () => {
      const answer = Promise.withResolvers<void>();
      const runs = [message(1, null), message(2, 1), message(3, 2)];
      const page = await view(runs, {
        at: "run_1",
        permissions: WRITER,
        post: async () => {
          await answer.promise;
          const next = message(5, 3, { status: "running" });
          runs.push(next);
          return launched(next);
        },
      });
      await page.type("Question 5", page.area());
      await page.moves(() => void runs.push(message(4, 2)));
      await page.submit();
      await page.follow("Run #2");
      await page.settle();
      answer.resolve();
      await page.settle();
      expect(page.address()).toBe("PUSH run_2");
      expect(page.written()).toEqual([""]);
      expect(page.questions()).toEqual(["Question 1", "Question 2", "Question 3", "Question 5"]);
      expect(note(page)).toContain("L’agent travaille");
      expect(page.reads).not.toContain("run run_4");
    });

    it("to the run it launched, the other side never read meanwhile", async () => {
      const runs = [message(1, null), message(2, 1), message(3, 2)];
      const page = await view(runs, {
        at: "run_1",
        permissions: WRITER,
        post: () => {
          const next = message(5, 3, { status: "running" });
          runs.push(next);
          return launched(next);
        },
      });
      await page.type("Question 5", page.area());
      await page.moves(() => void runs.push(message(4, 2)));
      await page.submit();
      await page.settle();
      expect(page.address()).toBe("REPLACE run_5");
      expect(page.written()).toEqual([""]);
      expect(page.reads).not.toContain("run run_4");
      // Nothing is written any more: that run deleted, the side it was on is held no longer.
      await page.go(agentPage("run_3"));
      await page.settle();
      await page.moves(() => void runs.pop());
      await page.go(agentPage("run_1"));
      await page.settle();
      expect(page.questions()).toEqual(["Question 1", "Question 2", "Question 4"]);
    });

    describe("on the card of the question it ends on", () => {
      const waiting = () => reading(asking({ question: question({ can_answer: true }) }, 3, 2));

      it("the answer goes to the run that asks", async () => {
        const page = await waiting();
        await page.type("En A4", page.area());
        await page.arrive([4, 2]);
        expect(page.written()).toEqual(["En A4", ""]);
        await page.submit();
        expect(page.sent).toEqual([["/api/runs/{id}/answer", { id: "run_3" }]]);
      });

      it("the answer goes there though no message may", async () => {
        const over = { question: question({ can_answer: true }), can_message: false };
        const page = await reading(asking(over, 3, 2));
        await page.type("En A4", page.area());
        await page.arrive([4, 2]);
        expect(page.written()).toEqual(["En A4"]);
      });

      it("not for an answer that says nothing", async () => {
        const page = await waiting();
        await page.type("  ", page.area());
        await page.arrive([4, 2]);
        expect(page.byTestId("run-question")).toHaveLength(0);
      });

      it("not for one kept for another side", async () => {
        const page = await waiting();
        await page.type("En A4", page.area());
        await page.arrive([4, 2]);
        await page.press("Version suivante");
        await page.settle();
        await page.follow("Run #1");
        await page.settle();
        await page.arrive([5, 3]);
        expect(page.questions()).toEqual(["Question 1", "Question 2", "Question 3", "Question 5"]);
      });

      it.each<[string, object, [number, number][]]>([
        [
          "answered",
          settled,
          [
            [4, 3],
            [5, 2],
          ],
        ],
        ["abandoned", { status: "cancelled", question: null }, [[5, 2]]],
      ])("not once it is %s elsewhere", async (_how, over, rows) => {
        const page = await waiting();
        await page.type("En A4", page.area());
        Object.assign(page.runs[2]!, over);
        await page.arrive(...rows);
        expect(page.questions()).toEqual(["Question 1", "Question 2", "Question 5"]);
        expect(page.reads).not.toContain("run run_4");
      });
    });
  });

  it("draws again what is written in, and nothing else, at each character", async () => {
    const page = await view(
      [
        asking(settled),
        message(2, 1, { message: null }),
        asking({ question: question({ can_answer: true }) }, 3, 2),
      ],
      {
        permissions: WRITER,
        transcripts: { run_1: ASKS, run_2: ANSWERS, run_3: ASKS },
      },
    );
    // What a component draws is given new props each time it is drawn: a part, its row.
    const given = () => ({ parts: page.propsOf(TurnFooter), cards: page.propsOf(QuestionForm) });
    const [settledCard, card, box] = page
      .elements()
      .filter(({ tagName }) => tagName === "TEXTAREA");
    expect(settledCard!.attributes.has("disabled")).toBe(true);
    for (const [area, redrawn] of [
      [box, [false, false]],
      [card, [false, true]],
    ] as const) {
      await page.type("E", area);
      for (const text of ["En", "En ", "En A4"]) {
        const before = given();
        await page.type(text, area);
        const after = given();
        expect(after.parts.map((props, at) => props !== before.parts[at])).toEqual([
          false,
          false,
          false,
        ]);
        expect(after.cards.map((props, at) => props !== before.cards[at])).toEqual([...redrawn]);
      }
    }
    expect(page.written().slice(1)).toEqual(["En A4", "En A4"]);
  });

  it("has the part of the last run alone drawn again as that run goes", async () => {
    const going = message(3, 2, { status: "pending" });
    const page = await view([message(1, null), message(2, 1), going], {
      at: "run_1",
      permissions: WRITER,
    });
    const frame = { ...ENDED, id: "run_3", previousResponseId: "run_2", status: "running" };
    for (const startedAt of [null, "2026-12-28T10:00:00.000Z"]) {
      const before = page.propsOf(TurnFooter);
      await act(async () =>
        handleSSEMessage(
          page.queryClient,
          { schedule() {}, dispose() {} },
          "org_1",
          JSON.stringify({ ...frame, startedAt }),
        ),
      );
      await page.settle();
      const after = page.propsOf(TurnFooter);
      expect(after.map((props, at) => props !== before[at])).toEqual([false, false, true]);
    }
  });

  it("stays at a click on another run, whatever is being read", async () => {
    const page = await view([message(1, null), message(2, 1)], {
      permissions: WRITER,
    });
    const box = boxOf(page);
    await page.type("Et là ?", page.area());
    for (const run of ["Run #1", "Run #2"]) {
      await page.follow(run);
      expect(boxOf(page) === box).toBe(true);
      await page.settle();
      expect(boxOf(page) === box).toBe(true);
      expect(page.written()).toEqual(["Et là ?"]);
    }
  });

  it("answers the question the last run waits on, and stays until the next one ends", async () => {
    const runs = [asking({ question: question({ can_answer: true }) })];
    const answer = Promise.withResolvers<void>();
    const sent: unknown[] = [];
    const page = await view(runs, {
      transcripts: { run_1: ASKS },
      permissions: WRITER,
      post: async (_path, { body }) => {
        sent.push(body);
        await answer.promise;
        const next = message(2, 1, { status: "running" });
        Object.assign(runs[0]!, settled);
        runs.push(next);
        return launched(next);
      },
    });
    const box = boxOf(page);
    const area = elementsOf(box!).find(({ tagName }) => tagName === "TEXTAREA")!;
    expect(area.attributes.get("placeholder")).toBe("Répondre à la question…");
    await page.type("En PDF", area);
    await submitBox(page);
    expect(sent).toEqual([{ message: { text: "En PDF" }, previous_response_id: "run_1" }]);
    expect(boxOf(page) === box).toBe(true);
    answer.resolve();
    await page.settle();
    expect(page.address()).toBe("REPLACE run_2");
    expect(boxOf(page) === box).toBe(true);
    expect(box!.textContent).toContain("L’agent travaille");
    // The run that asked is read again: its question stays drawn, out of use.
    expect(page.reads.filter((read) => read === "run run_1")).toHaveLength(2);
    const buttons = elementsOf(page.byTestId("run-question")[0]!).filter(
      ({ tagName }) => tagName === "BUTTON",
    );
    expect(buttons.length).toBeGreaterThan(0);
    expect(buttons.every(({ attributes }) => attributes.has("disabled"))).toBe(true);
    await page.type("Merci", area);
    expect(sending(page)).toBe(false);
    await page.moves(() => Object.assign(runs[1]!, { status: "success" }));
    expect(boxOf(page) === box).toBe(true);
    expect(sending(page)).toBe(true);
  });

  it("answers the question the last run waits on from the page of another", async () => {
    const waits = asking({ question: question({ can_answer: true }) }, 3, 2);
    const sent: unknown[] = [];
    const page = await view([message(1, null), message(2, 1), waits], {
      at: "run_1",
      permissions: WRITER,
      transcripts: { run_3: ASKS },
      post: (_path, { body }) => {
        sent.push(body);
        return new Promise(() => {});
      },
    });
    expect(field(page).attributes.get("placeholder")).toBe("Répondre à la question…");
    await page.type("En PDF", field(page));
    await enter(page);
    expect(sent).toEqual([{ message: { text: "En PDF" }, previous_response_id: "run_3" }]);
  });

  it("stays from the send to the end of the run it launched, which then says whether it does", async () => {
    const next = message(2, 1, { status: "running" });
    const runs = [message(1, null)];
    const page = await view(runs, {
      permissions: WRITER,
      post: () => {
        runs.push(next);
        return launched(next);
      },
    });
    const box = boxOf(page);
    await page.type("Question 2", page.area());
    await page.submit();
    await page.settle();
    expect(page.address()).toBe("REPLACE run_2");
    // It is as the one it continues, until it is read.
    expect(page.queryClient.getQueryData(detailOf("run_2"))).toHaveProperty("can_message", true);
    expect(page.reads).not.toContain("run run_2");
    expect(boxOf(page) === box).toBe(true);
    await page.moves(() => Object.assign(next, { status: "success" }));
    expect(page.queryClient.getQueryData(detailOf("run_2"))).toHaveProperty("can_message", true);
    expect(boxOf(page) === box).toBe(true);
    await page.moves(() => Object.assign(next, { can_message: false }));
    expect(boxOf(page)).toBeUndefined();
  });

  it.each([
    ["a message", false, true],
    ["an answer", true, true],
    ["an answer, where no message may follow", true, false],
  ])(
    "is as it was for who comes back while the run launched by %s goes",
    async (_by, asks, may) => {
      const over = { question: question({ can_answer: true }), can_message: may };
      const first = asks ? asking(over) : message(1, null);
      const runs = [first];
      const page = await view(runs, {
        permissions: WRITER,
        transcripts: { run_1: asks ? ASKS : [said("Réponse 1")] },
        post: () => {
          const next = message(2, 1, { status: "running", can_message: may });
          if (asks) Object.assign(first, settled);
          runs.push(next);
          return launched(next);
        },
      });
      if (asks) await page.press("Passer");
      else {
        await page.type("Question 2", page.area());
        await page.submit();
      }
      await page.settle();
      expect(page.address()).toBe("REPLACE run_2");
      const writes = () => elementsOf(boxOf(page)!).find(({ tagName }) => tagName === "TEXTAREA");
      if (may) await page.type("Et là ?", writes());
      const elsewhere = [`${agentPage("run_2")}#trace`, "/o/acme/s/spc_a/runs"];
      for (const [at, away] of elsewhere.entries()) {
        await page.go(away);
        await page.settle();
        // Beside a tab of the panel the Journal stays; another page takes its place.
        expect(!!boxOf(page)).toBe(at === 0 && may);
        await page.go(agentPage("run_2"));
        await page.settle();
        expect(!!boxOf(page)).toBe(may);
        if (!may) continue;
        expect(propsOf(writes()!)).toHaveProperty("value", "Et là ?");
        expect(sending(page)).toBe(false);
      }
      expect(page.reads).not.toContain("run run_2");
    },
  );

  it.each([[["run_1", "run_2", "run_3"]], [[]]])(
    "follows what the API says of a last run that is not the page's own (near the screen: %p)",
    async (near) => {
      const last = message(3, 2, { can_message: false });
      const runs = [message(1, null), message(2, 1), last];
      const page = await view(runs, { at: "run_2", permissions: WRITER, near });
      expect(boxOf(page)).toBeUndefined();
      for (const can_message of [true, false]) {
        page.reads.length = 0;
        await page.moves(() => Object.assign(last, { can_message }));
        expect(!!boxOf(page)).toBe(can_message);
        // The one before the page's, settled, is not read again.
        const read = page.reads.filter((each) => each.startsWith("run "));
        expect(read.sort()).toEqual(["run run_2", "run run_3"]);
      }
    },
  );

  it.each<[string, EnrichedRun, Partial<EnrichedRun>, string]>([
    ["its run takes no more message", message(1, null), {}, CLOSED],
    [
      "its question was answered out of sight",
      asking({ question: question({ can_answer: true }) }),
      { ...settled, answered_by_run_id: null } as Partial<EnrichedRun>,
      "Répondu dans un run que vous ne pouvez pas lire",
    ],
  ])("keeps what is written once %s, to be read and erased", async (_what, run, over, says) => {
    const page = await view([run], { permissions: WRITER });
    await page.type("Et là ?", field(page));
    await page.moves(() => Object.assign(run, { can_message: false }, over));
    await page.go("/o/acme/s/spc_a/runs");
    await page.settle();
    await page.go(agentPage("run_1"));
    await page.settle();
    expect(note(page)).toContain(says);
    expect(propsOf(field(page))).toMatchObject({ value: "Et là ?", readOnly: false });
    expect(sending(page)).toBe(false);
    await page.type("", field(page));
    await page.settle();
    expect(boxOf(page)).toBeUndefined();
  });

  describe("on a page opened from a list, its run still to be read", () => {
    /** The page of `run` drawn off its row; `read` lets its own read answer. */
    const opened = async (run: EnrichedRun, permissions = WRITER) => {
      const answer = Promise.withResolvers<void>();
      const held: Record<string, Promise<unknown>> = {};
      const posted: string[] = [];
      const page = await view([run], {
        permissions,
        held,
        post: (path) => {
          posted.push(path);
          return new Promise(() => {});
        },
      });
      await page.go("/o/acme/s/spc_a/runs");
      page.queryClient.removeQueries({ queryKey: detailOf(run.id) });
      const { can_message: _may, question: _question, ...row } = run;
      listed(page, row);
      held[run.id] = answer.promise;
      await page.go(agentPage(run.id));
      await page.settle(1);
      expect(page.said()).toContain(`Réponse ${run.runNumber}`);
      const read = async () => {
        answer.resolve();
        await page.settle();
      };
      return { ...page, posted, read };
    };

    it("holds its place, out of use until the API says that a message may follow", async () => {
      const page = await opened(message(1, null));
      const box = boxOf(page);
      await page.type("Et là ?", page.area());
      expect(sending(page)).toBe(false);
      const enter = { nativeEvent: { key: "Enter" }, preventDefault() {} };
      const press = () =>
        act(async () =>
          (propsOf(page.area()!) as unknown as { onKeyDown: (event: object) => void }).onKeyDown(
            enter,
          ),
        );
      await press();
      await page.submit();
      expect(page.posted).toEqual([]);
      await page.read();
      expect(boxOf(page) === box).toBe(true);
      expect(sending(page)).toBe(true);
      await press();
      expect(page.posted).toHaveLength(1);
    });

    it("goes when the API says that none may", async () => {
      const page = await opened(message(1, null, { can_message: false }));
      expect(boxOf(page)).toBeDefined();
      await page.read();
      expect(boxOf(page)).toBeUndefined();
    });

    it("is not there where its row makes it unlikely", async () => {
      const unlikely: [Partial<EnrichedRun>, string[]?][] = [
        [TASK],
        [{ of_assistant: true }],
        [{ userId: "usr_other" }],
        [{ root_run_id: "run_0" }],
        [{ origin_chat_session_id: "chs_1" }],
        [{ message_session_id: "chs_1" }],
        [{}, ["runs:read", "agents:read"]],
      ];
      for (const [over, permissions] of unlikely) {
        const page = await opened(message(1, null, { ...over, can_message: false }), permissions);
        expect(boxOf(page)).toBeUndefined();
      }
    });
  });

  describe("whose launch is refused for a connection", () => {
    const integrations = [{ id: "@acme/crm", version: "^1.0.0", tools: ["find"], scopes: [] }];
    /**
     * The page once a message was refused; its agent's detail at the version refused is `read`, one of
     * the `held` reads when it does not answer yet.
     */
    const refused = async (read: () => unknown, held = 0) => {
      const versions: unknown[] = [];
      const errors = [{ field: "integrations.@acme/crm", code: "not_connected", message: "no" }];
      const page = await view([message(1, null)], {
        permissions: WRITER,
        agent: (version) => {
          if (version !== "2.0.0") return {};
          versions.push(version);
          return read();
        },
        post: () => {
          throw new ApiError("missing_integration_connection", "no", 409, errors, {
            version_ref: "2.0.0",
          });
        },
      });
      expect(versions).toEqual([]);
      await page.type("Question 2", page.area());
      await page.submit();
      await page.settle(held);
      return { ...page, versions };
    };
    /** What offers the connections, and what the dialog shows in its place. */
    const offered = (page: Page) =>
      page.propsOf(MissingConnectionsModal).map(({ integrationEntries }) => integrationEntries);
    const shows = (page: Page) =>
      page
        .propsOf(Modal)
        .filter(({ open }) => open !== false)
        .map(({ children }) => (children as ReactElement).type);

    it("offers no connection until its agent says which scopes it takes", async () => {
      const agent = Promise.withResolvers<object>();
      const page = await refused(() => agent.promise, 1);
      expect(offered(page)).toHaveLength(0);
      expect(shows(page)).toEqual([TextSkeleton]);
      agent.resolve({ dependencies: { skills: [], integrations } });
      await page.settle();
      expect(offered(page)).toEqual([integrations as never]);
      expect(page.versions).toEqual(["2.0.0"]);
      expect(page.written()).toEqual(["Question 2"]);
    });

    it("says that its agent could not be read, and offers none", async () => {
      const page = await refused(() => {
        throw FORBIDDEN;
      });
      expect(offered(page)).toHaveLength(0);
      expect(shows(page)).toEqual([ErrorState]);
    });
  });

  it("waits, just answered, for the run its answer launched", async () => {
    const waits = asking({ question: question({ can_answer: true }) });
    const runs = [waits];
    const page = await view(runs, {
      transcripts: { run_1: ASKS },
      permissions: WRITER,
      unread: { run_2: new ApiError("not_found", "gone", 404) },
    });
    const box = boxOf(page);
    await page.moves(() => Object.assign(waits, settled));
    expect(boxOf(page) === box).toBe(true);
    await page.type(
      "Merci",
      elementsOf(box!).find(({ tagName }) => tagName === "TEXTAREA"),
    );
    expect(sending(page)).toBe(false);
    // Launched elsewhere, that run is known before it is read.
    await page.moves(() => void runs.push(message(2, 1)));
    expect(boxOf(page) === box).toBe(true);
    expect(sending(page)).toBe(false);
  });
});

describe("a question settled from here", () => {
  const questions = [{ question: "Quel nom ?" }];
  const free = { asked: { call_id: "c1", questions } };
  const call = { type: "tool_call", id: "c1", name: "ask_user", question: true };
  const asks = { ...said(""), parts: [{ ...call, arguments: { questions } }] };
  const abandon = async (page: Page) => {
    await page.press("Abandonner");
    const confirm = page.propsOf(ConfirmModal).find(({ open }) => open)!;
    await act(async () => confirm.onConfirm());
  };
  /** The page once its reader wrote a name; the server does what `settle` does, then fails. */
  const written = async (settle: (run: EnrichedRun) => void, failure: Error) => {
    const run = asking({ question: question({ ...free, can_answer: true, can_abandon: true }) });
    const runs = [run];
    const posted: string[] = [];
    const page = await view(runs, {
      transcripts: { run_1: [asks, askedStep("2", "1")] },
      post: (path) => {
        posted.push(path);
        settle(run);
        if (run.answered) runs.push(message(2, 1, { message: null }));
        throw failure;
      },
    });
    await page.type("factures.pdf", page.area());
    return { ...page, posted };
  };
  const over = { answered: false, status: "cancelled", question: null, error: QUESTION_ABANDONED };
  const answer = { answers: [{ text: "octobre.pdf" }] };
  const kept = { ...settled, question: question({ ...free, awaiting: null, answer }) };
  const LOST = new TypeError("network");

  it("reads as the server says it was settled, whether it refused or nothing came back", async () => {
    for (const failure of [new ApiError("run_already_answered", "no", 409), LOST]) {
      const page = await written((run) => void Object.assign(run, kept), failure);
      await page.submit();
      await page.settle();
      // What was answered, whoever did: never what was typed here.
      expect(page.written()).toEqual(["octobre.pdf"]);
      expect(page.area()!.attributes.has("disabled")).toBe(true);
    }
    const page = await written((run) => void Object.assign(run, over), LOST);
    await abandon(page);
    await page.settle();
    expect(page.posted).toEqual(["/api/runs/{id}/cancel"]);
    expect(page.written()).toEqual([""]);
    expect(page.area()!.attributes.has("disabled")).toBe(true);
    expect(page.said()).toContain("Quel nom ?");
  });

  it("keeps what was written, to send again, when it still waits", async () => {
    const page = await written(() => {}, LOST);
    for (const sent of [1, 2]) {
      await page.submit();
      await page.settle();
      expect(page.posted).toHaveLength(sent);
      expect(page.written()).toEqual(["factures.pdf"]);
    }
  });

  it("is sent once, however often it is clicked", async () => {
    const page = await written(() => {}, LOST);
    await page.submit(3);
    await page.settle();
    expect(page.posted).toHaveLength(1);
  });

  it("stays on screen above the run it launched, though that one ended before its page opened", async () => {
    const runs = [asking({ question: question({ can_answer: true }) })];
    const page = await view(runs, {
      transcripts: { run_1: ASKS, run_2: ANSWERS },
      post: () => {
        Object.assign(runs[0]!, settled);
        runs.push(message(2, 1, { message: null }));
        return { ...runs[1]!, status: "running", warnings: [] };
      },
    });
    const [card] = page.byTestId("run-question");
    const { queryClient } = page;
    const frame = JSON.stringify({ ...ENDED, id: "run_2", previousResponseId: "run_1" });
    const stop = queryClient.getQueryCache().subscribe(({ type, query }) => {
      if (type !== "added" || query.queryKey.at(-1) !== "run_2") return;
      stop();
      queueMicrotask(() =>
        handleSSEMessage(queryClient, { schedule() {}, dispose() {} }, "org_1", frame),
      );
    });
    await page.press("Passer");
    await page.settle();
    expect(page.address()).toBe("REPLACE run_2");
    expect(page.byTestId("run-question")[0] === card).toBe(true);
    expect(page.parts()).toHaveLength(2);
  });

  it("has the runs lists read again when they are next opened", async () => {
    for (const settles of [(page: Page) => page.press("Passer"), abandon]) {
      const runs = [asking({ question: question({ can_answer: true, can_abandon: true }) })];
      const page = await view(runs, {
        transcripts: { run_1: ASKS },
        post: () => launched(message(2, 1, { message: null })),
      });
      const stale = listed(page, ...runs);
      await settles(page);
      await page.settle();
      expect(stale()).toBe(true);
    }
  });
});
