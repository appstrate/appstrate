// SPDX-License-Identifier: Apache-2.0

/** Editing a message, trying it again and choosing one of its versions, on screen. */

import type { Page } from "@playwright/test";
import { expect, test } from "../../fixtures/browser.fixture.ts";
import { ALL_SPACES, addressesOf } from "../../helpers/addresses.ts";
import { stubConversation } from "../../helpers/chat-path.ts";
import {
  assistantText,
  toolCallEntry,
  toolResultEntry,
  turnEnd,
  userEntry,
} from "../../helpers/chat-transcript.ts";

const DONE = "Ce qui a déjà été fait depuis reste fait.";
const long = (word: string) => Array.from({ length: 40 }, (_, i) => `${word} ${i}`).join("\n\n");

const editor = (page: Page) => page.getByRole("textbox", { name: "Votre message", exact: true });
const editButton = (page: Page, at: number) =>
  page.getByRole("button", { name: "Modifier le message" }).nth(at);
const composer = (page: Page) =>
  page.getByRole("textbox", { name: "Message Appstrate…", exact: true });

test("a message is edited in place from the keyboard, and its versions keep their place", async ({
  authedPage: page,
  orgOnlyClient,
  browserCtx,
}) => {
  const org = browserCtx.org;
  const chat = await stubConversation(page, orgOnlyClient, org.orgId, [
    [userEntry(1, "Bonjour"), assistantText(2, long("ligne")), turnEnd(3)],
    [userEntry(4, "Résume en trois points"), assistantText(5, long("ancien")), turnEnd(6)],
  ]);
  chat.replies(assistantText(0, long("nouveau")));
  await page.goto(addressesOf(org).chat(ALL_SPACES, chat.id));
  await editButton(page, 1).focus();
  await page.keyboard.press("Enter");
  await expect(editor(page)).toBeFocused();
  await expect(editor(page)).toHaveText("Résume en trois points");
  await expect(page.getByTestId("done-stays")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(editButton(page, 1)).toBeFocused();
  expect(chat.sends).toHaveLength(0);

  await page.keyboard.press("Enter");
  await editor(page).fill("Résume en un point");
  await page.keyboard.press("Enter");
  await expect(page.getByText("nouveau 39")).toBeVisible();
  await expect(composer(page)).toBeFocused();
  expect(chat.sends).toMatchObject([
    {
      head_turn_id: "trn_2",
      replaces_turn_id: "trn_2",
      message: { parts: [{ type: "text", text: "Résume en un point" }] },
    },
  ]);
  await expect(page.getByText("ancien 0", { exact: true })).toHaveCount(0);

  const versions = page.getByTestId("version-switch");
  await expect(page.getByRole("group", { name: "Version 2 sur 2" })).toBeVisible();
  const top = async (text: string) =>
    (await page.getByText(text, { exact: true }).boundingBox())!.y;
  await versions.scrollIntoViewIfNeeded();
  const before = await top("Résume en un point");
  await page.getByRole("button", { name: "Version précédente" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByText("Résume en trois points", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Version suivante" })).toBeFocused();
  expect(Math.abs((await top("Résume en trois points")) - before)).toBeLessThanOrEqual(2);
  await page.waitForTimeout(300);
  expect(Math.abs((await top("Résume en trois points")) - before)).toBeLessThanOrEqual(2);
  expect(chat.switches).toEqual([{ turn_id: "trn_2", head_turn_id: "trn_3" }]);

  // A plain message now follows the version on screen.
  await composer(page).fill("Merci");
  await page.keyboard.press("Enter");
  await expect.poll(() => chat.sends.length).toBe(2);
  expect(chat.sends[1]!.head_turn_id).toBe("trn_2");
});

test("a cancelled edit takes its refusal away", async ({
  authedPage: page,
  orgOnlyClient,
  browserCtx,
}) => {
  const org = browserCtx.org;
  const chat = await stubConversation(page, orgOnlyClient, org.orgId, [
    [userEntry(1, "Bonjour"), assistantText(2, "Bonjour !"), turnEnd(3)],
  ]);
  chat.refusals.push([429, "chat_capacity"]);
  await page.goto(addressesOf(org).chat(ALL_SPACES, chat.id));
  await editButton(page, 0).click();
  await editor(page).fill("Bonsoir");
  await page.keyboard.press("Enter");
  const edit = page.getByTestId("message-edit");
  await expect(edit.getByRole("alert")).toHaveCount(1);
  await edit.getByRole("button", { name: "Annuler" }).click();
  await expect(edit).toHaveCount(0);
  await expect(page.getByText("Le chat est momentanément saturé.")).toHaveCount(0);
  await editButton(page, 0).click();
  await expect(editor(page)).toHaveText("Bonjour");
  await expect(edit.getByRole("alert")).toHaveCount(0);
});

test("what was done is said before trying again, and only then", async ({
  authedPage: page,
  orgOnlyClient,
  browserCtx,
}) => {
  const org = browserCtx.org;
  const chat = await stubConversation(page, orgOnlyClient, org.orgId, [
    [
      userEntry(1, "Envoie le rapport"),
      toolCallEntry(2, { id: "call_1", name: "send_report", arguments: {} }),
      toolResultEntry(3, "call_1", { content: [{ type: "text", text: "ok" }] }),
      assistantText(4, "Envoyé."),
      turnEnd(5),
    ],
    [userEntry(6, "Merci"), assistantText(7, "Avec plaisir."), turnEnd(8)],
  ]);
  await page.goto(addressesOf(org).chat(ALL_SPACES, chat.id));
  const again = page.getByRole("button", { name: "Relancer", exact: true });
  await again.first().click();
  await expect(page.getByText(DONE)).toBeVisible();
  const confirm = page.getByRole("button", { name: "Relancer quand même" });
  await expect(confirm).toBeFocused();
  expect(chat.sends).toHaveLength(0);
  await page.keyboard.press("Escape");
  await expect(again.first()).toBeFocused();
  await expect(page.getByText(DONE)).toHaveCount(0);
  await editButton(page, 0).click();
  await expect(page.getByText(DONE)).toBeVisible();
  await expect(editor(page)).toBeFocused();
  await page.keyboard.press("Escape");

  // Nothing acted since the second one: it is sent at once.
  await again.nth(1).click();
  await expect.poll(() => chat.sends.length).toBe(1);
  expect(chat.sends[0]).toMatchObject({ replaces_turn_id: "trn_2" });
  expect(chat.sends[0]).not.toHaveProperty("message");
  await expect(page.getByText("C'est noté.")).toBeVisible();

  await again.first().click();
  await confirm.click();
  await expect.poll(() => chat.sends.length).toBe(2);
  expect(chat.sends[1]).toMatchObject({ replaces_turn_id: "trn_1" });
  await expect(page.getByText("Merci", { exact: true })).toHaveCount(0);
});

test("a refused edit keeps what was typed, and a message gone in another tab hands it over", async ({
  authedPage: page,
  orgOnlyClient,
  browserCtx,
}) => {
  const org = browserCtx.org;
  const file = {
    type: "file",
    uri: "appfile://file_1",
    mime_type: "application/pdf",
    name: "contrat.pdf",
  };
  const withFile = userEntry(4, "Lis-le");
  withFile.parts!.push(file);
  const chat = await stubConversation(page, orgOnlyClient, org.orgId, [
    [userEntry(1, "Bonjour"), assistantText(2, "Bonjour !"), turnEnd(3)],
    [withFile, assistantText(5, "Lu."), turnEnd(6)],
  ]);
  chat.refusals.push(null, null);
  await page.goto(addressesOf(org).chat(ALL_SPACES, chat.id));
  await editButton(page, 1).click();
  await editor(page).fill("Lis-le vite");
  await page.keyboard.press("Enter");
  const edit = page.getByTestId("message-edit");
  await expect(edit.getByRole("alert")).toBeVisible();
  await expect(editor(page)).toHaveText("Lis-le vite");
  await expect(edit.getByText("contrat.pdf")).toHaveCount(1);
  expect(chat.sends[0]!.message!.parts).toMatchObject([
    { type: "text", text: "Lis-le vite" },
    { type: "file", url: "appfile://file_1" },
  ]);
  await expect(page.getByText("Lu.")).toBeVisible();

  // Taken out, it does not come back with the next refusal.
  await edit.getByRole("button", { name: "Retirer la pièce jointe" }).click();
  await edit.getByRole("button", { name: "Envoyer" }).click();
  await expect.poll(() => chat.sends.length).toBe(2);
  await expect(edit.getByRole("alert")).toBeVisible();
  await expect(edit.getByText("contrat.pdf")).toHaveCount(0);
  expect(chat.sends[1]!.message!.parts).toHaveLength(1);

  // Another tab went back before that message: it leaves the thread, not what was typed.
  chat.moveTo("trn_1");
  await expect(page.getByText("Lu.")).toHaveCount(0);
  await expect(composer(page)).toHaveText("Lis-le vite");
  await expect(
    page.getByText("La conversation a changé. Votre texte est gardé ici."),
  ).toBeVisible();
});

for (const colorScheme of ["light", "dark"] as const) {
  test(`edits and switches on a 375 px phone, ${colorScheme}`, async ({
    authedPage: page,
    orgOnlyClient,
    browserCtx,
  }, testInfo) => {
    const org = browserCtx.org;
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    await page.setViewportSize({ width: 375, height: 812 });
    const chat = await stubConversation(page, orgOnlyClient, org.orgId, [
      [
        userEntry(1, "Envoie le rapport"),
        toolCallEntry(2, { id: "call_1", name: "send_report", arguments: {} }),
        toolResultEntry(3, "call_1", { content: [{ type: "text", text: "ok" }] }),
        assistantText(4, "Envoyé."),
        turnEnd(5),
      ],
    ]);
    await page.goto(addressesOf(org).chat(ALL_SPACES, chat.id));
    const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
    await page.getByRole("button", { name: "Relancer", exact: true }).click();
    await expect(page.getByText(DONE)).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("again.png") });
    expect(await fits()).toBe(true);
    await editButton(page, 0).click();
    await editor(page).fill("Envoie le rapport à Léa");
    await page.screenshot({ path: testInfo.outputPath("edit.png") });
    expect(await fits()).toBe(true);
    const send = page.getByTestId("message-edit").getByRole("button", { name: "Envoyer" });
    expect((await send.boundingBox())!.height).toBeGreaterThanOrEqual(40);
    await send.click();
    await expect(page.getByTestId("version-switch")).toContainText("2 / 2");
    await page.screenshot({ path: testInfo.outputPath("versions.png") });
    expect(await fits()).toBe(true);
    await page.getByRole("button", { name: "Version précédente" }).click();
    await expect(page.getByTestId("version-switch")).toContainText("1 / 2");
    await expect(page.getByText("Envoyé.")).toBeVisible();
  });
}
