// SPDX-License-Identifier: Apache-2.0

import { test, expect } from "../../fixtures/browser.fixture.ts";
import { addressesOf, atPath, underPath } from "../../helpers/addresses.ts";
import { Sidebar } from "../../pages/sidebar.ts";

/**
 * The profile's menu, at the foot of the sidebar, holds what concerns the organization under its
 * name: the same four links in the chat and in the Studio, each leading out of the Work shell.
 */
test("the profile's menu leads to the organization's pages from the chat and from the Studio", async ({
  authedPage: page,
  browserCtx,
}) => {
  const at = addressesOf(browserCtx.org);
  const sidebar = new Sidebar(page);
  const section = sidebar.organizationSection(browserCtx.org.orgName);
  const entries = section.getByRole("menuitem");
  const links = [
    { name: "Mon accès", url: atPath(at.me("access")) },
    { name: "Connecter une application", url: atPath(at.me("apps")) },
    { name: "Catalogue", url: underPath(at.catalogue()) },
    { name: "Paramètres", url: underPath(at.settings()) },
  ];

  const names = links.map((link) => link.name);

  for (const from of [at.chat(browserCtx.org.defaultSpaceId), at.studio("agents")]) {
    for (const { name, url } of links) {
      await page.goto(from);
      await sidebar.openProfileMenu();
      await expect(section.getByText(browserCtx.org.orgName, { exact: true }), from).toBeVisible();
      await expect(entries, from).toHaveText(names);
      // They open the menu, ahead of the person's own « Compte ».
      const first = (await page.getByRole("menuitem").allTextContents()).slice(0, names.length + 1);
      expect(first, from).toEqual([...names, "Compte"]);
      await entries.filter({ hasText: name }).click();
      await expect(page, `${name} from ${from}`).toHaveURL(url);
      // The Organization shell: the Work shell's switcher is not drawn.
      await expect(sidebar.switcherButton).toHaveCount(0);
    }
  }
});
