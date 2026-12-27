// SPDX-License-Identifier: Apache-2.0

/** The question of an agent the assistant launched, answered under its line. */

import { expect, test } from "../../fixtures/browser.fixture.ts";
import { agentQuestionEntries } from "../../helpers/chat-path.ts";
import { assistantText, turnEnd, userEntry } from "../../helpers/chat-transcript.ts";
import { expectOutOfUse, heightOf } from "../../helpers/question-form.ts";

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

test("one click replies to it, for good", async ({ authedPage: page, openChat }) => {
  const chat = await openChat(asking(PERIOD));
  const card = page.getByTestId("question-card");
  await expect(card).toHaveAccessibleName("@acme/facturier vous pose une question");
  await expect(card).toContainText("C’est l’agent qui a écrit cette question.");
  const height = await heightOf(card);

  await card.getByText("Par mois", { exact: true }).click();
  await expect(card).toHaveAttribute("data-phase", "answered");
  expect(chat.sends).toHaveLength(1);
  expect(chat.sends[0]).toMatchObject({
    head_turn_id: "trn_1",
    answer: { runId: "run_asks", answers: [{ choices: ["Par mois"] }] },
  });
  await expect(page.getByText("C'est noté.")).toBeVisible();
  await expect(page.locator('[data-turn="trn_2"]')).toContainText("Par mois");
  await expectOutOfUse(card, height);

  await page.reload();
  await expect(card).toHaveAttribute("data-phase", "answered");
  await expectOutOfUse(card, height);
  await expect(card.getByRole("radio", { name: /^Par mois/ })).toBeChecked();
  // The agent has it: it is copied, never changed.
  const answer = page.locator('[data-turn="trn_2"]').first();
  await expect(answer.getByRole("button", { name: "Copier", exact: true })).toHaveCount(1);
  for (const name of ["Changer la réponse", "Relancer"])
    await expect(answer.getByRole("button", { name, exact: true })).toHaveCount(0);
});

test("an agent that cannot go on leaves the question open and filled in, with what fixes it", async ({
  authedPage: page,
  openChat,
}) => {
  const chat = await openChat(asking(FORMAT));
  const connect_url = "https://app.example.com/connect/start?token=t";
  const errors = [{ field: "integrations.@acme/docs", code: "not_connected", connect_url }];
  chat.refusals.push([409, "missing_integration_connection", errors], [404, "agent_not_active"]);
  const card = page.getByTestId("question-card");
  const field = card.getByRole("textbox", { name: FORMAT.question });
  await field.fill("PDF");
  const reply = card.getByRole("button", { name: "Répondre", exact: true });
  await reply.click();
  const alert = card.getByRole("alert");
  await expect(alert).toContainText("est nécessaire pour continuer");
  await expect(alert.getByRole("link", { name: "Connecter" })).toHaveAttribute("href", connect_url);
  await expect(field).toHaveValue("PDF");
  await expect(page.locator('[data-turn="trn_2"]')).toHaveCount(0);
  await reply.click();
  await expect(alert).not.toContainText("est nécessaire pour continuer");
  await expect(alert.getByRole("link")).toHaveCount(0);
  await reply.click();
  await expect(card).toHaveAttribute("data-phase", "answered");
  expect(chat.sends.map(({ answer }) => answer)).toEqual(
    Array(3).fill({ runId: "run_asks", answers: [{ text: "PDF" }] }),
  );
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
  await expectOutOfUse(card);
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
