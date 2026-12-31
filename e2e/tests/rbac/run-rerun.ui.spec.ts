// SPDX-License-Identifier: Apache-2.0

/**
 * "Relancer" replays the definition the original run executed — as far as the
 * caller may replay it.
 *
 * `version_ref` is a concrete semver or `"draft"` (#636). A semver replays for
 * anyone. A draft does not: it is the author's working copy and the server
 * answers `403 draft_not_writable` to anyone without write authority on the
 * package, so the button must send NO selector for them — which resolves the
 * latest published version. `sent` below is what the scenarios turn on, read
 * through `URLSearchParams.get`: `null` means the param was ABSENT, which is
 * not the same wire act as sending `published`.
 *
 * Who does not read the agent replays their own runs only: the input of someone else's is not
 * theirs to hand to a new run, and the button says so before the click.
 *
 * It names the run in every case, the reviewed input beside it: the server continues the run that one
 * continued, and knows whose each value is.
 */

import { test, expect, seedRolePreview } from "../../fixtures/browser.fixture.ts";
import { addressesOf, runRest } from "../../helpers/addresses.ts";
import { createAgentWithInputSchema } from "../../helpers/seed.ts";

// `0.1.0` is published with the agent: the form asks what the version it launches takes.
for (const scenario of [
  { role: "runner", ran: "0.1.0", sent: "0.1.0", inline: false },
  // The case the rule exists for: a runner rerunning a run of somebody's draft.
  { role: "runner", ran: "draft", sent: null, inline: false },
  { role: "runner", ran: "0.1.0", sent: null, inline: false, theirs: true },
  { role: "editor", ran: "0.1.0", sent: "0.1.0", inline: false },
  // The positive control opposite it: the author of the package does replay
  // their own draft, so the fallback is about authority and nothing else.
  { role: "editor", ran: "draft", sent: "draft", inline: false },
  { role: "editor", ran: "draft", sent: "draft", inline: true },
  { role: "editor", ran: "0.1.0", sent: "0.1.0", inline: false, continues: "run_incident_41" },
]) {
  const { continues = null, theirs = false } = scenario;
  test(`rerun: ${scenario.role}, ${scenario.ran}, inline=${scenario.inline}, continues=${continues}, theirs=${theirs}`, async ({
    authedPage: page,
    apiClient,
    browserCtx,
  }) => {
    const scope = `@${browserCtx.org.orgSlug}`;
    const name = "rerun-input";
    await createAgentWithInputSchema(apiClient, scope, name, {
      topic: { type: "string", title: "Topic", default: "weekly" },
    });
    const packageId = scenario.inline ? "@inline/incident" : `${scope}/${name}`;
    const runId = "run_incident_42";
    if (scenario.role === "runner") {
      await seedRolePreview(page, {
        orgId: browserCtx.org.orgId,
        orgRole: "member",
        space: {
          spaceId: browserCtx.org.defaultSpaceId,
          role: "preset:runner",
          roleLabel: "Runner",
          spaceName: "Default",
        },
      });
    }
    // Only the historical run and execution response are fixtures; auth, permissions,
    // agent schema, typed client and modal interactions use the application.
    await page.route(
      (url) => url.pathname === `/api/runs/${runId}`,
      (route) =>
        route.fulfill({
          json: {
            id: runId,
            packageId,
            userId: theirs ? "usr_someone_else" : browserCtx.auth.userId,
            agent_name: "Incident replay",
            status: "success",
            runNumber: 42,
            started_at: "2026-09-11T10:00:00Z",
            duration: 1000,
            message: null,
            message_withheld: false,
            reported_history: null,
            context_files: null,
            input: scenario.role === "runner" ? null : { topic: "incident-42" },
            version_ref: scenario.ran,
            file_counts: { input: 0, output: 0 },
            package_ephemeral: scenario.inline,
            previous_response_id: continues,
            previous_run: continues && {
              id: continues,
              runNumber: 41,
              spaceId: browserCtx.org.defaultSpaceId,
              packageId,
              agent_name: "Incident",
              package_ephemeral: false,
            },
            exchange_id: continues,
            client_tools: null,
            cost: null,
            token_usage: null,
            result: null,
            inline_manifest: null,
            inline_prompt: null,
          },
        }),
    );
    await page.route(`**/api/runs/${runId}/transcript*`, (route) =>
      route.fulfill({ json: { object: "list", data: [], hasMore: false } }),
    );
    const launchPath = `/api/agents/${scope}/${name}/run`;
    await page.route(
      (url) => url.pathname === launchPath,
      (route) => route.fulfill({ status: 201, json: { id: runId } }),
    );
    await page.goto(addressesOf(browserCtx.org).studio(runRest(packageId, runId)));
    const rerun = page.getByRole("button", { name: "Relancer", exact: true });
    const dialog = page.getByRole("dialog");
    await expect(dialog).toHaveCount(0);
    if (scenario.inline) {
      await expect(page.getByRole("heading", { name: "Incident replay" }).first()).toBeVisible();
      await expect(rerun).toHaveCount(0);
      return;
    }
    await expect(rerun).toBeVisible();
    if (theirs) {
      await expect(rerun).toBeDisabled();
      return;
    }
    const request = page.waitForRequest(
      (req) => req.method() === "POST" && new URL(req.url()).pathname === launchPath,
    );
    await rerun.click();
    if (scenario.role === "editor") {
      await expect(dialog).toBeVisible();
      await dialog.getByTestId("advanced-input-toggle").click();
      const topic = dialog.getByRole("textbox", { name: "Topic" });
      await expect(topic).toHaveValue("incident-42");
      await topic.fill("reviewed-input");
      await dialog.getByRole("button", { name: /^(Lancer|Run)$/ }).click();
    } else {
      await expect(dialog).toHaveCount(0);
    }
    const sent = await request;
    expect(new URL(sent.url()).searchParams.get("version")).toBe(scenario.sent);
    expect(sent.postDataJSON()).toEqual(
      scenario.role === "runner"
        ? { rerun_from: runId }
        : { rerun_from: runId, input: { topic: "reviewed-input" } },
    );
  });
}
