// SPDX-License-Identifier: Apache-2.0

/** The composer's field as a browser runs it: what is typed, pasted and composed in it, its caret, its focus. */

import type { Page } from "@playwright/test";
import { expect, test } from "../../fixtures/browser.fixture.ts";
import { ALL_SPACES, addressesOf } from "../../helpers/addresses.ts";
import { assistantText, turnEnd, userEntry } from "../../helpers/chat-transcript.ts";

const composer = (page: Page) =>
  page.getByRole("textbox", { name: "Message Appstrate…", exact: true });
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

/** Each message sent, as its text and its file names; refused, unless `gate` holds it. */
async function sentIn(page: Page, orgId: string, gate?: Promise<void>) {
  const sent: { text: string; files: string[] }[] = [];
  await page.route(`**/api/orgs/${orgId}/chat`, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const { message } = route.request().postDataJSON() as {
      message: { parts: { type: string; text?: string; filename?: string }[] };
    };
    sent.push({
      text: message.parts.flatMap(({ text }) => text ?? []).join(""),
      files: message.parts.flatMap(({ filename }) => filename ?? []),
    });
    if (!gate) return route.fulfill({ status: 503, body: "" });
    await gate;
    return route.fallback();
  });
  return sent;
}

/** A paste as the browser hands it over. */
const paste = (page: Page, given: { text: string } | { file: string }) =>
  composer(page).evaluate((field, pasted) => {
    const data = new DataTransfer();
    if ("text" in pasted) data.setData("text/plain", pasted.text);
    else data.items.add(new File(["Bonjour"], pasted.file, { type: "text/plain" }));
    field.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
    );
  }, given);

test("what is typed, pasted, undone and composed is what leaves", async ({
  authedPage: page,
  browserCtx: { org },
}) => {
  const sent = await sentIn(page, org.orgId);
  await page.goto(addressesOf(org).chat(ALL_SPACES));
  await expect(composer(page)).toBeFocused();

  await page.keyboard.type("Où en est l’été ? Ça, œuvre");
  await page.keyboard.press("Shift+Enter");
  await paste(page, { text: "un\ndeux\n\nquatre" });
  await page.keyboard.type(" !");
  await page.keyboard.press("Enter");
  await expect(composer(page)).toHaveText("");
  await expect(composer(page)).toBeFocused();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]!.text).toBe("Où en est l’été ? Ça, œuvre\nun\ndeux\n\nquatre !");
  // Refused: until then, a message waits in the queue.
  await expect(button(page, "Réessayer")).toBeVisible();

  await page.keyboard.type("gardé ");
  await paste(page, { text: "un\ndeux" });
  await expect(composer(page)).toContainText("deux");
  await page.keyboard.press("ControlOrMeta+z");
  await expect(composer(page)).toHaveText(/^gardé\s*$/);

  // What an input method does: the Enter that takes its proposal sends nothing.
  const keys = await page.context().newCDPSession(page);
  for (const text of ["に", "にほ", "にほん"])
    await keys.send("Input.imeSetComposition", {
      text,
      selectionStart: text.length,
      selectionEnd: text.length,
    });
  await expect(composer(page)).toHaveText("gardé にほん");
  await keys.send("Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    key: "Enter",
    code: "Enter",
    windowsVirtualKeyCode: 229,
  });
  await keys.send("Input.insertText", { text: "日本" });
  await expect(composer(page)).toHaveText("gardé 日本");
  expect(sent).toHaveLength(1);
  await page.keyboard.press("Enter");
  await expect.poll(() => sent.length).toBe(2);
  expect(sent[1]!.text).toBe("gardé 日本");
});

test("the caret stays where it is as the new conversation gets its address", async ({
  authedPage: page,
  browserCtx: { org },
}) => {
  let release = () => {};
  const sent = await sentIn(page, org.orgId, new Promise((resolve) => (release = resolve)));
  await page.goto(addressesOf(org).chat(ALL_SPACES));
  await expect(composer(page)).toBeFocused();
  await page.keyboard.type("Bonjour");
  await page.keyboard.press("Enter");
  await expect.poll(() => sent.length).toBe(1);
  await page.keyboard.type("et ici");
  for (let step = 0; step < 3; step++) await page.keyboard.press("ArrowLeft");
  await page.keyboard.type("par ");
  release();
  await expect(page.getByText("Done.", { exact: true }).first()).toBeVisible();
  await expect(page).toHaveURL(/\/chat\/chs_/);
  await page.keyboard.type("là ou ");
  await expect(composer(page)).toHaveText("et par là ou ici");
});

test("words handed over from elsewhere move neither the caret nor the focus", async ({
  authedPage: page,
  openChat,
}) => {
  const chat = await openChat(
    [userEntry(1, "Bonjour"), assistantText(2, "Bonjour !"), turnEnd(3)],
    [userEntry(4, "Résume"), assistantText(5, "Voilà."), turnEnd(6)],
  );
  const edit = page.getByRole("textbox", { name: "Votre message", exact: true });
  await button(page, "Modifier le message").nth(1).click();
  await edit.fill("Résume en un point");
  await composer(page).click();
  await page.keyboard.type("Merci bien");
  for (let step = 0; step < 5; step++) await page.keyboard.press("ArrowLeft");
  // Another tab went back before the message being edited.
  chat.moveTo("trn_1");
  await expect(edit).toHaveCount(0);
  await expect(composer(page)).toContainText("Résume en un point");
  await expect(composer(page)).toBeFocused();
  await page.keyboard.type(" très");
  await expect(composer(page).locator("p").first()).toHaveText("Merci très bien");
});

test("a message too long to leave is back in the field, to be shortened", async ({
  authedPage: page,
  openChat,
}) => {
  const chat = await openChat([userEntry(1, "Bonjour"), assistantText(2, "Oui."), turnEnd(3)]);
  chat.refusals.push([400, "message_too_large"]);
  await expect(composer(page)).toBeFocused();
  await page.keyboard.type("Un très long message");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("alert")).toContainText("Ce message est trop long");
  await expect(button(page, "Réessayer")).toHaveCount(0);
  await expect(composer(page)).toHaveText("Un très long message");
  await expect(composer(page)).toBeFocused();
  for (let step = 0; step < 8; step++) await page.keyboard.press("Backspace");
  await page.keyboard.press("Enter");
  await expect(page.getByText("C'est noté.")).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(chat.sends.at(-1)!.message!.parts).toEqual([{ type: "text", text: "Un très long" }]);
});

test("Escape closes the menu of an edited message, then its edit, and stops no reply", async ({
  authedPage: page,
  openChat,
  browserCtx: { org },
}) => {
  const skill = { id: "@acme/tone", name: "tone", description: "", version: null, bytes: null };
  await page.route(`**/api/orgs/${org.orgId}/chat/commands*`, (route) =>
    route.fulfill({ json: { skills: [skill], agents: [] } }),
  );
  await openChat([userEntry(1, "Bonjour"), assistantText(2, "Oui."), turnEnd(3)]);
  await sentIn(page, org.orgId, new Promise(() => {}));
  await button(page, "Modifier le message").click();
  const edit = page.getByRole("textbox", { name: "Votre message", exact: true });
  await expect(edit).toBeFocused();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(edit).toHaveText("Bonjour");
  await composer(page).fill("Et ceci");
  await page.keyboard.press("Enter");
  await expect(button(page, "Arrêter")).toBeVisible();
  await edit.click();
  await page.keyboard.press("End");
  await page.keyboard.type(" /");
  const menu = page.getByTestId("slash-menu");
  await expect(menu.getByRole("option")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(edit).toHaveText("Bonjour /");
  await page.keyboard.press("Escape");
  await expect(edit).toHaveCount(0);
  await expect(button(page, "Arrêter")).toBeVisible();
});

test("undo never brings back what another conversation holds", async ({
  authedPage: page,
  openChat,
  orgOnlyClient,
  browserCtx: { org },
}) => {
  const created = await orgOnlyClient.post(`/orgs/${org.orgId}/chat/sessions`, { title: "Autre" });
  expect(created.status()).toBe(201);
  const { id } = await openChat([userEntry(1, "Bonjour"), assistantText(2, "Oui."), turnEnd(3)]);
  await expect(composer(page)).toBeFocused();
  await page.keyboard.type("à garder ici");
  await page.getByRole("button", { name: /^Autre/ }).click();
  await expect(page).not.toHaveURL(new RegExp(id));
  await expect(composer(page)).toHaveText("");
  await composer(page).click();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(composer(page)).toHaveText("");
  await page.getByRole("button", { name: /^Factures/ }).click();
  await expect(composer(page)).toHaveText("à garder ici");
  await composer(page).click();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(composer(page)).toHaveText("à garder ici");
});

test("a file taken out, a press and the end of a reply leave the person in the field", async ({
  authedPage: page,
  openChat,
  browserCtx: { org },
}) => {
  await openChat([userEntry(1, "Bonjour"), assistantText(2, "Bonjour !"), turnEnd(3)]);
  let release = () => {};
  const sent = await sentIn(page, org.orgId, new Promise((resolve) => (release = resolve)));
  await paste(page, { file: "un.txt" });
  await paste(page, { file: "deux.txt" });
  await button(page, "Retirer un.txt").click();
  await expect(composer(page)).toBeFocused();
  await page.keyboard.type("Lis-le");
  await button(page, "Envoyer").click();
  await expect(composer(page)).toBeFocused();
  await expect.poll(() => sent).toEqual([{ text: "Lis-le", files: ["deux.txt"] }]);

  // While the assistant works, a file waits and says so.
  await paste(page, { file: "trois.txt" });
  await page.keyboard.type("Et lui");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("status").filter({ hasText: "une fois la réponse" })).toBeVisible();
  await expect(composer(page)).toHaveText("Et lui");
  await button(page, "Arrêter").focus();
  release();
  await expect(page.getByText("C'est noté.")).toBeVisible();
  await expect(composer(page)).toBeFocused();
  await expect(button(page, "Envoyer")).toBeEnabled();
  await page.keyboard.press("Enter");
  await expect.poll(() => sent.at(-1)).toEqual({ text: "Et lui", files: ["trois.txt"] });
});

test.describe("on a phone", () => {
  test.use({ hasTouch: true });
  test("nothing but a tap on it puts the keyboard up", async ({
    authedPage: page,
    openChat,
    browserCtx: { org },
  }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await openChat([userEntry(1, "Bonjour"), assistantText(2, "Bonjour !"), turnEnd(3)]);
    const sent = await sentIn(page, org.orgId, Promise.resolve());
    await paste(page, { file: "un.txt" });
    await paste(page, { file: "deux.txt" });
    await button(page, "Retirer un.txt").tap();
    await expect(page.getByText("un.txt", { exact: true })).toHaveCount(0);
    await expect(composer(page)).not.toBeFocused();
    await button(page, "Envoyer").tap();
    await expect(page.getByText("C'est noté.")).toBeVisible();
    expect(sent).toEqual([{ text: "", files: ["deux.txt"] }]);
    await expect(composer(page)).not.toBeFocused();
  });
});
