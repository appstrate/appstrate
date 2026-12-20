// SPDX-License-Identifier: Apache-2.0

/**
 * « Réessayer » on a failed turn. A send the server refused was never stored: it is sent again as
 * it was. A turn the server accepted and that failed is retried by the retry prompt, as a new turn.
 * Either way nothing is thrown in the page and the draft being typed stays in the composer.
 */

import { test, expect } from "../../fixtures/browser.fixture.ts";
import { ALL_SPACES, addressesOf } from "../../helpers/addresses.ts";
import { mockTranscript, turnEnd, userEntry } from "../../helpers/chat-transcript.ts";
import frChat from "../../../apps/web/src/locales/fr/chat.json" with { type: "json" };

const retryPrompt = frChat["turn.retryPrompt"];

type ChatBody = {
  message: { role: string; parts: Array<{ type: string; text?: string }> };
};

function userText(body: ChatBody): string {
  return body.message.parts
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("");
}

test("retrying a refused send sends it again, keeps the draft and throws nothing", async ({
  authedPage: page,
  browserCtx,
}) => {
  const chat = `/api/orgs/${browserCtx.org.orgId}/chat`;
  const bodies: ChatBody[] = [];
  await page.route(`**${chat}`, (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    bodies.push(route.request().postDataJSON() as ChatBody);
    return route.fulfill({ status: 503, body: "" });
  });
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));

  await page.goto(addressesOf(browserCtx.org).chat(ALL_SPACES));
  const composer = page.getByRole("textbox", { name: "Message Appstrate…", exact: true });
  await composer.fill("bonjour");
  await page.keyboard.press("Enter");

  const retry = page.getByRole("button", { name: "Réessayer", exact: true });
  await expect(page.getByRole("alert").first()).toBeVisible();
  await expect(retry).toBeVisible();
  expect(bodies).toHaveLength(1);

  await composer.fill("brouillon");
  await retry.click();

  await expect.poll(() => bodies.length).toBe(2);
  expect(userText(bodies[1]!)).toBe("bonjour");
  await expect(composer).toHaveText("brouillon");
  expect(pageErrors).toEqual([]);
});

test("retrying an accepted turn that failed sends the retry prompt and keeps the draft", async ({
  authedPage: page,
  browserCtx,
}) => {
  const org = browserCtx.org;
  const chat = `/api/orgs/${org.orgId}/chat`;
  const bodies: ChatBody[] = [];
  await page.route(`**${chat}`, (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    bodies.push(route.request().postDataJSON() as ChatBody);
    return route.fulfill({
      status: 202,
      json: { turn_id: "trn_1", user_entry_id: bodies.length === 1 ? "1" : "4", uploads: [] },
    });
  });
  // The server stored the message, and its turn failed on the model.
  await mockTranscript(page, org.orgId, "*", [
    userEntry(1, "bonjour"),
    {
      id: "2",
      turn_id: "trn_1",
      kind: "step",
      type: "error",
      level: "error",
      data: { error_category: "rate_limited", retryable: true },
    },
    turnEnd(3, { finish_reason: "error", error_category: "rate_limited" }),
  ]);
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));

  await page.goto(addressesOf(org).chat(ALL_SPACES));
  const composer = page.getByRole("textbox", { name: "Message Appstrate…", exact: true });
  await composer.fill("bonjour");
  await page.keyboard.press("Enter");

  const retry = page.getByRole("button", { name: "Réessayer", exact: true });
  await expect(retry).toBeVisible();
  expect(bodies).toHaveLength(1);

  await composer.fill("brouillon");
  await retry.click();

  await expect.poll(() => bodies.length).toBe(2);
  expect(userText(bodies[1]!)).toBe(retryPrompt);
  await expect(composer).toHaveText("brouillon");
  expect(pageErrors).toEqual([]);
});
