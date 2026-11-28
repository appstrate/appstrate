// SPDX-License-Identifier: Apache-2.0

import { test, expect } from "../../fixtures/browser.fixture.ts";

// Base UI draws no backdrop under a nested dialog unless asked, and the click in the margin then
// lands on the outer dialog's backdrop, which neither dialog accepts: nothing closed.
test("a click in the margin closes the nested dialog first, then the settings", async ({
  authedPage: page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/org-settings/spaces?newSpace=1");
  const nested = page.getByRole("dialog", { name: "Nouvel espace" });
  // Not by role: the nested modal hides everything else from assistive technology.
  const settings = page.locator('[role="dialog"]', { hasText: "Espaces de travail" });
  await expect(nested).toBeVisible();
  await expect(settings).toBeVisible();

  // Outside both boxes: the settings dialog is at most 1080 px wide, centred.
  await page.mouse.click(10, 450);
  await expect(nested).toHaveCount(0);
  await expect(settings).toBeVisible();

  await page.mouse.click(10, 450);
  await expect(settings).toHaveCount(0);
  await expect(page).not.toHaveURL(/\/org-settings\//);
});
