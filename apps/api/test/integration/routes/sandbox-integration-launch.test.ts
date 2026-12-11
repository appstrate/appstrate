// SPDX-License-Identifier: Apache-2.0

/**
 * `@appstrate/sandbox` is part of the run (`isPartOfRun`): active in every space with no placement
 * row and not switchable per space, so an agent requiring it launches wherever it runs, without the
 * `409 integration_not_active` a catalog integration nobody activated answers.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { db } from "@appstrate/db/client";
import { runs } from "@appstrate/db/schema";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll } from "../../helpers/db.ts";
import { authHeaders, createTestContext, type TestContext } from "../../helpers/auth.ts";
import {
  createFakeOrchestrator,
  seedDefaultOrgModel,
  waitForRunPipelineSettled,
} from "../../helpers/run-connection-fixtures.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import { _setOrchestratorForTesting } from "../../../src/services/orchestrator/index.ts";
import { listRuntimeBoundSystemIntegrationIds } from "../../../src/services/system-packages.ts";
import { deactivatePackage } from "../../../src/services/space-packages.ts";

const app = getTestApp();
const SANDBOX = "@appstrate/sandbox";

let ctx: TestContext;
let restore: () => void;

beforeEach(async () => {
  await truncateAll();
  ctx = await createTestContext({ orgSlug: "alpha" });
  restore = await installRuntimeBoundSystemPackages();
  _setOrchestratorForTesting(createFakeOrchestrator());
  await seedDefaultOrgModel(ctx);
});

afterEach(async () => {
  await waitForRunPipelineSettled();
  restore();
  _setOrchestratorForTesting(null);
});

function launch() {
  return app.request("/api/runs/inline", {
    method: "POST",
    headers: {
      ...authHeaders(ctx),
      "X-Space-Id": ctx.defaultSpaceId,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      manifest: {
        name: "@inline/ignored",
        display_name: "Sandbox agent",
        version: "0.0.0",
        type: "agent",
        schema_version: "0.3",
        dependencies: { integrations: { [SANDBOX]: "^1.0.0" } },
        integrations_configuration: { [SANDBOX]: { required: true } },
      },
      prompt: "list the workspace",
    }),
  });
}

describe("@appstrate/sandbox, part of the run", () => {
  it("is active without a placement row", () => {
    expect(listRuntimeBoundSystemIntegrationIds()).toContain(SANDBOX);
  });

  it("lets an agent requiring it launch in a space that never activated it", async () => {
    const res = await launch();
    expect(res.status, await res.clone().text()).toBe(201);
    const [run] = await db.select().from(runs);
    expect(Object.keys(run?.resolvedIntegrationVersions ?? {})).toContain(SANDBOX);
  });

  it("cannot be switched off in a space", async () => {
    await expect(
      deactivatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, SANDBOX),
    ).rejects.toThrow(/stays active in every space/);
  });
});
