// SPDX-License-Identifier: Apache-2.0

import { test, expect } from "../../fixtures/browser.fixture.ts";
import { createSchedule, createSpace } from "../../helpers/seed.ts";
import { addressesOf } from "../../helpers/addresses.ts";
import { openPackageSheet, sheetAction } from "../../helpers/catalogue.ts";

test("moving an agent explains schedule deactivation while the count is pending", async ({
  authedPage: page,
  orgOnlyClient,
  apiClient,
  browserCtx,
}) => {
  const { orgId, orgSlug, defaultSpaceId } = browserCtx.org;
  const scope = "@" + orgSlug;
  const name = "hello-world";
  const pkg = scope + "/" + name;
  await createSpace(orgOnlyClient, "Move Destination");
  const schedule = await createSchedule(apiClient, scope, name);
  const before = await apiClient.get("/schedules/" + schedule.id);
  expect((await before.json()).enabled).toBe(true);
  const gate = Promise.withResolvers<void>();
  let held = false;
  await page.route(
    (url) =>
      url.pathname === "/api/orgs/" + orgId + "/schedules" &&
      url.searchParams.get("packageId") === pkg,
    async (route) => {
      held = true;
      await gate.promise;
      await route.continue();
    },
  );
  try {
    await openPackageSheet(page, addressesOf(browserCtx.org), pkg);
    // The owner is the first field of « Accès ».
    await sheetAction(page, /Gérer l'accès…|Manage access…/);
    const modal = page.getByRole("dialog", { name: /Accès à|Access to/ });
    await expect(modal).toBeVisible();
    await modal.locator("#audience-owner-select").click();
    await page.getByRole("option", { name: /Move Destination/ }).click();
    await expect.poll(() => held).toBe(true);
    // A move changes the owner, not the mode: « Propriétaire uniquement » stays, so the space it
    // leaves loses the package and its row stays out of the list until « Espaces choisis ».
    await expect(modal.getByTestId("audience-space-axis-trigger")).toContainText(
      /Propriétaire uniquement|Owner only/,
    );
    await expect(modal.getByTestId("audience-space-" + defaultSpaceId)).toHaveCount(0);
    const submit = modal.getByTestId("audience-submit");
    await expect(submit).toBeEnabled();
    const copy = await modal.innerText();
    expect(copy).toMatch(
      /planifications actives.+seront désactivées|active schedules.+will be disabled/i,
    );
    const saved = page.waitForResponse(
      (r) => r.request().method() === "PUT" && new URL(r.url()).pathname.endsWith("/home"),
    );
    await submit.click();
    // Withdrawing it is a narrowing: the confirmation names the space it leaves.
    await expect(page.getByTestId("reach-narrowing-spaces")).toBeVisible();
    await page.getByRole("button", { name: /Réduire l'accès|Narrow access/ }).click();
    const res = await saved;
    expect(res.status(), await res.text()).toBe(200);
    const after = await apiClient.get("/schedules/" + schedule.id);
    const stored = await after.json();
    expect(stored).toMatchObject({ enabled: false, disabled_reason: "package_removed" });
  } finally {
    gate.resolve();
  }
});
