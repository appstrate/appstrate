// SPDX-License-Identifier: Apache-2.0

/**
 * Fixtures for run tests that exercise the integration-connection readiness
 * gate — the `409 must_choose_connection` / `connection_overrides` contract.
 *
 * Reproducing that gate takes a specific, non-obvious arrangement: an
 * integration package WITH a published version (the dependency freeze resolves
 * the agent's semver pin against it), two connections on the same auth for the
 * SAME actor (two candidates is what makes the resolver ambiguous), and a
 * default org model (without one the launch dies before run creation).
 *
 * The same arrangement is needed on both sides of the seam the remedy travels:
 * the REST route (`POST /api/runs/inline`) and the MCP `start_run` tool that
 * dispatches into it. Keeping ONE copy is what stops the two suites from
 * drifting into testing subtly different worlds.
 */

import { db } from "./db.ts";
import { integrationConnections, runs } from "@appstrate/db/schema";
import { TERMINAL_RUN_STATUSES } from "@appstrate/db/run-status";
import { encryptCredentialEnvelope } from "@appstrate/connect";
import { seedModelConfigFor, seedPackage, seedPublishedVersion } from "./seed.ts";
import { localIntegrationManifest, httpHeaderDelivery } from "./integration-manifests.ts";
import type { TestContext } from "./auth.ts";
import { activatePackage } from "../../src/services/space-packages.ts";
import { createApiKeyCredential } from "../../src/services/model-providers/credentials.ts";
import { requireModelConfig } from "../../src/services/model-configs.ts";
import {
  createOrgModelInConfig,
  orgServesModel,
  setDefaultModel,
  type OrgModelCapabilities,
} from "../../src/services/org-models.ts";
import { waitForInFlight } from "../../src/services/run-tracker.ts";

/**
 * Inline agent manifest declaring one integration dependency per id. An id in
 * `opts.required` is marked `required`: no connection is then a 409, not a run
 * started without it.
 */
export function inlineAgentManifest(
  integrations: string[] = [],
  opts: { required?: readonly string[] } = {},
): Record<string, unknown> {
  const deps: Record<string, string> = {};
  const config: Record<string, { tools: string[]; required?: true }> = {};
  for (const id of integrations) {
    deps[id] = "^1.0.0";
    config[id] = { tools: ["search"], ...(opts.required?.includes(id) ? { required: true } : {}) };
  }
  return {
    name: "@inline/ignored", // overridden by the platform
    display_name: "Inline Connection Agent",
    version: "0.0.0",
    type: "agent",
    schema_version: "0.2",
    dependencies: { integrations: deps },
    integrations_configuration: config,
  };
}

/** AFPS integration manifest with a single auth, an api_key unless given, exposing a `search` tool. */
function connectionTestIntegrationManifest(id: string, primary?: Record<string, unknown>) {
  const manifest = localIntegrationManifest({
    name: id,
    version: "1.0.0",
    auths: {
      primary: {
        type: "api_key",
        authorizedUris: ["https://api.example.com/**"],
        credentialFields: ["api_key"],
        delivery: httpHeaderDelivery({
          name: "Authorization",
          prefix: "Bearer ",
          field: "api_key",
        }),
      },
    },
    tools_policy: { search: {} },
  });
  return primary ? { ...manifest, auths: { primary } } : manifest;
}

/**
 * Seed the integration package + a PUBLISHED 1.0.0 version + install it in the
 * context's default space. The published version is what the run's
 * dependency freeze resolves the agent's `^1.0.0` pin against, and its
 * stored archive is what the run bundle fetches at that frozen version —
 * without either, kickoff aborts with 422 `dependency_unresolved` long before
 * the connection snapshot. `auth`: its one auth, in place of an api_key.
 */
export async function seedConnectionTestIntegration(
  ctx: TestContext,
  id: string,
  auth?: Record<string, unknown>,
): Promise<void> {
  const manifest = connectionTestIntegrationManifest(id, auth) as unknown as Record<
    string,
    unknown
  >;
  await seedPackage({
    id,
    orgId: ctx.orgId,
    // Homed where it is installed: a package is placed in a space by its home
    // or by a share, and an integration seeded straight into the context's own
    // space is the shape the create route writes (RBAC spec §6.9).
    homeSpaceId: ctx.defaultSpaceId,
    type: "integration",
    source: "local",
    draftManifest: manifest,
  });
  await seedPublishedVersion(id, "1.0.0", { manifest });
  await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, id);
}

/**
 * Add one connection on the integration's `primary` auth, owned by the ctx
 * user, or by `endUserId` when given. `label` is NOT NULL and unique per owner, so it and
 * `accountId` default here to generated names. Pass them when the test asserts on them.
 */
export async function seedIntegrationConnection(
  ctx: TestContext,
  integrationId: string,
  opts: { label?: string; accountId?: string; endUserId?: string } = {},
): Promise<string> {
  const [row] = await db
    .insert(integrationConnections)
    .values({
      integrationId,
      authKey: "primary",
      accountId: opts.accountId ?? `acct-${crypto.randomUUID().slice(0, 8)}`,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: opts.endUserId ? null : ctx.user.id,
      endUserId: opts.endUserId ?? null,
      credentialsEncrypted: encryptCredentialEnvelope({ outputs: { api_key: "secret-value" } }),
      scopesGranted: [],
      label: opts.label ?? `Connexion ${crypto.randomUUID().slice(0, 8)}`,
    })
    .returning({ id: integrationConnections.id });
  return row!.id;
}

/** Add a model to a configuration named by id, as `POST /api/models` does. */
export async function createOrgModel(
  orgId: string,
  label: string,
  modelId: string,
  userId: string,
  configId: string,
  capabilities?: OrgModelCapabilities,
): Promise<string> {
  const config = await requireModelConfig(orgId, configId);
  const promote = await orgServesModel(orgId, config, modelId, capabilities?.aliased === true);
  return createOrgModelInConfig(orgId, { config, label, modelId, userId, capabilities, promote });
}

/** The org needs a resolvable default model for a launch to reach run creation. */
export async function seedDefaultOrgModel(ctx: TestContext): Promise<void> {
  const configId = await seedModelConfigFor(ctx.orgId, "openai");
  await createApiKeyCredential({
    mayCreateConfig: true,
    orgId: ctx.orgId,
    userId: ctx.user.id,
    ownerUserId: null,
    label: "Connection fixture credential",
    providerId: "openai",
    configId,
    apiKey: "sk-test-not-a-real-key",
  });
  const modelDbId = await createOrgModel(
    ctx.orgId,
    "Connection Fixture GPT",
    "gpt-5.5",
    ctx.user.id,
    configId,
  );
  await setDefaultModel(ctx.orgId, modelDbId);
}

/**
 * Poll `check` until it holds; fail loudly rather than hang forever. The deadline is on the
 * monotonic clock: a test that moves `Date.now` does not end its own waits.
 */
export async function waitUntil(
  what: string,
  check: () => boolean | Promise<boolean>,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (performance.now() >= deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(25);
  }
}

/**
 * The trigger is fire-and-forget: the fake orchestrator exits 0 immediately and
 * the platform synthesises a terminal. Wait for the background writes to land
 * inside the CURRENT test instead of racing the next `truncateAll()`.
 *
 * The wait is stated positively — every run row sits at a terminal status —
 * because the in-flight tracker cannot state it. Draining the tracker is a wait
 * for an *absence*: `waitForInFlight` returns `true` the instant the tracker is
 * empty, which is equally what it returns when called before the launch ever
 * reached `trackRun`. The terminal status is the last write
 * `executeAgentInBackground` awaits, and `untrackRun` runs in the `finally`
 * after it, so the row reaching terminal is the event the drain was standing in
 * for. The drain still follows, to cover that `finally`.
 *
 * Reading the whole `runs` table is deliberate and is what lets this be shared:
 * every caller resets it in `beforeEach`, so whatever is on it belongs to the
 * test that is settling. An empty table settles immediately — a launch refused
 * before run creation (the 409 cases) has nothing to wait for.
 */
export async function waitForRunPipelineSettled(): Promise<void> {
  await waitUntil("every run of this test to reach a terminal status", async () => {
    const rows = await db.select({ status: runs.status }).from(runs);
    return rows.every((row) => TERMINAL_RUN_STATUSES.has(row.status));
  });
  await waitForInFlight(10_000);
}
