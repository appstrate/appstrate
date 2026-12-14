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

/**
 * The address the sign-in form will return to, `null` for none: the hosted page carries it in the
 * OAuth `state` it echoes (base64url JSON, its `r`), the native form in the router's location
 * state (`from`).
 */
function returnAddressOf(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    if (location.pathname.startsWith("/login")) {
      const from = (history.state as { usr?: { from?: unknown } } | null)?.usr?.from;
      return typeof from === "string" ? from : null;
    }
    const state = new URLSearchParams(location.search).get("state");
    if (!state) return null;
    const json = atob(state.replace(/-/g, "+").replace(/_/g, "/"));
    const r = (JSON.parse(json) as { r?: unknown }).r;
    return typeof r === "string" ? r : null;
  });
}

/**
 * Fills whichever sign-in form the address led to (hosted or native) and submits it; answers the
 * address that form was going to return to.
 */
async function signIn(page: Page, email: string): Promise<string | null> {
  await page.waitForURL(
    (url) => url.pathname.startsWith("/api/") || url.pathname.startsWith("/login"),
  );
  const emailField = page.locator('input[name="email"], #email').first();
  // The form drawn: the page it settled on, past any hop on the way to the hosted one.
  await emailField.waitFor();
  const returnAddress = await returnAddressOf(page);
  await emailField.fill(email);
  await page.locator('input[name="password"], #password').first().fill(PASSWORD);
  await page.getByRole("button", { name: "Se connecter", exact: true }).click();
  return returnAddress;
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
    expect(await signIn(page, browserCtx.auth.email)).toBe(target);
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
    // The root is home: the form carries no address to return to.
    expect(await signIn(page, browserCtx.auth.email)).toBeNull();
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
    expect(await signIn(page, browserCtx.auth.email)).toBe(left);
    await expect(page).toHaveURL(atPath(left), { timeout: 15_000 });
    await page.getByRole("button", { name: "Menu utilisateur" }).click();
    await page.getByRole("menuitem", { name: "Déconnexion" }).click();
    // Under OIDC the sign-out passes through `/login` on its way to the hosted page: wait for the
    // page it settles on before filling it.
    await page.waitForURL((url) => url.pathname === "/login" || url.pathname.startsWith("/api/"));
    await page.waitForLoadState("networkidle");
    // …the address signed out from is not one: the next sign-in may be another account's.
    expect(await signIn(page, browserCtx.auth.email)).toBeNull();
    await expect(page).toHaveURL(underPath(at.home()), { timeout: 15_000 });
    await expect(page).not.toHaveURL(atPath(left));
  } finally {
    await context.close();
  }
});
