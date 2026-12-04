// SPDX-License-Identifier: Apache-2.0

/**
 * « Tous les espaces » is what an organization opens on until the reader narrows to a space: a
 * browser that stored no choice for the account and organization (a new browser, an accepted
 * invitation, an organization created outside the onboarding) opens on it, and a space picked
 * from the switcher is remembered across reloads.
 * @tags @critical
 */

import { test, expect, createAuthedContext } from "../../fixtures/browser.fixture.ts";
import { Sidebar } from "../../pages/sidebar.ts";

test.describe("« Tous les espaces » by default", () => {
  test("opens on the mode with no stored choice, and remembers a narrowed space @critical", async ({
    browser,
    browserCtx,
  }) => {
    const { auth, org } = browserCtx;
    const context = await createAuthedContext(browser, auth, org.orgId, org.defaultSpaceId, {
      overview: null,
    });
    const page = await context.newPage();
    const sidebar = new Sidebar(page);

    await page.goto("/dashboard");
    await expect
      .poll(() => sidebar.switcherButton.getAttribute("aria-label"))
      .toContain(`actuel : ${org.orgName}, Tous les espaces`);

    await sidebar.switchSpace("Default");
    await expect(sidebar.switcherButton).toHaveAttribute(
      "aria-label",
      new RegExp(`actuel : ${org.orgName}, Default`),
    );

    // The narrowing is the reader's choice now: a reload keeps it.
    await page.reload();
    await expect
      .poll(() => sidebar.switcherButton.getAttribute("aria-label"))
      .toContain(`actuel : ${org.orgName}, Default`);

    await context.close();
  });
});
