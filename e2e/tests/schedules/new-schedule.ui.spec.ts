// SPDX-License-Identifier: Apache-2.0

import { test, expect } from "../../fixtures/browser.fixture.ts";
import { addressesOf } from "../../helpers/addresses.ts";
import { createAgentWithInputSchema } from "../../helpers/seed.ts";

test("shows an unavailable agent catalogue when creating a schedule", async ({
  authedPage: page,
  browserCtx,
}) => {
  await page.route(/\/api\/(?:orgs\/[^/]+\/)?agents\/?(?:\?|$)/, (route) =>
    route.fulfill({
      status: 503,
      json: { title: "Catalogue indisponible", detail: "Catalogue indisponible", status: 503 },
    }),
  );
  await page.goto(addressesOf(browserCtx.org).studio("schedules"));
  // The page action; the empty list repeats it under the same name.
  await page.getByRole("button", { name: "Nouvelle planification", exact: true }).first().click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("Catalogue indisponible", { exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: /Créer|Enregistrer/ })).toHaveCount(0);
});

test("writes the message each run of a schedule receives, on several lines", async ({
  authedPage: page,
  apiClient,
  browserCtx: { org },
}) => {
  await createAgentWithInputSchema(
    apiClient,
    `@${org.orgSlug}`,
    "contrats",
    { sujet: { type: "string", title: "Sujet" } },
    { displayName: "Contrats", message: { required: true, attachments: true } },
  );
  await page.goto(addressesOf(org).studio("schedules"));
  await page.getByRole("button", { name: "Nouvelle planification", exact: true }).first().click();
  const dialog = page.getByRole("dialog");
  const message = dialog.getByRole("textbox", { name: /^Message à Contrats/ });
  const create = dialog.getByRole("button", { name: "Créer", exact: true });
  await expect(dialog.getByRole("button", { name: "Joindre des fichiers" })).toHaveCount(0);
  await expect(create).toBeDisabled();
  await message.click();
  await page.keyboard.type("Compare");
  await page.keyboard.press("Enter");
  await page.keyboard.type("puis résume");
  await create.click();
  await expect(page).toHaveURL(/\/schedules\/[^/]+$/);
  await expect(page.getByRole("main")).toContainText("Compare\npuis résume");

  await page.goto(`${new URL(page.url()).pathname}?scheduleSettings=inputs#settings`);
  const stored = page.getByRole("textbox", { name: /^Message à Contrats/ });
  await expect(stored).toHaveValue("Compare\npuis résume");
  await stored.fill("Compare");
  const saved = page.waitForResponse((response) => response.request().method() === "PATCH");
  await page.getByRole("button", { name: "Enregistrer", exact: true }).click();
  expect((await saved).request().postDataJSON()).toEqual({ message: { text: "Compare" } });
});
