// SPDX-License-Identifier: Apache-2.0

/**
 * The inline run path resolves its integration pins ONCE.
 *
 * `runInlinePreflight` seeds a manifest memo with the PINNED integration
 * manifests (`resolveRunIntegrationVersions`) and judges its selection checks
 * and its readiness pass against it. It returns that memo, and `launchRun`
 * hands it to `prepareAndExecuteRun`: a fresh Map there would resolve every pin
 * a second time.
 *
 * Threading is invisible in the run's VERDICT (Step 2a re-freezes the same
 * versions either way), so the assertion is on identity: the memo handed to
 * `launchRun` is the one the pipeline writes into. A recording Map makes
 * that observable without touching the production call graph.
 */

import { describe, it, expect, beforeEach } from "bun:test";
// Imported for its module-level boot: this suite calls the services directly,
// and they read singletons (`initRunLimits`, the model registry) that
// only the app helper initialises.
import "../../helpers/app.ts";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import {
  inlineAgentManifest,
  seedConnectionTestIntegration,
  seedIntegrationConnection,
} from "../../helpers/run-connection-fixtures.ts";
import { inlineDefinition, launchRun } from "../../../src/services/run-launch.ts";
import type { IntegrationManifestCache } from "../../../src/services/integration-service.ts";
import type { IntegrationManifestLoadResult } from "../../../src/services/integration-service.ts";
import { ApiError } from "../../../src/lib/errors.ts";

const INTEGRATION = "@inlinememo/svc";

/** A `Map` that records the keys written into it. */
class RecordingCache extends Map<string, Promise<IntegrationManifestLoadResult>> {
  readonly written: string[] = [];
  override set(key: string, value: Promise<IntegrationManifestLoadResult>): this {
    this.written.push(key);
    return super.set(key, value);
  }
}

describe("inline run — one manifest memo across preflight and kickoff", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "inlinememo" });
    await seedConnectionTestIntegration(ctx, INTEGRATION);
    await seedIntegrationConnection(ctx, INTEGRATION);
  });

  const caller = () => ({
    orgId: ctx.orgId,
    spaceId: ctx.defaultSpaceId,
    actor: { type: "user" as const, id: ctx.user.id },
  });

  const definition = () =>
    inlineDefinition(
      {
        ...caller(),
        body: { manifest: inlineAgentManifest([INTEGRATION]), prompt: "do the thing" },
        authorizeDependencies: async () => {},
      },
      { modelIds: [] },
    );

  it("returns the memo it seeded with the pinned integration manifests", async () => {
    const result = await definition();
    // Seeded, not merely present: the pin `^1.0.0` resolved to the published
    // 1.0.0 and its manifest is what stages 1b and 3 judged.
    expect(result.manifestCache.has(INTEGRATION)).toBe(true);
    await expect(result.manifestCache.get(INTEGRATION)!).resolves.toMatchObject({ ok: true });
  });

  it("hands that memo to the kickoff instead of letting it build its own", async () => {
    const recording = new RecordingCache();
    const result = {
      ...(await definition()),
      manifestCache: recording as IntegrationManifestCache,
    };
    expect(recording.written).toEqual([]);

    // The org has no LLM model, so the pipeline reaches Step 3 and stops there
    // with `model_not_configured` — after Step 2a, which is the write we are
    // watching for. Asserting the code is the positive anchor: without it, an
    // earlier failure would leave `written` empty and read as a regression.
    let code: string | undefined;
    try {
      await launchRun(
        {
          caller: { ...caller(), resolveFiles: async () => [] },
          payerUserId: ctx.user.id,
          audit: async () => {},
        },
        result,
        { input: undefined },
      );
    } catch (err) {
      code = err instanceof ApiError ? err.code : String(err);
    }
    expect(code).toBe("model_not_configured");

    // Step 2a's freeze seeded THIS Map — proof the kickoff received it rather
    // than resolving the same pin into a Map of its own.
    expect(recording.written).toContain(INTEGRATION);
  });
});
