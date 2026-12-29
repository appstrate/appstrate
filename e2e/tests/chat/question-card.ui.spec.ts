// SPDX-License-Identifier: Apache-2.0

/** The assistant's question, answered from its card with the mouse, the keyboard and a phone. */

import type { Locator } from "@playwright/test";
import { expect, test } from "../../fixtures/browser.fixture.ts";
import { ALL_SPACES, addressesOf } from "../../helpers/addresses.ts";
import { questionEntry, stubConversation } from "../../helpers/chat-path.ts";
import { assistantText, turnEnd, userEntry } from "../../helpers/chat-transcript.ts";
import { expectOutOfUse, heightOf } from "../../helpers/question-form.ts";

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
  openChat,
}) => {
  const chat = await openChat(asking(FOLDER));
  const card = page.getByTestId("question-card");
  const answer = page.locator('[data-turn="trn_2"]');
  await expect(card).toHaveAccessibleName("L’assistant vous pose une question");
  const composer = page.getByRole("textbox", { name: "Message Appstrate…", exact: true });
  await expect(composer).toHaveAttribute("aria-placeholder", "Répondre à la question…");
  const height = await heightOf(card);

  await card.getByText("Clients", { exact: true }).click();
  await expect(card).toHaveAttribute("data-phase", "answered");
  // As after any message sent.
  await expect(composer).toBeFocused();
  expect(chat.sends).toHaveLength(1);
  expect(chat.sends[0]).toMatchObject({
    head_turn_id: "trn_1",
    answer: { runId: "trn_1", answers: [{ choices: ["Clients"] }] },
  });
  await expect(page.getByText("C'est noté.")).toBeVisible();
  await expectOutOfUse(card, height);
  await expect(card.getByRole("radio", { name: /^Clients/ })).toBeChecked();
  await expect(answer).toContainText("Clients");
  await expect(answer).not.toContainText("Comptabilité");
  await expect(composer).not.toHaveAttribute("aria-placeholder", "Répondre à la question…");

  const change = page.getByRole("button", { name: "Changer la réponse" });
  const form = page.getByRole("group", { name: "Changer la réponse" });
  await change.click();
  await expect(form).toBeFocused();
  await expect(form.getByRole("radio", { name: /^Clients/ })).toBeChecked();
  await form.getByRole("button", { name: "Annuler" }).click();
  await expect(change).toBeFocused();
  await change.press("Enter");
  await page.keyboard.press("Escape");
  await expect(form).toHaveCount(0);
  await expect(change).toBeFocused();
  await change.click();
  await form.getByRole("textbox", { name: "Votre propre réponse" }).fill("et une copie à Léa");
  // With words of one's own, a click on a choice only takes it.
  await form.getByText("Comptabilité", { exact: true }).click();
  await form.getByText("Clients", { exact: true }).click();
  await expect(form.getByRole("radio", { name: /^Clients/ })).toBeChecked();
  expect(chat.sends).toHaveLength(1);
  await form.getByRole("button", { name: "Répondre", exact: true }).click();
  await expect.poll(() => chat.sends.length).toBe(2);
  expect(chat.sends[1]).toMatchObject({
    replaces_turn_id: "trn_2",
    answer: { answers: [{ choices: ["Clients"], text: "et une copie à Léa" }] },
  });
  await expect(page.getByText("2 / 2")).toBeVisible();
  const copy = page.getByRole("definition").filter({ hasText: "et une copie à Léa" });
  await expect(copy).toBeVisible();
  // The card holds the version shown.
  const own = card.getByRole("textbox", { name: "Votre propre réponse" });
  await expect(own).toHaveValue("et une copie à Léa");
  await page.getByRole("button", { name: "Version précédente" }).click();
  await expect(page.getByText("1 / 2")).toBeVisible();
  await expect(copy).toHaveCount(0);
  await expect(own).toHaveValue("");
  // The button that was pressed stops there: the other one has the focus.
  await expect(page.getByRole("button", { name: "Version suivante" })).toBeFocused();
  await page.reload();
  await answer.getByRole("button", { name: "Relancer", exact: true }).click();
  await expect.poll(() => chat.sends.length).toBe(3);
  await expect(page.getByText("3 / 3")).toBeVisible();
});

test("the keyboard fills several questions and answers once", async ({
  authedPage: page,
  openChat,
}) => {
  const chat = await openChat(asking(FOLDER, MONTHS, NAME));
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
  const height = await heightOf(card);
  await page.keyboard.press("Enter");
  await expect(card).toHaveAttribute("data-phase", "answered");
  await expectOutOfUse(card, height);
  await expect(card.getByRole("checkbox", { checked: true })).toHaveCount(2);
  await expect(card.getByRole("textbox", { name: NAME.question })).toHaveValue("factures.pdf");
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
  openChat,
}) => {
  const chat = await openChat(asking(FOLDER));
  const card = page.getByTestId("question-card");
  await card.getByRole("radio").first().focus();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Space");
  await expect(card.getByRole("radio", { name: /^Clients/ })).toBeChecked();
  await expect(card).toHaveAttribute("data-phase", "open");
  expect(chat.sends).toHaveLength(0);
  const height = await heightOf(card);
  await card.getByRole("button", { name: "Passer" }).press("Enter");
  await expect(page.getByText("Passé, sans réponse.")).toBeVisible();
  await expectOutOfUse(card, height);
  await expect(card.getByRole("radio", { checked: true })).toHaveCount(0);
  expect(chat.sends).toMatchObject([{ answer: { runId: "trn_1", skipped: true } }]);
});

test("a refused answer stays filled in, and what is typed in the composer answers too", async ({
  authedPage: page,
  openChat,
}) => {
  const chat = await openChat(asking(NAME));
  chat.refusals.push([429, "chat_capacity"], null);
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
  await expect(card).toHaveAttribute("data-phase", "answered");
  await expect(page.getByText("factures-2026.pdf", { exact: true })).toBeVisible();
  expect(chat.sends[2]).toMatchObject({ message: { parts: [{ text: "factures-2026.pdf" }] } });
  expect(chat.sends[2]).not.toHaveProperty("answer");
});

test("on a phone, an answer does not put the keyboard up", async ({
  authedPage: page,
  openChat,
}) => {
  await page.setViewportSize({ width: 375, height: 812 });
  const chat = await openChat([userEntry(1, "Bonjour")]);
  chat.replies(questionEntry(0, [FOLDER]));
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
    openChat,
  }) => {
    await page.setViewportSize({ width, height });
    const asked = (count: number) => [
      userEntry(1, "Range"),
      assistantText(2, LONG),
      questionEntry(3, several(count)),
      turnEnd(4),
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
    await openChat(asked(1));
    const fits = await settled();
    expect(fits.fromBottom).toBeLessThanOrEqual(1);
    expect(fits.top).toBeGreaterThan(8);
    await openChat(asked(4));
    const opened = await settled();
    expect(opened.top).toBe(8);
    expect(opened.height).toBeLessThan(1_000);

    // Arriving under the eyes of someone at the bottom, then of someone who has scrolled up.
    const live = await openChat([userEntry(1, "Bonjour"), assistantText(2, LONG), turnEnd(3)]);
    live.replies(questionEntry(0, several(4)));
    await composer.fill("Range");
    await page.keyboard.press("Enter");
    expect((await settled()).top).toBe(8);
    const title = "L’assistant vous pose 4 questions";
    await expect(page.getByRole("status").getByText(title, { exact: true })).toHaveCount(1);

    const away = await openChat([userEntry(1, "Bonjour"), assistantText(2, LONG), turnEnd(3)]);
    away.replies(questionEntry(0, several(4)));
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
    openChat,
  }) => {
    const chat = await openChat(asking(FOLDER));
    const card = page.getByTestId("question-card");
    const words = card.getByRole("textbox", { name: "Votre propre réponse" });
    await words.focus();
    await words.fill(typed);
    chat.sentElsewhere({
      answer: { runId: "trn_1", answers: [{ choices: ["Clients"] }] },
    });
    await expect(card).toHaveAttribute("data-phase", "answered");
    await expect(page.locator('[data-turn="trn_2"]')).toContainText("Clients");
    const composer = page.getByRole("textbox", { name: "Message Appstrate…", exact: true });
    await expect(composer).toHaveText(typed);
    await expect(typed ? composer : card).toBeFocused();
    expect(chat.sends).toHaveLength(0);
  });
}

test("a message sent from another tab keeps what was typed on the card, in the composer", async ({
  authedPage: page,
  openChat,
}) => {
  const chat = await openChat(asking(FOLDER));
  const words = page
    .getByTestId("question-card")
    .getByRole("textbox", { name: "Votre propre réponse" });
  await words.fill("un dossier par mois");
  chat.sentElsewhere({ message: { parts: [{ type: "text", text: "Range" }] } });
  await expect(page.getByText("Range", { exact: true })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Message Appstrate…", exact: true })).toHaveText(
    "un dossier par mois",
  );
});

test("a field of the thread that takes the focus moves nothing sideways", async ({
  authedPage: page,
  openChat,
}) => {
  await openChat(asking(FOLDER));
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
  test(`fits a 375 px phone, ${colorScheme}`, async ({ authedPage: page, openChat }, testInfo) => {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    await page.setViewportSize({ width: 375, height: 812 });
    const long = { label: "Comptabilité générale et analytique de l’exercice en cours" };
    await openChat(asking({ ...FOLDER, choices: [...FOLDER.choices, long] }, MONTHS));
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
    const height = await heightOf(card);
    await answer.click();
    await expect(card).toHaveAttribute("data-phase", "answered");
    await expectOutOfUse(card, height);
    const said = page.locator('[data-turn="trn_2"]');
    await expect(said).toContainText("Sans réponse");
    expect(await fits()).toBe(true);
    for (const name of ["Changer la réponse", "Relancer"]) {
      const box = await said.getByRole("button", { name }).boundingBox();
      expect(box!.width).toBeGreaterThanOrEqual(28);
    }
    await page.screenshot({ path: testInfo.outputPath("answered.png"), fullPage: true });
  });
}
