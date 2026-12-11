// SPDX-License-Identifier: Apache-2.0

/**
 * The run's OAuth door: `resolveRunOAuthToken` / `refreshRunOAuthToken`, what a
 * hosted loop reads its subscription token through. A run reads only the
 * credential it is pinned to, of its own organization; who may pay with a
 * personal one is proven in `routes/run-personal-model-credential.test.ts`.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import {
  seedAgent,
  seedRun,
  seedOrgModelProviderKey,
  seedOrgModelProviderOAuth,
} from "../../helpers/seed.ts";
import {
  refreshRunOAuthToken,
  resolveRunOAuthToken,
} from "../../../src/services/model-providers/token-resolver.ts";
import { ApiError } from "../../../src/lib/errors.ts";
import { seedTestModelProviders } from "../../helpers/model-providers.ts";

// The seeded OAuth credentials name a synthetic provider: register it.
seedTestModelProviders();

/** The door's refusal status, or `null` when it served a token. */
async function refusal(read: () => Promise<unknown>): Promise<number | null> {
  try {
    await read();
    return null;
  } catch (err) {
    if (err instanceof ApiError) return err.status;
    throw err;
  }
}

describe("the run's OAuth door", () => {
  let ctx: TestContext;
  const pkgId = "@doororg/test-agent";

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "doororg" });
    await seedAgent({ id: pkgId, orgId: ctx.orgId, createdBy: ctx.user.id });
  });

  async function runPinnedTo(
    credentialId: string | null,
    extra: { runOrigin?: "platform" | "remote" } = {},
  ): Promise<string> {
    const run = await seedRun({
      packageId: pkgId,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      status: "running",
      modelCredentialId: credentialId,
      ...extra,
    });
    return run.id;
  }

  it("refuses a run with no pinned credential, on read and on refresh, even for its own organization's credential", async () => {
    const { id } = await seedOrgModelProviderOAuth({ orgId: ctx.orgId });
    const runId = await runPinnedTo(null);
    expect(await refusal(() => resolveRunOAuthToken(runId, id))).toBe(403);
    expect(await refusal(() => refreshRunOAuthToken(runId, id))).toBe(403);
  });

  it("refuses a remote run, whose pin is always empty", async () => {
    const { id } = await seedOrgModelProviderOAuth({ orgId: ctx.orgId });
    const runId = await runPinnedTo(null, { runOrigin: "remote" });
    expect(await refusal(() => resolveRunOAuthToken(runId, id))).toBe(403);
  });

  it("refuses a credential that is not the run's pin, and a malformed id, before any lookup", async () => {
    const pinned = await seedOrgModelProviderOAuth({ orgId: ctx.orgId });
    const sibling = await seedOrgModelProviderOAuth({ orgId: ctx.orgId });
    const runId = await runPinnedTo(pinned.id);
    expect(await refusal(() => resolveRunOAuthToken(runId, sibling.id))).toBe(403);
    expect(await refusal(() => refreshRunOAuthToken(runId, sibling.id))).toBe(403);
    expect(await refusal(() => resolveRunOAuthToken(runId, "not-a-uuid"))).toBe(403);
  });

  it("refuses a pinned credential of another organization", async () => {
    const other = await createTestContext({ orgSlug: "otherdoororg" });
    const { id } = await seedOrgModelProviderOAuth({ orgId: other.orgId });
    // Pinned to the foreign credential, so the organization check is what refuses.
    const runId = await runPinnedTo(id);
    expect(await refusal(() => resolveRunOAuthToken(runId, id))).toBe(403);
  });

  it("refuses an unknown run", async () => {
    const { id } = await seedOrgModelProviderOAuth({ orgId: ctx.orgId });
    expect(await refusal(() => resolveRunOAuthToken("run_missing", id))).toBe(404);
  });

  it("serves the pinned credential's token, with the account id the provider surfaced", async () => {
    const plain = await seedOrgModelProviderOAuth({ orgId: ctx.orgId });
    const token = await resolveRunOAuthToken(await runPinnedTo(plain.id), plain.id);
    expect(token.accessToken).toBe("test-access-token");
    expect(token).not.toHaveProperty("accountId");

    const withAccount = await seedOrgModelProviderOAuth({
      orgId: ctx.orgId,
      accountId: "acct-42",
    });
    const second = await resolveRunOAuthToken(await runPinnedTo(withAccount.id), withAccount.id);
    expect(second.accountId).toBe("acct-42");
    expect(typeof second.expiresAt).toBe("number");
  });

  it("answers 404 for a pinned credential that is an API key, not an OAuth connection", async () => {
    const key = await seedOrgModelProviderKey({
      orgId: ctx.orgId,
      apiKey: "sk-test",
      providerId: "anthropic",
    });
    const runId = await runPinnedTo(key.id);
    expect(await refusal(() => resolveRunOAuthToken(runId, key.id))).toBe(404);
  });
});
