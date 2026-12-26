// SPDX-License-Identifier: Apache-2.0

/** The assistant's question, answered from its card with the mouse, the keyboard and a phone. */

import type { Locator } from "@playwright/test";
import { expect, test } from "../../fixtures/browser.fixture.ts";
import { ALL_SPACES, addressesOf } from "../../helpers/addresses.ts";
import { questionEntry, stubConversation } from "../../helpers/chat-path.ts";
import { assistantText, turnEnd, userEntry } from "../../helpers/chat-transcript.ts";

const FOLDER = {
  question: "Dans quel dossier ranger les factures ?",
  choices: [{ label: "Clients", help: "Un dossier par client" }, { label: "Comptabilité" }],
};
const MONTHS = {
  question: "Quels mois ?",
  choices: [{ label: "Octobre" }, { label: "Novembre" }],
  multiple: true,
};
const NAME = { question: "Comment nommer le fichier ?" };
const asking = (...questions: unknown[]) => [
  userEntry(1, "Range mes factures"),
  questionEntry(2, questions),
  turnEnd(3),
];

test("one click answers one question, and the answer can be changed", async ({
  authedPage: page,
  orgOnlyClient,
  browserCtx,
}) => {
  const org = browserCtx.org;
  const chat = await stubConversation(page, orgOnlyClient, org.orgId, [asking(FOLDER)]);
  await page.goto(addressesOf(org).chat(ALL_SPACES, chat.id));
  const card = page.getByTestId("question-card");
  await expect(card).toHaveAccessibleName("L’assistant vous pose une question");
  const composer = page.getByRole("textbox", { name: "Message Appstrate…", exact: true });
  await expect(composer).toHaveAttribute("aria-placeholder", "Répondre à la question…");

  await card.getByText("Clients", { exact: true }).click();
  await expect(card).toHaveAttribute("data-phase", "answered");
  await expect(card).toHaveAccessibleName("L’assistant vous a posé une question");
  // As after any message sent.
  await expect(composer).toBeFocused();
  expect(chat.sends).toHaveLength(1);
  expect(chat.sends[0]).toMatchObject({
    head_turn_id: "trn_1",
    answer: { turn_id: "trn_1", call_id: "call_2", answers: [{ choices: ["Clients"] }] },
  });
  await expect(page.getByText("C'est noté.")).toBeVisible();
  await expect(card.getByRole("radio")).toHaveCount(0);
  await expect(composer).not.toHaveAttribute("aria-placeholder", "Répondre à la question…");

  const change = card.getByRole("button", { name: "Changer la réponse" });
  await change.click();
  await expect(card.getByRole("radio", { name: /^Clients/ })).toBeChecked();
  await card.getByRole("button", { name: "Annuler" }).click();
  await expect(change).toBeFocused();
  await change.click();
  await card.getByRole("textbox", { name: "Votre propre réponse" }).fill("et une copie à Léa");
  // With words of one's own, a click on a choice only takes it.
  await card.getByText("Comptabilité", { exact: true }).click();
  await card.getByText("Clients", { exact: true }).click();
  await expect(card.getByRole("radio", { name: /^Clients/ })).toBeChecked();
  expect(chat.sends).toHaveLength(1);
  await card.getByRole("button", { name: "Répondre", exact: true }).click();
  await expect.poll(() => chat.sends.length).toBe(2);
  expect(chat.sends[1]).toMatchObject({
    replaces_turn_id: "trn_2",
    answer: { answers: [{ choices: ["Clients"], text: "et une copie à Léa" }] },
  });
  await expect(card.getByText("2 / 2")).toBeVisible();
  await card.getByRole("button", { name: "Version précédente" }).click();
  await expect(card.getByText("1 / 2")).toBeVisible();
  await expect(card).not.toContainText("et une copie à Léa");
  // The button that was pressed stops there: the other one has the focus.
  await expect(card.getByRole("button", { name: "Version suivante" })).toBeFocused();
  await expect(card).not.toContainText("autre onglet");
  // Said again by a page that did not give it, the answer is still this tab's own.
  await page.reload();
  await card.getByRole("button", { name: "Relancer", exact: true }).click();
  await expect.poll(() => chat.sends.length).toBe(3);
  await expect(card.getByText("3 / 3")).toBeVisible();
  await expect(card).not.toContainText("autre onglet");
});

test("the keyboard fills several questions and answers once", async ({
  authedPage: page,
  orgOnlyClient,
  browserCtx,
}) => {
  const org = browserCtx.org;
  const chat = await stubConversation(page, orgOnlyClient, org.orgId, [
    asking(FOLDER, MONTHS, NAME),
  ]);
  await page.goto(addressesOf(org).chat(ALL_SPACES, chat.id));
  const card = page.getByTestId("question-card");
  await expect(card).toHaveAccessibleName("L’assistant vous pose 3 questions");
  const folder = card.getByRole("radiogroup", { name: FOLDER.question });
  await folder.getByRole("radio").first().focus();
  await page.keyboard.press("ArrowDown");
  await expect(folder.getByRole("radio", { name: "Comptabilité" })).toBeChecked();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  for (const month of ["Octobre", "Novembre"]) {
    const box = card.getByRole("checkbox", { name: month });
    await expect(box).toBeFocused();
    await page.keyboard.press("Space");
    await expect(box).toBeChecked();
    await page.keyboard.press("Tab");
  }
  await page.keyboard.press("Tab");
  await expect(card.getByRole("textbox", { name: NAME.question })).toBeFocused();
  await page.keyboard.type("factures.pdf");
  await page.keyboard.press("Tab");
  await expect(card.getByRole("button", { name: "Répondre", exact: true })).toBeFocused();
  expect(chat.sends).toHaveLength(0);
  await page.keyboard.press("Enter");
  await expect(card).toHaveAttribute("data-phase", "answered");
  expect(chat.sends).toMatchObject([
    {
      answer: {
        answers: [
          { choices: ["Comptabilité"] },
          { choices: ["Octobre", "Novembre"] },
          { text: "factures.pdf" },
        ],
      },
    },
  ]);
});

test("the arrows go through one question's choices without answering it", async ({
  authedPage: page,
  orgOnlyClient,
  browserCtx,
}) => {
  const org = browserCtx.org;
  const chat = await stubConversation(page, orgOnlyClient, org.orgId, [asking(FOLDER)]);
  await page.goto(addressesOf(org).chat(ALL_SPACES, chat.id));
  const card = page.getByTestId("question-card");
  await card.getByRole("radio").first().focus();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Space");
  await expect(card.getByRole("radio", { name: /^Clients/ })).toBeChecked();
  await expect(card).toHaveAttribute("data-phase", "open");
  expect(chat.sends).toHaveLength(0);
  await card.getByRole("button", { name: "Passer" }).press("Enter");
  await expect(card).toContainText("Vous avez passé cette question.");
  expect(chat.sends).toMatchObject([{ answer: { call_id: "call_2", skipped: true } }]);
});

test("a refused answer stays filled in, and what is typed in the composer answers too", async ({
  authedPage: page,
  orgOnlyClient,
  browserCtx,
}) => {
  const org = browserCtx.org;
  const chat = await stubConversation(page, orgOnlyClient, org.orgId, [asking(NAME)]);
  chat.refusals.push([429, "chat_capacity"], null);
  await page.goto(addressesOf(org).chat(ALL_SPACES, chat.id));
  const card = page.getByTestId("question-card");
  const name = card.getByRole("textbox", { name: NAME.question });
  await name.fill("factures.pdf");
  await card.getByRole("button", { name: "Répondre", exact: true }).click();
  await expect(card.getByRole("alert")).toContainText("Le chat est momentanément saturé.");
  await expect(name).toHaveValue("factures.pdf");
  // The network cut while it is sent.
  await card.getByRole("button", { name: "Répondre", exact: true }).click();
  await expect(card.getByRole("alert")).toBeVisible();
  await expect(name).toHaveValue("factures.pdf");

  const composer = page.getByRole("textbox", { name: "Message Appstrate…", exact: true });
  await composer.fill("factures-2026.pdf");
  await page.keyboard.press("Enter");
  await expect(card).toContainText("Vous avez répondu par le message qui suit.");
  expect(chat.sends[2]).toMatchObject({ message: { parts: [{ text: "factures-2026.pdf" }] } });
  expect(chat.sends[2]).not.toHaveProperty("answer");
});

test("on a phone, an answer does not put the keyboard up", async ({
  authedPage: page,
  orgOnlyClient,
  browserCtx,
}) => {
  const org = browserCtx.org;
  await page.setViewportSize({ width: 375, height: 812 });
  const chat = await stubConversation(page, orgOnlyClient, org.orgId, [[userEntry(1, "Bonjour")]]);
  chat.replies(questionEntry(0, [FOLDER]));
  await page.goto(addressesOf(org).chat(ALL_SPACES, chat.id));
  const composer = page.getByRole("textbox", { name: "Message Appstrate…", exact: true });
  await composer.fill("Range mes factures");
  await page.keyboard.press("Enter");
  const card = page.getByTestId("question-card");
  await expect(card).toHaveAttribute("data-phase", "open");
  chat.replies(assistantText(0, "C'est noté."));
  await card.getByText("Clients", { exact: true }).click();
  await expect(page.getByText("C'est noté.")).toBeVisible();
  await expect(card).toBeFocused();
});

const three = { choices: ["Premier", "Deuxième", "Troisième"].map((label) => ({ label })) };
const several = (count: number) =>
  Array.from({ length: count }, (_, i) => ({ question: `Question ${i + 1} ?`, ...three }));
const LONG = Array.from({ length: 40 }, (_, i) => `ligne ${i}`).join("\n\n");

/** Where the card is in the thread's view, and how far the thread is from its bottom. */
const placeOf = (card: Locator) =>
  card.evaluate((element) => {
    const view = element.closest("[data-thread-viewport]")!;
    const { top, height } = element.getBoundingClientRect();
    return {
      top: Math.round(top - view.getBoundingClientRect().top),
      height: Math.round(height),
      fromBottom: Math.round(view.scrollHeight - view.scrollTop - view.clientHeight),
    };
  });

for (const [width, height] of [
  [1280, 720],
  [375, 812],
] as const) {
  test(`is read from its head at ${width} px, whole when it fits`, async ({
    authedPage: page,
    orgOnlyClient,
    browserCtx,
  }) => {
    const org = browserCtx.org;
    await page.setViewportSize({ width, height });
    const turns = (count: number) => [
      [userEntry(1, "Range"), assistantText(2, LONG), questionEntry(3, several(count)), turnEnd(4)],
    ];
    const card = page.getByTestId("question-card");
    const composer = page.getByRole("textbox", { name: "Message Appstrate…", exact: true });
    const settled = async () => {
      await expect(card).toHaveAttribute("data-phase", "open");
      // The thread's own scrolling is over.
      await page.waitForTimeout(400);
      return placeOf(card);
    };

    // On opening.
    const small = await stubConversation(page, orgOnlyClient, org.orgId, turns(1));
    await page.goto(addressesOf(org).chat(ALL_SPACES, small.id));
    const fits = await settled();
    expect(fits.fromBottom).toBeLessThanOrEqual(1);
    expect(fits.top).toBeGreaterThan(8);
    const tall = await stubConversation(page, orgOnlyClient, org.orgId, turns(4));
    await page.goto(addressesOf(org).chat(ALL_SPACES, tall.id));
    const opened = await settled();
    expect(opened.top).toBe(8);
    expect(opened.height).toBeLessThan(1_000);

    // Arriving under the eyes of someone at the bottom, then of someone who has scrolled up.
    const live = await stubConversation(page, orgOnlyClient, org.orgId, [
      [userEntry(1, "Bonjour"), assistantText(2, LONG), turnEnd(3)],
    ]);
    live.replies(questionEntry(0, several(4)));
    await page.goto(addressesOf(org).chat(ALL_SPACES, live.id));
    await composer.fill("Range");
    await page.keyboard.press("Enter");
    expect((await settled()).top).toBe(8);
    const title = "L’assistant vous pose 4 questions";
    await expect(page.getByRole("status").getByText(title, { exact: true })).toHaveCount(1);

    const away = await stubConversation(page, orgOnlyClient, org.orgId, [
      [userEntry(1, "Bonjour"), assistantText(2, LONG), turnEnd(3)],
    ]);
    away.replies(questionEntry(0, several(4)));
    await page.goto(addressesOf(org).chat(ALL_SPACES, away.id));
    const view = page.locator("[data-thread-viewport]");
    await expect(page.getByText("ligne 39")).toBeInViewport();
    await page.waitForTimeout(400);
    await view.hover();
    await page.mouse.wheel(0, -600);
    await page.waitForTimeout(400);
    const at = await view.evaluate((element) => element.scrollTop);
    expect(at).toBeGreaterThan(0);
    away.sentElsewhere({ message: { parts: [{ type: "text", text: "Range" }] } });
    await settled();
    expect(await view.evaluate((element) => element.scrollTop)).toBe(at);
  });
}

test("a version switch that brings a tall card keeps the message in its place", async ({
  authedPage: page,
  orgOnlyClient,
  browserCtx,
}) => {
  const org = browserCtx.org;
  const chat = await stubConversation(page, orgOnlyClient, org.orgId, [
    [userEntry(1, "Bonjour"), assistantText(2, LONG), turnEnd(3)],
    [userEntry(4, "Range"), questionEntry(5, several(4)), turnEnd(6)],
  ]);
  chat.sentElsewhere({
    replaces_turn_id: "trn_2",
    message: { parts: [{ type: "text", text: "Range tout" }] },
  });
  await page.goto(addressesOf(org).chat(ALL_SPACES, chat.id));
  // At the bottom, which the thread follows.
  await expect(page.getByText("C'est noté.")).toBeInViewport();
  await page.waitForTimeout(400);
  const top = async (text: string) =>
    (await page.getByText(text, { exact: true }).boundingBox())!.y;
  const before = await top("Range tout");
  await page.getByRole("button", { name: "Version précédente" }).click();
  await expect(page.getByTestId("question-card")).toHaveAttribute("data-phase", "open");
  await page.waitForTimeout(400);
  expect(Math.abs((await top("Range")) - before)).toBeLessThanOrEqual(2);
});

for (const typed of ["un dossier par mois", ""]) {
  test(`another tab's answer leaves the focus in reach, ${typed ? "and what was typed in the composer" : "on the card"}`, async ({
    authedPage: page,
    orgOnlyClient,
    browserCtx,
  }) => {
    const org = browserCtx.org;
    const chat = await stubConversation(page, orgOnlyClient, org.orgId, [asking(FOLDER)]);
    await page.goto(addressesOf(org).chat(ALL_SPACES, chat.id));
    const card = page.getByTestId("question-card");
    const words = card.getByRole("textbox", { name: "Votre propre réponse" });
    await words.focus();
    await words.fill(typed);
    chat.sentElsewhere({
      answer: { turn_id: "trn_1", call_id: "call_2", answers: [{ choices: ["Clients"] }] },
    });
    await expect(card).toHaveAttribute("data-phase", "answered");
    await expect(card.getByText("Réponse donnée dans un autre onglet.")).toHaveCount(1);
    const composer = page.getByRole("textbox", { name: "Message Appstrate…", exact: true });
    await expect(composer).toHaveText(typed);
    await expect(typed ? composer : card).toBeFocused();
    expect(chat.sends).toHaveLength(0);
  });
}

test("a field of the thread that takes the focus moves nothing sideways", async ({
  authedPage: page,
  orgOnlyClient,
  browserCtx,
}) => {
  const org = browserCtx.org;
  const chat = await stubConversation(page, orgOnlyClient, org.orgId, [asking(FOLDER)]);
  await page.goto(addressesOf(org).chat(ALL_SPACES, chat.id));
  const words = page.getByRole("textbox", { name: "Votre propre réponse" });
  const left = (await words.boundingBox())!.x;
  await words.click();
  await words.fill("Ailleurs");
  const main = page.getByRole("main");
  expect(await main.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
  expect(await main.evaluate((element) => element.scrollLeft)).toBe(0);
  expect((await words.boundingBox())!.x).toBe(left);
});

for (const colorScheme of ["light", "dark"] as const) {
  test(`fits a 375 px phone, ${colorScheme}`, async ({
    authedPage: page,
    orgOnlyClient,
    browserCtx,
  }, testInfo) => {
    const org = browserCtx.org;
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    await page.setViewportSize({ width: 375, height: 812 });
    const long = { label: "Comptabilité générale et analytique de l’exercice en cours" };
    const chat = await stubConversation(page, orgOnlyClient, org.orgId, [
      asking({ ...FOLDER, choices: [...FOLDER.choices, long] }, MONTHS),
    ]);
    await page.goto(addressesOf(org).chat(ALL_SPACES, chat.id));
    const card = page.getByTestId("question-card");
    await expect(card).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("open.png"), fullPage: true });
    const fits = () =>
      card.evaluate((element) => {
        const { left, right } = element.getBoundingClientRect();
        return left >= 0 && right <= innerWidth && element.scrollWidth <= element.clientWidth;
      });
    expect(await fits()).toBe(true);
    const answer = card.getByRole("button", { name: "Répondre", exact: true });
    expect((await answer.boundingBox())!.height).toBeGreaterThanOrEqual(40);
    await card.getByText(long.label).click();
    await answer.click();
    await expect(card).toHaveAttribute("data-phase", "answered");
    await expect(card).toContainText("Sans réponse");
    expect(await fits()).toBe(true);
    for (const name of ["Changer la réponse", "Relancer"]) {
      const box = await card.getByRole("button", { name }).boundingBox();
      expect(box!.width).toBeGreaterThanOrEqual(28);
    }
    await page.screenshot({ path: testInfo.outputPath("answered.png"), fullPage: true });
  });
}
