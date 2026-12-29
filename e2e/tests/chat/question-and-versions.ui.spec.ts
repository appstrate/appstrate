// SPDX-License-Identifier: Apache-2.0

/**
 * A question answered, changed, then the first message edited, all stored by the server: what the
 * model reads is the path on screen, and a reload shows it again. The states of the screens are in
 * `question-card.ui.spec.ts` and `go-back.ui.spec.ts`, over a stubbed conversation.
 */

import { expect, test } from "../../fixtures/browser.fixture.ts";
import { addressesOf } from "../../helpers/addresses.ts";
import { pickModel, withLocalChatModel } from "../../helpers/chat-model.ts";

test("the answers and versions on screen are what the model reads", async ({
  authedPage: page,
  apiClient,
  browserCtx,
}) => {
  test.slow();
  const modelId = "local-questions";
  const reply: Parameters<typeof withLocalChatModel>[1]["reply"] = ({ messages }) => {
    const read = JSON.stringify(messages.filter(({ role }) => role !== "system"));
    if (read.includes("Bonjour")) {
      return read.includes("Range") ? "Ancienne version lue." : "Bonjour à vous.";
    }
    const chosen = ["Clients", "Paie"].filter((label) => read.includes(`Chosen: ${label}`));
    if (chosen.length > 0) return `Rangé dans ${chosen.join(" et ")}.`;
    const choices = [{ label: "Clients" }, { label: "Paie" }];
    return {
      name: "ask_user",
      arguments: { questions: [{ question: "Dans quel dossier ?", choices }] },
    };
  };
  await withLocalChatModel(apiClient, { modelId, input: ["text"], reply }, async () => {
    await page.goto(addressesOf(browserCtx.org).chat(browserCtx.org.defaultSpaceId));
    await pickModel(page, modelId);
    const composer = page.getByRole("textbox", { name: "Message Appstrate…", exact: true });
    await composer.fill("Range mes factures");
    await page.keyboard.press("Enter");

    const card = page.getByTestId("question-card");
    await expect(card).toHaveAttribute("data-phase", "open");
    await card.getByText("Clients", { exact: true }).click();
    await expect(page.getByText("Rangé dans Clients.", { exact: true })).toBeVisible();

    await page.getByRole("button", { name: "Changer la réponse" }).click();
    const form = page.getByRole("group", { name: "Changer la réponse" });
    await form.getByText("Paie", { exact: true }).click();
    // The first answer is out of what the model reads.
    await expect(page.getByText("Rangé dans Paie.", { exact: true })).toBeVisible();
    await expect(page.getByRole("group", { name: "Version 2 sur 2" })).toBeVisible();

    await page.getByRole("button", { name: "Version précédente" }).click();
    await expect(page.getByText("Rangé dans Clients.", { exact: true })).toBeVisible();
    await page.reload();
    await expect(page.getByText("Rangé dans Clients.", { exact: true })).toBeVisible();
    await expect(page.getByRole("group", { name: "Version 1 sur 2" })).toBeVisible();

    await page.getByRole("button", { name: "Modifier le message" }).click();
    const editor = page.getByRole("textbox", { name: "Votre message", exact: true });
    await expect(editor).toBeFocused();
    await editor.fill("Bonjour");
    await page.keyboard.press("Enter");
    await expect(page.getByText("Bonjour à vous.", { exact: true })).toBeVisible();
    await expect(card).toHaveCount(0);

    // Back on the first message: down to the end started last under it.
    await page.getByRole("button", { name: "Version précédente" }).click();
    await expect(card).toHaveAttribute("data-phase", "answered");
    await page.getByRole("button", { name: "Relancer", exact: true }).first().click();
    await expect(page.getByRole("group", { name: "Version 3 sur 3" })).toBeVisible();
    await expect(card).toHaveAttribute("data-phase", "open");
  });
});
