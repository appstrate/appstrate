// SPDX-License-Identifier: Apache-2.0

import { test, expect } from "../../fixtures/browser.fixture.ts";
import { createAskingAgent } from "../../helpers/asking-agent.ts";
import { menuItem } from "../../helpers/menu.ts";
import { createSkill } from "../../helpers/seed.ts";
import { PackageEditorPage } from "../../pages/package-editor-page.ts";
import { addressesOf } from "../../helpers/addresses.ts";

test("a state dialog returns keyboard focus to its opener after Escape and Cancel", async ({
  authedPage: page,
  browserCtx,
}, testInfo) => {
  await page.goto(addressesOf(browserCtx.org).studio("schedules"));
  // The page action; the empty list repeats it under the same name.
  const opener = page.getByRole("button", { name: "Nouvelle planification", exact: true }).first();
  await expect(opener).toBeVisible();
  await opener.focus();
  for (const close of ["Escape", "Cancel"]) {
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog")).toBeVisible();
    if (close === "Escape") await page.keyboard.press("Escape");
    else
      await page.getByRole("dialog").getByRole("button", { name: "Annuler", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(opener).toBeFocused();
  }
  await page.screenshot({ path: testInfo.outputPath("modal-focus-restored.png") });
});

test("a confirmation returns keyboard focus to its opener on Cancel", async ({
  authedPage: page,
  apiClient,
  browserCtx,
}) => {
  const scope = `@${browserCtx.org.orgSlug}`;
  const name = `focus-files-${Date.now()}`;
  await createSkill(apiClient, scope, name);
  const editor = new PackageEditorPage(page, addressesOf(browserCtx.org), scope, name);
  await editor.goto();
  await editor.createFile("notes.txt");
  const opener = editor.fileRow("notes.txt");
  await opener.focus();
  await page.keyboard.press("Delete");
  await expect(editor.confirmDialog).toBeVisible();
  await editor.confirmDialog.getByRole("button", { name: "Annuler", exact: true }).click();
  await expect(editor.confirmDialog).toHaveCount(0);
  await expect(opener).toBeFocused();
});

test("the tools of an integration scroll in their list, never the dialog with them", async ({
  authedPage: page,
  apiClient,
  browserCtx,
}) => {
  const id = await createAskingAgent(
    apiClient,
    `@${browserCtx.org.orgSlug}`,
    `tools-${Date.now()}`,
  );
  await page.goto(addressesOf(browserCtx.org).packageSheet(id, "definition", "integrations"));
  await page.getByRole("button", { name: "Actions pour Appstrate Platform", exact: true }).click();
  await menuItem(page, "Modifier les outils autorisés").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("checkbox", { name: "Sélectionner ask_user" })).toBeAttached();
  const overflow = (element: Element) => element.scrollHeight - element.clientHeight;
  expect(await dialog.evaluate(overflow)).toBe(0);
  expect(await dialog.locator(".overflow-y-auto").evaluate(overflow)).toBeGreaterThan(0);
});
