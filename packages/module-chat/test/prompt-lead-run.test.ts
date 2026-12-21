// SPDX-License-Identifier: Apache-2.0

/**
 * The lead-run manifest the chat's prompt shows, launched as the model would write it: through the
 * shared `start_run` client and the platform's inline launch. An example the platform refuses, or
 * one that gives the lead no tool to launch its children, teaches a dead end.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { db } from "@appstrate/db/client";
import { runs } from "@appstrate/db/schema";
import { launchStartRun } from "@appstrate/core/start-run-client";
import { getTestApp } from "../../../apps/api/test/helpers/app.ts";
import { truncateAll } from "../../../apps/api/test/helpers/db.ts";
import {
  authHeaders,
  createTestContext,
  type TestContext,
} from "../../../apps/api/test/helpers/auth.ts";
import {
  seedDefaultOrgModel,
  waitForRunPipelineSettled,
} from "../../../apps/api/test/helpers/run-connection-fixtures.ts";
import { installRuntimeBoundSystemPackages } from "../../../apps/api/test/helpers/runtime-bound-system-packages.ts";
import {
  useFakeSandboxBackend,
  type FakeSandbox,
} from "../../../apps/api/test/helpers/fake-sandbox.ts";
import { turnCapabilities } from "../src/capabilities.ts";
import { buildSystemPrompt } from "../src/prompt.ts";

const app = getTestApp();

/** The manifest of the prompt's lead-run example. */
function leadManifest(): Record<string, unknown> {
  const prompt = buildSystemPrompt(turnCapabilities(() => true, []));
  const blocks = [...prompt.matchAll(/```json\n([\s\S]*?)```/g)];
  const manifests = blocks.map((block) => JSON.parse(block[1]!) as Record<string, unknown>);
  return manifests.find((manifest) => JSON.stringify(manifest).includes("start_run"))!;
}

describe("the prompt's lead-run example", () => {
  let ctx: TestContext;
  let restore: () => void;
  let sandbox: FakeSandbox;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "lead-run" });
    restore = await installRuntimeBoundSystemPackages();
    sandbox = useFakeSandboxBackend();
    await seedDefaultOrgModel(ctx);
  });

  afterEach(async () => {
    await waitForRunPipelineSettled();
    restore();
    sandbox.close();
  });

  const launch = (manifest: Record<string, unknown>) =>
    launchStartRun(
      { kind: "inline", manifest, prompt: "Clone the repository, then split the audit." },
      {
        origin: "http://localhost",
        headers: authHeaders(ctx),
        fetch: (async (input: string | URL | Request, init?: RequestInit) =>
          app.request(new Request(input as Request, init))) as typeof fetch,
      },
    );

  it("launches, with a workspace and the tools that launch children", async () => {
    const launched = await launch(leadManifest());
    expect(launched.ok, JSON.stringify(launched)).toBe(true);
    const [run] = await db.select().from(runs);
    expect(Object.keys(run!.resolvedIntegrationVersions ?? {}).sort()).toEqual([
      "@appstrate/platform",
      "@appstrate/sandbox",
    ]);
  });

  it("would be refused if it named a tool the platform does not have", async () => {
    const manifest = leadManifest();
    manifest.integrations_configuration = { "@appstrate/platform": { tools: ["launch_run"] } };
    const launched = await launch(manifest);
    expect(launched).toMatchObject({ ok: false, step: { payload: { status: 400 } } });
  });
});
