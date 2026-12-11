// SPDX-License-Identifier: Apache-2.0

/**
 * A conversation belongs to the organization and its author: its origin space is where it
 * started, a limit can confine it there, and deleting that space detaches it instead of taking
 * the conversation along. The chat's address names a Work scope (`/o/<org>/s/<all|space>/chat`):
 * a space lists the conversations that touched it, and opens no other. No turn is generated: the
 * conversations are created through the API (the model is not the subject), and the browser
 * opens them.
 */

import { test, expect } from "../../fixtures/browser.fixture.ts";
import { ALL_SPACES, addressesOf, atPath } from "../../helpers/addresses.ts";
import { createSpace } from "../../helpers/seed.ts";
import { Sidebar } from "../../pages/sidebar.ts";

interface SessionDto {
  id: string;
  spaceId: string | null;
  restricted: boolean;
}

test("a limited conversation lifts its limit, survives a space switch and the deletion of its origin space", async ({
  authedPage: page,
  orgOnlyClient,
  browserCtx,
}) => {
  const origin = await createSpace(orgOnlyClient, `Origin ${Date.now()}`);
  const elsewhere = await createSpace(orgOnlyClient, `Elsewhere ${Date.now()}`);
  const chatRoute = `/orgs/${browserCtx.org.orgId}/chat`;
  const a = addressesOf(browserCtx.org);

  // Started in `origin`, limited to it.
  const created = await orgOnlyClient.post(`${chatRoute}/sessions`, {
    title: "Across spaces",
    spaceId: origin.id,
    restricted: true,
  });
  expect(created.status()).toBe(201);
  const session = (await created.json()) as SessionDto;
  expect(session.spaceId).toBe(origin.id);
  expect(session.restricted).toBe(true);

  const read = async (): Promise<SessionDto> =>
    (await (await orgOnlyClient.get(`${chatRoute}/sessions/${session.id}`)).json()) as SessionDto;

  // The composer says the conversation is limited.
  await page.goto(a.chat(origin.id, session.id));
  const chip = page.getByTestId("composer-limit-chip");
  await expect(chip).toBeVisible();

  // Lifting the limit is one PATCH carrying `restricted: false`.
  const lifted = page.waitForRequest(
    (req) => req.method() === "PATCH" && req.url().endsWith(`${chatRoute}/sessions/${session.id}`),
  );
  await page.getByRole("button", { name: /^Lever la limite/ }).click();
  expect(((await lifted).postDataJSON() as { restricted?: boolean }).restricted).toBe(false);
  await expect(chip).toHaveCount(0);
  await expect.poll(async () => (await read()).restricted).toBe(false);

  // The switcher rewrites the chat's address as it does the Studio's. « Tous les espaces » holds
  // every conversation: this one stays open, its name in the trail.
  const sidebar = new Sidebar(page);
  await sidebar.switchToAll();
  await expect(page).toHaveURL(atPath(a.chat(ALL_SPACES, session.id)));
  await expect(page.locator("[data-trail]")).toContainText("Across spaces");
  await expect(chip).toHaveCount(0);
  // A space it never touched does not hold it: that space's new conversation opens instead.
  await sidebar.switchSpace(elsewhere.name);
  await expect(page).toHaveURL(atPath(a.chat(elsewhere.id)));
  await expect(page.getByTestId("org-switcher-button")).toHaveAttribute(
    "aria-label",
    new RegExp(elsewhere.name),
  );
  // Typed under that space, its address answers not-found; under its origin it opens.
  await page.goto(a.chat(elsewhere.id, session.id));
  await expect(page.getByText("Cette page n'existe pas ici.")).toBeVisible();
  await page.goto(a.chat(origin.id, session.id));
  await expect(page.locator("[data-trail]")).toContainText("Across spaces");
  expect((await read()).spaceId).toBe(origin.id);

  // Deleting the origin space detaches the conversation (no origin, no limit), it does not delete it.
  const deleted = await orgOnlyClient.delete(`/spaces/${origin.id}`);
  expect(deleted.status()).toBe(204);
  const listed = (await (await orgOnlyClient.get(`${chatRoute}/sessions`)).json()) as {
    data: SessionDto[];
  };
  const survivor = listed.data.find((row) => row.id === session.id);
  expect(survivor).toBeDefined();
  expect(survivor?.spaceId).toBeNull();
  expect(survivor?.restricted).toBe(false);
});

test("a space's chat lists only the conversations that touched it; « Tous les espaces » lists them all", async ({
  authedPage: page,
  orgOnlyClient,
  browserCtx,
}) => {
  const stamp = Date.now();
  const first = await createSpace(orgOnlyClient, `First ${stamp}`);
  const second = await createSpace(orgOnlyClient, `Second ${stamp}`);
  const chatRoute = `/orgs/${browserCtx.org.orgId}/chat`;
  const a = addressesOf(browserCtx.org);
  const start = async (title: string, spaceId: string) => {
    const created = await orgOnlyClient.post(`${chatRoute}/sessions`, { title, spaceId });
    expect(created.status()).toBe(201);
  };
  await start(`In first ${stamp}`, first.id);
  await start(`In second ${stamp}`, second.id);

  const sidebar = page.locator("#app-sidebar");
  const row = (title: string) => sidebar.getByRole("button", { name: new RegExp(`^${title}`) });

  await page.goto(a.chat(first.id));
  await expect(row(`In first ${stamp}`)).toBeVisible();
  await expect(row(`In second ${stamp}`)).toHaveCount(0);

  await page.goto(a.chat(second.id));
  await expect(row(`In second ${stamp}`)).toBeVisible();
  await expect(row(`In first ${stamp}`)).toHaveCount(0);

  await page.goto(a.chat(ALL_SPACES));
  await expect(row(`In first ${stamp}`)).toBeVisible();
  await expect(row(`In second ${stamp}`)).toBeVisible();
});
