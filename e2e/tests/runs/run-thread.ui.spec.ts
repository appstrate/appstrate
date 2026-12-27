// SPDX-License-Identifier: Apache-2.0

/**
 * The Journal of a run that continues others: the way there from the runs list, the parts of its
 * exchange as they are asked for, the version the reader chooses, and where the thread stands, measured
 * in a real browser.
 */

import type { Locator, Page } from "@playwright/test";
import { test, expect } from "../../fixtures/browser.fixture.ts";
import { addressesOf, runRest } from "../../helpers/addresses.ts";
import { assistantText, mockRunTranscript, userEntry } from "../../helpers/chat-transcript.ts";
import { conversationRuns, stubRunTree } from "../../helpers/run-tree.ts";

const AGENT = "Assistant de rédaction";
const journal = (id: string) => `${runRest("@acme/assistant", id)}#journal`;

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
const EDGES: Record<string, Partial<Parameters<typeof conversationRuns>[1][number]>> = {
  deuxieme: { status: "failed", error: "Quota du modèle épuisé" },
  variante: { previous_response_id: "premier" },
  dernier: { previous_response_id: null },
};

async function stubConversation(page: Page, spaceId: string) {
  const { runs } = await stubRunTree(page, spaceId);
  runs.push(
    ...conversationRuns(
      {
        spaceId,
        agent_name: AGENT,
        packageId: "@acme/assistant",
        message_field: "message",
      },
      MESSAGES.map(({ id, runNumber, asked }) => ({
        id,
        runNumber,
        input: { message: asked },
        ...EDGES[id],
      })),
    ),
  );
  for (const { id, asked, answer } of MESSAGES) {
    await mockRunTranscript(page, id, [userEntry(1, asked), assistantText(2, answer)]);
  }
}

const thread = (page: Page) => page.getByRole("log", { name: "Événements du run" });
/** The parts of the thread, in order. */
const shown = (page: Page) => thread(page).getByRole("article");
const part = (page: Page, id: string) => page.locator(`#part-${id}`);

const line = (page: Page, id: string) => page.locator(`#line-${id}`);
const top = async (of: Locator) => (await of.boundingBox())!.y;

const more = (page: Page, name: string) => thread(page).getByRole("button", { name, exact: true });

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

test("an exchange's line opens the Journal of its newest run, one branch at a time, and Back returns to the list", async ({
  authedPage: page,
  browserCtx,
}) => {
  const { studio } = addressesOf(browserCtx.org);
  await stubConversation(page, browserCtx.org.defaultSpaceId);
  await page.goto(studio("runs"));
  await page
    .getByRole("table", { name: "Liste des runs" })
    .getByRole("link", { name: `Run #55 (${AGENT}), 5 runs, 1 échec`, exact: true })
    .click();
  await expect(page).toHaveURL(new RegExp(`${studio(journal("dernier"))}$`));

  // Its run alone, under the way to those before it; the deleted one is said.
  await expect(shown(page)).toHaveCount(1);
  await expect(more(page, "Afficher les 3 runs précédents")).toBeInViewport();
  await expect(part(page, "dernier").getByText("Avec plaisir.")).toBeVisible();
  const stood = await top(line(page, "dernier"));
  await more(page, "Afficher les 3 runs précédents").click();
  // Under the others it stays where it was, short as it is.
  await expect(part(page, "quatrieme").getByRole("table")).toBeAttached();
  await expect
    .poll(async () => Math.abs((await top(line(page, "dernier"))) - stood))
    .toBeLessThanOrEqual(1);
  // The latest of the runs that compete, then what follows it.
  await expect(shown(page)).toHaveCount(4);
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
  ).toHaveAttribute("href", studio(journal("variante")));
  // A run's line opens its part: what the person said is under it.
  expect(await top(part(page, "variante").getByRole("link", { name: "Run #53" }))).toBeLessThan(
    await top(part(page, "variante").getByText("Plus formel", { exact: true })),
  );
  // The page's own run is named and marked, not linked.
  await expect(part(page, "dernier").getByText("Ce run", { exact: true })).toHaveCount(1);
  await expect(part(page, "dernier").getByRole("link", { name: "Run #55" })).toHaveCount(0);

  // The answer starts where the column does.
  const left = async (of: Locator) => (await of.boundingBox())!.x;
  expect(await left(part(page, "premier").getByText("Voici le résumé.", { exact: true }))).toBe(
    await left(part(page, "premier")),
  );

  const chooser = part(page, "variante").getByText("2 / 2", { exact: true });
  await chooser.scrollIntoViewIfNeeded();
  const before = (await chooser.boundingBox())!;
  await page.getByRole("button", { name: "Version précédente", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`${studio(journal("deuxieme"))}$`));
  await expect(shown(page)).toHaveCount(2);
  const failed = part(page, "deuxieme");
  await expect(failed.getByRole("note")).toContainText("Quota du modèle épuisé");
  // The chooser stays under the pointer.
  const chosen = failed.getByText("1 / 2", { exact: true });
  await expect
    .poll(async () => Math.abs((await chosen.boundingBox())!.y - before.y))
    .toBeLessThanOrEqual(1);

  // The keyboard goes on from the chooser of the run now shown.
  await expect(failed.getByRole("button", { name: "Version suivante", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  // The version itself, with what was drawn after it.
  await expect(page).toHaveURL(new RegExp(`${studio(journal("variante"))}$`));
  await expect(shown(page)).toHaveCount(4);
  await expect(
    part(page, "variante").getByRole("button", { name: "Version précédente", exact: true }),
  ).toBeFocused();

  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`${studio("runs")}$`));
});

test("a thread opens on its run alone, and each side comes without moving what is in view", async ({
  authedPage: page,
  browserCtx,
}) => {
  const { studio } = addressesOf(browserCtx.org);
  await stubConversation(page, browserCtx.org.defaultSpaceId);
  await page.goto(studio(journal("variante")));
  await expect(part(page, "variante").getByText("Paragraphe 24 de la réponse.")).toBeAttached();
  await expect(shown(page)).toHaveCount(1);
  expect((await standing(page, "variante")).scrolled).toBe(0);

  // Its line is there from the start, and stands where it was once the run before it is read.
  const stood = await top(line(page, "variante"));
  await more(page, "Afficher le run précédent").click();
  await expect(part(page, "premier").getByText("Paragraphe 24 de la réponse.")).toBeAttached();
  await expect
    .poll(async () => Math.abs((await top(line(page, "variante"))) - stood))
    .toBeLessThanOrEqual(1);
  await expect(part(page, "variante")).toBeFocused();

  // The next run takes the place of the button.
  const next = more(page, "Afficher les 2 runs suivants");
  await next.scrollIntoViewIfNeeded();
  const pressed = await top(next);
  await next.click();
  await expect(shown(page)).toHaveCount(4);
  await expect(part(page, "quatrieme").getByRole("table")).toBeAttached();
  await expect
    .poll(async () => Math.abs((await top(line(page, "quatrieme"))) - pressed))
    .toBeLessThanOrEqual(1);
  await expect(part(page, "quatrieme")).toBeFocused();

  // A run gone to from the thread moves nothing: only the mark does.
  const { scrolled } = await standing(page, "quatrieme");
  await part(page, "quatrieme").getByRole("link", { name: "Run #54", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`${studio(journal("quatrieme"))}$`));
  await expect(line(page, "quatrieme")).toContainText("Ce run");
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
  await page.goto(studio(journal("variante")));
  await more(page, "Afficher le run précédent").click();
  await expect(part(page, "premier")).toBeVisible();
  await page.getByRole("tab", { name: "Trace" }).click();
  const search = page.getByPlaceholder("Rechercher dans la Trace…");
  await expect(search).toBeVisible();
  // The Journal leaves a frame after the Trace is there.
  await expect(thread(page)).toHaveCount(1);
  await expect(thread(page)).toContainText("Plus formel");
  await expect(thread(page)).not.toContainText("Résume la réunion");
  await search.fill("Paragraphe 24");
  await expect(thread(page)).toContainText("Version formelle.");
  await expect(thread(page)).not.toContainText("Plus formel");
  await search.fill("Voici le résumé");
  await expect(thread(page)).toContainText("Aucune entrée correspondante");
  await more(page, "Tout effacer").click();
  await expect(thread(page)).toContainText("Plus formel");
});

test.describe("on a phone", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 320, height: 640 } });

  test("a thread stays inside its column, and its chooser is wide enough to touch", async ({
    authedPage: page,
    browserCtx,
  }) => {
    const { studio } = addressesOf(browserCtx.org);
    await stubConversation(page, browserCtx.org.defaultSpaceId);
    await page.goto(studio(journal("quatrieme")));
    await more(page, "Afficher les 2 runs précédents").tap();
    await expect(shown(page)).toHaveCount(3);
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
    await expect(page).toHaveURL(new RegExp(`${studio(journal("deuxieme"))}$`));
    await expect(shown(page)).toHaveCount(2);
  });

  test("the tab an address opens is in view, past the edge of the bar", async ({
    authedPage: page,
    browserCtx,
  }) => {
    const { studio } = addressesOf(browserCtx.org);
    await stubConversation(page, browserCtx.org.defaultSpaceId);
    await page.goto(studio(journal("quatrieme")).replace("#journal", "#trace"));
    await expect(page.getByRole("tab", { name: "Trace" })).toBeInViewport({ ratio: 1 });
  });
});
