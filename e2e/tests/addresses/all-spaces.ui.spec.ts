// SPDX-License-Identifier: Apache-2.0

/**
 * « Tous les espaces » is the value `all` of the Studio's space segment (spec §5.1): a row listed
 * there opens its page under `all`, without naming its space, and the selector rewrites that
 * segment while the rest of the address stays.
 */

import { test, expect } from "../../fixtures/browser.fixture.ts";
import { createAgent, createSpace, activatePackageInSpace } from "../../helpers/seed.ts";
import {
  addressesOf,
  atPath,
  packageListRest,
  packageRest,
  scheduleRest,
} from "../../helpers/addresses.ts";
import { Sidebar } from "../../pages/sidebar.ts";

test("a schedule row under « Tous les espaces » opens its page under `all`", async ({
  authedPage: page,
  apiClient,
  browserCtx,
}) => {
  const scope = `@${browserCtx.org.orgSlug}`;
  await createAgent(apiClient, scope, "all-schedule");
  const name = "Planification sous tous";
  const res = await apiClient.post(`/agents/${scope}/all-schedule/schedules`, {
    cron_expression: "0 * * * *",
    name,
  });
  expect(res.status()).toBe(201);
  const { id } = (await res.json()) as { id: string };
  const at = addressesOf(browserCtx.org);

  await page.goto(at.all("schedules"));
  await page.getByRole("row").filter({ hasText: name }).click();
  await expect(page).toHaveURL(atPath(at.all(scheduleRest(id))));
  await expect(page.getByText(name).first()).toBeVisible();
});

test("an agent row under « Tous les espaces » opens its page under `all`", async ({
  authedPage: page,
  apiClient,
  browserCtx,
}) => {
  const scope = `@${browserCtx.org.orgSlug}`;
  const packageId = `${scope}/all-agent`;
  await createAgent(apiClient, scope, "all-agent");
  const at = addressesOf(browserCtx.org);

  await page.goto(at.all(packageListRest("agent")));
  await page.getByRole("row").filter({ hasText: "Test Agent all-agent" }).click();
  await expect(page).toHaveURL(atPath(at.all(packageRest("agent", packageId))));
});

test("switching the space rewrites the segment and keeps the page", async ({
  authedPage: page,
  apiClient,
  orgOnlyClient,
  browserCtx,
}) => {
  const scope = `@${browserCtx.org.orgSlug}`;
  const packageId = `${scope}/switch-kept`;
  await createAgent(apiClient, scope, "switch-kept");
  const beta = await createSpace(orgOnlyClient, "Beta");
  await activatePackageInSpace(orgOnlyClient, beta.id, packageId);
  const at = addressesOf(browserCtx.org);
  const sidebar = new Sidebar(page);
  const agentPage = packageRest("agent", packageId);

  await page.goto(at.studio(agentPage));
  await expect(page.getByText("Test Agent switch-kept", { exact: true }).first()).toBeVisible();

  await sidebar.switchSpace("Beta");
  await expect(page).toHaveURL(atPath(at.studio(agentPage, beta.id)));
  await expect(page.getByText("Test Agent switch-kept", { exact: true }).first()).toBeVisible();

  await sidebar.openSwitcher();
  await sidebar.dropdownMenu.getByRole("button", { name: "Tous les espaces", exact: true }).click();
  await expect(page).toHaveURL(atPath(at.all(agentPage)));
  await expect(page.getByText("Test Agent switch-kept", { exact: true }).first()).toBeVisible();
});
