// SPDX-License-Identifier: Apache-2.0

/**
 * The organization is the address (spec §5.3): a deep link into a second organization opens that
 * organization, while a first tab of the same browser stays in its own and keeps sending its own
 * `X-Org-Id`. Nothing kept in storage decides what either tab shows.
 */

import { test, expect } from "../../fixtures/multi-org-browser.fixture.ts";
import { createAgent } from "../../helpers/seed.ts";
import { addressesOf, atPath, packageRest } from "../../helpers/addresses.ts";

test("a deep link into a second organization opens it; the first tab stays in its own", async ({
  authedPage: first,
  orgA,
  orgB,
  clientA,
  clientB,
}) => {
  const betaAgent = `@${orgB.orgSlug}/beta-only`;
  await createAgent(clientA, `@${orgA.orgSlug}`, "alpha-only");
  await createAgent(clientB, `@${orgB.orgSlug}`, "beta-only");
  const a = addressesOf(orgA);
  const b = addressesOf(orgB);
  const switcher = (page: typeof first) => page.getByTestId("org-switcher-button");

  await first.goto(a.studio("agents"));
  await expect(first.getByText("Test Agent alpha-only", { exact: true })).toBeVisible();

  // A second tab of the same context follows a link into the other organization.
  const second = await first.context().newPage();
  await second.goto(b.studio(packageRest("agent", betaAgent)));
  await expect(second).toHaveURL(atPath(b.studio(packageRest("agent", betaAgent))));
  await expect(switcher(second)).toHaveAttribute("aria-label", new RegExp(orgB.orgName));
  await expect(second.getByText("Test Agent beta-only", { exact: true }).first()).toBeVisible();

  // The first tab, reloaded, is still in its organization and asks the API in it.
  const scoped = first.waitForRequest(
    (req) => new URL(req.url()).pathname.startsWith("/api/") && !!req.headers()["x-org-id"],
  );
  await first.reload();
  expect((await scoped).headers()["x-org-id"]).toBe(orgA.orgId);
  await expect(first).toHaveURL(atPath(a.studio("agents")));
  await expect(switcher(first)).toHaveAttribute("aria-label", new RegExp(orgA.orgName));
  await expect(first.getByText("Test Agent alpha-only", { exact: true })).toBeVisible();
  await expect(first.getByText("Test Agent beta-only", { exact: true })).toHaveCount(0);
});
