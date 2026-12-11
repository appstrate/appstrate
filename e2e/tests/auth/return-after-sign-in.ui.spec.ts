// SPDX-License-Identifier: Apache-2.0

/**
 * A signed-out reader who opens a dashboard address is sent to sign in, then back to that address;
 * the bare root, once signed in, opens the home, and so does the sign-in after a sign-out on
 * purpose (only a cold deep link or a lost session returns to its address). Works against either sign-in the instance serves:
 * the hosted OIDC page (`/api/…`) or the SPA's native form.
 */

import type { Page } from "@playwright/test";
import { test, expect } from "../../fixtures/browser.fixture.ts";
import { addressesOf, atPath, underPath } from "../../helpers/addresses.ts";

/** The password `registerUser` gives every seeded user. */
const PASSWORD = "TestPassword123!";

/** Fills whichever sign-in form the address led to (hosted or native) and submits it. */
async function signIn(page: Page, email: string) {
  await page.waitForURL(
    (url) => url.pathname.startsWith("/api/") || url.pathname.startsWith("/login"),
  );
  await page.locator('input[name="email"], #email').first().fill(email);
  await page.locator('input[name="password"], #password').first().fill(PASSWORD);
  await page.getByRole("button", { name: "Se connecter", exact: true }).click();
}

test("a signed-out reader signs in and lands on the address they opened", async ({
  browser,
  browserCtx,
}) => {
  const at = addressesOf(browserCtx.org);
  const context = await browser.newContext(); // anonymous: no session cookie
  try {
    const page = await context.newPage();
    const target = at.all("runs");
    await page.goto(target);
    await signIn(page, browserCtx.auth.email);
    await expect(page).toHaveURL(atPath(target), { timeout: 15_000 });
  } finally {
    await context.close();
  }
});

test("a signed-out reader at the root signs in and lands home", async ({ browser, browserCtx }) => {
  const at = addressesOf(browserCtx.org);
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto("/");
    await signIn(page, browserCtx.auth.email);
    // Their one organization's home, wherever it then sends them.
    await expect(page).toHaveURL(underPath(at.home()), { timeout: 15_000 });
  } finally {
    await context.close();
  }
});

test("a reader who signs out on purpose lands on the bare login page, and the next sign-in goes home", async ({
  browser,
  browserCtx,
}) => {
  const at = addressesOf(browserCtx.org);
  // Signed in through the form, not with an injected cookie: the sign-out must clear the session
  // the sign-in set (a cookie planted by the fixture is not one the server's sign-out can expire).
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    const left = at.studio("runs");
    // A cold deep link returns to its address…
    await page.goto(left);
    await signIn(page, browserCtx.auth.email);
    await expect(page).toHaveURL(atPath(left), { timeout: 15_000 });
    await page.getByRole("button", { name: "Menu utilisateur" }).click();
    await page.getByRole("menuitem", { name: "Déconnexion" }).click();
    // Under OIDC the sign-out passes through `/login` on its way to the hosted page: wait for the
    // page it settles on before filling it.
    await page.waitForURL((url) => url.pathname === "/login" || url.pathname.startsWith("/api/"));
    await page.waitForLoadState("networkidle");
    // …the address signed out from is not one: the next sign-in may be another account's.
    await signIn(page, browserCtx.auth.email);
    await expect(page).toHaveURL(underPath(at.home()), { timeout: 15_000 });
    await expect(page).not.toHaveURL(atPath(left));
  } finally {
    await context.close();
  }
});
