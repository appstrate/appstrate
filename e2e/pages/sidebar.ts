// SPDX-License-Identifier: Apache-2.0

import { expect, type Locator, type Page } from "@playwright/test";

/**
 * Page Object for the organisation and workspace switcher (`OrgSwitcher`).
 *
 * The switcher is a two-column popover: organisations on the left, the
 * workspaces of the current organisation on the right. Clicking another
 * organisation switches to it at once, in « Tous les espaces », and keeps the
 * popover open; clicking a workspace narrows to it and closes the popover.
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
   * Open the switcher and click an organisation by name: it switches there, in « Tous les
   * espaces », and the popover stays open on its workspaces.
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

  /** Switch to an organisation by name, then pick one of its workspaces (the seeded "Default" one unless named). */
  async switchOrg(orgName: string, spaceName = "Default") {
    await this.clickOrg(orgName);
    await this.dropdownMenu
      .getByTestId(/^space-item-/)
      .filter({ has: this.page.getByText(spaceName, { exact: true }) })
      .click();
    await expect(this.dropdownMenu).toHaveCount(0);
    // An organization change from the Studio lands on its dashboard.
    await expect(this.page).toHaveURL("/dashboard");
  }

  /**
   * Open another organisation's settings from the gear of its row. The gear shows on the
   * row pointed at, and the switcher enters that organisation before opening them.
   */
  async openOrgSettings(orgName: string) {
    await this.openSwitcher();
    await this.dropdownMenu
      .getByTestId(/^org-item-/)
      .filter({ has: this.page.getByText(orgName, { exact: true }) })
      .hover();
    await this.dropdownMenu
      .getByRole("link", { name: `Paramètres de ${orgName}`, exact: true })
      .click();
    await expect(this.dropdownMenu).toHaveCount(0);
    await expect(this.page).toHaveURL(/\/org-settings(\/|$)/);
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

  /** Open the switcher and click « Tous les espaces » of the current org. */
  async switchToAllSpaces() {
    await this.clickSpaceItem(
      this.dropdownMenu.getByRole("button", { name: "Tous les espaces", exact: true }),
    );
  }

  private async clickSpaceItem(item: Locator) {
    await this.openSwitcher();
    await expect(item).toBeVisible();
    await item.click();
    await expect(this.dropdownMenu).toHaveCount(0);
  }

  /**
   * Switch workspace from inside the settings overlay. The overlay covers the
   * sidebar, so its rail carries the same choice as a context selector.
   */
  async switchSpaceInSettings(spaceName: string) {
    await this.page.getByRole("combobox", { name: "Choisir un espace de travail" }).click();
    await this.page.getByRole("option", { name: spaceName, exact: true }).click();
  }
}
