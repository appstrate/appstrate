// SPDX-License-Identifier: Apache-2.0

/**
 * The onboarding's addresses (spec §7): creating the organization names none
 * (`/onboarding/create`); every step after it configures that organization and names it
 * (`/o/<org>/onboarding/{model,members,done}`, `plan` only with billing), drawn in the Organization
 * shell, outside the Work shell; the last step opens the organization.
 */

import { test as base, expect } from "@playwright/test";
import { createAuthedContext } from "../../fixtures/browser.fixture.ts";
import { registerUser } from "../../helpers/seed.ts";
import {
  atPath,
  onboardingPath,
  orgHomePath,
  underPath,
  ONBOARDING_CREATE_PATH,
} from "../../helpers/addresses.ts";

base(
  "the steps after creating the organization name it in their address",
  async ({ browser, request }) => {
    const auth = await registerUser(request);
    const context = await createAuthedContext(browser, auth);
    const page = await context.newPage();
    const slug = `onb-${Date.now().toString(36)}`;
    const next = page.getByRole("button", { name: "Continuer", exact: true });

    await page.goto("/");
    await expect(page).toHaveURL(atPath(ONBOARDING_CREATE_PATH));
    await page.getByLabel("Nom", { exact: true }).fill("Onboarding Org");
    // The slug is folded behind « Modifier »; the name's suggestion is replaced by ours.
    await page.getByRole("button", { name: "Modifier", exact: true }).click();
    await page.getByLabel("Slug", { exact: true }).fill(slug);
    await page.getByRole("button", { name: "Créer", exact: true }).click();

    await expect(page).toHaveURL(atPath(onboardingPath(slug, "model")));
    await expect(page.getByTestId("org-switcher-button")).toHaveCount(0);
    // The Organization shell's rail, its group the steps; the organization, created, is no link.
    const steps = page.getByRole("navigation", { name: "Configuration", exact: true });
    await expect(steps.getByRole("link", { name: "Modèle IA", exact: true })).toBeVisible();
    await expect(steps.getByRole("link", { name: "Utilisateurs", exact: true })).toBeVisible();
    await expect(steps.getByText("Organisation", { exact: true })).toBeVisible();
    await expect(steps.getByRole("link", { name: "Organisation", exact: true })).toHaveCount(0);
    await next.click();
    await expect(page).toHaveURL(atPath(onboardingPath(slug, "members")));
    // The address changes first: until this step's chunk has loaded, the previous step stays
    // drawn, with a « Continuer » of its own that leads back here.
    await expect(
      page.getByRole("heading", { level: 1, name: "Inviter des utilisateurs", exact: true }),
    ).toBeVisible();
    await next.click();
    await expect(page).toHaveURL(atPath(onboardingPath(slug, "done")));

    await page.getByRole("button", { name: "Aller au tableau de bord", exact: true }).click();
    await expect(page).toHaveURL(underPath(orgHomePath(slug)));
    await expect(page.getByTestId("org-switcher-button")).toBeVisible();
    await context.close();
  },
);
