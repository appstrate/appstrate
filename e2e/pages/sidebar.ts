// SPDX-License-Identifier: Apache-2.0

import { expect, type Locator, type Page } from "@playwright/test";
import { inStudioOf, orgPath, underPath } from "../helpers/addresses.ts";
import { menuItem } from "../helpers/menu.ts";

/**
 * Page Object for the sidebar: the organisation and workspace switcher (`OrgSwitcher`), the product
 * switch and the profile's menu.
 *
 * The switcher is a two-column popover: organisations on the left, the
 * workspaces of the current organisation on the right. Clicking another
 * organisation opens its address at once (`/o/<slug>`, which sends on to its
 * home) and keeps the popover open; clicking a workspace rewrites the Work
 * address's space segment (Studio or chat) and closes the popover.
 */
export class Sidebar {
  constructor(private page: Page) {}

  /** The switcher's trigger, at the head of the sidebar. */
  get switcherButton() {
    return this.page.getByTestId("org-switcher-button");
  }

  /** The switcher popover (for scoped locators). */
  get dropdownMenu() {
    return this.page.getByRole("dialog").filter({ has: this.page.getByTestId(/^org-item-/) });
  }

  /** Open the switcher and wait for it to render. */
  async openSwitcher() {
    await this.switcherButton.click();
    await expect(this.dropdownMenu).toBeVisible();
  }

  /**
   * Open the switcher and click an organisation by name: it opens that organisation's home (the
   * scope last worked in there), and the popover stays open on its workspaces.
   */
  async clickOrg(orgName: string) {
    await this.openSwitcher();
    await this.dropdownMenu
      .getByTestId(/^org-item-/)
      .filter({ has: this.page.getByText(orgName, { exact: true }) })
      .click();
    await expect
      .poll(() => this.switcherButton.getAttribute("aria-label"))
      .toContain(`actuel : ${orgName}`);
  }

  /**
   * Switch to an organisation by name, then pick one of its workspaces (the seeded "Default" one
   * unless named), then open its Studio there. Clicking the organisation opens its home, which
   * may be the chat; a workspace picked there rewrites the chat's address in that space, so the
   * Studio is the product switch's « Studio », which keeps the scope.
   */
  async switchOrg(org: { orgName: string; orgSlug: string }, spaceName = "Default") {
    await this.clickOrg(org.orgName);
    await this.dropdownMenu
      .getByTestId(/^space-item-/)
      .filter({ has: this.page.getByText(spaceName, { exact: true }) })
      .click();
    await expect(this.dropdownMenu).toHaveCount(0);
    await expect
      .poll(() => this.switcherButton.getAttribute("aria-label"))
      .toContain(`actuel : ${org.orgName}, ${spaceName}`);
    await this.openStudio();
    await expect(this.page).toHaveURL(inStudioOf(org.orgSlug));
  }

  /** The product switch (« Chat », « Studio »): links, the current product's with `aria-current`. */
  private get productSwitch() {
    return this.page.getByRole("navigation", { name: "Changer de produit" });
  }

  /**
   * Open the product `name` names, unless it is the current one. The switch is read once it marks
   * a current product: right after a navigation, the previous page's mark can still be drawn.
   */
  private async openProduct(name: RegExp) {
    const link = this.productSwitch.getByRole("link", { name });
    await expect(this.productSwitch.locator('a[aria-current="page"]')).toHaveCount(1);
    if ((await link.getAttribute("aria-current")) !== "page") await link.click();
    await expect(link).toHaveAttribute("aria-current", "page");
  }

  /** The product switch's « Studio », in the scope the address names. */
  async openStudio() {
    await this.openProduct(/^Studio$/);
  }

  /** The product switch's « Chat » (its name may carry an unread count), in the same scope. */
  async openChat() {
    await this.openProduct(/^Chat/);
  }

  /**
   * Open another organisation's settings from the gear of its row. The gear shows on the
   * row pointed at; it leads to that organisation's settings address.
   */
  async openOrgSettings(org: { orgName: string; orgSlug: string }) {
    const orgName = org.orgName;
    await this.openSwitcher();
    await this.dropdownMenu
      .getByTestId(/^org-item-/)
      .filter({ has: this.page.getByText(orgName, { exact: true }) })
      .hover();
    await this.dropdownMenu
      .getByRole("link", { name: `Paramètres de ${orgName}`, exact: true })
      .click();
    await expect(this.dropdownMenu).toHaveCount(0);
    await expect(this.page).toHaveURL(underPath(orgPath(org.orgSlug, "settings")));
  }

  /** Open the switcher and click a workspace of the current org by name. */
  async switchSpace(spaceName: string) {
    // Match the name on its own element, exactly: "Default" must not pick
    // "Default 2" or "My Default".
    await this.clickSpaceItem(
      this.dropdownMenu
        .getByTestId(/^space-item-/)
        .filter({ has: this.page.getByText(spaceName, { exact: true }) }),
    );
  }

  /** Open the switcher and pick « Tous les espaces » of the current org. */
  async switchToAll() {
    await this.clickSpaceItem(
      this.dropdownMenu.getByRole("button", { name: "Tous les espaces", exact: true }),
    );
  }

  /** Open the profile's menu, at the foot of the sidebar in both products. */
  async openProfileMenu() {
    await this.page.getByRole("button", { name: "Menu utilisateur", exact: true }).click();
    await expect(menuItem(this.page, "Déconnexion", { exact: true })).toBeVisible();
  }

  /** The group of the open profile's menu about the organisation, named after it. */
  organizationSection(orgName: string) {
    return this.page.getByRole("group", { name: orgName, exact: true });
  }

  /** Open the profile's menu and follow the entry `name`. */
  async followProfileEntry(name: string) {
    await this.openProfileMenu();
    await menuItem(this.page, name, { exact: true }).click();
  }

  private async clickSpaceItem(item: Locator) {
    await this.openSwitcher();
    await expect(item).toBeVisible();
    await item.click();
    await expect(this.dropdownMenu).toHaveCount(0);
  }
}
