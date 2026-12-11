// SPDX-License-Identifier: Apache-2.0

/**
 * « Tous les espaces » is where the Work frame opens until the reader narrows to a space: a browser
 * that stored no choice for the account and organization (a new browser, an accepted invitation,
 * an organization created outside the onboarding) opens the organization's home, the chat, at
 * `/s/all/chat`. The chat's address names its scope like the Studio's: a space picked from the
 * switcher rewrites it, the Studio tab keeps it, and the organization's home opens there next time.
 * @tags @critical
 */

import { test, expect, createAuthedContext } from "../../fixtures/browser.fixture.ts";
import { ALL_SPACES, addressesOf, atPath } from "../../helpers/addresses.ts";
import { createSpace } from "../../helpers/seed.ts";
import { Sidebar } from "../../pages/sidebar.ts";

test.describe("« Tous les espaces » by default", () => {
  test("the Work frame opens on every space with no stored choice, and on a space picked since @critical", async ({
    browser,
    browserCtx,
    orgOnlyClient,
  }) => {
    const { auth, org } = browserCtx;
    const beta = await createSpace(orgOnlyClient, "Beta");
    const at = addressesOf(org);
    const context = await createAuthedContext(browser, auth);
    const page = await context.newPage();
    const sidebar = new Sidebar(page);
    const studioTab = page
      .getByRole("navigation", { name: "Changer de produit" })
      .getByRole("link", { name: "Studio" });

    // No stored choice: the organization's home is the chat over every space.
    await page.goto(at.home());
    await expect(page).toHaveURL(atPath(at.chat(ALL_SPACES)));
    await expect(studioTab).toHaveAttribute("href", at.all());

    // Picked in the chat: the chat's address moves to that space, the Studio tab follows.
    await sidebar.switchSpace("Beta");
    await expect(page).toHaveURL(atPath(at.chat(beta.id)));
    await expect(sidebar.switcherButton).toHaveAttribute(
      "aria-label",
      new RegExp(`actuel : ${org.orgName}, Beta`),
    );
    await expect(studioTab).toHaveAttribute("href", at.studio("dashboard", beta.id));

    // The address is the choice: a reload keeps it, the Studio opens there.
    await page.reload();
    await expect(studioTab).toHaveAttribute("href", at.studio("dashboard", beta.id));
    await studioTab.click();
    await expect(page).toHaveURL(at.studio("dashboard", beta.id));

    // The organization's home now opens the chat in that space.
    await page.goto(at.home());
    await expect(page).toHaveURL(atPath(at.chat(beta.id)));

    await context.close();
  });
});
