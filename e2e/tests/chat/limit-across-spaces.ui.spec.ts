// SPDX-License-Identifier: Apache-2.0

/**
 * Conversation destinations from « Tous les espaces ». A conversation with no origin space has
 * nothing to confine it to, so « Limiter à un espace » opens a level of the tools panel asking which
 * space among those the chat acts in; the space picked becomes its origin, in one `PATCH { spaceId, restricted: true }`. From
 * then on it is listed under that space's filter and no other's (before, holding no space, it
 * belonged to every filter).
 */

import { test, expect, createAuthedContext } from "../../fixtures/browser.fixture.ts";
import { ALL_SPACES, addressesOf } from "../../helpers/addresses.ts";
import { createSpace } from "../../helpers/seed.ts";

interface SessionDto {
  id: string;
  spaceId: string | null;
  restricted: boolean;
}

test("a conversation with no origin is limited to the space picked from « Tous les espaces »", async ({
  browser,
  browserCtx,
  orgOnlyClient,
}) => {
  const orgId = browserCtx.org.orgId;
  const alpha = await createSpace(orgOnlyClient, `Alpha ${Date.now()}`);
  const beta = await createSpace(orgOnlyClient, `Beta ${Date.now()}`);
  const chatRoute = `/orgs/${orgId}/chat`;

  const created = await orgOnlyClient.post(`${chatRoute}/sessions`, { title: "Sans origine" });
  expect(created.status()).toBe(201);
  const session = (await created.json()) as SessionDto;
  expect(session.spaceId).toBeNull();

  const listedUnder = async (spaceId: string): Promise<string[]> => {
    const res = await orgOnlyClient.get(`${chatRoute}/sessions?spaceId=${spaceId}`);
    expect(res.status()).toBe(200);
    return ((await res.json()) as { data: SessionDto[] }).data.map((row) => row.id);
  };
  // Holding no space yet, it belongs to every filter.
  expect(await listedUnder(alpha.id)).toContain(session.id);
  expect(await listedUnder(beta.id)).toContain(session.id);

  // The chat over « Tous les espaces », its address's scope.
  const context = await createAuthedContext(browser, browserCtx.auth);
  const page = await context.newPage();
  try {
    await page.goto(addressesOf(browserCtx.org).chat(ALL_SPACES, session.id));
    await expect(page.locator("[data-trail]")).toContainText("Sans origine");
    const chip = page.getByTestId("composer-limit-chip");
    await expect(chip).toHaveCount(0);

    // The tools panel › « Limiter à un espace » › its level: the acting spaces, one row each.
    await page.getByTestId("composer-settings-trigger").click();
    const panel = page.getByTestId("composer-panel");
    await panel.getByTestId("composer-limit-item").click();
    await expect(panel.getByText("Limiter à un espace", { exact: true })).toBeVisible();
    const entries = panel.getByTestId("composer-limit-spaces").getByRole("button");
    await expect(entries.filter({ hasText: alpha.name })).toHaveCount(1);
    await expect(entries.filter({ hasText: beta.name })).toHaveCount(1);

    const patched = page.waitForResponse(
      (response) =>
        response.request().method() === "PATCH" &&
        response.url().endsWith(`/api${chatRoute}/sessions/${session.id}`),
    );
    await entries.filter({ hasText: alpha.name }).click();
    const response = await patched;
    expect(response.request().postDataJSON()).toEqual({ spaceId: alpha.id, restricted: true });
    expect(response.status()).toBe(204);
    // The pick ends the errand: the panel closes, the chip names the limit.
    await expect(panel).toHaveCount(0);
    await expect(chip).toBeVisible();
  } finally {
    await context.close();
  }

  // Alpha is now its origin: listed under Alpha's filter, no longer under Beta's.
  expect(await listedUnder(alpha.id)).toContain(session.id);
  expect(await listedUnder(beta.id)).not.toContain(session.id);
});
