// SPDX-License-Identifier: Apache-2.0

import type { Page, Request } from "@playwright/test";
import { test, expect } from "../../fixtures/browser.fixture.ts";
import { addressesOf } from "../../helpers/addresses.ts";

/** Holds the matching end-users requests until `release`, and counts them. */
async function hold(page: Page, matches: (request: Request) => boolean) {
  let sent = 0;
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  await page.route(/\/api\/end-users(?:\?|$)/, async (route) => {
    if (!matches(route.request())) return route.continue();
    sent += 1;
    await released;
    await route.continue();
  });
  return { sent: () => sent, release };
}

test("« Charger plus » keeps the focus while a page loads, and asks for it once", async ({
  authedPage: page,
  apiClient,
  browserCtx,
}) => {
  // Three pages of 25.
  for (let i = 0; i < 51; i++) {
    const created = await apiClient.post("/end-users", { name: `End user ${i}` });
    expect(created.status(), await created.text()).toBe(201);
  }
  const next = await hold(page, (request) => request.url().includes("startingAfter"));
  await page.goto(addressesOf(browserCtx.org).spaceSettings("end-users"));
  const more = page.getByRole("button", { name: "Charger plus" });

  await more.press("Enter");
  await expect(more).toHaveAttribute("aria-busy", "true");
  await expect(more).toHaveAttribute("aria-disabled", "true");
  await expect(more).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Space");
  next.release();

  await expect(page.getByText("50 chargés")).toBeVisible();
  await expect(more).toBeEnabled();
  await expect(more).toBeFocused();
  expect(next.sent()).toBe(1);

  // The last page takes the button away: the keyboard resumes from where it stood.
  await more.press("Enter");
  await expect(page.getByText("51 chargés")).toBeVisible();
  await expect(more).toHaveCount(0);
  await page.keyboard.press("Shift+Tab");
  await expect(page.getByRole("row").last().getByRole("button").last()).toBeFocused();
});

test("a form being sent keeps the focus on its submit, and is sent once", async ({
  authedPage: page,
  browserCtx,
}) => {
  const post = await hold(page, (request) => request.method() === "POST");
  await page.goto(addressesOf(browserCtx.org).spaceSettings("end-users"));
  await page.getByRole("button", { name: "Nouvel utilisateur final" }).first().click();
  const dialog = page.getByRole("dialog");
  const name = dialog.getByLabel("Nom", { exact: true });
  await name.fill("Ada");
  const submit = dialog.getByRole("button", { name: "Créer", exact: true });

  await submit.press("Enter");
  await expect(submit).toHaveAttribute("aria-busy", "true");
  await expect(submit).toBeFocused();
  await page.keyboard.press("Enter");
  // Enter in a field submits through the form's submit button.
  await name.press("Enter");
  post.release();

  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("row", { name: /Ada/ })).toHaveCount(1);
  expect(post.sent()).toBe(1);
});
