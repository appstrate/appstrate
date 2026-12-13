// SPDX-License-Identifier: Apache-2.0

/**
 * The Organization shell draws its layouts on one rail: the catalogue (its kinds, and a package's
 * sheet), the settings (« Paramètres de l'organisation », then « Moi ici ») and the onboarding's
 * steps. Its rail, and the Account shell's, open on the same header: « Retour » as a chevron, then the tile and the name of
 * who the rail is about.
 */

import type { Page } from "@playwright/test";
import { test, expect } from "../../fixtures/browser.fixture.ts";
import { accountPath, addressesOf, atPath, underPath } from "../../helpers/addresses.ts";

const group = (page: Page, name: string) => page.getByRole("navigation", { name, exact: true });

test("the catalogue's rail lists its kinds; the settings' rail the organization, then « Moi ici »", async ({
  authedPage: page,
  browserCtx,
}) => {
  const at = addressesOf(browserCtx.org);
  const catalogue = (p: Page) => group(p, "Catalogue");
  const organization = (p: Page) => group(p, "Paramètres de l'organisation");
  const mine = (p: Page) => group(p, "Moi ici");

  for (const path of [at.catalogue("agent"), at.packageSheet("@appstrate/slack")]) {
    await page.goto(path);
    await expect(catalogue(page), path).toBeVisible();
    await expect(catalogue(page).getByRole("link"), path).toHaveCount(3);
    await expect(organization(page), path).toHaveCount(0);
    await expect(mine(page), path).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Retour", exact: true }).first()).toBeVisible();
    await expect(page.getByText(browserCtx.org.orgName, { exact: true }).first()).toBeVisible();
  }

  for (const path of [at.settings("members"), at.me("access")]) {
    await page.goto(path);
    await expect(organization(page), path).toBeVisible();
    await expect(mine(page), path).toBeVisible();
    await expect(catalogue(page), path).toHaveCount(0);
    // The organization's group first, the reader's own after it.
    const above = (await organization(page).boundingBox())!.y;
    const below = (await mine(page).boundingBox())!.y;
    expect(above, path).toBeLessThan(below);
    await expect(page.getByRole("link", { name: "Retour", exact: true }).first()).toBeVisible();
    await expect(page.getByText(browserCtx.org.orgName, { exact: true }).first()).toBeVisible();
  }
});

test("the Account shell's rail opens on the same header, its name the reader's", async ({
  authedPage: page,
  browserCtx,
}) => {
  // The user menu's « Compte » entry opens it.
  await page.goto(addressesOf(browserCtx.org).studio());
  await page.getByRole("button", { name: "Menu utilisateur" }).click();
  await page.getByRole("menuitem", { name: "Compte", exact: true }).click();
  await expect(page).toHaveURL(underPath(accountPath()));

  await page.goto(accountPath("general"));
  await expect(page.getByRole("link", { name: "Retour", exact: true }).first()).toBeVisible();
  await expect(page.getByText(browserCtx.auth.name, { exact: true }).first()).toBeVisible();
  // The person's own entries, « Mes connexions » among them (across their organizations).
  await expect(group(page, "Compte").getByRole("link")).toHaveText([
    "Général",
    "Apparence",
    "Sécurité",
    "Mes connexions",
    "Applications autorisées",
  ]);
  await group(page, "Compte").getByRole("link", { name: "Mes connexions" }).click();
  await expect(page).toHaveURL(atPath(accountPath("connections")));
});

test("« Connecter une application » in « Moi ici » is one page, leading to the account's applications", async ({
  authedPage: page,
  browserCtx,
}) => {
  const at = addressesOf(browserCtx.org);
  await page.goto(at.me("apps"));
  await expect(
    group(page, "Moi ici").getByRole("link", { name: "Connecter une application" }),
  ).toHaveAttribute("aria-current", "page");
  await expect(
    page.getByRole("heading", { name: "Connecter une application", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Voir toutes vos applications", exact: true }),
  ).toHaveAttribute("href", accountPath("devices"));
});
