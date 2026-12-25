// SPDX-License-Identifier: Apache-2.0

/**
 * A conversation held with runs, read on its page: the way there from the runs list, its messages,
 * the branch the reader chooses, and where the page stands, measured in a real browser.
 */

import type { Locator, Page } from "@playwright/test";
import { test, expect } from "../../fixtures/browser.fixture.ts";
import { addressesOf, runRest } from "../../helpers/addresses.ts";
import { assistantText, mockRunTranscript, userEntry } from "../../helpers/chat-transcript.ts";
import { conversationRuns, stubRunTree } from "../../helpers/run-tree.ts";

const REST = "runs/conversations/premier";
const AGENT = "Assistant de rédaction";

/** Taller than the window, so that a message can stand at its top. */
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
 * goes on from « variante »; « dernier » continued a message deleted since.
 */
const MESSAGES = [
  { id: "premier", runNumber: 51, asked: "Résume la réunion", answer: long("Voici le résumé.") },
  { id: "deuxieme", runNumber: 52, asked: "Plus court", answer: long("Je raccourcis.") },
  { id: "variante", runNumber: 53, asked: "Plus formel", answer: long("Version formelle.") },
  { id: "quatrieme", runNumber: 54, asked: `Ajoute ${"x".repeat(200)}`, answer: long(WIDE) },
  { id: "dernier", runNumber: 55, asked: "Merci", answer: long("Avec plaisir.") },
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
      { spaceId, agent_name: AGENT, packageId: "@acme/assistant" },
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

/** The messages on the page, in order, by their run. */
const shown = (page: Page) => page.getByRole("main").getByRole("article");
const message = (page: Page, id: string) => page.locator(`#message-${id}`);

/** Where the page stands: what is left to scroll, and how far each message is from the thread's top. */
const standing = (page: Page, id: string) =>
  message(page, id).evaluate((el) => {
    const main = el.closest("main")!;
    const top = (of: Element) => of.getBoundingClientRect().top;
    return {
      scrolled: main.scrollTop,
      left: main.scrollHeight - main.scrollTop - main.clientHeight,
      offset: top(el) - top(el.parentElement!) - main.scrollTop,
    };
  });

test("a conversation's line opens it on its messages, one branch at a time, and Back returns to the list", async ({
  authedPage: page,
  browserCtx,
}) => {
  const { studio } = addressesOf(browserCtx.org);
  await stubConversation(page, browserCtx.org.defaultSpaceId);
  await page.goto(studio("runs"));
  await page
    .getByRole("table", { name: "Liste des runs" })
    .getByRole("link", { name: `Run #55 (${AGENT}), 5 messages, 1 échec`, exact: true })
    .click();
  await expect(page).toHaveURL(new RegExp(`/${REST}\\?message=dernier$`));

  // The latest of the messages that compete, then what follows it; the deleted one is said.
  await expect(shown(page)).toHaveCount(4);
  const asked = ["Résume la réunion", "Plus formel", "Ajoute", "Merci"];
  for (const [at, text] of asked.entries()) await expect(shown(page).nth(at)).toContainText(text);
  await expect(
    message(page, "dernier").getByText("Message supprimé", { exact: true }),
  ).toBeVisible();
  await expect(page.getByText("Message supprimé", { exact: true })).toHaveCount(1);
  await expect(
    message(page, "variante").getByRole("link", { name: "Run #53", exact: true }),
  ).toHaveAttribute("href", studio(runRest("@acme/assistant", "variante")));

  // The answer starts where the column does.
  const left = async (of: Locator) => (await of.boundingBox())!.x;
  expect(await left(message(page, "premier").getByText("Voici le résumé.", { exact: true }))).toBe(
    await left(message(page, "premier")),
  );

  const chooser = message(page, "variante").getByText("2 / 2", { exact: true });
  await chooser.scrollIntoViewIfNeeded();
  const before = (await chooser.boundingBox())!;
  await page.getByRole("button", { name: "Branche précédente", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/${REST}\\?message=deuxieme$`));
  await expect(shown(page)).toHaveCount(2);
  const failed = message(page, "deuxieme");
  await expect(failed.getByRole("note")).toContainText("Quota du modèle épuisé");
  // The chooser stays under the pointer.
  const chosen = failed.getByText("1 / 2", { exact: true });
  await expect
    .poll(async () => Math.abs((await chosen.boundingBox())!.y - before.y))
    .toBeLessThanOrEqual(1);

  // The keyboard goes on from the chooser of the message now shown.
  await expect(failed.getByRole("button", { name: "Branche suivante", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`/${REST}\\?message=variante$`));
  await expect(
    message(page, "variante").getByRole("button", { name: "Branche précédente", exact: true }),
  ).toBeFocused();

  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`${studio("runs")}$`));
});

test("a conversation stands at the message its address names, and at its end without one", async ({
  authedPage: page,
  browserCtx,
}) => {
  const { studio } = addressesOf(browserCtx.org);
  await stubConversation(page, browserCtx.org.defaultSpaceId);

  await page.goto(studio(REST));
  await expect(message(page, "dernier")).toContainText("Avec plaisir.");
  await expect.poll(async () => (await standing(page, "dernier")).left).toBeLessThanOrEqual(1);
  expect((await standing(page, "dernier")).scrolled).toBeGreaterThan(1000);

  for (const id of ["premier", "variante", "quatrieme"]) {
    await page.goto(studio(`${REST}?message=${id}`));
    await expect(message(page, id).getByText("Paragraphe 24 de la réponse.")).toBeAttached();
    await expect
      .poll(async () => Math.abs((await standing(page, id)).offset))
      .toBeLessThanOrEqual(1);
    expect((await standing(page, id)).left).toBeGreaterThan(100);
  }
});

test.describe("on a phone", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 375, height: 812 } });

  test("a conversation stays inside its column, and its chooser is wide enough to touch", async ({
    authedPage: page,
    browserCtx,
  }) => {
    await stubConversation(page, browserCtx.org.defaultSpaceId);
    await page.goto(addressesOf(browserCtx.org).studio(`${REST}?message=quatrieme`));
    await expect(message(page, "quatrieme").getByRole("table")).toBeAttached();

    // What scrolls or is cut inside its own box is not drawn past it.
    const past = await page.getByRole("main").evaluate((main) => {
      const column = main.querySelector("article")!.parentElement!.getBoundingClientRect();
      const clipped = (el: Element) => {
        for (let box = el.parentElement!; box !== main; box = box.parentElement!) {
          if (getComputedStyle(box).overflowX !== "visible") return true;
        }
        return false;
      };
      return [...main.querySelectorAll("article, article *")]
        .filter((el) => {
          const { left, right, width } = el.getBoundingClientRect();
          return width > 0 && (left < column.left - 0.5 || right > column.right + 0.5);
        })
        .filter((el) => !el.closest(".sr-only") && !clipped(el))
        .map((el) => `${el.tagName} ${el.className} ${el.textContent!.slice(0, 40)}`);
    });
    expect(past).toEqual([]);
    const { scrollWidth, clientWidth } = await page
      .getByRole("main")
      .evaluate(({ scrollWidth, clientWidth }) => ({ scrollWidth, clientWidth }));
    expect(scrollWidth).toBe(clientWidth);

    const previous = page.getByRole("button", { name: "Branche précédente", exact: true });
    await previous.scrollIntoViewIfNeeded();
    const { width, height } = (await previous.boundingBox())!;
    expect(Math.min(width, height)).toBeGreaterThanOrEqual(44);
    await previous.tap();
    await expect(page).toHaveURL(/\?message=deuxieme$/);
    await expect(shown(page)).toHaveCount(2);
  });
});
