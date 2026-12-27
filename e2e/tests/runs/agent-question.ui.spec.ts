// SPDX-License-Identifier: Apache-2.0

/** An agent's question, asked and answered for real: the notice, the form, the run the answer opens. */

import type { Page } from "@playwright/test";
import { apiIntegrationManifest } from "../../../apps/api/test/helpers/integration-manifests.ts";
import { createAuthedContext, expect, test } from "../../fixtures/browser.fixture.ts";
import { addressesOf, runRest } from "../../helpers/addresses.ts";
import { createApiClient } from "../../helpers/api-client.ts";
import {
  createAskingAgent,
  FOLDER,
  launchUntilAsked,
  NAME,
  withAskingModel,
} from "../../helpers/asking-agent.ts";
import { joinSpace, registerUser } from "../../helpers/seed.ts";

const journal = (agent: string, run: string) => `${runRest(agent, run)}#journal`;
const form = (page: Page) => page.getByTestId("run-question");
const parts = (page: Page) => page.getByRole("main").getByRole("article");
const answer = (page: Page) => page.getByRole("button", { name: "Répondre", exact: true });

test("from the notification to the answer, then to the next run and the next message", async ({
  authedPage: page,
  apiClient,
  browserCtx: { org, auth },
}) => {
  test.slow();
  const at = addressesOf(org);
  await withAskingModel(apiClient, [FOLDER], async () => {
    const agent = await createAskingAgent(apiClient, `@${org.orgSlug}`, "rangement");
    await page.goto(at.studio("runs"));
    const asking = await launchUntilAsked(apiClient, agent, "Range mes factures");

    const bell = page.getByRole("button", { name: /^Notifications/ });
    await expect(bell).toHaveAccessibleName(/1/);
    await bell.click();
    await page.getByRole("link", { name: new RegExp(FOLDER.question.replace("?", "\\?")) }).click();
    await expect(page).toHaveURL(new RegExp(`${at.studio(journal(agent, asking))}$`));
    await expect(form(page)).toHaveAccessibleName("L’agent pose une question");
    await expect(form(page)).toContainText("N’y répondez jamais par un mot de passe");
    // It asks until it is answered.
    await expect(bell).toHaveAccessibleName(/1/);

    // On another tab, the head leads to the card.
    await page.getByRole("tab", { name: "Vue d’ensemble" }).click();
    await expect(form(page)).toHaveCount(0);
    await answer(page).click();
    await expect(form(page)).toBeFocused();
    // The form's own.
    await expect(answer(page)).toHaveCount(1);

    // What is on screen as the answer leaves is still the same once it stands on the next run.
    const card = await form(page).elementHandle();
    await form(page).getByText("Clients", { exact: true }).click();
    await expect(page).not.toHaveURL(new RegExp(`${asking}#`));
    await expect(page).toHaveURL(/#journal$/);
    await expect(parts(page)).toHaveCount(2);
    expect(await card!.evaluate((el) => el.isConnected)).toBe(true);
    await expect(form(page)).toHaveAccessibleName("L’agent a posé une question");
    await expect(form(page)).toContainText(FOLDER.question);
    await expect(form(page)).toContainText("Clients");
    await expect(form(page)).toContainText(`Par ${auth.name}`);
    const next = parts(page).nth(1);
    await expect(next.getByText("Rangé dans Clients.", { exact: true })).toBeInViewport();
    // The answer is on the card alone.
    await expect(next).not.toContainText(FOLDER.question);
    await expect(bell).not.toHaveAccessibleName(/1/);

    const box = page.getByRole("textbox", { name: "Message à Rangement", exact: true });
    const send = page.getByRole("button", { name: "Envoyer", exact: true });
    await expect(send).toBeDisabled();
    await box.fill("Et maintenant ?");
    // A message waits for the run to end, which is after its last words.
    await expect(send).toBeEnabled();
    // A launch that is refused keeps what was written, and says why.
    const launch = `**/api/agents/${agent}/run?*`;
    await page.route(launch, (route) =>
      route.fulfill({
        status: 429,
        contentType: "application/problem+json",
        json: { type: "about:blank", title: "Too many", status: 429, code: "rate_limited" },
      }),
    );
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("exchange-message").getByRole("alert")).toContainText(
      "Trop de requêtes",
    );
    await expect(box).toHaveValue("Et maintenant ?");
    await page.unroute(launch);
    await page.keyboard.press("Enter");
    await expect(parts(page)).toHaveCount(3);
    await expect(page.getByText("Je continue.", { exact: true })).toBeInViewport();
    await expect(box).toHaveValue("");

    // The page of the run that asked keeps the question and its answer.
    await page.goto(at.studio(journal(agent, asking)));
    await expect(parts(page)).toHaveCount(1);
    await expect(form(page)).toHaveAccessibleName("L’agent a posé une question");
    await expect(form(page)).toContainText("Clients");
    await parts(page)
      .locator("..")
      .getByRole("link", { name: /^Suite dans le run #/ })
      .click();
    await expect(page).toHaveURL(/#journal$/);
    await expect(parts(page)).toHaveCount(2);
    // The link followed is gone: a keyboard goes on from the run it led to.
    await expect(parts(page).nth(1)).toBeFocused();
    await expect(parts(page).nth(1).getByText("Rangé dans Clients.")).toBeInViewport();
  });
});

test("who comes to answer sees the start of a card taller than the view, from a search too", async ({
  authedPage: page,
  apiClient,
  browserCtx: { org },
}) => {
  test.slow();
  const at = addressesOf(org);
  /** How far the card's top is from the top of what scrolls it, and how much taller it is. */
  const card = () =>
    form(page).evaluate((el) => {
      const box = el.getBoundingClientRect();
      const view = el.closest("[role=log]")!.getBoundingClientRect();
      return { offset: Math.round(box.top - view.top), over: Math.round(box.height - view.height) };
    });
  await withAskingModel(apiClient, [FOLDER, NAME], async () => {
    const agent = await createAskingAgent(apiClient, `@${org.orgSlug}`, "rangement");
    const asking = await launchUntilAsked(apiClient, agent, "Range mes factures");

    // It fits: whole on screen, whatever is above it.
    await page.setViewportSize({ width: 1280, height: 1000 });
    await page.goto(at.studio(journal(agent, asking)));
    await expect(form(page)).toBeInViewport({ ratio: 1 });

    await page.setViewportSize({ width: 375, height: 600 });
    await page.reload();
    await expect.poll(async () => (await card()).offset).toBe(0);
    expect((await card()).over).toBeGreaterThan(0);

    // Reading above it, there is a way back to it once it is out of view.
    const back = page.getByRole("button", { name: "Aller au plus récent" });
    await form(page).hover();
    await page.mouse.wheel(0, -2000);
    await expect.poll(async () => (await card()).offset).toBeGreaterThan(0);
    await expect(back).toHaveCount(0);
    await page.getByRole("button", { name: "Instructions système" }).click();
    await back.click();
    await expect.poll(async () => (await card()).offset).toBe(0);
    await expect(back).toHaveCount(0);

    // The reader left it, then looked for something else: the head leads back to it.
    await form(page).getByRole("textbox").last().scrollIntoViewIfNeeded();
    const search = page.getByPlaceholder("Rechercher dans le journal…");
    await search.fill("factures");
    await expect(page.getByTestId("matching-lines")).toContainText("Range mes factures");
    await expect(form(page)).not.toBeVisible();
    await answer(page).click();
    await expect(search).toHaveValue("");
    await expect(form(page)).toBeFocused();
    await expect.poll(async () => (await card()).offset).toBe(0);
  });
});

test("answered elsewhere while it is being filled in, it says what was not sent", async ({
  authedPage: page,
  apiClient,
  browserCtx: { org },
}) => {
  test.slow();
  const at = addressesOf(org);
  await withAskingModel(apiClient, [NAME], async () => {
    const agent = await createAskingAgent(apiClient, `@${org.orgSlug}`, "rangement");
    const asking = await launchUntilAsked(apiClient, agent, "Range mes factures");
    await page.goto(at.studio(journal(agent, asking)));
    await form(page).getByRole("textbox").fill("factures-2026.pdf");

    const elsewhere = await apiClient.post(`/runs/${asking}/answer`, { skipped: true });
    expect(elsewhere.status(), await elsewhere.text()).toBe(201);
    const unsent = page.getByRole("alert").filter({ hasText: "n’a pas été envoyé" });
    await expect(unsent).toContainText("factures-2026.pdf");
    await expect(form(page)).toContainText("Passé, sans réponse.");
    await expect(page.getByRole("link", { name: /^Suite dans le run #/ })).toBeVisible();
    await unsent.getByRole("button", { name: "Fermer" }).click();
    await expect(unsent).toHaveCount(0);
  });
});

test("answered elsewhere as this page answers, the click says so and keeps what was written", async ({
  authedPage: page,
  apiClient,
  browserCtx: { org },
}) => {
  test.slow();
  const at = addressesOf(org);
  await withAskingModel(apiClient, [NAME], async () => {
    const agent = await createAskingAgent(apiClient, `@${org.orgSlug}`, "rangement");
    const asking = await launchUntilAsked(apiClient, agent, "Range mes factures");
    await page.goto(at.studio(journal(agent, asking)));
    await form(page).getByRole("textbox").fill("factures-2026.pdf");
    let refused = 0;
    await page.route(`**/api/runs/${asking}/answer`, async (route) => {
      const elsewhere = await apiClient.post(`/runs/${asking}/answer`, {
        answers: [{ text: "octobre.pdf" }],
      });
      expect(elsewhere.status(), await elsewhere.text()).toBe(201);
      const response = await route.fetch();
      refused = response.status();
      await route.fulfill({ response });
    });

    await answer(page).click();
    await expect(page.getByRole("alert").filter({ hasText: "n’a pas été envoyé" })).toContainText(
      "factures-2026.pdf",
    );
    await expect(form(page)).toContainText("octobre.pdf");
    expect(refused).toBe(409);
  });
});

test("an answer the server took is never said unsent, though nothing came back of it", async ({
  authedPage: page,
  apiClient,
  browserCtx: { org },
}) => {
  test.slow();
  const at = addressesOf(org);
  await withAskingModel(apiClient, [NAME], async () => {
    const agent = await createAskingAgent(apiClient, `@${org.orgSlug}`, "rangement");
    const asking = await launchUntilAsked(apiClient, agent, "Range mes factures");
    await page.goto(at.studio(journal(agent, asking)));
    await form(page).getByRole("textbox").fill("factures-2026.pdf");
    await page.route(`**/api/runs/${asking}/answer`, async (route) => {
      await route.fetch();
      await route.abort();
    });

    await answer(page).click();
    await expect(form(page)).toHaveAccessibleName("L’agent a posé une question");
    await expect(form(page)).toContainText("factures-2026.pdf");
    await expect(page.getByRole("link", { name: /^Suite dans le run #/ })).toBeVisible();
    await expect(page.getByRole("alert").filter({ hasText: "n’a pas été envoyé" })).toHaveCount(0);
  });
});

test("a question is abandoned after a confirmation, and its reader keeps the exchange", async ({
  authedPage: page,
  apiClient,
  browserCtx: { org },
}) => {
  test.slow();
  const at = addressesOf(org);
  await withAskingModel(apiClient, [FOLDER], async () => {
    const agent = await createAskingAgent(apiClient, `@${org.orgSlug}`, "rangement");
    const asking = await launchUntilAsked(apiClient, agent, "Range mes factures");
    await page.goto(at.studio(journal(agent, asking)));
    await form(page).getByRole("button", { name: "Abandonner" }).click();
    const confirm = page.getByRole("alertdialog", { name: "Abandonner cette question ?" });
    await confirm.getByRole("button", { name: "Annuler" }).click();
    await expect(form(page)).toBeVisible();
    await form(page).getByRole("button", { name: "Abandonner" }).click();
    await confirm.getByRole("button", { name: "Abandonner" }).click();
    await expect(form(page).getByRole("button")).toHaveCount(0);
    await expect(parts(page)).toContainText("Sa question a été abandonnée");
    await expect(page.getByRole("textbox", { name: "Message à Rangement" })).toBeVisible();
  });
});

test("a message refused for want of a chosen connection leaves again at its reader's word alone", async ({
  authedPage: page,
  apiClient,
  browserCtx: { org },
}) => {
  test.slow();
  const scope = `@${org.orgSlug}`;
  await withAskingModel(apiClient, [NAME], async () => {
    const id = `${scope}/keyed`;
    const created = await apiClient.post("/packages/integrations", {
      publish: true,
      manifest: apiIntegrationManifest({
        name: id,
        displayName: "Keyed",
        auths: { api: { type: "api_key", credentialFields: ["api_key"] } },
        apiCall: { authKey: "api" },
      }),
    });
    expect(created.status(), await created.text()).toBe(201);
    const connect = async (api_key: string) => {
      const path = `/integrations/${id}/auths/api/connect/fields`;
      const connected = await apiClient.post(path, { credentials: { api_key } });
      expect(connected.ok(), await connected.text()).toBe(true);
      return ((await connected.json()) as { id: string }).id;
    };
    const agent = await createAskingAgent(apiClient, scope, "rangement", id);
    const first = await connect("k1");
    const launched = await apiClient.post(`/agents/${agent}/run`, {
      input: { message: "Et maintenant ?" },
    });
    expect(launched.status(), await launched.text()).toBe(201);
    const run = ((await launched.json()) as { id: string }).id;
    const ended = await apiClient.get(`/runs/${run}?wait=true`);
    expect(await ended.json()).toMatchObject({ status: "success", error: null });
    // Between two connections, the launch asks which.
    await connect("k2");

    let launches = 0;
    page.on("request", (request) => {
      if (request.method() === "POST" && /\/run$/.test(new URL(request.url()).pathname)) launches++;
    });
    await page.goto(addressesOf(org).studio(journal(agent, run)));
    await page.getByRole("textbox", { name: "Message à Rangement" }).fill("Et maintenant ?");
    await page.keyboard.press("Enter");
    await page.getByTestId(`member-pick-edit-${id}`).click();
    await page.getByTestId(`member-pick-option-${first}`).click();
    const save = page.getByTestId(`member-pick-save-${id}`);
    await save.click();
    await expect(save).toHaveCount(0);
    const again = page.getByTestId("missing-connections-retry");
    await expect(again).toBeEnabled();
    expect(launches).toBe(1);
    await again.click();
    await expect(parts(page)).toHaveCount(2);
    expect(launches).toBe(2);
  });
});

test("a reader who is not expected reads the question, and whom it waits for", async ({
  browser,
  request,
  apiClient,
  orgOnlyClient,
  browserCtx: { org, auth },
}) => {
  test.slow();
  const colleague = await registerUser(request);
  await joinSpace(request, orgOnlyClient, org.orgId, colleague, [
    { spaceId: org.defaultSpaceId, preset_role: "admin" },
  ]);
  await withAskingModel(apiClient, [FOLDER], async () => {
    const agent = await createAskingAgent(apiClient, `@${org.orgSlug}`, "rangement");
    const asking = await launchUntilAsked(apiClient, agent, "Range mes factures");
    const context = await createAuthedContext(browser, colleague);
    const page = await context.newPage();
    try {
      await page.goto(addressesOf(org).studio(journal(agent, asking)));
      await expect(form(page)).toContainText(FOLDER.question);
      await expect(form(page)).toContainText(`C’est à ${auth.name} d’y répondre.`);
      await expect(form(page).getByRole("button")).toHaveCount(0);
      await expect(form(page).getByRole("radio")).toHaveCount(0);
      await expect(page.getByRole("textbox", { name: "Message à Rangement" })).toHaveCount(0);
      // The server refuses what the page does not offer.
      const theirs = createApiClient(request, {
        cookie: colleague.cookie,
        orgId: org.orgId,
        spaceId: org.defaultSpaceId,
      });
      const refused = await theirs.post(`/runs/${asking}/answer`, { skipped: true });
      expect(refused.status()).toBe(403);
      expect(await refused.json()).toMatchObject({ code: "run_answer_not_yours" });
    } finally {
      await context.close();
    }
  });
});
