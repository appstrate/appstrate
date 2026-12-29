// SPDX-License-Identifier: Apache-2.0

/** The Trace of a run's page: its lines, what opens them, what searches and filters them, their detail. */

import { describe, expect, it } from "bun:test";
import { act, type ComponentProps } from "react";
import type { EnrichedRun } from "@appstrate/shared-types";
import {
  elementsOf,
  installPlainDocument,
  propsOf,
} from "../../../../../../packages/ui/test/plain-document.ts";
import { installSpaStorage } from "../../../test/fake-storage.ts";

const container = installPlainDocument();
installSpaStorage({
  location: { pathname: "/", origin: "http://localhost" },
  matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
});

const { DropdownMenuCheckboxItem, DropdownMenuItem } =
  await import("@appstrate/ui/components/dropdown-menu");
const { CopyButton } = await import("@appstrate/ui/components/copy-button");
const { default: i18n, i18nReady } = await import("../../../i18n.ts");
const { continuing } = await import("../../../test/run-fixture.ts");
const { ApiError } = await import("../../../api/errors.ts");
const { message, runPage, said } = await import("../../../test/run-page.tsx");
const { nameOf, within } = await import("../../../test/mount-node.tsx");
const { findElement } = await import("../../../test/testid-walker.tsx");
const { PageActionsMenu } = await import("../../page-actions-menu.tsx");
const { ThreadScroller } = await import("../../run-thread/thread-scroller.tsx");
const { RunActionDetail } = await import("../run-action-detail.tsx");
const { JsonView } = await import("@appstrate/ui/transcript/json-view");

await i18nReady;
await i18n.changeLanguage("fr");

const { view } = runPage(container);

const step = (id: string, type: string, level: string, data: object) => ({
  ...{ id, turn_id: "t", kind: "step" },
  type,
  level,
  data,
});
const called = (id: string, callId: string, name: string, args: object) => ({
  ...said("", id),
  parts: [{ type: "tool_call", id: callId, name, arguments: args }],
});
const answered = (id: string, callId: string, response: unknown) => ({
  ...said("", id),
  role: "tool",
  parts: [{ type: "tool_call_response", id: callId, response, is_error: false }],
});
const TRANSCRIPT = [
  { ...said("Tu es un agent."), role: "system" },
  { ...said("Résume la boîte", "2"), role: "user" },
  step("3", "compaction", "info", {}),
  { ...said("", "4"), parts: [{ type: "reasoning", content: "Je réfléchis\nau tri" }] },
  called("5", "c1", "crm__find", { q: "affaires" }),
  answered("6", "c1", { deals: "quarante-deux" }),
  called("7", "c2", "appstrate_platform__start_run", { scope: "@acme", name: "fiche" }),
  answered("8", "c2", { id: "run_c", status: "success" }),
  step("9", "error", "error", { message: "quota dépassé" }),
  said("Fini.", "10"),
];

/** What is drawn in the side panel, pressed and read there: the Journal beside it draws the same run. */
const inPanel = (page: Awaited<ReturnType<typeof view>>) => {
  const panel = within(() =>
    page.elements().find(({ attributes }) => attributes.get("id") === "run-panel")!,
  );
  const log = () => panel.elements().find(({ attributes }) => attributes.get("role") === "log")!;
  return { ...page, ...panel, said: () => log().textContent };
};
/** The Trace of `run_1`, at `search`. */
const trace = async (
  search = "",
  over: Partial<EnrichedRun> = {},
  transcript: unknown[] = TRANSCRIPT,
) =>
  inPanel(
    await view([message(1, null, { input: null, ...over })], {
      rest: `${search}#trace`,
      transcripts: { run_1: transcript, run_c: [said("Fiche faite.")] },
    }),
  );
/** Two calls that bear one id. */
const TWICE = [
  called("1", "call_1", "crm__find", { q: "premier" }),
  answered("2", "call_1", "un"),
  called("3", "call_1", "crm__find", { q: "second" }),
  answered("4", "call_1", "deux"),
];
type Page = Awaited<ReturnType<typeof trace>>;

const lines = (page: Page) =>
  page.elements().flatMap(({ attributes }) => attributes.get("data-item-id") ?? []);
const marked = (page: Page) =>
  page
    .elements()
    .filter(({ attributes }) => attributes.has("data-item-id") && attributes.has("aria-current"))
    .map(({ attributes }) => attributes.get("data-item-id"));
/** The folds that are open, by their name: one closing keeps its content while it goes. */
const unfolded = (page: Page) =>
  page
    .buttons()
    .filter(({ attributes }) => attributes.get("aria-expanded") === "true")
    .map(nameOf);
/** Whether a line is open over the Trace. */
const detailed = (page: Page) => page.names().includes("Retour : Trace");
/** Presses the line `at`, on its text: on no control of it. */
const pressLine = (page: Page, at: string) => {
  const line = page.elements().find(({ attributes }) => attributes.get("data-item-id") === at)!;
  const target = { closest: (asked: string) => (asked === "[data-item-id]" ? line : null) };
  Object.assign(line, { contains: () => true });
  return act(async () => propsOf(line).onClick({ target, currentTarget: line }));
};

/** « 2 / 3 », as it is named. */
const positions = (page: Page) =>
  page
    .elements()
    .flatMap(({ attributes }) => attributes.get("aria-label")?.match(/^Ligne \d.*/)?.[0] ?? []);

const INSTRUCTIONS = "Instructions système";
const RECEIVED = "Message reçu par l’agent";
const REASONING = "Je réfléchis";
const REASONED = "au tri";
const ANSWERED = "quarante-deux";
const LAUNCHED = "Fiche faite.";

describe("a run's Trace", () => {
  it("draws each entry on its line, what the agent said and what failed alone read there", async () => {
    const page = await trace();
    expect(lines(page)).toHaveLength(8);
    for (const read of [INSTRUCTIONS, RECEIVED, REASONING, "Fini.", "quota dépassé"]) {
      expect(page.said()).toContain(read);
    }
    for (const held of ["Tu es un agent.", "Résume la boîte", REASONED, ANSWERED, LAUNCHED]) {
      expect(page.said()).not.toContain(held);
    }
    expect(marked(page)).toEqual([]);
  });

  it("opens every line the same way, pressed anywhere, on what it holds", async () => {
    const page = await trace();
    const opened = [
      ["1", INSTRUCTIONS, "Tu es un agent."],
      ["2", RECEIVED, "Résume la boîte"],
      ["3", "Contexte résumé", "compaction"],
      ["4:0", "Réflexion", REASONED],
      ["5:0", "crm__find", ANSWERED],
      ["7:0", "", "fiche"],
      ["9", "", "quota dépassé"],
      ["10:0", "", "Fini."],
    ] as const;
    expect(lines(page)).toEqual(opened.map(([id]) => id));
    for (const [at, [id, title, holds]] of opened.entries()) {
      await pressLine(page, id);
      expect(detailed(page)).toBe(true);
      expect(positions(page)).toEqual([`Ligne ${at + 1} sur 8`]);
      expect(page.text()).toContain(title);
      expect(page.text()).toContain(holds);
      await page.press("Retour : Trace");
      expect(detailed(page)).toBe(false);
      expect(marked(page)).toEqual([id]);
    }
  });

  it("marks the line read, however fast its reader goes back", async () => {
    const page = await trace();
    await page.pressAtOnce(REASONING, "Retour : Trace");
    expect(detailed(page)).toBe(false);
    expect(marked(page)).toEqual(["4:0"]);
    // The one its page was turned to, not the one marked before.
    await page.pressAtOnce(INSTRUCTIONS, "Ligne suivante", "Retour : Trace");
    expect(marked(page)).toEqual(["2"]);
  });

  it("unfolds nothing but a run it launched, by its chevron", async () => {
    const page = await trace();
    const folding = page
      .elements()
      .filter((at) => at.attributes.has("data-item-id"))
      .filter((line) => elementsOf(line).some((at) => at.attributes.has("aria-expanded")));
    expect(folding.map((line) => line.attributes.get("data-item-id"))).toEqual(["7:0"]);
    expect(page.reads).not.toContain("transcript run_c");
    await page.press("Afficher ce qu’a fait");
    await page.settle();
    expect(unfolded(page)).toHaveLength(1);
    expect(page.said()).toContain(LAUNCHED);
    expect(detailed(page)).toBe(false);
  });

  it("starts with the input it was launched with, whatever field the agent names", async () => {
    const INPUT = "Entrée · 2 champs";
    const input = { message: "Le bilan", period: "octobre" };
    for (const message_field of [null, "message"]) {
      const page = await trace("", { input, message_field });
      expect(page.said()).toStartWith(`${INPUT}Instructions système`);
      expect(page.said()).not.toContain("octobre");
      await page.press(INPUT);
      expect(detailed(page)).toBe(true);
      expect(page.text()).toMatch(/Entrée · 2 champs.*Le bilan.*octobre/);
      await page.press("Retour : Trace");
      expect(marked(page)).toEqual(["input"]);
      // Its message received is what a search finds.
      await page.type("quarante");
      expect(page.names()).not.toContain(INPUT);
      await page.type("");
      expect(page.names()).toContain(INPUT);
    }
    // With no transcript kept, it is still known.
    expect((await trace("", { input }, [])).said()).toMatch(/^Entrée · 2 champsAucun transcript/);
    expect((await trace()).said()).not.toContain("Entrée ·");
  });

  it("starts with the run it continues, and leads to that run's Trace", async () => {
    const CONTINUES = "Poursuit le run #41";
    const links = (page: Page) =>
      page
        .elements()
        .flatMap(({ tagName, attributes }) =>
          tagName === "A" ? (attributes.get("href") ?? []) : [],
        );
    const page = await trace("", { ...continuing(), input: { message: "Le bilan" } });
    expect(page.said()).toMatch(/^Poursuit le run #41run_0Entrée · 1 champ/);
    expect(links(page)).toEqual(["/o/acme/s/spc_a/agents/@acme/reporter/runs/run_0#trace"]);
    // As the input, it is no entry a search or a filter could find.
    await page.type("quarante");
    expect(page.said()).not.toContain(CONTINUES);
    await page.type("");
    expect(page.said()).toContain(CONTINUES);

    for (const [over, words] of [
      [{ previous_run: null }, "Poursuit un autre runrun_0"],
      [{ previous_run: null, previous_response_id: null }, "Poursuit un run supprimé"],
    ] as const) {
      const lost = await trace("", { ...continuing(), ...over });
      expect(lost.said()).toStartWith(`${words}Instructions système`);
      expect(links(lost)).toEqual([]);
    }
    expect((await trace()).said()).not.toContain("Poursuit");
  });

  it("keeps a question refused in its own message, which the Journal leaves out", async () => {
    const [asks, refusal] = [called("5", "c1", "ask_user", {}), answered("6", "c1", "Trop")];
    Object.assign(asks.parts[0]!, { question: true });
    Object.assign(refusal.parts[0]!, { is_error: true });
    const page = await trace("", {}, [said("Un instant."), asks, refusal, said("Fini.", "7")]);
    expect(lines(page)).toEqual(["1:0", "5:0", "7:0"]);
    expect(page.said()).toMatch(/Un instant\.Question.*Fini\./);
  });

  it("keeps a question whose refusal was lost, and has no line for the step naming the one asked", async () => {
    const [lost, asks] = ["5", "7"].map((id) => called(id, "c1", "ask_user", {}));
    for (const { parts } of [lost!, asks!]) Object.assign(parts[0]!, { question: true });
    const asked = step("8", "question_asked", "info", { entry_id: "7", tool_call_id: "c1" });
    const page = await trace("", { status: "input_required" }, [lost, asks, asked]);
    expect(lines(page)).toEqual(["5:0", "7:0"]);
    await pressLine(page, "5:0");
    expect(page.text()).toContain(i18n.t("chat:transcript.tool.interrupted"));
  });

  it("says how many of its events were lost", async () => {
    const lost = {
      id: "1",
      turn_id: "trn_1",
      kind: "step",
      type: "warning",
      level: "warn",
      data: { code: "events_lost", message: "m", count: 2 },
    };
    expect((await trace("", {}, [lost])).said()).toContain(
      "2 événements n’ont pas pu être enregistrés : la trace est peut-être incomplète.",
    );
  });

  it("says that a run kept no transcript, or has written nothing yet", async () => {
    expect((await trace("", {}, [])).said()).toBe("Aucun transcript n’est conservé pour ce run.");
    expect((await trace("", { status: "running" }, [])).said()).toBe(
      "Ce run n’a encore rien écrit.",
    );
  });

  it("says that it could not be read, and reads it again", async () => {
    let answers = false;
    const page = inPanel(
      await view([message(1, null, { input: null })], {
        rest: "#trace",
        transcripts: {
          run_1: () => {
            if (!answers) throw new ApiError("forbidden", "no", 403);
            return { object: "list", data: TRANSCRIPT, hasMore: false };
          },
        },
      }),
    );
    expect(lines(page)).toEqual([]);
    expect(page.said()).toContain("Une erreur est survenue.");
    // Its copy and its export wait for all of it.
    const copy = () =>
      findElement<ComponentProps<typeof DropdownMenuItem>>(
        page.propsOf(PageActionsMenu)[0]!.children,
        (el) => el.type === DropdownMenuItem,
      )!.props;
    expect(copy().disabled).toBe(true);
    answers = true;
    await page.press(i18n.t("common:btn.retry"));
    await page.settle();
    expect(lines(page)).toHaveLength(8);
    expect(copy().disabled).toBe(false);
  });
});

describe("a search of the Trace", () => {
  it("says of a line that what it holds is what was found, and leaves it to its page", async () => {
    const page = await trace();
    for (const [query, id] of [
      ["Au tri", "4:0"],
      ["tu es un", "1"],
      ["boîte", "2"],
    ] as const) {
      await page.type(query);
      expect(lines(page)).toEqual([id]);
      expect(page.said()).toContain("dans le contenu");
      expect(page.said()).not.toContain(query);
    }
    // One found by what its line says is as it was.
    await page.type("je réfléchis");
    expect(lines(page)).toEqual(["4:0"]);
    expect(page.said()).not.toContain("dans le contenu");
    await page.type("");
    expect(lines(page)).toHaveLength(8);
  });

  it("says it of a call too", async () => {
    const page = await trace();
    await page.type("quarante");
    expect(lines(page)).toEqual(["5:0"]);
    expect(page.said()).toContain("dans le contenu");
    expect(page.said()).not.toContain(ANSWERED);
    // One found by its name says it already.
    await page.type("crm__find");
    expect(lines(page)).toEqual(["5:0"]);
    expect(page.said()).not.toContain("dans le contenu");
  });

  it("says that nothing matches, with the way to see all again", async () => {
    const page = await trace("?traceFilter=errors");
    expect(page.said()).toContain("quota dépassé");
    expect(lines(page)).toHaveLength(1);
    await page.type("introuvable");
    expect(page.said()).toContain("Aucune entrée correspondante");
    await page.press("Tout effacer");
    expect(lines(page)).toHaveLength(8);
  });

  it("and its filter are one run's: the next starts whole", async () => {
    const page = inPanel(
      await view([message(1, null, { input: null }), message(2, 1, { input: null })], {
        at: "run_1",
        rest: "?traceFilter=errors#trace",
        transcripts: { run_1: TRANSCRIPT, run_2: TRANSCRIPT },
      }),
    );
    await page.type("quota");
    expect(lines(page)).toHaveLength(1);
    await page.go("/o/acme/s/spc_a/agents/@acme/reporter/runs/run_2#trace");
    await page.settle();
    expect(lines(page)).toHaveLength(8);
  });
});

describe("the line an address names", () => {
  it("is under its page, which opens, whatever the line is", async () => {
    for (const [entry, id, holds] of [
      ["1", "1", "Tu es un agent."],
      ["4", "4:0", REASONED],
      ["10", "10:0", "Fini."],
    ] as const) {
      const page = await trace(`?entry=${entry}`);
      expect(detailed(page)).toBe(true);
      expect(page.text()).toContain(holds);
      await page.press("Retour : Trace");
      expect(marked(page)).toEqual([id]);
    }
  });

  it("is that of a call it names too", async () => {
    // Named by the entry of its response too.
    for (const address of ["?entry=5%3A0", "?entry=6"]) {
      const page = await trace(address);
      expect(detailed(page)).toBe(true);
      expect(page.propsOf(RunActionDetail)[0]!.action.callId).toBe("c1");
      await page.press("Retour : Trace");
      expect(detailed(page)).toBe(false);
      expect(marked(page)).toEqual(["5:0"]);
    }
    const gone = await trace("?entry=5%3A7");
    expect(gone.text()).toContain("Cette entrée n’est pas dans la Trace");
    await gone.press("Retour : Trace");
    expect(lines(gone)).toHaveLength(8);
  });

  it("is that of a text after a reasoning of its entry, whose link leads back to it", async () => {
    const parts = [
      { type: "reasoning", content: "Je pèse" },
      { type: "text", content: "Je tranche" },
    ];
    const transcript = [{ ...said("", "1"), parts }];
    const page = await trace("", {}, transcript);
    await pressLine(page, "1:1");
    const [link] = page
      .propsOf(CopyButton)
      .flatMap((props) => ("getValue" in props && props.getValue ? [props.getValue()] : []));
    const { search } = new URL(link!);
    expect(search).toBe("?entry=1%3A1");
    for (const [address, id] of [
      [search, "1:1"],
      ["?entry=1", "1:0"],
    ] as const) {
      const opened = await trace(address, {}, transcript);
      expect(detailed(opened)).toBe(true);
      await opened.press("Retour : Trace");
      expect(marked(opened)).toEqual([id]);
    }
  });

  it("is that of a run whose call and response were lost, whose link leads back to it", async () => {
    const launch = {
      tool_call_id: "c1",
      runId: "run_c",
      spaceId: "spc_a",
      packageId: "@acme/fiche",
    };
    const transcript = [said("Avant."), step("2", "run_launched", "info", launch)];
    const page = await trace("", {}, transcript);
    expect(lines(page)).toEqual(["1:0", "2:0"]);
    expect(page.said()).toContain("@acme/fiche");
    await pressLine(page, "2:0");
    const [link] = page
      .propsOf(CopyButton)
      .flatMap((props) => ("getValue" in props && props.getValue ? [props.getValue()] : []));
    const { search } = new URL(link!);
    expect(search).toBe("?entry=2%3A0");
    for (const address of [search, "?entry=2"]) {
      const opened = await trace(address, {}, transcript);
      expect(detailed(opened)).toBe(true);
      expect(opened.text()).toContain("Lancement · @acme/fiche");
      await opened.press("Retour : Trace");
      expect(marked(opened)).toEqual(["2:0"]);
    }
  });

  it("waits on its page for the transcript, says that it could not be read, and reads it again", async () => {
    let answer = () => {};
    let answers = false;
    const page = inPanel(
      await view([message(1, null, { input: null })], {
        rest: "?entry=5%3A0#trace",
        held: { run_1: new Promise<void>((resolve) => (answer = resolve)) },
        transcripts: {
          run_1: () => {
            if (!answers) throw new ApiError("forbidden", "no", 403);
            return { object: "list", data: TRANSCRIPT, hasMore: false };
          },
        },
      }),
    );
    expect(detailed(page)).toBe(true);
    expect(page.text()).not.toContain("n’est pas dans la Trace");
    await act(async () => answer());
    await page.settle();
    expect(page.text()).toContain("Une erreur est survenue.");
    answers = true;
    await page.press(i18n.t("common:btn.retry"));
    await page.settle();
    expect(page.propsOf(RunActionDetail)[0]!.action.callId).toBe("c1");
  });

  it("is alone when it is read already where the link is", async () => {
    const page = await trace();
    for (const [line, id] of [
      ["?entry=5%3A0", "5:0"],
      ["?entry=4", "4:0"],
    ] as const) {
      await page.go(`/o/acme/s/spc_a/agents/@acme/reporter/runs/run_1${line}#trace`, {
        inPlace: true,
      });
      expect(detailed(page)).toBe(false);
      expect(marked(page)).toEqual([id]);
    }
  });

  it("is that of a run it launched, opened", async () => {
    const page = await trace("?entry=7%3A0");
    // Its page is that of the call: the run's work is under the line.
    expect(detailed(page)).toBe(true);
    await page.press("Retour : Trace");
    await page.settle();
    expect(marked(page)).toEqual(["7:0"]);
    expect(page.said()).toContain(LAUNCHED);
  });

  it("is hidden by no filter, and follows the address", async () => {
    const page = await trace("?entry=5%3A0&traceFilter=errors");
    await page.press("Retour : Trace");
    expect(marked(page)).toEqual(["5:0"]);
    const at = "/o/acme/s/spc_a/agents/@acme/reporter/runs/run_1";
    await page.type("Fini");
    await page.go(`${at}?entry=4#trace`);
    await page.press("Retour : Trace");
    expect(marked(page)).toEqual(["4:0"]);
    await page.go(`${at}?entry=gone#trace`);
    expect(page.text()).toContain("Cette entrée n’est pas dans la Trace");
    await page.press("Retour : Trace");
    expect(marked(page)).toEqual([]);
    expect(lines(page)).toHaveLength(8);
  });
});

describe("the detail of a line", () => {
  it("is an action with its calls, its text, or the entry as it is stored, each with its link", async () => {
    const page = await trace();
    const link = () =>
      page.propsOf(CopyButton).find((props) => "getValue" in props && props.getValue)!.getValue!();
    await page.press("crm__find");
    expect(detailed(page)).toBe(true);
    expect(page.text()).toContain("crm__findRun #1");
    expect(page.propsOf(RunActionDetail)[0]!.action.callId).toBe("c1");
    expect(link()).toMatch(/\/runs\/run_1\?entry=5%3A0#trace$/);
    await page.press("Retour : Trace");
    expect(detailed(page)).toBe(false);
    // The text is drawn as the model wrote it, the entry it is stored as copied from here.
    await pressLine(page, "10:0");
    expect(page.text()).toContain("Message de l’agentRun #1");
    expect(page.propsOf(CopyButton).map(({ value }) => value)).toContainEqual(
      expect.stringContaining('"id": "10"'),
    );
    expect(link()).toMatch(/\/runs\/run_1\?entry=10%3A0#trace$/);
    await page.press("Retour : Trace");
    await pressLine(page, "9");
    expect(page.propsOf(JsonView).map(({ value }) => value)).toContainEqual(
      expect.objectContaining({ id: "9", type: "error" }),
    );
  });

  const CALLS = [
    called("1", "c1", "crm__find", { q: "affaires" }),
    said("Je note.", "2"),
    called("3", "c2", "crm__note", { text: "à rappeler" }),
    called("4", "c3", "crm__find", { q: "clients" }),
  ];
  const shownCall = (page: Page) => page.propsOf(RunActionDetail)[0]!.action.callId;
  it("goes from a line to the next, the last one read marked on the way back", async () => {
    const page = await trace("", {}, CALLS);
    const brought = () => page.propsOf(ThreadScroller).find(({ inPanel }) => inPanel)!.itemId;
    await page.press("crm__note");
    expect(brought()).toBe("3:0");
    expect([shownCall(page), ...positions(page)]).toEqual(["c2", "Ligne 3 sur 4"]);
    await page.press("Ligne suivante");
    expect([shownCall(page), ...positions(page)]).toEqual(["c3", "Ligne 4 sur 4"]);
    // There is none after it.
    await page.press("Ligne suivante");
    expect(shownCall(page)).toBe("c3");
    await page.press("Ligne précédente");
    await page.press("Ligne précédente");
    expect(page.text()).toContain("Je note.");
    expect(positions(page)).toEqual(["Ligne 2 sur 4"]);
    expect(brought()).toBe("2:0");
    await page.press("Retour : Trace");
    expect(detailed(page)).toBe(false);
    expect(marked(page)).toEqual(["2:0"]);
  });

  it("says that a call goes until it is answered", async () => {
    const facts = async (status: EnrichedRun["status"]) => {
      const page = await trace("", { status }, CALLS);
      await page.press("crm__note");
      return page.text();
    };
    expect(await facts("running")).toContain("Run #1 · en cours");
    expect(await facts("success")).not.toContain("en cours");
  });

  it("copies the address of an answer given to the run before", async () => {
    const answer = {
      ...said("", "3"),
      role: "tool",
      parts: [
        { type: "tool_call_response", id: "c0", name: "quote", response: "42", is_error: false },
      ],
    };
    const page = await trace("", {}, [answer, said("Fini.", "4")]);
    await pressLine(page, "3:0");
    const [copied] = page
      .propsOf(CopyButton)
      .flatMap((props) => ("getValue" in props && props.getValue ? [props.getValue()] : []));
    expect(copied).toMatch(/\/runs\/run_1\?entry=3%3A0#trace$/);
  });

  it("goes through the lines a search kept alone, and nowhere from the only one", async () => {
    const page = await trace("", {}, CALLS);
    await page.type("crm__find");
    await page.press("crm__find");
    expect(positions(page)).toEqual(["Ligne 1 sur 2"]);
    await page.press("Ligne suivante");
    expect(shownCall(page)).toBe("c3");
    await page.press("Retour : Trace");
    await page.type("rappeler");
    await page.press("crm__note");
    expect(positions(page)).toEqual([]);
    expect(page.names()).not.toContain("Ligne suivante");
  });
});

describe("an action pressed in the Journal", () => {
  it("is read over the Trace, where its line is marked, whatever the panel was on", async () => {
    const whole = await view([message(1, null, { input: null })], {
      rest: "?traceFilter=errors#trace",
      transcripts: { run_1: [called("1", "c1", "crm__find", {}), said("Fini.", "2")] },
    });
    const panel = inPanel(whole);
    await whole.press("1 action");
    // The filter would hide it; then from another tab; then where it is already.
    for (const tab of [null, "Résultats", null]) {
      if (tab) await panel.press(tab);
      await whole.press("crm__find");
      await whole.settle();
      expect(whole.address()).toBe("PUSH run_1#trace");
      expect(detailed(panel)).toBe(true);
      await panel.press("Retour : Trace");
      expect(marked(panel)).toEqual(["1:0"]);
      expect(lines(panel)).toHaveLength(2);
    }
    // Back goes to where it was pressed.
    await whole.go(-1);
    expect(whole.address()).toBe("POP run_1#results");
    expect(detailed(panel)).toBe(false);
  });
});

describe("a Trace in a wide panel", () => {
  /** The row the panel is docked in has room; enlarged, the panel takes it all. */
  const wide = async (...run: Parameters<typeof trace>) => {
    const node = Object.getPrototypeOf(container()) as object;
    Object.defineProperty(node, "offsetParent", {
      configurable: true,
      value: { clientWidth: 1200 },
    });
    try {
      const page = await trace(...run);
      await page.press("Agrandir le panneau");
      return page;
    } finally {
      Reflect.deleteProperty(node, "offsetParent");
    }
  };
  const read = (page: Page) =>
    page.elements().find(({ attributes }) => attributes.get("aria-label") === "Détail de la ligne")!
      .textContent;

  it("reads its active line at its right, the first one until another is opened", async () => {
    const page = await wide();
    expect(marked(page)).toEqual(["1"]);
    expect(read(page)).toContain("Tu es un agent.");
    await pressLine(page, "4:0");
    expect(detailed(page)).toBe(false);
    expect(lines(page)).toHaveLength(8);
    expect(marked(page)).toEqual(["4:0"]);
    expect(read(page)).toContain(REASONED);
    await page.press("Ligne suivante");
    expect(marked(page)).toEqual(["5:0"]);
    expect(read(page)).toContain(ANSWERED);
    // Another tab leaves it.
    await page.press("Résultats");
    await page.press("Trace");
    expect(marked(page)).toEqual(["1"]);
  });

  it("counts the input among its lines, the first of them", async () => {
    const page = await wide("", { input: { message: "Le bilan" } });
    expect(marked(page)).toEqual(["input"]);
    expect(read(page)).toContain("Le bilan");
    expect(positions(page)).toEqual(["Ligne 1 sur 9"]);
    await page.press("Ligne suivante");
    expect(marked(page)).toEqual(["1"]);
    expect(positions(page)).toEqual(["Ligne 2 sur 9"]);
    await page.press("Ligne précédente");
    expect(marked(page)).toEqual(["input"]);
  });

  it("is on the line its address names", async () => {
    const page = await wide("?entry=5%3A0");
    expect(marked(page)).toEqual(["5:0"]);
    expect(read(page)).toContain(ANSWERED);
  });

  it("reads each of two calls that bear one id, one after the other", async () => {
    const page = await wide("?entry=3%3A0", {}, TWICE);
    const shown = () =>
      page
        .propsOf(RunActionDetail)
        .flatMap(({ action }) => [action.arguments, action.response?.response]);
    expect([marked(page), shown()]).toEqual([["3:0"], [{ q: "second" }, "deux"]]);
    await page.press("Ligne précédente");
    expect([marked(page), shown()]).toEqual([["1:0"], [{ q: "premier" }, "un"]]);
    await page.press("Ligne suivante");
    expect([marked(page), shown()]).toEqual([["3:0"], [{ q: "second" }, "deux"]]);
  });

  it("goes from the one a search keeps to the next, the one read staying until then", async () => {
    const page = await wide();
    await pressLine(page, "4:0");
    await page.type("quarante");
    expect(marked(page)).toEqual([]);
    expect(read(page)).toContain(REASONED);
    await page.press("crm__find");
    expect(marked(page)).toEqual(["5:0"]);
    expect(read(page)).toContain(ANSWERED);
  });

  it("goes back to one column with the line read over it", async () => {
    const page = await wide();
    await pressLine(page, "4:0");
    await page.press("Réduire");
    expect(detailed(page)).toBe(true);
    await page.press("Retour : Trace");
    expect(marked(page)).toEqual(["4:0"]);
  });
});

describe("a Trace that still grows", () => {
  it("is followed to its end until its reader leaves it, with the way back", async () => {
    const page = await trace("", { status: "running" });
    const auto = () =>
      findElement<ComponentProps<typeof DropdownMenuCheckboxItem>>(
        page.propsOf(PageActionsMenu)[0]!.children,
        (el) => el.type === DropdownMenuCheckboxItem,
      )!.props;
    const state = () => [auto().checked, page.names().includes("Aller au plus récent")];
    const log = page.elements().find((at) => at.attributes.get("role") === "log")!;
    const getBoundingClientRect = () => ({ top: 0, left: 0, width: 0, height: 0 });
    for (const at of [log, log.firstChild!]) Object.assign(at, { getBoundingClientRect });
    Object.assign(document, { elementFromPoint: () => log.firstChild });
    const leave = () => act(async () => auto().onCheckedChange!(false, null as never));
    expect(state()).toEqual([true, false]);
    await leave();
    expect(state()).toEqual([false, true]);
    await page.press("Aller au plus récent");
    expect(state()).toEqual([true, false]);
    await leave();
    // Nothing to go to.
    await page.type("introuvable");
    expect(state()).toEqual([false, false]);
  });
});
