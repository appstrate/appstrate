// SPDX-License-Identifier: Apache-2.0

/**
 * A conversation created in this tab and deleted elsewhere (its transcript answers 404) shows the
 * not-found state with no composer: a send would create a new, empty conversation under its id.
 */

import { test, expect } from "../../fixtures/browser.fixture.ts";
import { ALL_SPACES, addressesOf } from "../../helpers/addresses.ts";

test("a conversation created in this tab shows not-found once its transcript is gone", async ({
  authedPage: page,
  browserCtx,
}) => {
  const org = browserCtx.org;
  const chat = `/api/orgs/${org.orgId}/chat`;
  await page.route(`**${chat}`, (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    return route.fulfill({
      status: 202,
      json: { turn_id: "trn_1", user_entry_id: "1", uploads: [] },
    });
  });
  // The conversation was deleted from another tab: the server holds no transcript for it.
  await page.route(`**${chat}/sessions/*/transcript*`, (route) =>
    route.fulfill({ status: 404, json: { status: 404, code: "not_found" } }),
  );
  await page.route("**/api/realtime/transcript*", (route) =>
    route.fulfill({ status: 404, body: "" }),
  );

  await page.goto(addressesOf(org).chat(ALL_SPACES));
  await page.getByRole("textbox", { name: "Message Appstrate…", exact: true }).fill("bonjour");
  await page.keyboard.press("Enter");

  await expect(page.getByTestId("chat-conversation-not-found")).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Message Appstrate…", exact: true })).toHaveCount(
    0,
  );
});
