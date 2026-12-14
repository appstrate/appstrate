// SPDX-License-Identifier: Apache-2.0

/**
 * Duplicating a system integration from its sheet, where the package-level actions live (#2652).
 *
 * A fork re-validates the source version's manifest against the integration
 * write policy (a camelCase identity-claim key is refused, see
 * `assertManifestConforms`), so the everyday case has to keep working: a
 * conforming system integration forks, the SPA lands on the copy, and the copy
 * is an org-owned package that remembers where it came from.
 */

import { addressesOf, atPath, packageRest } from "../../helpers/addresses.ts";
import { sheetAction } from "../../helpers/catalogue.ts";
import { createSpace } from "../../helpers/seed.ts";
import { test, expect } from "../../fixtures/browser.fixture.ts";

const SOURCE = "@appstrate/slack";

test("a system integration forks from its sheet into the org's scope", async ({
  authedPage: page,
  apiClient,
  browserCtx,
}) => {
  const scope = `@${browserCtx.org.orgSlug}`;
  const name = `slack-copy-${Date.now().toString(36)}`;
  const at = addressesOf(browserCtx.org);

  await page.goto(at.packageSheet(SOURCE));
  await sheetAction(page, "Dupliquer");

  const dialog = page.getByRole("dialog", { name: "Dupliquer le package" });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("Nom du package").fill(name);
  await expect(dialog.getByText(`${scope}/${name}`)).toBeVisible();

  const forked = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      decodeURIComponent(new URL(response.url()).pathname) === `/api/packages/${SOURCE}/fork`,
  );
  await dialog.getByRole("button", { name: "Dupliquer" }).click();
  const response = await forked;
  expect(response.status()).toBe(201);
  const destination = response.request().headers()["x-space-id"];
  expect(destination).toMatch(/^spc_/);
  expect(response.request().postDataJSON()).toEqual({ name });
  expect(await response.json()).toMatchObject({
    id: `${scope}/${name}`,
    forked_from: SOURCE,
  });

  await expect(dialog).toBeHidden();
  // A sheet belongs to no space, like « Tous les espaces »: the copy opens there.
  await expect(page).toHaveURL(atPath(at.all(packageRest("integration", `${scope}/${name}`))));

  // The copy lives in the space the fork named.
  const res = await apiClient
    .withSpace(destination!)
    .get(`/packages/integrations/${scope}/${name}`);
  expect(res.status()).toBe(200);
  expect(await res.json()).toMatchObject({
    id: `${scope}/${name}`,
    source: "local",
    forked_from: SOURCE,
    home_space_id: destination,
  });
});

test("the fork lands in the space chosen in the dialog, among several the reader writes in", async ({
  authedPage: page,
  apiClient,
  orgOnlyClient,
  browserCtx,
}) => {
  const scope = `@${browserCtx.org.orgSlug}`;
  const name = `slack-beta-${Date.now().toString(36)}`;
  const at = addressesOf(browserCtx.org);
  // A second team space: the owner writes integrations in both, so the destination is a choice.
  const beta = await createSpace(orgOnlyClient, `Beta ${Date.now()}`);

  await page.goto(at.packageSheet(SOURCE));
  await sheetAction(page, "Dupliquer");

  const dialog = page.getByRole("dialog", { name: "Dupliquer le package" });
  await expect(dialog).toBeVisible();
  // The space is a field of the dialog itself, not a choice made on the sheet beforehand.
  await dialog
    .getByRole("radiogroup", { name: "Espace" })
    .getByRole("radio", { name: beta.name })
    .click();
  await dialog.getByLabel("Nom du package").fill(name);
  const forked = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" &&
      decodeURIComponent(new URL(response.url()).pathname) === `/api/packages/${SOURCE}/fork`,
  );
  await dialog.getByRole("button", { name: "Dupliquer" }).click();
  const response = await forked;
  expect(response.status(), await response.text()).toBe(201);
  expect(response.request().headers()["x-space-id"]).toBe(beta.id);

  const res = await apiClient.withSpace(beta.id).get(`/packages/integrations/${scope}/${name}`);
  expect(res.status()).toBe(200);
  expect(await res.json()).toMatchObject({
    id: `${scope}/${name}`,
    forked_from: SOURCE,
    home_space_id: beta.id,
  });
});
