// SPDX-License-Identifier: Apache-2.0

/** The question of an agent the assistant launched, answered under its line. */

import { expect, test } from "../../fixtures/browser.fixture.ts";
import { agentQuestionEntries } from "../../helpers/chat-path.ts";
import { assistantText, turnEnd, userEntry } from "../../helpers/chat-transcript.ts";

const PERIOD = {
  question: "Sur quelle période faire le bilan ?",
  choices: [{ label: "Par mois", help: "Douze tableaux" }, { label: "Par trimestre" }],
};
const FORMAT = { question: "Dans quel format ?" };
const asking = (...questions: unknown[]) => [
  userEntry(1, "Fais le bilan"),
  ...agentQuestionEntries(2, "run_asks", questions),
  turnEnd(4),
];

test("one click replies to it, and the reply can be changed until the agent goes on from it", async ({
  authedPage: page,
  openChat,
}) => {
  let answered = false;
  await page.route("**/api/orgs/*/runs?id=*", (route) =>
    route.fulfill({
      json: {
        object: "list",
        hasMore: false,
        data: [{ id: "run_asks", status: "input_required", answered }],
      },
    }),
  );
  const chat = await openChat(asking(PERIOD));
  const card = page.getByTestId("question-card");
  await expect(card).toHaveAccessibleName("@acme/facturier vous pose une question");
  await expect(card).toContainText("C’est l’agent qui a écrit cette question.");

  await card.getByText("Par mois", { exact: true }).click();
  await expect(card).toHaveAttribute("data-phase", "answered");
  await expect(card).toHaveAccessibleName("@acme/facturier vous a posé une question");
  expect(chat.sends).toHaveLength(1);
  expect(chat.sends[0]).toMatchObject({
    head_turn_id: "trn_1",
    answer: { runId: "run_asks", answers: [{ choices: ["Par mois"] }] },
  });
  await expect(page.getByText("C'est noté.")).toBeVisible();
  // Asked on the card, answered in the message.
  await expect(page.getByText("Par mois", { exact: true })).toHaveCount(2);
  await expect(page.locator('[data-turn="trn_2"]')).toContainText("Par mois");
  await expect(card.getByRole("button")).toHaveCount(0);

  await page.reload();
  await expect(card).toHaveAttribute("data-phase", "answered");
  await page.getByRole("button", { name: "Changer la réponse" }).click();
  const form = page.getByRole("group", { name: "Changer la réponse" });
  await expect(form.getByRole("radio", { name: /^Par mois/ })).toBeChecked();
  await form.getByText("Par trimestre", { exact: true }).click();
  await expect.poll(() => chat.sends.length).toBe(2);
  expect(chat.sends[1]).toMatchObject({
    replaces_turn_id: "trn_2",
    answer: { runId: "run_asks", answers: [{ choices: ["Par trimestre"] }] },
  });
  await expect(page.getByText("2 / 2")).toBeVisible();

  answered = true;
  await page.reload();
  await page.getByRole("button", { name: "Version précédente" }).click();
  await expect(page.getByText("1 / 2")).toBeVisible();
  const answer = page.locator('[data-turn="trn_2"]');
  await expect(answer).toContainText("Par mois");
  for (const name of ["Changer la réponse", "Relancer"])
    await expect(answer.getByRole("button", { name, exact: true })).toHaveCount(0);
});

test("the keyboard fills several questions, on a phone, in the dark, and nothing overflows", async ({
  authedPage: page,
  openChat,
}, testInfo) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await page.emulateMedia({ colorScheme: "dark" });
  const chat = await openChat(asking(PERIOD, FORMAT));
  const card = page.getByTestId("question-card");
  await expect(card).toHaveAccessibleName("@acme/facturier vous pose 2 questions");
  const { left, right } = await card.evaluate((element) => element.getBoundingClientRect());
  expect(left).toBeGreaterThanOrEqual(0);
  expect(right).toBeLessThanOrEqual(375);
  expect(await card.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
  await testInfo.attach("card", { body: await page.screenshot(), contentType: "image/png" });

  await card.getByRole("radio").first().focus();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await expect(card.getByRole("textbox", { name: FORMAT.question })).toBeFocused();
  await page.keyboard.type("PDF");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await expect(card).toHaveAttribute("data-phase", "answered");
  await expect(card).toBeFocused();
  expect(chat.sends).toMatchObject([
    { answer: { answers: [{ choices: ["Par trimestre"] }, { text: "PDF" }] } },
  ]);
});

test("a refused reply stays filled in; one the agent no longer takes closes the card", async ({
  authedPage: page,
  openChat,
}) => {
  const chat = await openChat(asking(FORMAT));
  chat.refusals.push([429, "chat_capacity"], [409, "run_not_awaiting_answer"]);
  const card = page.getByTestId("question-card");
  const field = card.getByRole("textbox", { name: FORMAT.question });
  await field.fill("PDF");
  const reply = card.getByRole("button", { name: "Répondre", exact: true });
  await reply.click();
  await expect(card.getByRole("alert")).toContainText("Le chat est momentanément saturé.");
  await expect(field).toHaveValue("PDF");
  await reply.click();
  await expect(card).toHaveAttribute("data-phase", "closed");
  await expect(card).toContainText("L’agent n’attend plus de réponse.");
  await expect(card.getByRole("button")).toHaveCount(0);
});

test("another tab's reply is a message like one's own", async ({ authedPage: page, openChat }) => {
  const chat = await openChat(asking(PERIOD));
  const card = page.getByTestId("question-card");
  await expect(card).toHaveAttribute("data-phase", "open");
  chat.sentElsewhere({
    answer: { runId: "run_asks", skipped: true },
  });
  await expect(card).toHaveAttribute("data-phase", "answered");
  await expect(page.locator('[data-turn="trn_2"]')).toContainText("Passé, sans réponse.");
  expect(chat.sends).toHaveLength(0);
});

test("it waits past the messages that follow, and says once its run is abandoned", async ({
  authedPage: page,
  openChat,
}) => {
  let status = "input_required";
  await page.route("**/api/orgs/*/runs?id=*", (route) =>
    route.fulfill({
      json: { object: "list", hasMore: false, data: [{ id: "run_asks", status }] },
    }),
  );
  const chat = await openChat(asking(PERIOD));
  chat.replies(assistantText(0, "Rien d'autre."));
  const card = page.getByTestId("question-card");
  const composer = page.getByRole("textbox", { name: "Message Appstrate…", exact: true });
  await composer.fill("Autre chose ?");
  await page.keyboard.press("Enter");
  await expect(page.getByText("Rien d'autre.")).toBeVisible();
  await expect(card).toHaveAttribute("data-phase", "open");
  status = "cancelled";
  await page.reload();
  await expect(card).toHaveAttribute("data-phase", "closed");
});
