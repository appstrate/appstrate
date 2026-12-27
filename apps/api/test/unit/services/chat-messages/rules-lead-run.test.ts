// SPDX-License-Identifier: Apache-2.0

/**
 * What the assistant's rules show of a lead run, used as the model would: its manifest, launched
 * through the shared `start_run` client and the platform's inline launch, and the call it has the
 * lead launch its children with. An example the platform refuses, or one that gives the lead no
 * tool to launch its children, teaches a dead end.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { db } from "@appstrate/db/client";
import { runs } from "@appstrate/db/schema";
import { launchStartRun, shapeStartRun } from "@appstrate/core/start-run-client";
import { getTestApp } from "../../../../test/helpers/app.ts";
import { truncateAll } from "../../../../test/helpers/db.ts";
import { authHeaders, createTestContext, type TestContext } from "../../../../test/helpers/auth.ts";
import {
  seedDefaultOrgModel,
  waitForRunPipelineSettled,
} from "../../../../test/helpers/run-connection-fixtures.ts";
import { installRuntimeBoundSystemPackages } from "../../../../test/helpers/runtime-bound-system-packages.ts";
import { useFakeSandboxBackend, type FakeSandbox } from "../../../../test/helpers/fake-sandbox.ts";
import { buildRunTools } from "../../../../src/services/run-tools-mcp.ts";
import { turnCapabilities } from "@appstrate/shared-types/chat/capabilities";
import { assistantRules } from "../../../../src/services/chat-messages/rules.ts";

const app = getTestApp();

const PROMPT = assistantRules({
  capabilities: turnCapabilities(() => true),
  tools: new Set(["start_run"]),
  memoryOff: false,
  takesIntegrations: true,
});

/** The manifest of the prompt's lead-run example. */
function leadManifest(): Record<string, unknown> {
  const blocks = [...PROMPT.matchAll(/```json\n([\s\S]*?)```/g)];
  const manifests = blocks.map((block) => JSON.parse(block[1]!) as Record<string, unknown>);
  return manifests.find((manifest) => JSON.stringify(manifest).includes("start_run"))!;
}

describe("the call the prompt has a lead run launch its children with", () => {
  const call = /to launch each child with [^\n]*?`(\{.*?\})`/.exec(PROMPT)?.[1] ?? "";

  it("is one the run's `start_run` accepts, its blanks filled", () => {
    const shaped = shapeStartRun(JSON.parse(call.replaceAll("…", "Child")), { childRun: true });
    expect(shaped.ok, JSON.stringify(shaped)).toBe(true);
  });

  it("is the one the run's `start_run` describes", () => {
    const run = { id: "run_1", orgId: "org_1", spaceId: "spc_1", packageId: "@inline/lead" };
    const tools = buildRunTools(
      { ...run, userId: "user_1", endUserId: null, ofAssistant: false },
      { hosted: true },
    );
    const startRun = tools.find((tool) => tool.descriptor.name === "start_run")!;
    expect(startRun.descriptor.description).toContain(`\`${call}\``);
  });
});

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
});
