// SPDX-License-Identifier: Apache-2.0

/**
 * A first message the server refused, then accepted on « Réessayer », still creates the
 * conversation for the page: its transcript is followed and the reply shows without a reload.
 */

import { test, expect } from "../../fixtures/browser.fixture.ts";
import { ALL_SPACES, addressesOf } from "../../helpers/addresses.ts";
import { readTranscript } from "../../helpers/chat-transcript.ts";

test("the first accepted send follows the transcript even after a refusal", async ({
  authedPage: page,
  browserCtx,
  apiClient,
}) => {
  const org = browserCtx.org;
  const chat = `/api/orgs/${org.orgId}/chat`;
  const ids: string[] = [];
  await page.route(`**${chat}`, (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    ids.push((route.request().postDataJSON() as { id: string }).id);
    if (ids.length === 1) return route.fulfill({ status: 503, body: "" });
    return route.continue();
  });
  await page.goto(addressesOf(org).chat(ALL_SPACES));
  await page.getByRole("textbox", { name: "Message Appstrate…", exact: true }).fill("bonjour");
  await page.keyboard.press("Enter");
  const retry = page.getByRole("button", { name: "Réessayer", exact: true });
  await expect(retry).toBeVisible();
  const accepted = page.waitForResponse((r) => r.url().endsWith(chat) && r.status() === 202);
  await retry.click();
  await accepted;
  expect(ids).toEqual([ids[0], ids[0]]);
  await expect
    .poll(async () =>
      (await readTranscript(apiClient, org.orgId, ids[0]!)).some((e) => e.type === "turn_end"),
    )
    .toBe(true);
  await expect(page.getByText("Done.", { exact: true }).first()).toBeVisible();
});
