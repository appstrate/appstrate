// SPDX-License-Identifier: Apache-2.0

import { expect, type Page } from "@playwright/test";
import { studioPath } from "../helpers/addresses.ts";

/**
 * Page Object for a space's Webhooks page (`/o/<org>/s/<space>/settings/webhooks`).
 */
export class WebhooksPage {
  constructor(
    private page: Page,
    private orgSlug: string,
    private spaceId: string,
  ) {}

  async goto() {
    await this.page.goto(studioPath(this.orgSlug, this.spaceId, "settings/webhooks"));
  }

  /** Assert a webhook URL (without protocol) is visible on the page. */
  async expectWebhookVisible(fullUrl: string) {
    const urlHost = fullUrl.replace("https://", "");
    await expect(this.page.getByText(urlHost)).toBeVisible({ timeout: 10_000 });
  }
}
