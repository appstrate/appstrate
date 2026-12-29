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
/** Where the call whose page is open stands among those it leads to, as it is named. */
const at = (page: Page) =>
  page
    .elements()
    .flatMap(({ attributes }) => attributes.get("aria-label")?.match(/^Appel \d.*/)?.[0] ?? []);
/** Whether a line is open over the Trace. */
const detailed = (page: Page) => page.names().includes("Retour : Trace");
/** Presses « Détails » of the line `at`. */
const detailOf = (page: Page, at: string) => {
  const line = page.elements().find(({ attributes }) => attributes.get("data-item-id") === at)!;
  const button = elementsOf(line).find(
    ({ attributes }) => attributes.get("aria-label") === "Détails",
  )!;
  return act(async () => propsOf(button).onClick({ preventDefault() {}, currentTarget: button }));
};

const INSTRUCTIONS = "Instructions système";
const RECEIVED = "Message reçu par l’agent";
const REASONING = "Je réfléchis";
const REASONED = "au tri";
const ANSWERED = "quarante-deux";
const LAUNCHED = "Fiche faite.";

describe("a run's Trace", () => {
  it("draws each entry on its line, open on what was asked and said alone", async () => {
    const page = await trace();
    expect(lines(page)).toHaveLength(8);
    for (const read of ["Résume la boîte", "Fini.", "quota dépassé"]) {
      expect(page.said()).toContain(read);
    }
    for (const folded of ["Tu es un agent.", REASONED, ANSWERED, LAUNCHED]) {
      expect(page.said()).not.toContain(folded);
    }
    expect(marked(page)).toEqual([]);
  });

  it("unfolds every text, neither a call nor a run it launched, then folds them all", async () => {
    const page = await trace();
    expect(unfolded(page)).toEqual([RECEIVED]);
    await page.press("Tout déplier");
    await page.settle();
    expect(unfolded(page)).toEqual([INSTRUCTIONS, RECEIVED, REASONING]);
    for (const read of ["Tu es un agent.", REASONED]) expect(page.said()).toContain(read);
    expect(page.said()).not.toContain(ANSWERED);
    expect(page.reads).not.toContain("transcript run_c");
    await page.press("Tout replier");
    expect(unfolded(page)).toEqual([]);
    expect(page.said()).toContain("Fini.");
    // With no text among them, there is nothing to unfold.
    const calls = await trace("?traceFilter=tools");
    const all = calls.buttons().find((button) => nameOf(button) === "Tout déplier")!;
    expect(all.attributes.has("disabled")).toBe(true);
  });

  it("keeps what the reader opened or closed until all are unfolded again", async () => {
    const page = await trace();
    await page.press("Tout déplier");
    await page.press(INSTRUCTIONS);
    expect(unfolded(page)).toEqual([RECEIVED, REASONING]);
    await page.press("Tout replier");
    await page.press("Tout déplier");
    expect(unfolded(page)).toHaveLength(3);
  });

  it("starts with the input it was launched with, whatever field the agent names", async () => {
    const INPUT = "Entrée · 2 champs";
    const input = { message: "Le bilan", period: "octobre" };
    for (const message_field of [null, "message"]) {
      const page = await trace("", { input, message_field });
      expect(page.said()).toStartWith(`${INPUT}Instructions système`);
      expect(unfolded(page)).toEqual([RECEIVED]);
      await page.press("Tout déplier");
      await page.press("Tout replier");
      expect(unfolded(page)).toEqual([]);
      await page.press(INPUT);
      expect(unfolded(page)).toEqual([INPUT]);
      expect(page.said()).toMatch(/^Entrée · 2 champs.*Le bilan.*octobre.*Instructions système/);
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
  it("opens the texts found by what they hold, unless their reader closes them", async () => {
    const page = await trace();
    await page.type("Au tri");
    expect(lines(page)).toHaveLength(1);
    expect(page.said()).toContain(REASONED);
    await page.press(REASONING);
    expect(unfolded(page)).toEqual([]);
    await page.type("");
    expect(lines(page)).toHaveLength(8);
    // Closed before, it is found again all the same.
    await page.type("au tri");
    expect(unfolded(page)).toEqual([REASONING]);
  });

  it("says of a call that what it holds is what was found, and leaves it to its page", async () => {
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

  it("opens what it finds once all lines were folded too", async () => {
    const page = await trace();
    await page.press("Tout déplier");
    await page.press("Tout replier");
    await page.type("au tri");
    expect(unfolded(page)).toEqual([REASONING]);
    await page.press("Tout déplier");
    await page.press("Tout replier");
    expect(unfolded(page)).toEqual([]);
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
      await view([message(1, null), message(2, 1)], {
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
  it("is marked, its text unfolded", async () => {
    const page = await trace("?entry=4");
    expect(marked(page)).toEqual([lines(page)[3]]);
    expect(page.said()).toContain(REASONED);
    expect(detailed(page)).toBe(false);
    await page.press("Tout déplier");
    await page.press("Tout replier");
    expect(unfolded(page)).toEqual([]);
  });

  it("is that of a call under its page, which opens", async () => {
    const page = await trace("?entry=5&action=0");
    expect(detailed(page)).toBe(true);
    expect(page.propsOf(RunActionDetail)[0]!.action.callId).toBe("c1");
    await page.press("Retour : Trace");
    expect(detailed(page)).toBe(false);
    expect(marked(page)).toEqual(["5:0"]);
    // Named by its response, it is marked too.
    expect(marked(await trace("?entry=6"))).toEqual(["5:0"]);
    const gone = await trace("?entry=5&action=7");
    expect(gone.text()).toContain("Cette entrée n’est pas dans la Trace");
    await gone.press("Retour : Trace");
    expect(lines(gone)).toHaveLength(8);
  });

  it("is that of the second of two calls that bear one id, opened directly", async () => {
    const calls = [
      called("1", "call_1", "crm__find", { q: "premier" }),
      answered("2", "call_1", "un"),
      called("3", "call_1", "crm__find", { q: "second" }),
      answered("4", "call_1", "deux"),
    ];
    const page = await trace("?entry=3&action=0", {}, calls);
    expect(page.propsOf(RunActionDetail)[0]!.action).toMatchObject({
      arguments: { q: "second" },
      response: { response: "deux" },
    });
    expect(at(page)).toEqual(["Appel 2 sur 2"]);
    await page.press("Retour : Trace");
    expect(marked(page)).toEqual(["3:0"]);
  });

  it("waits on its page for the transcript, says that it could not be read, and reads it again", async () => {
    let answer = () => {};
    let answers = false;
    const page = inPanel(
      await view([message(1, null, { input: null })], {
        rest: "?entry=5&action=0#trace",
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

  it("is that of a call alone when it is read already where the link is", async () => {
    const page = await trace();
    await page.go("/o/acme/s/spc_a/agents/@acme/reporter/runs/run_1?entry=5&action=0#trace", {
      inPlace: true,
    });
    expect(detailed(page)).toBe(false);
    expect(marked(page)).toEqual(["5:0"]);
  });

  it("is that of a run it launched, opened", async () => {
    const page = await trace("?entry=7&action=0");
    // Its page is that of the call: the run's work is under the line.
    expect(detailed(page)).toBe(true);
    await page.press("Retour : Trace");
    await page.settle();
    expect(marked(page)).toEqual(["7:0"]);
    expect(page.said()).toContain(LAUNCHED);
  });

  it("is hidden by no filter, and follows the address", async () => {
    const page = await trace("?entry=5&action=0&traceFilter=errors");
    await page.press("Retour : Trace");
    expect(marked(page)).toEqual(["5:0"]);
    const at = "/o/acme/s/spc_a/agents/@acme/reporter/runs/run_1";
    await page.type("Fini");
    await page.go(`${at}?entry=4#trace`);
    expect(marked(page)).toHaveLength(1);
    expect(page.said()).toContain(REASONED);
    await page.go(`${at}?entry=gone#trace`);
    expect(marked(page)).toEqual([]);
    expect(lines(page)).toHaveLength(8);
  });
});

describe("the detail of a line", () => {
  it("is an action with its calls, or the entry as it is stored, each with its link", async () => {
    const page = await trace();
    const link = () =>
      page.propsOf(CopyButton).find((props) => "getValue" in props && props.getValue)!.getValue!();
    await page.press("crm__find");
    expect(detailed(page)).toBe(true);
    expect(page.text()).toContain("crm__findRun #1");
    expect(page.propsOf(RunActionDetail)[0]!.action.callId).toBe("c1");
    expect(link()).toMatch(/\/runs\/run_1\?entry=5&action=0#trace$/);
    await page.press("Retour : Trace");
    expect(detailed(page)).toBe(false);
    // The Trace is as it was left.
    const last = lines(page)[7]!;
    await detailOf(page, last);
    expect(page.text()).toContain("Détail de l’événement");
    expect(page.propsOf(JsonView).map(({ value }) => value)).toContainEqual(
      expect.objectContaining({ id: "10", role: "assistant" }),
    );
    expect(link()).toMatch(/\/runs\/run_1\?entry=10#trace$/);
    // A text leads to no call.
    expect(page.names()).not.toContain("Appel suivant");
  });

  const CALLS = [
    called("1", "c1", "crm__find", { q: "affaires" }),
    said("Je note.", "2"),
    called("3", "c2", "crm__note", { text: "à rappeler" }),
    called("4", "c3", "crm__find", { q: "clients" }),
  ];
  const shownCall = (page: Page) => page.propsOf(RunActionDetail)[0]!.action.callId;

  it("goes from a call to the next, the last one read marked on the way back", async () => {
    const page = await trace("", {}, CALLS);
    const brought = () => page.propsOf(ThreadScroller).find(({ inPanel }) => inPanel)!.itemId;
    await page.press("crm__note");
    expect(brought()).toBe("3:0");
    expect([shownCall(page), ...at(page)]).toEqual(["c2", "Appel 2 sur 3"]);
    await page.press("Appel suivant");
    expect([shownCall(page), ...at(page)]).toEqual(["c3", "Appel 3 sur 3"]);
    // There is none after it.
    await page.press("Appel suivant");
    expect(shownCall(page)).toBe("c3");
    await page.press("Appel précédent");
    await page.press("Appel précédent");
    expect([shownCall(page), ...at(page)]).toEqual(["c1", "Appel 1 sur 3"]);
    expect(brought()).toBe("1:0");
    await page.press("Retour : Trace");
    expect(detailed(page)).toBe(false);
    expect(marked(page)).toEqual(["1:0"]);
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

  it("copies the address of an answer given to the run before, by its entry alone", async () => {
    const answer = {
      ...said("", "3"),
      role: "tool",
      parts: [
        { type: "tool_call_response", id: "c0", name: "quote", response: "42", is_error: false },
      ],
    };
    const page = await trace("", {}, [answer, said("Fini.", "4")]);
    await detailOf(page, "3:0");
    const [copied] = page
      .propsOf(CopyButton)
      .flatMap((props) => ("getValue" in props && props.getValue ? [props.getValue()] : []));
    expect(copied).toMatch(/\/runs\/run_1\?entry=3#trace$/);
  });

  it("goes through the calls a search kept alone, and nowhere from the only one", async () => {
    const page = await trace("", {}, CALLS);
    await page.type("crm__find");
    await page.press("crm__find");
    expect(at(page)).toEqual(["Appel 1 sur 2"]);
    await page.press("Appel suivant");
    expect(shownCall(page)).toBe("c3");
    await page.press("Retour : Trace");
    await page.type("rappeler");
    await page.press("crm__note");
    expect(at(page)).toEqual([]);
    expect(page.names()).not.toContain("Appel suivant");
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
