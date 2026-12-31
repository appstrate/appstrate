// SPDX-License-Identifier: Apache-2.0

/**
 * A recorded call opens the same detail from the integration's « Appels » and from the Trace of
 * the run that made it. The call, the run and its transcript are fixtures; the integration, the
 * addresses, the history and the panels are the application's.
 */

import { test, expect } from "../../fixtures/browser.fixture.ts";
import { addressesOf, packageRest } from "../../helpers/addresses.ts";
import {
  mockRunTranscript,
  toolCallEntry,
  toolResultEntry,
} from "../../helpers/chat-transcript.ts";
import { createIntegration } from "../../helpers/seed.ts";

const RUN_ID = "run_call_detail";
const RUN_PACKAGE = "@inline/call-detail";
const ACTION_ID = "call_1";

test("a call opens in a panel, then as its line in the run's Trace", async ({
  authedPage: page,
  apiClient,
  browserCtx,
}) => {
  const { org } = browserCtx;
  const integration = await createIntegration(apiClient, `@${org.orgSlug}`, `calls-${Date.now()}`);
  const call = {
    object: "connection_call",
    id: 7,
    createdAt: new Date().toISOString(),
    spaceId: org.defaultSpaceId,
    connection_id: null,
    integration_package_id: integration.id,
    actor_type: "user",
    actor_id: "user_1",
    runId: RUN_ID,
    chat_session_id: null,
    method: "POST",
    host: "crm.example.test",
    outcome: "200",
    duration_ms: 340,
    mcp_method: "tools/call",
    tool_name: "list_deals",
    tool_error: false,
    tool_call_id: ACTION_ID,
    request_id: null,
    called_at: null,
    call_id: null,
    origin: "inline_run",
    failed: false,
    agent_package_id: RUN_PACKAGE,
    agent_name: null,
    actor_name: "Marie",
    connection_label: "Compte ventes",
  };
  const answers: Record<string, unknown> = {
    "/api/integrations/calls": { object: "list", data: [call], hasMore: false },
    [`/api/runs/${RUN_ID}`]: {
      id: RUN_ID,
      packageId: RUN_PACKAGE,
      spaceId: org.defaultSpaceId,
      status: "success",
      runNumber: 1,
      started_at: call.createdAt,
      duration: 1000,
      message: null,
      message_withheld: false,
      reported_history: null,
      context_files: null,
      file_counts: { input: 0, output: 0 },
      package_ephemeral: true,
    },
  };
  await page.route(
    (url) => url.pathname in answers,
    (route) => route.fulfill({ json: answers[new URL(route.request().url()).pathname] }),
  );
  await mockRunTranscript(page, RUN_ID, [
    toolCallEntry(12, {
      id: ACTION_ID,
      name: "crm__list_deals",
      arguments: { stage: "gagné" },
    }),
    toolResultEntry(13, ACTION_ID, { deals: "42 affaires" }),
  ]);
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);

  const calls = `${packageRest("integration", integration.id)}?view=calls#usage`;
  await page.goto(addressesOf(org).studio(calls));
  const row = page.getByRole("row").filter({ hasText: "list_deals" });
  const panel = page.getByRole("dialog");

  await row.click();
  await expect(panel).toContainText("gagné");
  await expect(panel).toContainText("42 affaires");
  await expect(page).toHaveURL(/[?&]call=7\b/);
  await page.goBack();
  await expect(panel).toHaveCount(0);
  await expect(row).toBeVisible();

  await row.click();
  await panel.getByRole("link", { name: "Voir dans le run" }).click();
  const action = new RegExp(`/runs/${RUN_ID}\\?entry=12%3A0#trace$`);
  await expect(page).toHaveURL(action);
  // Its line, marked among the others: what the call holds was read where the link is.
  const line = page.locator("[data-item-id][aria-current]");
  await expect(line).toContainText("list_deals");
  await expect(panel).toHaveCount(0);
  const details = page.getByRole("complementary", { name: "Détails du run" });
  await expect(details).not.toContainText("42 affaires");

  await line.getByRole("button", { name: "list_deals" }).click();
  await expect(details).toContainText("gagné");
  await expect(details).toContainText("42 affaires");
  await expect(details).toContainText("Compte ventes");
  await details.getByRole("button", { name: "Copier le lien" }).click();
  const link = () => page.evaluate(() => navigator.clipboard.readText());
  await expect.poll(link).toMatch(action);

  // The link copied leads whoever gets it to the page of the call, over its line.
  await page.goto(await link());
  await expect(details).toContainText("42 affaires");
  await details.getByRole("button", { name: "Retour : Trace" }).click();
  await expect(line).toBeInViewport();
});
