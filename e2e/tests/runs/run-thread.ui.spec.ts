// SPDX-License-Identifier: Apache-2.0

/**
 * The Journal of a run that continues others: the way there from the runs list, the parts of its
 * exchange as they are asked for, the version the reader chooses, and where the thread stands, measured
 * in a real browser.
 */

import type { Locator, Page } from "@playwright/test";
import { test, expect, seedRolePreview } from "../../fixtures/browser.fixture.ts";
import { addressesOf, runRest } from "../../helpers/addresses.ts";
import {
  assistantText,
  mockRunTranscript,
  toolCallEntry,
  toolResultEntry,
  userEntry,
} from "../../helpers/chat-transcript.ts";
import { exchangeRuns, stubRunTree, textMessage } from "../../helpers/run-tree.ts";

const AGENT = "Assistant de rédaction";
const runPage = (id: string) => runRest("@acme/assistant", id);

/** Taller than the thread, so that a part can stand at its top. */
const long = (opening: string) =>
  [opening, ...Array.from({ length: 24 }, (_, i) => `Paragraphe ${i + 1} de la réponse.`)].join(
    "\n\n",
  );
/** Wider than a phone whichever way it is drawn. */
const WIDE = [
  `https://exemple.test/${"segment-sans-espace".repeat(12)}`,
  `\`\`\`\n${"colonne;".repeat(60)}\n\`\`\``,
  `| ${"Une colonne | ".repeat(12)}\n| ${"--- | ".repeat(12)}\n| ${"valeur | ".repeat(12)}`,
].join("\n\n");

/**
 * Five messages: « deuxieme », which failed, and « variante » both answer « premier »; « quatrieme »
 * goes on from « variante »; « dernier », shorter than the thread, continued a message deleted since.
 */
const MESSAGES = [
  { id: "premier", runNumber: 51, asked: "Résume la réunion", answer: long("Voici le résumé.") },
  { id: "deuxieme", runNumber: 52, asked: "Plus court", answer: long("Je raccourcis.") },
  { id: "variante", runNumber: 53, asked: "Plus formel", answer: long("Version formelle.") },
  { id: "quatrieme", runNumber: 54, asked: `Ajoute ${"x".repeat(200)}`, answer: long(WIDE) },
  { id: "dernier", runNumber: 55, asked: "Merci", answer: "Avec plaisir." },
];
const EDGES: Record<string, Partial<Parameters<typeof exchangeRuns>[1][number]>> = {
  deuxieme: { status: "failed", error: "Quota du modèle épuisé" },
  variante: { previous_response_id: "premier" },
  dernier: { previous_response_id: null },
};

async function stubConversation(page: Page, spaceId: string) {
  const { runs } = await stubRunTree(page, spaceId);
  runs.push(
    ...exchangeRuns(
      {
        spaceId,
        agent_name: AGENT,
        packageId: "@acme/assistant",
      },
      MESSAGES.map(({ id, runNumber, asked }) => ({
        id,
        runNumber,
        message: textMessage(asked),
        ...EDGES[id],
      })),
    ),
  );
  for (const { id, asked, answer } of MESSAGES) {
    await mockRunTranscript(page, id, [userEntry(1, asked), assistantText(2, answer)]);
  }
}

const thread = (page: Page) => page.getByRole("main").getByRole("log");
/** What the side panel shows of the page's run. */
const panel = (page: Page) => page.getByRole("complementary", { name: "Détails du run" });
/** The parts of the thread, in order. */
const shown = (page: Page) => thread(page).getByRole("article");
const part = (page: Page, id: string) => page.locator(`#part-${id}`);
/** The panel is the page's own, which takes the place of its skeleton's: a press on that one may be lost. */
const panelOfPage = (page: Page) => expect(part(page, "variante")).toBeVisible();

/** Which run a part is, at the end of the row under its reply. */
const named = (page: Page, id: string, name: string) =>
  part(page, id).getByText(name, { exact: true });

/** Where the thread stands: what is left to scroll, and how far a part is from its top. */
const standing = (page: Page, id: string) =>
  part(page, id).evaluate((el) => {
    const scroller = el.closest("[role=log]")!;
    const top = (of: Element) => of.getBoundingClientRect().top;
    return {
      scrolled: scroller.scrollTop,
      left: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight,
      offset: top(el) - top(scroller),
    };
  });

/** The run the thread opened on is under the top of the screen, once `above` it is read. */
async function expectOpenedOn(page: Page, id: string, above: Locator) {
  await expect(above).toBeAttached();
  await expect
    .poll(async () => Math.abs((await standing(page, id)).offset - 8))
    .toBeLessThanOrEqual(1);
}

test("the line of an exchange's newest run opens its page, one branch at a time, and Back returns to the list", async ({
  authedPage: page,
  browserCtx,
}) => {
  const { studio } = addressesOf(browserCtx.org);
  await stubConversation(page, browserCtx.org.defaultSpaceId);
  await page.goto(studio("runs"));
  await page
    .getByRole("table", { name: "Liste des runs" })
    .getByRole("link", { name: `Run #55 (${AGENT})`, exact: true })
    .getByText(AGENT, { exact: true })
    .click();
  await expect(page).toHaveURL(new RegExp(`${studio(runPage("dernier"))}$`));

  // The latest of the runs that compete, then what follows it.
  await expect(shown(page)).toHaveCount(4);
  await expect(part(page, "dernier").getByText("Avec plaisir.")).toBeInViewport();
  // On its last run, the thread opens at its end; the deleted one is said.
  await expect(part(page, "quatrieme").getByRole("table")).toBeAttached();
  await expect.poll(async () => (await standing(page, "dernier")).left).toBeLessThanOrEqual(1);
  await expect(part(page, "dernier").getByText("Run supprimé", { exact: true })).toBeVisible();
  await expect(page.getByText("Run supprimé", { exact: true })).toHaveCount(1);
  for (const [id, text] of [
    ["dernier", "Merci"],
    ["quatrieme", "Ajoute"],
    ["variante", "Plus formel"],
    ["premier", "Résume la réunion"],
  ] as const) {
    await part(page, id).scrollIntoViewIfNeeded();
    await expect(part(page, id)).toContainText(text);
  }
  await expect(
    part(page, "variante").getByRole("link", { name: "Run #53", exact: true }),
  ).toHaveAttribute("href", studio(runPage("variante")));
  // A part opens on what the person said, and ends on which run it is, across from who answered.
  const [whole, asked, trace, duration, status, name] = await Promise.all(
    [
      part(page, "variante"),
      part(page, "variante").getByText("Plus formel", { exact: true }),
      part(page, "variante").getByRole("link", { name: "Trace · Run #53", exact: true }),
      part(page, "variante").getByText(/^1\smin\s0\ss$/),
      part(page, "variante").getByText("succès", { exact: true }).locator(".."),
      named(page, "variante", "Run #53"),
    ].map(async (of) => (await of.boundingBox())!),
  );
  expect(asked!.y - whole!.y).toBeLessThan(20);
  expect(whole!.y + whole!.height - (name!.y + name!.height)).toBeLessThan(20);
  expect(trace!.x + trace!.width).toBeLessThan(duration!.x);
  expect(duration!.x + duration!.width).toBeLessThan(status!.x);
  expect(status!.x + status!.width).toBeLessThan(name!.x);
  expect(name!.x + name!.width).toBeCloseTo(whole!.x + whole!.width, 0);
  // The page's own run is named and marked, not linked.
  await expect(part(page, "dernier")).toHaveAttribute("aria-current", "true");
  await expect(part(page, "dernier")).toHaveAccessibleName("Run #55");
  await expect(named(page, "dernier", "Run #55")).toBeVisible();
  await expect(
    part(page, "dernier").getByRole("link", { name: "Run #55", exact: true }),
  ).toHaveCount(0);

  // The answer starts where the column does.
  const left = async (of: Locator) => (await of.boundingBox())!.x;
  expect(await left(part(page, "premier").getByText("Voici le résumé.", { exact: true }))).toBe(
    await left(part(page, "premier")),
  );

  const chooser = part(page, "variante").getByText("2 / 2", { exact: true });
  await chooser.scrollIntoViewIfNeeded();
  const before = (await chooser.boundingBox())!;
  await page.getByRole("button", { name: "Version précédente", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`${studio(runPage("deuxieme"))}$`));
  await expect(shown(page)).toHaveCount(2);
  const failed = part(page, "deuxieme");
  await expect(failed.getByRole("note")).toContainText("Quota du modèle épuisé");
  await expect(failed.locator(".sr-only", { hasText: "échoué" })).toBeAttached();
  // The chooser stays under the pointer.
  const chosen = failed.getByText("1 / 2", { exact: true });
  await expect
    .poll(async () => Math.abs((await chosen.boundingBox())!.y - before.y))
    .toBeLessThanOrEqual(1);

  // The keyboard goes on from the chooser of the run now shown.
  await expect(failed.getByRole("button", { name: "Version suivante", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  // The version itself, with what follows it.
  await expect(page).toHaveURL(new RegExp(`${studio(runPage("variante"))}$`));
  await expect(shown(page)).toHaveCount(4);
  await expect(
    part(page, "variante").getByRole("button", { name: "Version précédente", exact: true }),
  ).toBeFocused();

  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`${studio("runs")}$`));
});

test("a thread opened on its first run stands at its very top, those read under it included", async ({
  authedPage: page,
  browserCtx,
}) => {
  const { studio } = addressesOf(browserCtx.org);
  await stubConversation(page, browserCtx.org.defaultSpaceId);
  await page.goto(studio(runPage("premier")));
  const first = part(page, "premier").getByText("Paragraphe 24 de la réponse.");
  await expect(first).toBeAttached();
  await expect(shown(page)).toHaveCount(4);
  expect((await standing(page, "premier")).scrolled).toBe(0);
  // It is the reader's to leave.
  await thread(page).hover();
  await page.mouse.wheel(0, 300);
  await expect.poll(async () => (await standing(page, "premier")).scrolled).toBe(300);
});

test("a run near the end stands as high as the thread allows, and rises to its place as what follows is read", async ({
  authedPage: page,
  browserCtx,
}) => {
  const { studio } = addressesOf(browserCtx.org);
  await stubConversation(page, browserCtx.org.defaultSpaceId);
  await mockRunTranscript(page, "quatrieme", [
    userEntry(1, "Ajoute"),
    assistantText(2, "C’est ajouté."),
  ]);
  await mockRunTranscript(page, "dernier", [
    userEntry(1, "Merci"),
    assistantText(2, long("Avec plaisir.")),
  ]);
  const read = Promise.withResolvers<void>();
  await page.route(
    ({ pathname }) => pathname === "/api/runs/dernier/transcript",
    async (route) => {
      await read.promise;
      await route.fallback();
    },
  );
  await page.goto(studio(runPage("quatrieme")));
  await expect(part(page, "quatrieme").getByText("C’est ajouté.")).toBeAttached();
  await expect(part(page, "variante").getByText("Paragraphe 24 de la réponse.")).toBeAttached();
  await expect.poll(async () => (await standing(page, "quatrieme")).left).toBeLessThanOrEqual(1);
  expect((await standing(page, "quatrieme")).offset).toBeGreaterThan(9);

  // Frame by frame, it only ever goes up.
  await part(page, "quatrieme").evaluate((el) => {
    const offsets: number[] = [];
    Object.assign(window, { offsets });
    const look = () => {
      offsets.push(el.getBoundingClientRect().top);
      requestAnimationFrame(look);
    };
    look();
  });
  read.resolve();
  await expectOpenedOn(page, "quatrieme", part(page, "dernier").getByText("Paragraphe 24"));
  const offsets = await page.evaluate(() => (window as unknown as { offsets: number[] }).offsets);
  expect(offsets.every((at, i) => i === 0 || at <= offsets[i - 1]! + 1)).toBe(true);
});

/** « dernier » is long, of blocks whose lines wrap at one width and not at another. */
async function stubLongRun(page: Page, spaceId: string) {
  await stubConversation(page, spaceId);
  const block = (n: number) =>
    Array.from({ length: 5 }, (_, i) => `Bloc ${n}.${i} ${"mot ".repeat((n * 5 + i * 13) % 60)}`);
  await mockRunTranscript(page, "dernier", [
    userEntry(1, "Merci"),
    ...Array.from({ length: 30 }, (_, n) => [
      assistantText(3 * n + 2, block(n).join("\n\n")),
      toolCallEntry(3 * n + 3, { id: `call_${n}`, name: "take_note", arguments: {} }),
      toolResultEntry(3 * n + 4, `call_${n}`, { saved: true }),
    ]).flat(),
  ]);
}

test("a thread at its end stays there as the panel goes from over the page to beside it", async ({
  authedPage: page,
  browserCtx,
}) => {
  await stubLongRun(page, browserCtx.org.defaultSpaceId);
  // The panel is open where it stands beside the thread.
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(addressesOf(browserCtx.org).studio(runPage("dernier")));
  await expect(part(page, "dernier").getByText("Bloc 29.4")).toBeAttached();
  const left = async () => (await standing(page, "dernier")).left;
  await expect.poll(left).toBeLessThanOrEqual(1);
  for (const [width, height] of [
    [900, 900],
    [1280, 900],
    [834, 1194],
    [1194, 834],
    [1194, 500],
    [1194, 834],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(300);
    expect(await left()).toBeLessThanOrEqual(1);
  }
});

/** The last paragraph of the long run: its text is one until the code that formats it has loaded. */
const formatted = (page: Page) =>
  part(page, "dernier")
    .locator("p")
    .filter({ hasText: /^Bloc 29\.4/ });

test("what a reader stands on stays as the texts are formatted, long after they are drawn", async ({
  authedPage: page,
  browserCtx,
}) => {
  await stubLongRun(page, browserCtx.org.defaultSpaceId);
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  await page.route("**/markdown-impl-*.js", async (route) => {
    await held;
    await route.continue();
  });
  await page.goto(addressesOf(browserCtx.org).studio(runPage("dernier")));
  await expect(part(page, "dernier").getByText("Bloc 29.4")).toBeAttached();
  await expect.poll(async () => (await standing(page, "dernier")).left).toBeLessThanOrEqual(1);
  await thread(page).hover();
  /** Where the block under the top stands, or the block `index`. */
  const block = (index?: string) =>
    thread(page).evaluate((el, index) => {
      const { top } = el.getBoundingClientRect();
      const at = (each: Element) => each.getBoundingClientRect();
      const row = [...el.querySelectorAll("[data-index]")].find((each) =>
        index ? each.getAttribute("data-index") === index : at(each).bottom > top + 1,
      )!;
      return { index: row.getAttribute("data-index")!, at: Math.round(at(row).top - top) };
    }, index);
  const end = await block();
  await page.mouse.wheel(0, -400);
  await expect.poll(async () => (await block()).index).not.toBe(end.index);
  const stood = await block();

  release();
  await expect(formatted(page)).toBeAttached();
  await expect.poll(async () => (await block(stood.index)).at).toBe(stood.at);
  // It is not on its way elsewhere: what is above has been measured.
  await page.waitForTimeout(300);
  expect(await block(stood.index)).toEqual(stood);
});

test("a reader who goes up a long run moves by what they scroll, whatever is drawn above", async ({
  authedPage: page,
  browserCtx,
}) => {
  await stubLongRun(page, browserCtx.org.defaultSpaceId);
  await page.goto(addressesOf(browserCtx.org).studio(runPage("dernier")));
  await expect(formatted(page)).toBeAttached();
  await expect.poll(async () => (await standing(page, "dernier")).left).toBeLessThanOrEqual(1);
  await thread(page).hover();
  /** Where the first line in view stands, or the line that starts with `words`. */
  const line = (words?: string) =>
    thread(page).evaluate((el, words) => {
      const { top } = el.getBoundingClientRect();
      const lines = [...el.querySelectorAll("p")].map((each) => ({
        words: each.textContent!.split(" mot")[0]!,
        at: each.getBoundingClientRect().top - top,
      }));
      return lines.find((each) => (words ? each.words === words : each.at >= 0))!;
    }, words);
  const moved: number[] = [];
  for (let i = 0; i < 15; i++) {
    const { words, at } = await line();
    await page.mouse.wheel(0, -200);
    await page.waitForTimeout(80);
    moved.push(Math.round((await line(words)).at - at));
  }
  expect(moved).toEqual(moved.map(() => 200));
});

test("a thread opens on its run, which those read above it do not move", async ({
  authedPage: page,
  browserCtx,
}) => {
  const { studio } = addressesOf(browserCtx.org);
  await stubConversation(page, browserCtx.org.defaultSpaceId);
  await page.goto(studio(runPage("variante")));
  await expect(shown(page)).toHaveCount(4);
  await expect(part(page, "variante")).toHaveAttribute("aria-current", "true");
  await expect(part(page, "variante").getByText("Paragraphe 24 de la réponse.")).toBeAttached();
  const above = part(page, "premier").getByText("Paragraphe 24 de la réponse.");
  await expectOpenedOn(page, "variante", above);
  // Nothing of the row of the run above shows over it.
  const row = (await named(page, "premier", "Run #51").locator("../..").boundingBox())!;
  const edge = (await thread(page).boundingBox())!.y;
  expect(row.height).toBe(28);
  expect(row.y + row.height).toBeLessThanOrEqual(edge + 0.5);

  // A run gone to from the thread moves nothing: only the mark does.
  await named(page, "quatrieme", "Run #54").scrollIntoViewIfNeeded();
  await expect(part(page, "quatrieme").getByRole("table")).toBeAttached();
  // The run under it is read too: its skeleton is taller than it.
  await expect(part(page, "dernier").getByText("Avec plaisir.")).toBeAttached();
  const { scrolled } = await standing(page, "quatrieme");
  await part(page, "quatrieme").getByRole("link", { name: "Run #54", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`${studio(runPage("quatrieme"))}$`));
  await expect(part(page, "quatrieme")).toHaveAttribute("aria-current", "true");
  expect((await standing(page, "quatrieme")).scrolled).toBe(scrolled);
  await expect(shown(page)).toHaveCount(4);

  // Its page alone scrolls nothing: the thread does.
  const main = page.getByRole("main");
  expect(await main.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
});

test("the Trace is the page's run alone, and its search draws the matching lines", async ({
  authedPage: page,
  browserCtx,
}) => {
  const { studio } = addressesOf(browserCtx.org);
  await stubConversation(page, browserCtx.org.defaultSpaceId);
  await page.goto(studio(runPage("variante")));
  await expect(part(page, "premier")).toBeVisible();
  await page.getByRole("tab", { name: "Trace" }).click();
  const search = page.getByPlaceholder("Rechercher dans la Trace…");
  await expect(search).toBeVisible();
  const trace = panel(page).getByRole("log");
  await expect(trace).toContainText("Message reçu par l’agent");
  await expect(trace).toContainText("Version formelle.");
  await expect(trace).not.toContainText("Voici le résumé.");
  await search.fill("Paragraphe 24");
  await expect(trace).toContainText("Version formelle.");
  await expect(trace).not.toContainText("Message reçu par l’agent");
  await search.fill("Voici le résumé");
  await expect(trace).toContainText("Aucune entrée correspondante");
  await trace.getByRole("button", { name: "Tout effacer" }).click();
  await expect(trace).toContainText("Message reçu par l’agent");
  // The Journal beside it stands as it was.
  await expect(shown(page)).toHaveCount(4);
});

test("another run is selected from the Journal, which stands still, and Back returns to the one before", async ({
  authedPage: page,
  browserCtx,
}) => {
  const { studio } = addressesOf(browserCtx.org);
  await stubConversation(page, browserCtx.org.defaultSpaceId);
  const said = Array.from({ length: 6 }, (_, i) => `Point ${i + 1}.`).join("\n\n");
  await mockRunTranscript(page, "premier", [
    userEntry(1, "Résume la réunion"),
    assistantText(2, "Je note."),
    toolCallEntry(3, { id: "call_1", name: "take_note", arguments: { title: "Budget" } }),
    toolResultEntry(4, "call_1", { saved: true }),
    assistantText(5, said),
  ]);
  await page.goto(studio(runPage("variante")));
  const [above, below] = [part(page, "premier"), part(page, "variante")];
  await above.getByRole("button", { name: "1 action" }).click();
  await above.scrollIntoViewIfNeeded();
  const title = page.getByRole("main").getByRole("heading", { level: 1 });
  await expect(title).toHaveText("Run #53");
  /** Where both parts are drawn, and how tall: the mark goes from one to the other. */
  const places = async () => [await above.boundingBox(), await below.boundingBox()];
  await expect(above.getByText("Point 6.")).toBeAttached();
  await expect(above.getByRole("button", { name: "take_note" })).toBeVisible();
  await above.evaluate((el) =>
    Promise.all(el.getAnimations({ subtree: true }).map(({ finished }) => finished)),
  );
  const stood = await places();

  // An action: its run is selected, and it is read over the Trace, where its line is marked.
  await above.getByRole("button", { name: "take_note" }).click();
  await expect(page).toHaveURL(new RegExp(`${studio(runPage("premier"))}#trace$`));
  await expect(title).toHaveText("Run #51");
  await expect(panel(page)).toContainText("Budget");
  await expect(above.getByRole("button", { name: "take_note" })).toHaveAttribute(
    "aria-current",
    "true",
  );
  expect(await places()).toEqual(stood);
  await panel(page).getByRole("button", { name: "Retour : Trace" }).click();
  await expect(panel(page).locator("[data-item-id][aria-current]")).toContainText("take_note");
  expect(await places()).toEqual(stood);

  // The other run's Trace, in the row under its reply; the panel says the run the title says.
  const trace = below.getByRole("link", { name: "Trace · Run #53", exact: true });
  await trace.scrollIntoViewIfNeeded();
  const read = await places();
  await trace.click();
  await expect(page).toHaveURL(new RegExp(`${studio(runPage("variante"))}#trace$`));
  await expect(title).toHaveText("Run #53");
  await expect(panel(page).getByRole("log")).toContainText("Version formelle.");
  await expect(panel(page).getByRole("log")).not.toContainText("Je note.");
  expect(await places()).toEqual(read);

  // Its top went out of view with the row scrolled to: Back leads there, where it stood.
  await page.goBack();
  await expect(title).toHaveText("Run #51");
  await expect(panel(page).getByRole("log")).toContainText("Je note.");
  expect(await places()).toEqual(stood);
  await page.goBack();
  await expect(title).toHaveText("Run #53");
  await expect(panel(page).getByRole("tab", { name: "Vue d’ensemble" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  expect(await places()).toEqual(stood);
});

test("a wide panel reads the line of the Trace beside its list, a narrow one over it", async ({
  authedPage: page,
  browserCtx,
}) => {
  const { studio } = addressesOf(browserCtx.org);
  await stubConversation(page, browserCtx.org.defaultSpaceId);
  await mockRunTranscript(page, "variante", [
    userEntry(1, "Résume la réunion"),
    toolCallEntry(2, { id: "call_1", name: "take_note", arguments: { title: "Budget" } }),
    toolResultEntry(3, "call_1", { saved: true }),
    assistantText(4, "C’est noté."),
  ]);
  await page.goto(studio(runPage("variante")));
  await panelOfPage(page);
  await panel(page).getByRole("button", { name: "Agrandir le panneau" }).click();
  await panel(page).getByRole("tab", { name: "Trace" }).click();
  const list = panel(page).getByRole("log");
  const detail = panel(page).getByRole("region", { name: "Détail de la ligne" });
  const marked = list.locator("[data-item-id][aria-current]");
  // None was opened: the first one.
  await expect(list.locator("[data-item-id]").first()).toHaveAttribute("aria-current", "true");
  await expect(marked).toContainText("Message reçu par l’agent");
  await expect(detail).toContainText("Résume la réunion");

  await list.getByText("take_note").click();
  await expect(marked).toContainText("take_note");
  await expect(detail).toContainText("Budget");
  const [left, right] = [(await list.boundingBox())!, (await detail.boundingBox())!];
  expect(left.x + left.width).toBeLessThanOrEqual(right.x + 1);
  await detail.getByRole("button", { name: "Ligne suivante" }).click();
  await expect(marked).toContainText("C’est noté.");

  await panel(page).getByRole("button", { name: "Réduire" }).click();
  await expect(detail).toHaveCount(0);
  await panel(page).getByRole("button", { name: "Retour : Trace" }).click();
  await expect(marked).toContainText("C’est noté.");
});

test("the panel is left as its reader wants it, whatever an address opens, and covers the page on demand", async ({
  authedPage: page,
  browserCtx,
}) => {
  const { studio } = addressesOf(browserCtx.org);
  await stubConversation(page, browserCtx.org.defaultSpaceId);
  await page.goto(studio(runPage("variante")));
  await panelOfPage(page);
  await panel(page).getByRole("button", { name: "Fermer le panneau" }).click();
  await expect(panel(page)).toHaveAttribute("inert", "");
  const show = page.getByRole("button", { name: "Afficher les détails du run" });
  await expect(show).toBeFocused();
  await page.reload();
  await expect(part(page, "variante")).toBeVisible();
  await expect(panel(page)).toHaveAttribute("inert", "");

  await page.goto(studio(runPage("variante") + "#trace"));
  await expect(panel(page).getByRole("log")).toContainText("Version formelle.");
  await panel(page).getByRole("button", { name: "Agrandir le panneau" }).click();
  // Nothing of the page under it is within reach, and it says what it covers: the agent, the run.
  await expect(page.getByRole("main")).toHaveAttribute("inert", "");
  const agent = panel(page).getByTitle("@acme/assistant", { exact: true });
  await expect(agent).toBeVisible();
  await expect(agent.locator(":scope > [aria-hidden]")).toBeVisible();
  await expect(panel(page).getByText("Run #53", { exact: true }).first()).toBeVisible();
  await panel(page).getByRole("button", { name: "Réduire" }).click();
  await expect(page.getByRole("main")).not.toHaveAttribute("inert", "");
  await panel(page).getByRole("button", { name: "Fermer le panneau" }).click();
  await expect(page).toHaveURL(new RegExp(`${studio(runPage("variante"))}$`));
  await page.goto(studio(runPage("premier")));
  await expect(part(page, "premier")).toBeVisible();
  await expect(panel(page)).toHaveAttribute("inert", "");
});

test("what only the panel draws is read once it opens", async ({
  authedPage: page,
  browserCtx,
}) => {
  const { studio } = addressesOf(browserCtx.org);
  await stubConversation(page, browserCtx.org.defaultSpaceId);
  await page.goto(studio(runPage("variante")));
  await panelOfPage(page);
  await panel(page).getByRole("button", { name: "Fermer le panneau" }).click();
  let files = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/files") files++;
  });
  await page.reload();
  await expect(part(page, "variante")).toContainText("Version formelle.");
  await expect(part(page, "premier")).toContainText("Voici le résumé.");
  expect(files).toBe(0);
  await page.getByRole("button", { name: "Afficher les détails du run" }).click();
  await expect.poll(() => files).toBeGreaterThan(0);
});

test("a preview's banner stays within reach of an enlarged panel", async ({
  authedPage: page,
  browserCtx: { org },
}) => {
  const { studio } = addressesOf(org);
  await seedRolePreview(page, {
    orgId: org.orgId,
    orgRole: "member",
    space: {
      spaceId: org.defaultSpaceId,
      role: "preset:viewer",
      roleLabel: "Lecteur",
      spaceName: "Default",
    },
  });
  await stubConversation(page, org.defaultSpaceId);
  await page.goto(studio(runPage("variante")));
  await panelOfPage(page);
  await panel(page).getByRole("button", { name: "Agrandir le panneau" }).click();
  await expect(page.getByRole("main")).toHaveAttribute("inert", "");
  const banner = page.getByTestId("view-as-banner");
  await expect
    .poll(async () => {
      const under = (await banner.boundingBox())!;
      return (await panel(page).boundingBox())!.y >= under.y + under.height;
    })
    .toBe(true);
  await banner.getByRole("button", { name: "Quitter" }).click();
  await expect(banner).toHaveCount(0);
});

test.describe("on a phone", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 320, height: 640 } });

  test("the number of a long run stays whole, at the edge of its row", async ({
    authedPage: page,
    browserCtx: { org },
  }) => {
    const { runs } = await stubRunTree(page, org.defaultSpaceId);
    const numbers = [7, 128, 12845, 128456];
    const agent = { agent_name: AGENT, packageId: "@acme/assistant" };
    runs.push(
      ...exchangeRuns(
        { spaceId: org.defaultSpaceId, ...agent },
        numbers.map((runNumber) => ({
          id: `run${"abcd"[numbers.indexOf(runNumber)]}`,
          runNumber,
          message: textMessage("Résume"),
          duration: 59 * 60_000 + 59_000,
        })),
      ),
    );
    for (const { id } of runs) {
      await mockRunTranscript(page, id, [userEntry(1, "Résume"), assistantText(2, "Bonjour.")]);
    }
    await page.goto(addressesOf(org).studio(runPage("runa")));
    await expect(shown(page)).toHaveCount(4);
    for (const [i, number] of numbers.entries()) {
      const row = shown(page).nth(i);
      const [edge, name] = await Promise.all(
        [row, row.getByText(`Run #${number}`, { exact: true })].map(
          async (of) => (await of.boundingBox())!,
        ),
      );
      expect(name!.height).toBeLessThan(24);
      expect(name!.x + name!.width).toBeCloseTo(edge!.x + edge!.width, 0);
      // Its Trace is still there to press, and to name.
      const trace = row.getByRole("link", { name: `Trace · Run #${number}`, exact: true });
      expect((await trace.boundingBox())!.width).toBeGreaterThanOrEqual(44);
    }
    const room = await thread(page).evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(room).toBe(0);
  });

  test("a thread stays inside its column, and its chooser is wide enough to touch", async ({
    authedPage: page,
    browserCtx,
  }) => {
    const { studio } = addressesOf(browserCtx.org);
    await stubConversation(page, browserCtx.org.defaultSpaceId);
    await page.goto(studio(runPage("quatrieme")));
    await expect(shown(page)).toHaveCount(4);
    await expect(part(page, "quatrieme").getByRole("table")).toBeAttached();

    // What scrolls or is cut inside its own box is not drawn past it.
    const past = await thread(page).evaluate((scroller) => {
      const column = scroller.querySelector("article")!.parentElement!.getBoundingClientRect();
      const clipped = (el: Element) => {
        for (let box = el.parentElement!; box !== scroller; box = box.parentElement!) {
          if (getComputedStyle(box).overflowX !== "visible") return true;
        }
        return false;
      };
      return [...scroller.querySelectorAll("article, article *")]
        .filter((el) => {
          const { left, right, width } = el.getBoundingClientRect();
          return width > 0 && (left < column.left - 0.5 || right > column.right + 0.5);
        })
        .filter((el) => !el.closest(".sr-only") && !clipped(el))
        .map((el) => `${el.tagName} ${el.className} ${el.textContent!.slice(0, 40)}`);
    });
    expect(past).toEqual([]);
    const { scrollWidth, clientWidth } = await thread(page).evaluate(
      ({ scrollWidth, clientWidth }) => ({ scrollWidth, clientWidth }),
    );
    expect(scrollWidth).toBe(clientWidth);

    const previous = page.getByRole("button", { name: "Version précédente", exact: true });
    await previous.scrollIntoViewIfNeeded();
    const { width, height } = (await previous.boundingBox())!;
    expect(Math.min(width, height)).toBeGreaterThanOrEqual(44);
    await previous.tap();
    await expect(page).toHaveURL(new RegExp(`${studio(runPage("deuxieme"))}$`));
    await expect(shown(page)).toHaveCount(2);
  });

  test("the panel is a sheet over the page, closed until a run's Trace or the header opens it", async ({
    authedPage: page,
    browserCtx,
  }) => {
    const { studio } = addressesOf(browserCtx.org);
    await stubConversation(page, browserCtx.org.defaultSpaceId);
    await page.goto(studio(runPage("dernier")));
    await expect(part(page, "dernier").getByText("Avec plaisir.")).toBeVisible();
    const sheet = page.getByRole("dialog", { name: "Détails du run" });
    await expect(sheet).toHaveCount(0);
    const trace = part(page, "dernier").getByRole("link", { name: "Trace · Run #55" });
    const { width, height } = (await trace.boundingBox())!;
    expect(Math.min(width, height)).toBeGreaterThanOrEqual(44);
    await trace.tap();
    await expect(sheet.getByRole("log")).toContainText("Avec plaisir.");
    await sheet.getByRole("button", { name: "Fermer le panneau" }).tap();
    await expect(sheet).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`${studio(runPage("dernier"))}$`));
    await page.getByRole("button", { name: "Afficher les détails du run" }).tap();
    await expect(sheet).toContainText("Exécution");
  });

  test("the tab an address opens is in view, past the edge of the bar", async ({
    authedPage: page,
    browserCtx,
  }) => {
    const { studio } = addressesOf(browserCtx.org);
    await stubConversation(page, browserCtx.org.defaultSpaceId);
    await page.goto(studio(runPage("quatrieme")) + "#trace");
    await expect(page.getByRole("tab", { name: "Trace" })).toBeInViewport({ ratio: 1 });
  });
});
