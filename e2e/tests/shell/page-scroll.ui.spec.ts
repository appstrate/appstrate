// SPDX-License-Identifier: Apache-2.0

/** A list scrolls in its own box: the page behind it never gets a second scrollbar. */

import type { Page } from "@playwright/test";
import { test, expect } from "../../fixtures/browser.fixture.ts";
import { addressesOf, orgPath } from "../../helpers/addresses.ts";

const pageOverflow = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight);

test("a long list of notifications scrolls alone, in the bell and on its page", async ({
  authedPage: page,
  browserCtx,
}) => {
  const { orgSlug, defaultSpaceId } = browserCtx.org;
  // Only the rows are fixtures: enough of them to pass the bottom of the screen.
  const data = Array.from({ length: 20 }, (_, index) => ({
    id: `ntf_${index}`,
    type: "agent_message",
    spaceId: defaultSpaceId,
    runId: null,
    createdAt: "2026-12-01T10:00:00Z",
    read_at: null,
    subject: null,
    payload: {
      packageId: `@${orgSlug}/worker`,
      agent_name: "Worker",
      title: `Message ${index}`,
      message: "12 factures attendent votre relecture.",
    },
  }));
  await page.route(
    (url) => /^\/api\/orgs\/[^/]+\/notifications$/.test(url.pathname),
    (route) => route.fulfill({ json: { object: "list", data, hasMore: false } }),
  );

  await page.goto(addressesOf(browserCtx.org).studio());
  await page.getByRole("button", { name: /^Notifications/ }).click();
  await expect(page.getByText("Message 19")).toBeAttached();
  expect(await pageOverflow(page)).toBeLessThanOrEqual(0);

  await page.goto(orgPath(orgSlug, "me/notifications"));
  await expect(page.getByText("Message 19")).toBeAttached();
  expect(await pageOverflow(page)).toBeLessThanOrEqual(0);
});
