// SPDX-License-Identifier: Apache-2.0

import type { Page } from "@playwright/test";
import { test, expect } from "../../fixtures/browser.fixture.ts";

/**
 * The opacity of black painted over a point by the dialog backdrops, from the topmost element
 * there down. Each backdrop covers the viewport; the ones under the topmost element add theirs.
 */
function dimAt(page: Page, x: number, y: number): Promise<number> {
  return page.evaluate(
    ({ px, py }) => {
      const alpha = (el: Element) => {
        const match = getComputedStyle(el).backgroundColor.match(/\/ ([\d.]+)\)$/);
        return (match ? Number(match[1]) : 0) * Number(getComputedStyle(el).opacity);
      };
      const stack = document.elementsFromPoint(px, py);
      const above = stack.slice(
        0,
        stack.findIndex((el) => el.getAttribute("role") === "dialog"),
      );
      const layers = (above.length ? above : stack).filter(
        (el) => el.getAttribute("data-slot") === "dialog-overlay",
      );
      return 1 - layers.reduce((clear, el) => clear * (1 - alpha(el)), 1);
    },
    { px: x, py: y },
  );
}

test("a nested dialog dims the one underneath, border included, and the margin closes it first", async ({
  authedPage: page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/org-settings/spaces?newSpace=1");
  const nested = page.getByRole("dialog", { name: "Nouvel espace" });
  // Not by role: the nested modal hides everything else from assistive technology.
  const settings = page.locator('[role="dialog"]', { hasText: "Espaces de travail" });
  await expect(nested).toBeVisible();
  await expect(settings).toBeVisible();

  // A backdrop layer over the settings box, its border and its stacked content alike, and a
  // margin as dark as with one dialog.
  const box = await settings.boundingBox();
  if (!box) throw new Error("No settings dialog box");
  await expect.poll(() => dimAt(page, box.x + 0.5, box.y + box.height / 2)).toBeCloseTo(0.5, 1);
  await expect.poll(() => dimAt(page, 10, 450)).toBeCloseTo(0.8, 1);

  // Outside both boxes: the settings dialog is at most 1080 px wide, centred. The click lands on
  // the nested dialog's own backdrop: the outer one is refused while a dialog is open above it.
  await page.mouse.click(10, 450);
  await expect(nested).toHaveCount(0);
  await expect(settings).toBeVisible();
  await expect.poll(() => dimAt(page, 10, 450)).toBeCloseTo(0.8, 1);

  await page.mouse.click(10, 450);
  await expect(settings).toHaveCount(0);
  await expect(page).not.toHaveURL(/\/org-settings\//);
});
