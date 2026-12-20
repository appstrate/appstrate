// SPDX-License-Identifier: Apache-2.0

/**
 * A message the server refused before storing it is sent again as it was on « Réessayer », not
 * replaced by the generic retry prompt: the model receives the refused request. Accepted then, a
 * first message still creates the conversation for the page: its transcript is followed and the
 * reply shows without a reload.
 */

import { test, expect } from "../../fixtures/browser.fixture.ts";
import { ALL_SPACES, addressesOf } from "../../helpers/addresses.ts";
import { readTranscript } from "../../helpers/chat-transcript.ts";

const messageText = (body: unknown) =>
  (body as { message: { parts: Array<{ type: string; text?: string }> } }).message.parts
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("");

test("the first accepted send follows the transcript even after a refusal", async ({
  authedPage: page,
  browserCtx,
  apiClient,
}) => {
  const org = browserCtx.org;
  const chat = `/api/orgs/${org.orgId}/chat`;
  const ids: string[] = [];
  const texts: string[] = [];
  await page.route(`**${chat}`, (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    texts.push(messageText(route.request().postDataJSON()));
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
  // The retried POST carries the refused message, not the generic retry prompt.
  expect(texts).toEqual(["bonjour", "bonjour"]);
  await expect
    .poll(async () =>
      (await readTranscript(apiClient, org.orgId, ids[0]!)).some((e) => e.type === "turn_end"),
    )
    .toBe(true);
  await expect(page.getByText("Done.", { exact: true }).first()).toBeVisible();
});

test("retrying a message refused with 429 sends that message, not the previous request again", async ({
  authedPage: page,
  browserCtx,
  apiClient,
}) => {
  const org = browserCtx.org;
  const chat = `/api/orgs/${org.orgId}/chat`;
  const texts: string[] = [];
  let id = "";
  await page.route(`**${chat}`, (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const body = route.request().postDataJSON() as { id: string };
    id = body.id;
    texts.push(messageText(body));
    // The second send (B) is refused before the server stores it.
    if (texts.length === 2) {
      return route.fulfill({
        status: 429,
        contentType: "application/problem+json",
        headers: { "retry-after": "1" },
        body: JSON.stringify({ status: 429, code: "chat_capacity", title: "Busy" }),
      });
    }
    return route.continue();
  });
  const composer = page.getByRole("textbox", { name: "Message Appstrate…", exact: true });
  await page.goto(addressesOf(org).chat(ALL_SPACES));

  await composer.fill("demande A");
  await page.keyboard.press("Enter");
  await expect(page.getByText("Done.", { exact: true })).toHaveCount(1);

  await composer.fill("demande B");
  await page.keyboard.press("Enter");
  const retry = page.getByRole("button", { name: "Réessayer", exact: true });
  await expect(retry).toBeVisible();
  await expect(page.getByText("demande B", { exact: true })).toHaveCount(1);

  const accepted = page.waitForResponse((r) => r.url().endsWith(chat) && r.status() === 202);
  await retry.click();
  await accepted;

  expect(texts).toEqual(["demande A", "demande B", "demande B"]);
  // The message is drawn once, and the server stored A then B, never the retry prompt.
  await expect(page.getByText("demande B", { exact: true })).toHaveCount(1);
  await expect
    .poll(async () =>
      (await readTranscript(apiClient, org.orgId, id))
        .filter((e) => e.kind === "message" && e.role === "user")
        .map((e) => e.parts?.map((part) => part.content).join("")),
    )
    .toEqual(["demande A", "demande B"]);
});
