// SPDX-License-Identifier: Apache-2.0

/**
 * POST /api/agents/:scope/:name/run — 409 missing_integration_connection envelope.
 *
 * When an agent declares `dependencies.integrations[X]` but the calling
 * actor has no resolvable connection for X (or the integration is in an
 * unhealthy state), the run is refused upfront with a 409 envelope
 * carrying every integration failure on `errors[]`. This is the CONTRACT
 * the frontend's `MissingConnectionsModal` consumes — its parsing logic
 * keys off `errors[].field.startsWith("integrations.")` to render the
 * "you need to connect X before running this agent" picker.
 *
 * Wire shape (must hold):
 *   { type, title: "Missing Integration Connection",
 *     status: 409, code: "missing_integration_connection",
 *     detail: <first error's message>,
 *     errors: [
 *       { field: "integrations.{packageId}",
 *         code: "not_connected" | "must_choose_connection" | "insufficient_scopes" | …,
 *         title: <human-readable>,
 *         message: <human-readable>,
 *         // optional smuggles:
 *         candidate_connections?: { id, label, account_id, owned_by_actor, needs_reconnection,
 *                                   scopes_granted, missing_scopes, extra_scopes,
 *                                   refused_broader }[],
 *         connection_id?, missing_scopes?, remedy?, owned_by_actor?,
 *         auth_key?, required_scopes? }
 *     ] }
 *
 * Code path: agent-readiness.ts. Triggered by resolveRunPreflight
 * inside the run pipeline.
 *
 * The fixtures mark their integrations `required` (the blocking contract); a
 * non-required one with nothing to bind starts the run with a warning instead
 * (`run-launch-override-source.test.ts`).
 */

import { describe, it, expect, beforeEach, beforeAll, afterAll } from "bun:test";
import { getTestApp } from "../../helpers/app.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import {
  addOrgMember,
  authHeaders,
  createTestContext,
  createTestUser,
  type TestContext,
} from "../../helpers/auth.ts";
import {
  seedAgent,
  seedPackage,
  seedPublishedVersion,
  seedPackageShare,
  seedPackageVersion,
  seedSpace,
  seedSpaceMember,
  seedSpacePackage,
  seedSpaceRole,
  seedUnreachableSpace,
  seedUpload,
} from "../../helpers/seed.ts";
import { activatePackage } from "../../../src/services/space-packages.ts";
import {
  integrationConnections,
  integrationPins,
  spacePackages,
  uploads,
} from "@appstrate/db/schema";
import { and, eq } from "drizzle-orm";
import { encryptCredentialEnvelope } from "@appstrate/connect";
import {
  localIntegrationManifest,
  httpHeaderDelivery,
} from "../../helpers/integration-manifests.ts";
import { RUN_CONNECT_OFFERS_HEADER } from "@appstrate/core/start-run-client";
import { readConnectToken } from "../../../src/services/connect/connect-session.ts";
import { loadModulesFromInstances, resetModules } from "../../../src/lib/modules/module-loader.ts";
import { restoreDiscoveredModules } from "../../helpers/test-modules.ts";
import type {
  AppstrateModule,
  ModuleInitContext,
  RunConnectionMissingParams,
} from "@appstrate/core/module";
import { seedShares } from "../../helpers/connection-shares.ts";

const app = getTestApp();

const AGENT = "@runorg/agent-needing-integ";
const INTEGRATION = "@runorg/svc";
const SECOND_INTEGRATION = "@runorg/extra-svc";

function buildAgentManifest(
  integrations: string[],
  opts: { required: boolean } = { required: true },
): Record<string, unknown> {
  // AFPS §4.1/§4.4: the dependency value is a bare semver string; per-integration
  // tool/scope selection lives in the top-level `integrations_configuration` map.
  const deps: Record<string, string> = {};
  const config: Record<string, { tools: string[]; required: boolean }> = {};
  for (const id of integrations) {
    deps[id] = "^1.0.0";
    config[id] = { tools: ["search"], required: opts.required };
  }
  return {
    name: AGENT,
    version: "1.0.0",
    type: "agent",
    schema_version: "0.2",
    display_name: "Connection-Dependent Agent",
    dependencies: { integrations: deps },
    integrations_configuration: config,
  };
}

function buildIntegrationManifest(id: string) {
  return localIntegrationManifest({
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
}

/** buildIntegrationManifest + the vendor `_meta["dev.appstrate/auth"].required` flag. */
function buildRequiredIntegrationManifest(id: string) {
  const m = buildIntegrationManifest(id) as unknown as {
    auths: { primary: Record<string, unknown> };
  };
  m.auths.primary._meta = { "dev.appstrate/auth": { required: true } };
  return m as unknown as ReturnType<typeof buildIntegrationManifest>;
}

/** Declares the dependency (required) but selects zero tools → "inert" unless required auth. */
function buildAgentManifestNoTools(integrations: string[]): Record<string, unknown> {
  const m = buildAgentManifest(integrations);
  (m as { integrations_configuration: Record<string, unknown> }).integrations_configuration =
    Object.fromEntries(integrations.map((id) => [id, { required: true }]));
  return m;
}

interface ValidationFieldError {
  field: string;
  code: string;
  title?: string;
  message: string;
  candidate_connections?: {
    id: string;
    label: string | null;
    account_id: string;
    owned_by_actor: boolean;
    needs_reconnection: boolean;
    scopes_granted: string[];
    missing_scopes: string[];
    extra_scopes: string[];
    refused_broader: boolean;
  }[];
  connection_id?: string;
  missing_scopes?: string[];
  owned_by_actor?: boolean;
  auth_key?: string;
  required_scopes?: string[];
  connect_url?: string;
  expiresAt?: string;
  packageId?: string;
}

interface ProblemDetails {
  type?: string;
  title?: string;
  status?: number;
  code?: string;
  detail?: string;
  errors?: ValidationFieldError[];
  version_ref?: string;
}

describe("POST /api/agents/:scope/:name/run — 409 missing_integration_connection", () => {
  let ctx: TestContext;

  async function seedIntegration(id: string) {
    await seedPackage({
      id,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: buildIntegrationManifest(id),
    });
    await seedPackageShare(ctx.defaultSpaceId, id);
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, id);
  }

  async function seedConnection(
    integrationId: string,
    userId: string,
    overrides?: { label?: string; accountId?: string },
  ): Promise<string> {
    const [row] = await db
      .insert(integrationConnections)
      .values({
        integrationId: integrationId,
        authKey: "primary",
        accountId: overrides?.accountId ?? `acct-${userId.slice(0, 6)}`,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId,
        endUserId: null,
        credentialsEncrypted: encryptCredentialEnvelope({ outputs: { api_key: "secret-value" } }),
        scopesGranted: [],
        label: overrides?.label ?? `Connexion ${crypto.randomUUID().slice(0, 8)}`,
      })
      .returning({ id: integrationConnections.id });
    return row!.id;
  }

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "runorg" });
  });

  it("returns 409 with the envelope shape when an integration dep has no connection (not_connected)", async () => {
    await seedAgent({
      id: AGENT,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      draftManifest: buildAgentManifest([INTEGRATION]),
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, AGENT);
    await seedIntegration(INTEGRATION);
    // Deliberately NO connection seeded for the actor.

    const res = await app.request(`/api/agents/${AGENT}/run?version=draft`, {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(409);
    const body = (await res.json()) as ProblemDetails;

    // Top-level envelope.
    expect(body.status).toBe(409);
    expect(body.code).toBe("missing_integration_connection");
    expect(body.title).toBe("Missing Integration Connection");
    expect(body.detail).toBeTruthy();

    // errors[] is the contract the MissingConnectionsModal consumes.
    expect(Array.isArray(body.errors)).toBe(true);
    expect(body.errors).toHaveLength(1);

    const err = body.errors![0]!;
    // Field path uses the `integrations.` prefix — the modal filters on this.
    expect(err.field).toBe(`integrations.${INTEGRATION}`);
    expect(err.code).toBe("not_connected");
    expect(err.title).toBe("Integration Not Connected");
    expect(err.message).toBeTruthy();
  });

  it("refuses an unknown model before it judges the connections", async () => {
    await seedAgent({
      id: AGENT,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      draftManifest: buildAgentManifest([INTEGRATION]),
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, AGENT);
    await seedIntegration(INTEGRATION);

    const res = await app.request(`/api/agents/${AGENT}/run?version=draft`, {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ modelId: "no-such-model" }),
    });

    expect(res.status).toBe(404);
  });

  it("takes no upload from the launch it refuses", async () => {
    await seedAgent({
      id: AGENT,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      draftManifest: {
        ...buildAgentManifest([INTEGRATION]),
        input: {
          schema: {
            type: "object",
            properties: { note: { type: "string", format: "uri", contentMediaType: "text/plain" } },
          },
        },
      },
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, AGENT);
    await seedIntegration(INTEGRATION);
    const note = await seedUpload(ctx, { name: "note.txt", text: "note" });

    const res = await app.request(`/api/agents/${AGENT}/run?version=draft`, {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ input: { note } }),
    });
    expect(res.status).toBe(409);
    const [upload] = await db.select({ consumedAt: uploads.consumedAt }).from(uploads);
    expect(upload).toEqual({ consumedAt: null });
  });

  it("names the version it judged, an omitted version being the latest published", async () => {
    await seedAgent({
      id: AGENT,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      draftManifest: buildAgentManifest([INTEGRATION]),
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, AGENT);
    await seedIntegration(INTEGRATION);
    await seedPublishedVersion(AGENT, "1.0.0");

    for (const [query, versionRef] of [
      ["", "1.0.0"],
      ["?version=1.0.0", "1.0.0"],
      ["?version=draft", "draft"],
    ] as const) {
      const res = await app.request(`/api/agents/${AGENT}/run${query}`, {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(409);
      const body = (await res.json()) as ProblemDetails;
      expect(body.code).toBe("missing_integration_connection");
      expect(body.version_ref).toBe(versionRef);
    }
  });

  it("returns 409 for a required-auth integration declared with no tools selected (inert) and no connection", async () => {
    await seedAgent({
      id: AGENT,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      // Declares the integration dependency but selects zero tools.
      draftManifest: buildAgentManifestNoTools([INTEGRATION]),
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, AGENT);
    await seedPackage({
      id: INTEGRATION,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: buildRequiredIntegrationManifest(INTEGRATION),
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, INTEGRATION);
    // No connection seeded — the required auth must still block despite no tools.

    const res = await app.request(`/api/agents/${AGENT}/run?version=draft`, {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(409);
    const body = (await res.json()) as ProblemDetails;
    expect(body.code).toBe("missing_integration_connection");
    expect(body.errors).toHaveLength(1);
    expect(body.errors![0]!.field).toBe(`integrations.${INTEGRATION}`);
    expect(body.errors![0]!.code).toBe("not_connected");
  });

  it("accumulates one errors[] entry per missing integration (modal renders the full list)", async () => {
    await seedAgent({
      id: AGENT,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      draftManifest: buildAgentManifest([INTEGRATION, SECOND_INTEGRATION]),
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, AGENT);
    await seedIntegration(INTEGRATION);
    await seedIntegration(SECOND_INTEGRATION);
    // Both integrations declared + installed, no connections.

    const res = await app.request(`/api/agents/${AGENT}/run?version=draft`, {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(409);
    const body = (await res.json()) as ProblemDetails;
    expect(body.code).toBe("missing_integration_connection");

    // Both integrations should surface — one round-trip carries the full
    // picture so the frontend doesn't have to retry to discover each gap.
    expect(body.errors).toHaveLength(2);
    const fields = new Set(body.errors!.map((e) => e.field));
    expect(fields.has(`integrations.${INTEGRATION}`)).toBe(true);
    expect(fields.has(`integrations.${SECOND_INTEGRATION}`)).toBe(true);
    // All entries follow the same shape — code + title + message present.
    for (const e of body.errors!) {
      expect(e.code).toBe("not_connected");
      expect(e.title).toBeTruthy();
      expect(e.message).toBeTruthy();
    }
  });

  it("emits 409 with must_choose_connection + candidate_connections when actor has >1 candidate", async () => {
    await seedAgent({
      id: AGENT,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      draftManifest: buildAgentManifest([INTEGRATION]),
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, AGENT);
    await seedIntegration(INTEGRATION);

    // Seed TWO connections for the same actor + integration. No pin / no
    // override exists, so the resolver enters the fallback layer with 2
    // candidates and surfaces must_choose_connection.
    const conn1 = await seedConnection(INTEGRATION, ctx.user.id, {
      label: "web server",
      accountId: "root@web-01",
    });
    const conn2 = await seedConnection(INTEGRATION, ctx.user.id, {
      label: "database",
      accountId: "root@db-01",
    });

    const res = await app.request(`/api/agents/${AGENT}/run?version=draft`, {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(409);
    const body = (await res.json()) as ProblemDetails;
    expect(body.code).toBe("missing_integration_connection");

    const err = body.errors!.find((e) => e.field === `integrations.${INTEGRATION}`);
    expect(err).toBeDefined();
    expect(err!.code).toBe("must_choose_connection");

    // End-to-end: the candidates reach the wire carrying what tells them apart,
    // so a caller with no picker (API, MCP) chooses from the 409 alone instead
    // of fetching the connection list to learn which uuid is which account.
    expect(err!.candidate_connections).toBeDefined();
    expect([...err!.candidate_connections!].sort((a, b) => a.id.localeCompare(b.id))).toEqual(
      [
        {
          id: conn1,
          label: "web server",
          account_id: "root@web-01",
          owned_by_actor: true,
          needs_reconnection: false,

          scopes_granted: [],
          missing_scopes: [],
          extra_scopes: [],
          refused_broader: false,
        },
        {
          id: conn2,
          label: "database",
          account_id: "root@db-01",
          owned_by_actor: true,
          needs_reconnection: false,

          scopes_granted: [],
          missing_scopes: [],
          extra_scopes: [],
          refused_broader: false,
        },
      ].sort((a, b) => a.id.localeCompare(b.id)),
    );
  });

  it("emits 409 with needs_reconnection + connection_id when actor's only candidate is flagged", async () => {
    // The reconnect CTA in MissingConnectionsModal forwards `connection_id`
    // to InlineConnectButton → OAuth state, so the callback UPDATEs the
    // existing row in `integration-connections.ts:persistCredentialBundle`
    // (target.kind === "update-owned") instead of INSERTing a duplicate.
    await seedAgent({
      id: AGENT,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      draftManifest: buildAgentManifest([INTEGRATION]),
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, AGENT);
    await seedIntegration(INTEGRATION);

    const [row] = await db
      .insert(integrationConnections)
      .values({
        integrationId: INTEGRATION,
        authKey: "primary",
        accountId: `acct-${ctx.user.id.slice(0, 6)}`,
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        endUserId: null,
        credentialsEncrypted: encryptCredentialEnvelope({ outputs: { api_key: "stale" } }),
        scopesGranted: [],
        needsReconnection: true,
        label: "Périmée",
      })
      .returning({ id: integrationConnections.id });
    const deadConnectionId = row!.id;

    const res = await app.request(`/api/agents/${AGENT}/run?version=draft`, {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(409);
    const body = (await res.json()) as ProblemDetails;
    expect(body.code).toBe("missing_integration_connection");

    const err = body.errors!.find((e) => e.field === `integrations.${INTEGRATION}`);
    expect(err).toBeDefined();
    expect(err!.code).toBe("needs_reconnection");
    // The smuggled connection_id is the wire contract the reconnect modal
    // consumes — without it the OAuth callback INSERTs a duplicate row.
    expect(err!.connection_id).toBe(deadConnectionId);
  });

  it("returns 409 integration_not_active when a declared integration is installed but DISABLED, even with a live connection", async () => {
    // The exact prod regression: a declared integration is switched off on the
    // space (enabled=false) while a resolvable connection lingers. The connection
    // gate alone would PASS (the connection resolves), so the run used to launch
    // and silently degrade — the runtime spawn resolver skips the inactive
    // integration and the agent runs without its tools. Readiness must reject.
    await seedAgent({
      id: AGENT,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      draftManifest: buildAgentManifest([INTEGRATION]),
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, AGENT);
    await seedIntegration(INTEGRATION);
    // A live, resolvable connection exists — the connection gate would pass.
    await seedConnection(INTEGRATION, ctx.user.id);
    // Operator disables the integration on the space.
    await db
      .update(spacePackages)
      .set({ enabled: false })
      .where(
        and(
          eq(spacePackages.spaceId, ctx.defaultSpaceId),
          eq(spacePackages.packageId, INTEGRATION),
        ),
      );

    const res = await app.request(`/api/agents/${AGENT}/run?version=draft`, {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(409);
    const body = (await res.json()) as ProblemDetails;
    expect(body.code).toBe("missing_integration_connection");
    const err = body.errors!.find((e) => e.field === `integrations.${INTEGRATION}`);
    expect(err).toBeDefined();
    expect(err!.code).toBe("integration_not_active");
  });

  it("returns 409 integration_transport_unsupported when a stored required integration uses the SSE transport", async () => {
    await seedAgent({
      id: AGENT,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      draftManifest: buildAgentManifest([INTEGRATION]),
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, AGENT);
    await seedPackage({
      id: INTEGRATION,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: {
        ...buildIntegrationManifest(INTEGRATION),
        source: {
          kind: "remote",
          remote: { url: "https://mcp.example.com/sse", transport: "sse" },
        },
      },
    });
    await seedPackageShare(ctx.defaultSpaceId, INTEGRATION);
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, INTEGRATION);
    await seedConnection(INTEGRATION, ctx.user.id);

    const res = await app.request(`/api/agents/${AGENT}/run?version=draft`, {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(409);
    const body = (await res.json()) as ProblemDetails;
    expect(body.code).toBe("missing_integration_connection");
    expect(body.errors!.map((e) => [e.field, e.code])).toEqual([
      [`integrations.${INTEGRATION}`, "integration_transport_unsupported"],
    ]);
  });

  it("returns 409 integration_not_active when a declared integration is NOT installed on the space", async () => {
    await seedAgent({
      id: AGENT,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      draftManifest: buildAgentManifest([INTEGRATION]),
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, AGENT);
    // Seed the integration PACKAGE but do NOT install it on the space.
    await seedPackage({
      id: INTEGRATION,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: buildIntegrationManifest(INTEGRATION),
    });

    const res = await app.request(`/api/agents/${AGENT}/run?version=draft`, {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(409);
    const body = (await res.json()) as ProblemDetails;
    const err = body.errors!.find((e) => e.field === `integrations.${INTEGRATION}`);
    expect(err).toBeDefined();
    expect(err!.code).toBe("integration_not_active");
  });

  it("names the activation door and the caller's spaces where the launch could run instead", async () => {
    await seedAgent({
      id: AGENT,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      draftManifest: buildAgentManifest([INTEGRATION]),
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, AGENT);
    await seedPackage({
      id: INTEGRATION,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: buildIntegrationManifest(INTEGRATION),
    });
    // Ready: the agent and the integration are both active there.
    const ready = await seedSpace({ orgId: ctx.orgId, name: "Ready" });
    // The agent alone: the launch would be refused there too.
    const agentOnly = await seedSpace({ orgId: ctx.orgId, name: "Agent only" });
    // Both active, in a space the caller does not read.
    const hidden = await seedUnreachableSpace(ctx.orgId);
    for (const spaceId of [ready.id, agentOnly.id, hidden]) await seedSpacePackage(spaceId, AGENT);
    for (const spaceId of [ready.id, hidden]) await seedSpacePackage(spaceId, INTEGRATION);

    const res = await app.request(`/api/agents/${AGENT}/run?version=draft`, {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(409);
    const body = (await res.json()) as ProblemDetails & { active_in_spaces?: unknown };
    const remedy = `POST /api/spaces/${ctx.defaultSpaceId}/packages {"packageId":"${INTEGRATION}"}`;
    expect(body.errors!.find((e) => e.code === "integration_not_active")!.message).toContain(
      remedy,
    );
    expect(body.active_in_spaces).toEqual([{ id: ready.id, name: "Ready" }]);

    // Readiness carries the same remedy, and no launch alternative: it is a read.
    const readiness = await app.request(`/api/agents/${AGENT}/connection-readiness`, {
      headers: authHeaders(ctx),
    });
    expect(readiness.status).toBe(200);
    const verdict = (await readiness.json()) as Record<string, unknown> & {
      errors: ValidationFieldError[];
    };
    expect(verdict.errors.find((e) => e.code === "integration_not_active")!.message).toContain(
      remedy,
    );
    expect(JSON.stringify(verdict)).not.toContain("active_in_spaces");
  });

  it("names no space where another required integration would refuse the launch", async () => {
    // Required A and B; A active here, B off. S1 holds B but not A; S2 holds both.
    await seedAgent({
      id: AGENT,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      draftManifest: buildAgentManifest([INTEGRATION, SECOND_INTEGRATION]),
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, AGENT);
    for (const id of [INTEGRATION, SECOND_INTEGRATION]) {
      await seedPackage({
        id,
        homeSpaceId: ctx.defaultSpaceId,
        orgId: ctx.orgId,
        type: "integration",
        source: "local",
        draftManifest: buildIntegrationManifest(id),
      });
    }
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, INTEGRATION);
    const s1 = await seedSpace({ orgId: ctx.orgId, name: "S1" });
    const s2 = await seedSpace({ orgId: ctx.orgId, name: "S2" });
    for (const spaceId of [s1.id, s2.id]) {
      await seedSpacePackage(spaceId, AGENT);
      await seedSpacePackage(spaceId, SECOND_INTEGRATION);
    }
    await seedSpacePackage(s2.id, INTEGRATION);

    const res = await app.request(`/api/agents/${AGENT}/run?version=draft`, {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(409);
    const body = (await res.json()) as ProblemDetails & { active_in_spaces?: unknown };
    expect(body.errors!.find((e) => e.code === "integration_not_active")!.field).toBe(
      `integrations.${SECOND_INTEGRATION}`,
    );
    expect(body.active_in_spaces).toEqual([{ id: s2.id, name: "S2" }]);
  });

  it("reports an inactive integration ONCE — no downstream not_connected", async () => {
    // The install/enable gate is documented as failing fast "rather than a
    // downstream not_connected", and it now does: the connection resolver
    // applies no active filter of its own, so an inactive integration used to
    // collect BOTH errors — and a caller opted into the connect-offer relay got
    // a live connect link for an integration nobody can use in this space.
    await seedAgent({
      id: AGENT,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      draftManifest: buildAgentManifest([INTEGRATION]),
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, AGENT);
    await seedIntegration(INTEGRATION);
    // No connection for the actor: without the skip this is exactly the shape
    // that produced a second `not_connected` on the same field.
    await db
      .update(spacePackages)
      .set({ enabled: false })
      .where(
        and(
          eq(spacePackages.spaceId, ctx.defaultSpaceId),
          eq(spacePackages.packageId, INTEGRATION),
        ),
      );

    const res = await app.request(`/api/agents/${AGENT}/run?version=draft`, {
      method: "POST",
      headers: {
        ...authHeaders(ctx),
        "Content-Type": "application/json",
        [RUN_CONNECT_OFFERS_HEADER]: "1",
      },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(409);
    const body = (await res.json()) as ProblemDetails;
    const forIntegration = body.errors!.filter((e) => e.field === `integrations.${INTEGRATION}`);
    expect(forIntegration.map((e) => e.code)).toEqual(["integration_not_active"]);
    expect(JSON.stringify(body)).not.toContain("connect/start");
  });

  it("returns 409 integration_not_found when a declared integration package does not exist (#737)", async () => {
    // The agent declares `@runorg/svc` but no such package was ever seeded.
    // resolveOne would `fetchIntegrationManifest` → `not_found` → skip silently
    // at spawn, leaving the agent without the tools it depends on yet finishing
    // `success`. Readiness must fail fast instead.
    await seedAgent({
      id: AGENT,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      draftManifest: buildAgentManifest([INTEGRATION]),
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, AGENT);
    // Deliberately no integration package seeded.

    const res = await app.request(`/api/agents/${AGENT}/run?version=draft`, {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(409);
    const body = (await res.json()) as ProblemDetails;
    expect(body.code).toBe("missing_integration_connection");
    // Exactly one error — the manifest failure, NOT a piled-on
    // integration_not_active (a missing package is necessarily inactive too;
    // the manifest cause is the precise one).
    expect(body.errors).toHaveLength(1);
    const err = body.errors![0]!;
    expect(err.field).toBe(`integrations.${INTEGRATION}`);
    expect(err.code).toBe("integration_not_found");
    expect(err.title).toBeTruthy();
    expect(err.message).toBeTruthy();
  });

  it("returns 409 integration_wrong_type when the declared package is not an integration (#737)", async () => {
    await seedAgent({
      id: AGENT,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      draftManifest: buildAgentManifest([INTEGRATION]),
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, AGENT);
    // A package with that id exists but is a SKILL, not an integration.
    await seedPackage({
      id: INTEGRATION,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      type: "skill",
      source: "local",
      draftManifest: { name: INTEGRATION, version: "1.0.0", type: "skill" },
    });

    const res = await app.request(`/api/agents/${AGENT}/run?version=draft`, {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(409);
    const body = (await res.json()) as ProblemDetails;
    expect(body.code).toBe("missing_integration_connection");
    expect(body.errors).toHaveLength(1);
    const err = body.errors![0]!;
    expect(err.field).toBe(`integrations.${INTEGRATION}`);
    expect(err.code).toBe("integration_wrong_type");
  });

  it("returns 409 integration_invalid_manifest when the integration manifest fails validation (#737)", async () => {
    await seedAgent({
      id: AGENT,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      draftManifest: buildAgentManifest([INTEGRATION]),
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, AGENT);
    // Integration package of the right TYPE but with a manifest that fails
    // `integrationManifestSchema` (missing every required field).
    await seedPackage({
      id: INTEGRATION,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: { not: "a valid integration manifest" },
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, INTEGRATION);

    const res = await app.request(`/api/agents/${AGENT}/run?version=draft`, {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(409);
    const body = (await res.json()) as ProblemDetails;
    expect(body.code).toBe("missing_integration_connection");
    expect(body.errors).toHaveLength(1);
    const err = body.errors![0]!;
    expect(err.field).toBe(`integrations.${INTEGRATION}`);
    expect(err.code).toBe("integration_invalid_manifest");
  });

  it("happy path: returns NON-409 status when the actor has exactly one accessible connection", async () => {
    // Sanity foil — proves the 409 only fires when there's a real gap.
    // Note: the run may still hit a downstream error (e.g. no model
    // configured) — we assert only that it is NOT the 409 missing-connection
    // envelope, so the contract is bidirectionally exercised.
    await seedAgent({
      id: AGENT,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      draftManifest: buildAgentManifest([INTEGRATION]),
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, AGENT);
    await seedIntegration(INTEGRATION);
    await seedConnection(INTEGRATION, ctx.user.id);

    const res = await app.request(`/api/agents/${AGENT}/run?version=draft`, {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

    // Not the 409 envelope — readiness passed. (Downstream model-config
    // errors may still 400; that's a different code path.)
    // This door's other 409s (Idempotency-Key, org deletion, rerun) cannot
    // arise here, so "not 409" is the discriminating assertion; "< 500" keeps a crashed
    // pipeline from passing as "readiness passed".
    expect(res.status).not.toBe(409);
    expect(res.status).toBeLessThan(500);
  });

  // ─── Bare `dependencies.integrations` (no integrations_configuration) ─
  //
  // The cascade and the spawn resolver used to disagree about which
  // integrations need a connection verdict. `parseManifestIntegrations` leaves
  // `tools: undefined` when the agent declares NO `integrations_configuration`
  // entry; the cascade read that raw value and skipped the integration as
  // inert, while the spawn resolver read the EFFECTIVE selection, which
  // inherits the integration's `default_tools` — so it spawned the thing
  // anyway. With no snapshot entry, `resolvedConnection ?? null` collapsed
  // "no verdict" into "no snapshot", and the spawn path auto-picked
  // `rows.find(ownsRow) ?? rows[0]` — bypassing admin pins, enforced org
  // defaults, run/schedule overrides and member pins. The run executed against
  // an arbitrary account, silently. Both sites now call
  // `resolveEffectiveToolSelection`, so anything that will be spawned gets a
  // verdict or a loud 409.

  /** Same integration, plus the `default_tools` an agent inherits with no config. */
  function buildDefaultToolsIntegrationManifest(id: string) {
    const m = buildIntegrationManifest(id) as unknown as Record<string, unknown>;
    m.default_tools = ["search"];
    return m as unknown as ReturnType<typeof buildIntegrationManifest>;
  }

  /**
   * Declares the dependency with no tool selection — no `integrations_configuration`
   * entry at all, or (`required`) one carrying only the `required` flag.
   */
  function buildAgentManifestBareDependency(
    id: string,
    opts: { required?: boolean } = {},
  ): Record<string, unknown> {
    return {
      name: AGENT,
      version: "1.0.0",
      type: "agent",
      schema_version: "0.2",
      display_name: "Bare-Dependency Agent",
      dependencies: { integrations: { [id]: "^1.0.0" } },
      ...(opts.required ? { integrations_configuration: { [id]: { required: true } } } : {}),
    };
  }

  /**
   * Seeds the integration and a PUBLISHED version of it — the whole chain the run
   * kickoff walks. The other suites here
   * skip all that because they 409 at readiness first; these tests must be
   * able to get PAST readiness when the fix is absent, otherwise the control
   * fails on an unrelated `422 dependency_unresolved` and proves nothing about
   * the silent auto-pick.
   */
  async function seedDefaultToolsIntegration(id: string) {
    const manifest = buildDefaultToolsIntegrationManifest(id);
    await seedPackage({
      id,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: manifest,
    });
    await seedPackageVersion({
      packageId: id,
      version: "1.0.0",
      manifest: manifest as unknown as Record<string, unknown>,
    });
    await seedPackageShare(ctx.defaultSpaceId, id);
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, id);
  }

  it("409s a required dependency with no tool selection, when the integration's default_tools make it active", async () => {
    await seedAgent({
      id: AGENT,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      draftManifest: buildAgentManifestBareDependency(INTEGRATION, { required: true }),
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, AGENT);
    await seedDefaultToolsIntegration(INTEGRATION);
    // No connection — the integration WILL be spawned (default_tools), so the
    // cascade must demand a connection instead of treating it as inert.

    const res = await app.request(`/api/agents/${AGENT}/run?version=draft`, {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(409);
    const body = (await res.json()) as ProblemDetails;
    expect(body.code).toBe("missing_integration_connection");
    expect(body.errors).toHaveLength(1);
    expect(body.errors![0]!.field).toBe(`integrations.${INTEGRATION}`);
    expect(body.errors![0]!.code).toBe("not_connected");
  });

  it("409s must_choose_connection instead of silently auto-picking, for a bare dependency with 2 candidates", async () => {
    // The wrong-account bug in its purest form: two accessible connections and
    // no verdict meant the spawn resolver picked one on its own. The run must
    // stop and ask instead.
    await seedAgent({
      id: AGENT,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      draftManifest: buildAgentManifestBareDependency(INTEGRATION),
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, AGENT);
    await seedDefaultToolsIntegration(INTEGRATION);
    const conn1 = await seedConnection(INTEGRATION, ctx.user.id);
    const conn2 = await seedConnection(INTEGRATION, ctx.user.id);

    const res = await app.request(`/api/agents/${AGENT}/run?version=draft`, {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(409);
    const body = (await res.json()) as ProblemDetails;
    const err = body.errors!.find((e) => e.field === `integrations.${INTEGRATION}`);
    expect(err).toBeDefined();
    expect(err!.code).toBe("must_choose_connection");
    expect(err!.candidate_connections!.map((c) => c.id).sort()).toEqual([conn1, conn2].sort());
  });

  it("does not 409 a NON-required dependency with no connection, default_tools or not", async () => {
    // Same arrangement as the required case above, minus the flag: the absence
    // degrades to a warning instead of refusing the launch.
    await seedAgent({
      id: AGENT,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      draftManifest: buildAgentManifestBareDependency(INTEGRATION),
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, AGENT);
    await seedDefaultToolsIntegration(INTEGRATION);

    const res = await app.request(`/api/agents/${AGENT}/run?version=draft`, {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

    expect(res.status).not.toBe(409);
    expect(res.status).toBeLessThan(500);
  });

  it("keeps a bare dependency INERT when the integration declares no default_tools", async () => {
    // The other side of the same definition: with no explicit selection AND no
    // `default_tools`, the effective selection is empty, nothing will be
    // spawned, and demanding a connection would be a false alarm.
    await seedAgent({
      id: AGENT,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      draftManifest: buildAgentManifestBareDependency(INTEGRATION),
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, AGENT);
    await seedIntegration(INTEGRATION);
    // No connection — and none required.

    const res = await app.request(`/api/agents/${AGENT}/run?version=draft`, {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

    // This door's other 409s (Idempotency-Key, org deletion, rerun) cannot
    // arise here, so "not 409" is the discriminating assertion; "< 500" keeps a crashed
    // pipeline from passing as "readiness passed".
    expect(res.status).not.toBe(409);
    expect(res.status).toBeLessThan(500);
  });

  // ─── Connect-offer relay (#1207) ───────────
  //
  // The preflight mints the hosted-connect session itself and hands it back on
  // the error item, so a chat surface renders the connect card straight off the
  // 409 with zero model action. Strictly opt-in: the header is what separates a
  // caller that renders the card from one whose payload a model reads.
  describe("connect_url relay", () => {
    const OAUTH_INTEGRATION = "@runorg/oauth-svc";

    async function seedOauthIntegration() {
      await seedPackage({
        id: OAUTH_INTEGRATION,
        homeSpaceId: ctx.defaultSpaceId,
        orgId: ctx.orgId,
        type: "integration",
        source: "local",
        draftManifest: localIntegrationManifest({
          name: OAUTH_INTEGRATION,
          version: "1.0.0",
          auths: {
            primary: {
              type: "oauth2",
              authorizationEndpoint: "https://provider.example.com/authorize",
              tokenEndpoint: "https://provider.example.com/token",
              requiredScopes: ["base"],
            },
          },
          tools_policy: { search: { required_scopes: { primary: ["search.read"] } } },
        }) as unknown as Record<string, unknown>,
      });
      await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, OAUTH_INTEGRATION);
      await seedAgent({
        id: AGENT,
        homeSpaceId: ctx.defaultSpaceId,
        orgId: ctx.orgId,
        createdBy: ctx.user.id,
        draftManifest: buildAgentManifest([OAUTH_INTEGRATION]),
      });
      await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, AGENT);
      // PUBLISHED, because `launchAs` below launches as members who hold
      // `agents:run` and no `agents:write`: the draft runs for whoever can WRITE the
      // agent, so a `?version=draft` launch by them would be
      // a `403 draft_not_writable` — a refusal about the wrong thing in a suite
      // about `integrations:connect`.
      await seedPublishedVersion(AGENT, "1.0.0");
    }

    async function launch(headers: Record<string, string>): Promise<ProblemDetails> {
      const res = await app.request(`/api/agents/${AGENT}/run?version=draft`, {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json", ...headers },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(409);
      return (await res.json()) as ProblemDetails;
    }

    it("carries a ready-to-open connect_url on not_connected when the caller opts in", async () => {
      await seedOauthIntegration();
      const body = await launch({ [RUN_CONNECT_OFFERS_HEADER]: "1" });

      const err = body.errors!.find((e) => e.field === `integrations.${OAUTH_INTEGRATION}`)!;
      expect(err.code).toBe("not_connected");
      expect(err.auth_key).toBe("primary");
      // The agent selects `search`, whose `required_scopes.primary` is
      // `search.read` — the relay phase the link is built on.
      expect(err.required_scopes).toEqual(["search.read"]);
      expect(err.connect_url).toStartWith("http");
      expect(err.packageId).toBe(OAUTH_INTEGRATION);
      expect(Date.parse(err.expiresAt!)).toBeGreaterThan(Date.now());
      // The link targets the hosted dispatcher, not a provider screen — the
      // scope union and the oauth kickoff both happen at redemption.
      expect(new URL(err.connect_url!).pathname).toBe("/api/integrations/connect/start");

      // The claims are the security-relevant output: a URL that opens is
      // worthless if it asks for the wrong scopes on the wrong auth. `scopes`
      // must be the agent's own selection verbatim — the union with
      // `required_scopes` (`base`) happens at redemption, not at the mint.
      const token = new URL(err.connect_url!).searchParams.get("token");
      expect(readConnectToken(token!)).toMatchObject({
        org_id: ctx.orgId,
        space_id: ctx.defaultSpaceId,
        user_id: ctx.user.id,
        package_id: OAUTH_INTEGRATION,
        auth_key: "primary",
        scopes: ["search.read"],
      });
    });

    it("mints nothing without the header — the ordinary 409 is unchanged", async () => {
      await seedOauthIntegration();
      const body = await launch({});

      const err = body.errors!.find((e) => e.field === `integrations.${OAUTH_INTEGRATION}`)!;
      expect(err.code).toBe("not_connected");
      expect(err.connect_url).toBeUndefined();
      expect(err.expiresAt).toBeUndefined();
      expect(err.packageId).toBeUndefined();
      // The relay phase 1 shipped is untouched either way.
      expect(err.auth_key).toBe("primary");
    });

    it("ignores a header value other than `1` — the opt-in is exact", async () => {
      // A capability switch must be asked for in the documented spelling; a
      // proxy's `0` or an echoed default must not turn it on by being non-empty.
      await seedOauthIntegration();
      for (const value of ["0", "true", "yes"]) {
        const body = await launch({ [RUN_CONNECT_OFFERS_HEADER]: value });
        const err = body.errors!.find((e) => e.field === `integrations.${OAUTH_INTEGRATION}`)!;
        expect(err.connect_url, `header value ${value} opted in`).toBeUndefined();
      }
    });

    /** A member of `ctx`'s org holding exactly `permissions` in the space. */
    async function memberHolding(permissions: string[]): Promise<TestContext> {
      const role = await seedSpaceRole({ orgId: ctx.orgId, permissions });
      const member = await createTestUser();
      await addOrgMember(ctx.orgId, member.id, "member");
      await seedSpaceMember({
        spaceId: ctx.defaultSpaceId,
        userId: member.id,
        presetRole: null,
        customRoleId: role.id,
      });
      return {
        ...ctx,
        user: { id: member.id, email: member.email, name: member.name },
        cookie: member.cookie,
      };
    }

    async function launchAs(actor: TestContext): Promise<ProblemDetails> {
      // No selector — the published version, which is what a launcher runs.
      const res = await app.request(`/api/agents/${AGENT}/run`, {
        method: "POST",
        headers: {
          ...authHeaders(actor),
          "Content-Type": "application/json",
          [RUN_CONNECT_OFFERS_HEADER]: "1",
        },
        body: JSON.stringify({}),
      });
      expect(res.status).toBe(409);
      return (await res.json()) as ProblemDetails;
    }

    /**
     * The caller's member pin on `connectionId`. The fallback never binds a
     * colleague's shared row on its own, so a case that needs one bound picks
     * it explicitly, the way the dashboard picker does.
     */
    async function pinForCaller(connectionId: string): Promise<void> {
      await db.insert(integrationPins).values({
        spaceId: ctx.defaultSpaceId,
        packageId: AGENT,
        integrationId: OAUTH_INTEGRATION,
        userId: ctx.user.id,
        connectionIds: [connectionId],
      });
    }

    /** The one relay item this suite's fixtures always produce. */
    function relayItem(body: ProblemDetails): ValidationFieldError {
      return body.errors!.find((e) => e.field === `integrations.${OAUTH_INTEGRATION}`)!;
    }

    // The link is a bearer capability that connects AS the actor, so the actor
    // must be one that could have minted it by hand — i.e. hold
    // `integrations:connect`, the permission guarding the connect routes.
    describe("permission gate at the request boundary", () => {
      it("mints nothing for an actor without integrations:connect", async () => {
        await seedOauthIntegration();
        const body = await launchAs(await memberHolding(["agents:run", "runs:read"]));

        // Not merely absent from the item we look at — absent from the whole
        // envelope, so no other item smuggles one in.
        expect(JSON.stringify(body)).not.toContain("connect/start");
        for (const err of body.errors ?? []) {
          expect(err.connect_url).toBeUndefined();
          expect(err.expiresAt).toBeUndefined();
        }
      });

      it("mints for the same actor once it holds integrations:connect", async () => {
        // Discriminating control: everything else about the request is equal,
        // so the difference above is the permission and not the fixture.
        await seedOauthIntegration();
        const body = await launchAs(
          await memberHolding(["agents:run", "runs:read", "integrations:connect"]),
        );

        const err = body.errors!.find((e) => e.field === `integrations.${OAUTH_INTEGRATION}`)!;
        expect(err.connect_url).toStartWith("http");
      });
    });

    async function blockUserConnections() {
      await db
        .update(spacePackages)
        .set({ blockUserConnections: true })
        .where(
          and(
            eq(spacePackages.spaceId, ctx.defaultSpaceId),
            eq(spacePackages.packageId, OAUTH_INTEGRATION),
          ),
        );
    }

    // `needs_reconnection` re-consents THAT row in place, so it is the owner's to run.
    describe("needs_reconnection", () => {
      /** A dead oauth2 connection, owned by `userId` and optionally shared. */
      async function seedDeadConnection(
        userId: string,
        shared = false,
        scopesGranted = ["base", "search.read"],
      ): Promise<string> {
        const [row] = await db
          .insert(integrationConnections)
          .values({
            integrationId: OAUTH_INTEGRATION,
            authKey: "primary",
            accountId: `acct-${userId.slice(0, 6)}`,
            orgId: ctx.orgId,
            spaceId: ctx.defaultSpaceId,
            userId,
            endUserId: null,
            credentialsEncrypted: encryptCredentialEnvelope({ outputs: { access_token: "dead" } }),
            scopesGranted,
            needsReconnection: true,
            label: `Morte ${crypto.randomUUID().slice(0, 8)}`,
          })
          .returning({ id: integrationConnections.id });
        await seedShares(row!.id, shared ? [ctx.defaultSpaceId] : []);
        return row!.id;
      }

      it("mints a connect_url when the dead connection belongs to the caller", async () => {
        await seedOauthIntegration();
        const connectionId = await seedDeadConnection(ctx.user.id, false, ["base"]);
        const body = await launch({ [RUN_CONNECT_OFFERS_HEADER]: "1" });

        const err = body.errors!.find((e) => e.field === `integrations.${OAUTH_INTEGRATION}`)!;
        expect(err.code).toBe("needs_reconnection");
        expect(err.owned_by_actor).toBe(true);
        expect(err.connection_id).toBe(connectionId);
        // #1871: the agent needs `search.read`, the row holds `base` only. A reconnect
        // re-consents what the row holds; this agent's scopes would widen every agent on it.
        expect(err.required_scopes).toBeUndefined();
        expect(err.connect_url).toStartWith("http");
        // The claims re-consent the SAME row — without `connection_id` the
        // callback INSERTs a duplicate instead of reviving the dead one.
        const token = new URL(err.connect_url!).searchParams.get("token");
        const claims = readConnectToken(token!);
        expect(claims).toMatchObject({
          package_id: OAUTH_INTEGRATION,
          auth_key: "primary",
          connection_id: connectionId,
        });
        expect(claims!.scopes ?? []).not.toContain("search.read");
      });

      it("offers the owner a renewal when the space blocks new connections", async () => {
        await seedOauthIntegration();
        const member = await memberHolding(["agents:run", "runs:read", "integrations:connect"]);
        const connectionId = await seedDeadConnection(member.user.id);
        await blockUserConnections();

        const err = relayItem(await launchAs(member));
        expect(err.code).toBe("needs_reconnection");
        expect(err.connect_url).toStartWith("http");
        const token = new URL(err.connect_url!).searchParams.get("token");
        expect(readConnectToken(token!)).toMatchObject({
          user_id: member.user.id,
          connection_id: connectionId,
          space_id: ctx.defaultSpaceId,
        });
      });

      it("mints nothing when the dead connection is a colleague's shared row", async () => {
        // Discriminating control for the case above: same code, same header,
        // same permissions — only the owner differs. Minting here would let the
        // caller re-consent somebody else's account.
        await seedOauthIntegration();
        const colleague = await createTestUser();
        await addOrgMember(ctx.orgId, colleague.id, "member");
        await seedSpaceMember({
          spaceId: ctx.defaultSpaceId,
          userId: colleague.id,
          presetRole: "operator",
          customRoleId: null,
        });
        await pinForCaller(await seedDeadConnection(colleague.id, true));

        const body = await launch({ [RUN_CONNECT_OFFERS_HEADER]: "1" });
        const err = body.errors!.find((e) => e.field === `integrations.${OAUTH_INTEGRATION}`)!;
        expect(err.code).toBe("needs_reconnection");
        expect(err.owned_by_actor).toBe(false);
        expect(err.connect_url).toBeUndefined();
        expect(err.expiresAt).toBeUndefined();
      });
    });

    // #1871: `insufficient_scopes` gets no link. An upgrade in place widens every
    // agent bound to the row; a fresh connection leaves the binding on it.
    describe("insufficient_scopes", () => {
      /**
       * A LIVE oauth2 connection granted `base` only — short of the
       * `search.read` the agent's `search` selection requires — owned by `userId`.
       */
      async function seedUnderScopedConnection(userId: string): Promise<string> {
        const [row] = await db
          .insert(integrationConnections)
          .values({
            integrationId: OAUTH_INTEGRATION,
            authKey: "primary",
            accountId: `acct-${userId.slice(0, 6)}`,
            orgId: ctx.orgId,
            spaceId: ctx.defaultSpaceId,
            userId,
            endUserId: null,
            credentialsEncrypted: encryptCredentialEnvelope({
              outputs: { access_token: "live-but-narrow" },
            }),
            scopesGranted: ["base"],
            label: `Étroite ${crypto.randomUUID().slice(0, 8)}`,
          })
          .returning({ id: integrationConnections.id });
        return row!.id;
      }

      it("mints nothing on the caller's own under-scoped connection", async () => {
        await seedOauthIntegration();
        const connectionId = await seedUnderScopedConnection(ctx.user.id);
        const err = relayItem(await launch({ [RUN_CONNECT_OFFERS_HEADER]: "1" }));

        expect(err.code).toBe("insufficient_scopes");
        expect(err.owned_by_actor).toBe(true);
        expect(err.connection_id).toBe(connectionId);
        expect(err.missing_scopes).toEqual(["search.read"]);
        // The relay fields stay, for a caller that starts a new connection itself.
        expect(err.required_scopes).toEqual(["search.read"]);
        expect(err.connect_url).toBeUndefined();
        expect(err.expiresAt).toBeUndefined();
      });
    });

    // The space can reserve the creation of new connections to its governors.
    describe("block_user_connections", () => {
      it("mints nothing for a member who may connect but may not configure", async () => {
        await seedOauthIntegration();
        await blockUserConnections();

        const body = await launchAs(
          await memberHolding([
            "agents:run",
            "runs:read",
            "integrations:read",
            "integrations:connect",
          ]),
        );
        expect(relayItem(body).code).toBe("not_connected");
        // Not merely absent from the item we look at — absent from the whole
        // envelope, so no other item smuggles a way around the block in.
        expect(JSON.stringify(body)).not.toContain("connect/start");
      });

      it("mints for the same actor once it also holds integrations:configure", async () => {
        // Discriminating control: the block and the fixtures are identical, so
        // the difference is the one permission and nothing else.
        await seedOauthIntegration();
        await blockUserConnections();

        const body = await launchAs(
          await memberHolding([
            "agents:run",
            "runs:read",
            "integrations:read",
            "integrations:connect",
            "integrations:configure",
          ]),
        );
        expect(relayItem(body).connect_url).toStartWith("http");
      });
    });

    // SECURITY ORDERING — `validateAgentReadiness` emits `onRunConnectionMissing`
    // BEFORE `attachConnectOffers` runs, and projects only field/code/title/
    // message into the payload. A webhook delivery leaves the platform, so a
    // bearer capability that connects AS the actor must never ride it. Proving
    // that on a 409 that carries NO link proves nothing; this exercises the one
    // case where the response really does carry one.
    describe("webhook projection", () => {
      let events: RunConnectionMissingParams[] = [];

      const recorder: AppstrateModule = {
        manifest: {
          id: "test-connection-missing-recorder",
          name: "Connection missing recorder",
          version: "1.0.0",
        },
        async init() {},
        events: {
          onRunConnectionMissing: (params: RunConnectionMissingParams) => {
            events.push(params);
          },
        },
      };

      function moduleCtx(): ModuleInitContext {
        return {
          redisUrl: null,
          appUrl: "http://localhost:3000",
          getSendMail: async () => async () => {},
          getOrgOwnerEmails: async () => [],
          getOrgMembers: async () => [],
          getOrgName: async () => null,
          getAccountLocale: async () => "fr",
          services: {} as ModuleInitContext["services"],
        };
      }

      // `emitEvent` fans out over the module-loader's own registry (`_modules`),
      // which `getTestApp()` does not populate — so the recorder goes in through
      // the same entry point the production boot path uses. The trailing
      // `getTestApp()` calls re-register the RBAC snapshot that `resetModules()`
      // nulls out, without which every permission-guarded route 403s.
      beforeAll(async () => {
        resetModules();
        await loadModulesFromInstances([recorder], moduleCtx());
        getTestApp();
      });

      afterAll(async () => {
        // Back to the registry the preload populated, not to an empty one.
        await restoreDiscoveredModules();
        getTestApp();
      });

      beforeEach(() => {
        events = [];
      });

      /** The fan-out is fire-and-forget (`void emitEvent`), so poll for it. */
      async function emittedEvent(): Promise<RunConnectionMissingParams> {
        for (let attempt = 0; attempt < 200; attempt++) {
          if (events.length > 0) return events[0]!;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        throw new Error("onRunConnectionMissing was never emitted");
      }

      it("keeps the emitted event link-free while the 409 itself carries the link", async () => {
        await seedOauthIntegration();
        const body = await launch({ [RUN_CONNECT_OFFERS_HEADER]: "1" });

        // Precondition, not decoration: without a minted link on the response
        // the negative assertion below would hold for the wrong reason.
        expect(relayItem(body).connect_url).toStartWith("http");

        const event = await emittedEvent();
        expect(event.packageId).toBe(AGENT);
        expect(event.actor).toEqual({ type: "user", id: ctx.user.id });
        const item = event.errors.find((e) => e.field === `integrations.${OAUTH_INTEGRATION}`)!;
        expect(item.code).toBe("not_connected");
        expect(item).not.toHaveProperty("connect_url");
        expect(item).not.toHaveProperty("expiresAt");
        expect(item).not.toHaveProperty("packageId");
        // And nothing anywhere else in the payload either.
        expect(JSON.stringify(event)).not.toContain("connect/start");
      });
    });

    it("mints nothing for a non-oauth2 auth even with the header", async () => {
      // The hosted form needs a human to type a secret; a link that opens a
      // blank form is not something the card can present as the remedy.
      await seedAgent({
        id: AGENT,
        homeSpaceId: ctx.defaultSpaceId,
        orgId: ctx.orgId,
        createdBy: ctx.user.id,
        draftManifest: buildAgentManifest([INTEGRATION]),
      });
      await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, AGENT);
      await seedIntegration(INTEGRATION);

      const body = await launch({ [RUN_CONNECT_OFFERS_HEADER]: "1" });
      const err = body.errors!.find((e) => e.field === `integrations.${INTEGRATION}`)!;
      expect(err.code).toBe("not_connected");
      expect(err.connect_url).toBeUndefined();
    });
  });
});
