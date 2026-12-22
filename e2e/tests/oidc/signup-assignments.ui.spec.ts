// SPDX-License-Identifier: Apache-2.0

import type { Locator, Page } from "@playwright/test";
import { test, expect } from "../../fixtures/browser.fixture.ts";
import { createSpace } from "../../helpers/seed.ts";
import { openRowMenuItem } from "../../helpers/table.ts";
import { addressesOf } from "../../helpers/addresses.ts";

const GUEST = /^(Invité|Guest)$/;
const GUEST_TEXT = /Invité|Guest/;
const ADMIN = /^(Administrateur|Admin)$/;

/** The signup role is a design-system select: open it, then pick the option. */
async function pickSignupRole(page: Page, scope: Locator, role: RegExp) {
  await scope.locator("#oauth-client-signup-role").click();
  await page.getByRole("option", { name: role }).click();
}

test("OAuth signup assignments survive create, edit, and temporary role changes", async ({
  authedPage: page,
  orgOnlyClient,
  browserCtx,
}) => {
  const space = await createSpace(orgOnlyClient, `Signup space ${Date.now()}`);
  const enabled = await orgOnlyClient.patch(`/orgs/${browserCtx.org.orgId}/settings`, {
    dashboard_sso_enabled: true,
  });
  expect(enabled.status()).toBe(200);
  await page.goto(addressesOf(browserCtx.org).settings("oauth"));
  // The page action; the empty list repeats it under the same name.
  await page
    .getByRole("button", { name: /Nouveau client|New client/i })
    .first()
    .click();
  const dialog = page.getByRole("dialog", {
    name: /Enregistrer un client OAuth|Register an OAuth client/i,
  });
  const name = `Signup client ${Date.now()}`;
  await expect(dialog.locator("#oauth-scope-openid")).toBeVisible();
  await dialog.locator("#oauth-client-name").fill(name);
  await dialog
    .getByPlaceholder("https://example.com/oauth/callback")
    .fill("https://example.com/callback");
  await pickSignupRole(page, dialog, GUEST);
  await dialog
    .getByRole("combobox", {
      name: /Sélectionner un espace|Select a space/i,
    })
    .click();
  await page.getByRole("option", { name: space.name, exact: true }).click();
  const role = dialog.getByRole("combobox", { name: new RegExp(space.name) });
  await role.click();
  await page.getByRole("option", { name: /^(Lecteur|Viewer)$/ }).click();

  const createdResponse = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" && response.url().endsWith("/api/oauth/clients"),
  );
  await dialog.getByRole("button", { name: /^(Enregistrer|Register|Save)$/ }).click();
  const created = await createdResponse;
  expect(created.status()).toBe(201);
  const client = await created.json();
  expect(client).toMatchObject({
    signupRole: "guest",
    allowSignup: false,
    signupSpaceAssignments: [{ spaceId: space.id, preset_role: "viewer" }],
  });
  await page
    .getByRole("dialog", { name: /Client OAuth créé|OAuth client created/i })
    .getByRole("button", { name: /^(Terminé|Done)$/ })
    .click();

  await openRowMenuItem(page, name, "Modifier");
  // The edit modal replaces the creation one: found by the field it carries.
  const editDialog = page
    .getByRole("dialog")
    .filter({ has: page.locator("#oauth-client-signup-role") });
  await expect(editDialog.locator("#oauth-client-signup-role")).toContainText(GUEST_TEXT);
  await expect(editDialog.getByRole("combobox", { name: new RegExp(space.name) })).toContainText(
    /Lecteur|Viewer/,
  );
  await pickSignupRole(page, editDialog, ADMIN);
  const allSpaces = editDialog.getByRole("textbox", { name: /^Espaces$|^Spaces$/ });
  await expect(allSpaces).toBeDisabled();
  await expect(allSpaces).toHaveValue(/Tous les espaces.*tous les droits|All spaces.*full access/i);
  await pickSignupRole(page, editDialog, GUEST);
  await expect(editDialog.getByRole("combobox", { name: new RegExp(space.name) })).toContainText(
    /Lecteur|Viewer/,
  );
  await pickSignupRole(page, editDialog, ADMIN);
  const savedResponse = page.waitForResponse(
    (response) =>
      response.request().method() === "PATCH" &&
      response.url().endsWith(`/api/oauth/clients/${client.clientId}`),
  );
  await editDialog.getByRole("button", { name: /Enregistrer|Save/ }).click();
  const saved = await savedResponse;
  expect(saved.status()).toBe(200);
  expect(await saved.json()).toMatchObject({ signupRole: "admin", signupSpaceAssignments: [] });
});
