// SPDX-License-Identifier: Apache-2.0

/**
 * GET /api/agents/:scope/:name/connection-readiness — bulk integration
 * connection readiness for an agent.
 *
 * Single source of truth behind the launch badge, the Connexions tab pickers,
 * and the pre-run check. The authoritative invariant asserted here:
 *
 *   body.blocks_run === true  ⇔  POST /api/agents/:scope/:name/run → 409
 *
 * plus per-integration `run_blocking` flags and the management `resolution`
 * DTO for every declared integration (even inert ones). Only an integration the
 * agent marks `required` blocks on absence; an optional one is reported unbound.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { getTestApp } from "../../helpers/app.ts";
import { resolveIntegrationSpawns } from "../../helpers/spawn-resolver.ts";
import { resolveConnectionsForRun } from "../../../src/services/integration-connection-resolver.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { createTestContext, authHeaders, type TestContext } from "../../helpers/auth.ts";
import { seedAgent, seedPackage, seedPublishedVersion } from "../../helpers/seed.ts";
import { activatePackage } from "../../../src/services/space-packages.ts";
import { createVersionFromDraft } from "../../../src/services/package-versions.ts";
import { eq } from "drizzle-orm";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  integrationConnections,
  integrationToolBlocks,
  spaceIntegrationDefaults,
  integrationPins,
  packages,
} from "@appstrate/db/schema";
import { encryptCredentialEnvelope } from "@appstrate/connect";
import {
  localIntegrationManifest,
  remoteIntegrationManifest,
  httpHeaderDelivery,
  twoAuthApiIntegrationManifest,
} from "../../helpers/integration-manifests.ts";
import { useFakeSandboxBackend } from "../../helpers/fake-sandbox.ts";
import { insertToolBlocks, policyTarget } from "../../helpers/tool-policy.ts";

const app = getTestApp();

const AGENT = "@rdyorg/agent";
const INTEGRATION = "@rdyorg/svc";

function buildAgentManifest(
  integrations: string[],
  withTools: boolean,
  required = false,
): Record<string, unknown> {
  const deps: Record<string, string> = {};
  const config: Record<string, { tools?: string[]; required?: boolean }> = {};
  for (const id of integrations) {
    deps[id] = "^1.0.0";
    const entry = {
      ...(withTools ? { tools: ["search"] } : {}),
      ...(required ? { required } : {}),
    };
    if (Object.keys(entry).length > 0) config[id] = entry;
  }
  return {
    name: AGENT,
    version: "1.0.0",
    type: "agent",
    schema_version: "0.2",
    display_name: "Readiness Agent",
    dependencies: { integrations: deps },
    integrations_configuration: config,
  };
}

function buildIntegrationManifest(id: string, required: boolean) {
  const m = localIntegrationManifest({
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
  if (required) {
    (m as unknown as { auths: { primary: Record<string, unknown> } }).auths.primary._meta = {
      "dev.appstrate/auth": { required: true },
    };
  }
  return m;
}

interface ReadinessResolution {
  source: string | null;
  error_code: string | null;
  warning?: { code: string } | null;
  additional_connections_allowed: boolean;
  resolved_connection_ids: string[];
  candidates: Array<{
    id: string;
    label?: string;
    scope_fit?: string;
    missing_scopes?: string[];
  }>;
}
interface ReadinessBody {
  blocks_run: boolean;
  errors: Array<{
    field: string;
    code: string;
    connection_id?: string;
    required_auth_key?: string;
    missing_scopes?: string[];
    required_scopes?: string[];
  }>;
  integrations: Array<{
    integration_package_id: string;
    required: boolean;
    run_blocking: boolean;
    inert: boolean;
    resolution: ReadinessResolution;
  }>;
}

describe("GET /api/agents/:scope/:name/connection-readiness", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "rdyorg" });
  });

  async function seedAgentWith(manifest: Record<string, unknown>) {
    await seedAgent({
      id: AGENT,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      draftManifest: manifest,
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, AGENT);
  }

  async function seedIntegration(required: boolean) {
    await seedPackage({
      id: INTEGRATION,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: buildIntegrationManifest(INTEGRATION, required),
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, INTEGRATION);
  }

  async function seedConnection() {
    await db.insert(integrationConnections).values({
      integrationId: INTEGRATION,
      authKey: "primary",
      accountId: "acct-rdy",
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      endUserId: null,
      credentialsEncrypted: encryptCredentialEnvelope({ outputs: { api_key: "secret-value" } }),
      scopesGranted: [],
      label: "Readiness",
    });
  }

  /** The two-auth `api_call` integration, and the agent selecting `api_call__primary` of it. */
  async function seedTwoAuthIntegration(config: Record<string, unknown> = {}) {
    await seedAgentWith({
      ...buildAgentManifest([INTEGRATION], false),
      integrations_configuration: { [INTEGRATION]: { tools: ["api_call__primary"], ...config } },
    });
    await seedPackage({
      id: INTEGRATION,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      type: "integration",
      draftManifest: twoAuthApiIntegrationManifest(INTEGRATION),
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, INTEGRATION);
  }

  function getReadiness() {
    return app.request(`/api/agents/${AGENT}/connection-readiness`, {
      method: "GET",
      headers: authHeaders(ctx),
    });
  }

  function postRun() {
    return app.request(`/api/agents/${AGENT}/run?version=draft`, {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
  }

  it("required integration with no connection → blocks_run + run_blocking, and run 409s (parity)", async () => {
    await seedAgentWith(buildAgentManifest([INTEGRATION], true, true));
    await seedIntegration(false);

    const res = await getReadiness();
    expect(res.status).toBe(200);
    const body = (await res.json()) as ReadinessBody;

    expect(body.blocks_run).toBe(true);
    expect(body.errors).toHaveLength(1);
    expect(body.errors[0]!.field).toBe(`integrations.${INTEGRATION}`);
    expect(body.errors[0]!.code).toBe("not_connected");

    const integ = body.integrations.find((i) => i.integration_package_id === INTEGRATION);
    expect(integ?.required).toBe(true);
    expect(integ?.run_blocking).toBe(true);
    expect(integ?.inert).toBe(false);
    expect(integ?.resolution).toMatchObject({ source: null, error_code: "not_connected" });

    // Parity: the run gate rejects with 409, on the connection (not the instance's sandbox).
    const run = await postRun();
    expect(run.status).toBe(409);
    expect(((await run.json()) as { code?: string }).code).toBe("missing_integration_connection");
  });

  // Absence degrades: no error, no block, and the entry reads as unbound.
  it("optional integration with no connection → unbound, not blocking, and run passes the gate (parity)", async () => {
    await seedAgentWith(buildAgentManifest([INTEGRATION], true));
    await seedIntegration(false);
    // Published so the launch clears the version freeze that follows the connection gate.
    await seedPublishedVersion(INTEGRATION, "1.0.0", {
      manifest: buildIntegrationManifest(INTEGRATION, false) as unknown as Record<string, unknown>,
    });

    const body = (await (await getReadiness()).json()) as ReadinessBody;
    expect(body.blocks_run).toBe(false);
    expect(body.errors).toEqual([]);
    const integ = body.integrations.find((i) => i.integration_package_id === INTEGRATION)!;
    expect(integ.required).toBe(false);
    expect(integ.run_blocking).toBe(false);
    expect(integ.resolution).toMatchObject({
      source: null,
      error_code: null,
      resolved_connection_ids: [],
    });

    // The launch clears the connection gate and dies at the next one (no model is seeded),
    // before any run row exists.
    const run = await postRun();
    expect(run.status).not.toBe(409);
    expect(((await run.json()) as { code?: string }).code).toBe("model_not_configured");
  });

  it("inert OPTIONAL integration (no tools, not required) → present but not blocking", async () => {
    await seedAgentWith(buildAgentManifest([INTEGRATION], false));
    await seedIntegration(false);
    await seedConnection();

    const body = (await (await getReadiness()).json()) as ReadinessBody;
    expect(body.blocks_run).toBe(false);
    expect(body.errors).toHaveLength(0);
    const integ = body.integrations.find((i) => i.integration_package_id === INTEGRATION);
    expect(integ).toBeDefined();
    expect(integ!.run_blocking).toBe(false);
    // The picker's verdict reads like a bound one; `inert` is what tells a run binds nothing.
    expect(integ!.resolution).toMatchObject({ source: "fallback_auto", error_code: null });
    expect(integ!.inert).toBe(true);
  });

  // A required auth keeps the integration active with no tools; whether its absence blocks is
  // still the agent's `required`.
  it("no tools, required auth, agent requires it → blocks_run + run 409s (parity)", async () => {
    await seedAgentWith(buildAgentManifest([INTEGRATION], false, true));
    await seedIntegration(true);

    const body = (await (await getReadiness()).json()) as ReadinessBody;
    expect(body.blocks_run).toBe(true);
    const integ = body.integrations.find((i) => i.integration_package_id === INTEGRATION);
    expect(integ!.run_blocking).toBe(true);

    expect((await postRun()).status).toBe(409);
  });

  it("no tools, required auth, agent does not require it → unbound, not blocking", async () => {
    await seedAgentWith(buildAgentManifest([INTEGRATION], false));
    await seedIntegration(true);

    const body = (await (await getReadiness()).json()) as ReadinessBody;
    expect(body.blocks_run).toBe(false);
    const integ = body.integrations.find((i) => i.integration_package_id === INTEGRATION)!;
    expect(integ.required).toBe(false);
    expect(integ.run_blocking).toBe(false);
    expect(integ.resolution.error_code).toBeNull();
  });

  it("active integration with one healthy connection → not blocking", async () => {
    await seedAgentWith(buildAgentManifest([INTEGRATION], true));
    await seedIntegration(false);
    await seedConnection();
    // The run carries this local integration: it needs a sandbox, which this instance has
    // (without one, readiness blocks on `sandbox_backend_missing`: sandbox-integration-launch.test.ts).
    const sandbox = useFakeSandboxBackend();
    let body: ReadinessBody;
    try {
      body = (await (await getReadiness()).json()) as ReadinessBody;
    } finally {
      sandbox.close();
    }
    expect(body.blocks_run).toBe(false);
    expect(body.errors).toHaveLength(0);
    const integ = body.integrations.find((i) => i.integration_package_id === INTEGRATION);
    expect(integ!.run_blocking).toBe(false);
    expect(integ!.inert).toBe(false);
    expect(integ!.resolution.resolved_connection_ids).toHaveLength(1);
  });

  // #770 — readiness must assess the SELECTED version's manifest, not always the
  // draft. Published 1.0.0 declares no integrations; the draft adds an active,
  // unconnected one. `?version=1.0.0` must see the frozen (clean) set, while the
  // default (draft) still blocks — otherwise the modal/badge disagree with the run.
  it("?version pins readiness to that published manifest's integration set", async () => {
    // Publish 1.0.0 from a draft with NO integrations → frozen clean.
    await seedAgentWith(buildAgentManifest([], false));
    const published = await createVersionFromDraft({
      packageId: AGENT,
      orgId: ctx.orgId,
      userId: ctx.user.id,
    });
    expect("version" in published && published.version).toBe("1.0.0");

    // Dirty the draft: add a REQUIRED integration with no connection → draft blocks.
    await db
      .update(packages)
      .set({
        draftManifest: buildAgentManifest([INTEGRATION], true, true),
        updatedAt: new Date(Date.now() + 5_000),
      })
      .where(eq(packages.id, AGENT));
    await seedIntegration(false);

    // Default (draft) verdict: the integration is declared, unconnected → blocks.
    const draftBody = (await (await getReadiness()).json()) as ReadinessBody;
    expect(draftBody.blocks_run).toBe(true);
    expect(draftBody.integrations.map((i) => i.integration_package_id)).toContain(INTEGRATION);

    // Pinned 1.0.0 verdict: the frozen manifest has no integrations → clean.
    const verRes = await app.request(`/api/agents/${AGENT}/connection-readiness?version=1.0.0`, {
      method: "GET",
      headers: authHeaders(ctx),
    });
    expect(verRes.status).toBe(200);
    const verBody = (await verRes.json()) as ReadinessBody;
    expect(verBody.blocks_run).toBe(false);
    expect(verBody.integrations).toHaveLength(0);

    // `?version=draft` explicitly is identical to the default (draft) verdict.
    const draftExplicit = await app.request(
      `/api/agents/${AGENT}/connection-readiness?version=draft`,
      { method: "GET", headers: authHeaders(ctx) },
    );
    expect(((await draftExplicit.json()) as ReadinessBody).blocks_run).toBe(true);
  });

  // A pinned set may span the auths of a multi-auth integration, but each
  // member's spec carries only its own auth's api_call tools: a member whose
  // auth serves none of the selection must fail readiness AND kickoff alike.
  it("a pinned member whose auth serves no selected api_call → blocks_run + run 409s (parity)", async () => {
    await seedTwoAuthIntegration();
    const ids: string[] = [];
    for (const [authKey, label] of [
      ["primary", "main"],
      ["backup", "spare"],
    ] as const) {
      const [row] = await db
        .insert(integrationConnections)
        .values({
          integrationId: INTEGRATION,
          authKey,
          accountId: label,
          orgId: ctx.orgId,
          spaceId: ctx.defaultSpaceId,
          userId: ctx.user.id,
          endUserId: null,
          credentialsEncrypted: encryptCredentialEnvelope({ outputs: { api_key: "k" } }),
          scopesGranted: [],
          label,
        })
        .returning({ id: integrationConnections.id });
      ids.push(row!.id);
    }
    await db.insert(integrationPins).values({
      spaceId: ctx.defaultSpaceId,
      packageId: AGENT,
      integrationId: INTEGRATION,
      userId: null,
      connectionIds: ids,
    });

    const body = (await (await getReadiness()).json()) as ReadinessBody;
    expect(body.blocks_run).toBe(true);
    expect(body.errors.find((e) => e.field === `integrations.${INTEGRATION}`)).toMatchObject({
      code: "auth_serves_no_selected_tool",
      connection_id: ids[1],
    });
    const integ = body.integrations.find((i) => i.integration_package_id === INTEGRATION);
    // The precise cause and the layer that bound the set, straight from the resolver.
    expect(integ!.resolution).toMatchObject({
      source: "admin_pin",
      error_code: "auth_serves_no_selected_tool",
    });
    expect(integ!.resolution.resolved_connection_ids).toEqual(ids);
    // The picker offers what a `must_choose_connection` 409 would: the serving member only.
    expect(integ!.resolution.candidates.map((c) => c.id)).toEqual([ids[0]!]);

    const run = await postRun();
    expect(run.status).toBe(409);
    const problem = (await run.json()) as { errors: Array<{ field: string; code: string }> };
    const item = problem.errors.find((e) => e.field === `integrations.${INTEGRATION}`);
    expect(item!.code).toBe("auth_serves_no_selected_tool");
  });

  it("required, fallback with only a non-serving connection → not_connected, and no candidate", async () => {
    await seedTwoAuthIntegration({ required: true });
    await db.insert(integrationConnections).values({
      integrationId: INTEGRATION,
      authKey: "backup",
      accountId: "spare",
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      endUserId: null,
      credentialsEncrypted: encryptCredentialEnvelope({ outputs: { api_key: "k" } }),
      scopesGranted: [],
      label: "spare",
    });

    const body = (await (await getReadiness()).json()) as ReadinessBody;
    expect(body.blocks_run).toBe(true);
    expect(body.errors.find((e) => e.field === `integrations.${INTEGRATION}`)!.code).toBe(
      "not_connected",
    );
    const integ = body.integrations.find((i) => i.integration_package_id === INTEGRATION);
    expect(integ!.resolution).toMatchObject({ source: null, error_code: "not_connected" });
    expect(integ!.resolution.resolved_connection_ids).toEqual([]);
    // Candidates carry the resolver's serving-auth filter: the `backup` row serves nothing.
    expect(integ!.resolution.candidates).toEqual([]);
  });

  // The agent's own auth_key serving none of its selection is a configuration error, reported
  // as such — not `auth_key_mismatch` against the actor's connection on the serving auth.
  it("agent auth_key serving no selected tool → configuration error (parity)", async () => {
    await seedTwoAuthIntegration({ auth_key: "backup" });
    await db.insert(integrationConnections).values({
      integrationId: INTEGRATION,
      authKey: "primary",
      accountId: "main",
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      endUserId: null,
      credentialsEncrypted: encryptCredentialEnvelope({ outputs: { api_key: "k" } }),
      scopesGranted: [],
      label: "main",
    });

    const body = (await (await getReadiness()).json()) as ReadinessBody;
    expect(body.blocks_run).toBe(true);
    expect(body.errors.find((e) => e.field === `integrations.${INTEGRATION}`)).toMatchObject({
      code: "auth_key_serves_no_selected_tool",
      required_auth_key: "backup",
    });
    const integ = body.integrations.find((i) => i.integration_package_id === INTEGRATION);
    expect(integ!.run_blocking).toBe(true);
    expect(integ!.resolution).toMatchObject({
      source: null,
      error_code: "auth_key_serves_no_selected_tool",
    });

    const run = await postRun();
    expect(run.status).toBe(409);
    const problem = (await run.json()) as { errors: Array<{ field: string; code: string }> };
    const item = problem.errors.find((e) => e.field === `integrations.${INTEGRATION}`);
    expect(item!.code).toBe("auth_key_serves_no_selected_tool");
  });

  // #2043 — the flag is the projection of `additionsOpen`: an admin pin open to additions,
  // and no enforced org default. Rows written straight to the tables: only the flag is judged.
  describe("additional_connections_allowed", () => {
    async function adminPin(allowAdditionalConnections: boolean) {
      await db.insert(integrationPins).values({
        spaceId: ctx.defaultSpaceId,
        packageId: AGENT,
        integrationId: INTEGRATION,
        userId: null,
        connectionIds: [crypto.randomUUID()],
        allowAdditionalConnections,
      });
    }

    async function orgDefault(enforce: boolean) {
      await db.insert(spaceIntegrationDefaults).values({
        spaceId: ctx.defaultSpaceId,
        integrationId: INTEGRATION,
        connectionIds: [crypto.randomUUID()],
        enforce,
      });
    }

    async function allowed(): Promise<boolean> {
      const body = (await (await getReadiness()).json()) as ReadinessBody;
      const integ = body.integrations.find((i) => i.integration_package_id === INTEGRATION);
      return integ!.resolution.additional_connections_allowed;
    }

    beforeEach(async () => {
      await seedAgentWith(buildAgentManifest([INTEGRATION], true));
      await seedIntegration(false);
    });

    it("is true under an open admin pin, alone or beside a soft default", async () => {
      await adminPin(true);
      expect(await allowed()).toBe(true);
      await orgDefault(false);
      expect(await allowed()).toBe(true);
    });

    it("is false with nothing imposed, under a closed admin pin, and under an enforced default", async () => {
      expect(await allowed()).toBe(false);
      await orgDefault(true);
      expect(await allowed()).toBe(false);
      await adminPin(false);
      expect(await allowed()).toBe(false);
    });

    it("is false under an open admin pin when the default is enforced", async () => {
      await adminPin(true);
      await orgDefault(true);
      expect(await allowed()).toBe(false);
    });
  });
});

// #1131 — Google's token endpoint echoes the OIDC scope `email` as
// `https://www.googleapis.com/auth/userinfo.email`. An agent that selects `email`
// requires it raw, so without the catalog alias the connection read as missing
// `email` and every launch 409'd. Uses
// the REAL `@appstrate/gmail-mcp` source manifest, located by name (a version
// bump renames its directory), and the grant Google actually stores.
describe("connection-readiness — Google-echoed `email` scope (#1131)", () => {
  const GMAIL = "@appstrate/gmail-mcp";
  const GMAIL_AGENT = "@rdyorg/gmail-agent";
  const SOURCES_DIR = join(import.meta.dir, "../../../../../scripts/system-packages");
  const GOOGLE_GRANT = [
    "https://www.googleapis.com/auth/userinfo.email",
    "https://www.googleapis.com/auth/gmail.readonly",
    "openid",
  ];

  function loadGmailMcpManifest(): Record<string, unknown> {
    const dirs = readdirSync(SOURCES_DIR).filter((d) =>
      /^integration-gmail-mcp-\d+\.\d+\.\d+$/.test(d),
    );
    if (dirs.length !== 1) throw new Error(`expected one gmail-mcp source, got [${dirs}]`);
    return JSON.parse(readFileSync(join(SOURCES_DIR, dirs[0]!, "manifest.json"), "utf8"));
  }

  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "rdyorg" });
  });

  async function seedGmailAgent(grant: string[]) {
    const manifest = loadGmailMcpManifest();
    await seedPackage({
      id: GMAIL,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: manifest,
    });
    // Published so the run's version freeze judges the pinned manifest, as in prod.
    await seedPublishedVersion(GMAIL, manifest.version as string, { manifest });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, GMAIL);

    await seedAgent({
      id: GMAIL_AGENT,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      draftManifest: {
        name: GMAIL_AGENT,
        version: "1.0.0",
        type: "agent",
        schema_version: "0.2",
        display_name: "Gmail Agent",
        dependencies: { integrations: { [GMAIL]: `^${manifest.version as string}` } },
        integrations_configuration: {
          [GMAIL]: { tools: ["search_threads"], scopes: ["email"] },
        },
      },
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, GMAIL_AGENT);

    await seedGmailConnection("Connexion 1", grant);
  }

  async function seedGmailConnection(label: string, grant: string[]) {
    await db.insert(integrationConnections).values({
      integrationId: GMAIL,
      authKey: "primary",
      accountId: "user@example.com",
      label,
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      endUserId: null,
      credentialsEncrypted: encryptCredentialEnvelope({ outputs: { access_token: "live" } }),
      scopesGranted: grant,
    });
  }

  async function readiness(): Promise<ReadinessBody> {
    const res = await app.request(`/api/agents/${GMAIL_AGENT}/connection-readiness`, {
      method: "GET",
      headers: authHeaders(ctx),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as ReadinessBody;
  }

  function launch() {
    return app.request(`/api/agents/${GMAIL_AGENT}/run?version=draft`, {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
  }

  it("the real Google grant satisfies the agent — readiness clean, launch not 409", async () => {
    await seedGmailAgent(GOOGLE_GRANT);

    const body = await readiness();
    expect(body.errors).toEqual([]);
    expect(body.blocks_run).toBe(false);

    // The launch clears the connection gate and dies at the NEXT one (no model
    // is seeded) — before any run row exists, so nothing races the truncate.
    const res = await launch();
    expect(res.status).not.toBe(409);
    expect(((await res.json()) as { code?: string }).code).toBe("model_not_configured");
  });

  it("still blocks when a real non-email scope is missing (discriminating control)", async () => {
    const readonly = "https://www.googleapis.com/auth/gmail.readonly";
    await seedGmailAgent(GOOGLE_GRANT.filter((s) => s !== readonly));

    const body = await readiness();
    expect(body.blocks_run).toBe(true);
    const err = body.errors.find((e) => e.field === `integrations.${GMAIL}`) as
      { code: string; missing_scopes?: string[]; remedy?: string } | undefined;
    expect(err?.code).toBe("insufficient_scopes");
    // The caller's own connection, bound by no governing layer.
    expect(err?.remedy).toBe("upgrade_or_new");
    // Only the genuinely absent scope — `email` must not ride along.
    expect(err?.missing_scopes).toEqual([readonly]);

    expect((await launch()).status).toBe(409);
  });

  it("ranks the picker's candidates least privilege first, the order the launch's 409 lists them in", async () => {
    // Listed oldest first, the broad one would lead.
    await seedGmailAgent([...GOOGLE_GRANT, "https://www.googleapis.com/auth/gmail.modify"]);
    await seedGmailConnection("Lecture", GOOGLE_GRANT);

    const body = await readiness();
    const { resolution } = body.integrations.find((i) => i.integration_package_id === GMAIL)!;

    expect(resolution.candidates.map((c) => [c.label, c.scope_fit])).toEqual([
      ["Lecture", "exact"],
      ["Connexion 1", "broader"],
    ]);
    // Two own connections of one account: their scopes order them, the caller picks.
    expect(resolution.error_code).toBe("must_choose_connection");
    expect(resolution.resolved_connection_ids).toEqual([]);

    const res = await launch();
    expect(res.status).toBe(409);
    const problem = (await res.json()) as {
      errors: { field: string; code: string; candidate_connections?: { id: string }[] }[];
    };
    const item = problem.errors.find((e) => e.field === `integrations.${GMAIL}`)!;
    expect(item.code).toBe("must_choose_connection");
    expect(item.candidate_connections!.map((c) => c.id)).toEqual(
      resolution.candidates.map((c) => c.id),
    );
  });
});

// An agent that writes no `tools` inherits the integration's `default_tools`, and the inherited
// selection contributes its tools' scopes as a written one does; `"*"` is every `tools_policy`
// entry. The auth's own `required_scopes` are the connect's, not the agent's.
describe("connection-readiness — scopes of an inherited tool selection", () => {
  const WILD = "@rdyorg/wild";

  /** `search` requires `search.read` on an auth whose own `required_scopes` is `base`. */
  function wildManifest(defaultTools?: string[] | "*"): Record<string, unknown> {
    return {
      ...remoteIntegrationManifest({
        name: WILD,
        auths: {
          primary: {
            type: "oauth2",
            authorizationEndpoint: "https://provider.example.com/authorize",
            tokenEndpoint: "https://provider.example.com/token",
            requiredScopes: ["base"],
            scopeCatalog: [
              { value: "base", label: "Base" },
              { value: "search.read", label: "Search" },
              { value: "extra", label: "Extra" },
            ],
          },
        },
        tools_policy: { search: { required_scopes: { primary: ["search.read"] } } },
      }),
      allow_undeclared_tools: true,
      ...(defaultTools !== undefined ? { default_tools: defaultTools } : {}),
    };
  }

  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "rdyorg" });
  });

  /**
   * What readiness, its picker candidate and the launch say of the caller's own connection
   * granted nothing, for an agent configuring the integration with `config` (none when omitted).
   */
  async function verdictOf(opts: {
    defaultTools?: string[] | "*";
    config?: { tools?: string[] | "*"; scopes?: string[] };
    blocked?: string[];
  }) {
    const manifest = wildManifest(opts.defaultTools);
    await seedPackage({
      id: WILD,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      type: "integration",
      draftManifest: manifest,
    });
    // Published so the run's version freeze judges the manifest readiness does.
    await seedPublishedVersion(WILD, "1.0.0", { manifest });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, WILD);
    await seedAgent({
      id: AGENT,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      draftManifest: {
        ...buildAgentManifest([WILD], false),
        ...(opts.config ? { integrations_configuration: { [WILD]: opts.config } } : {}),
      },
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, AGENT);
    await db.insert(integrationConnections).values({
      integrationId: WILD,
      authKey: "primary",
      accountId: "acct-wild",
      label: "Sans scope",
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      endUserId: null,
      credentialsEncrypted: encryptCredentialEnvelope({ outputs: { access_token: "live" } }),
      scopesGranted: [],
    });
    if (opts.blocked) await insertToolBlocks(policyTarget(ctx, WILD), opts.blocked);
    return readVerdict();
  }

  async function readVerdict() {
    const readiness = await app.request(`/api/agents/${AGENT}/connection-readiness`, {
      method: "GET",
      headers: authHeaders(ctx),
    });
    expect(readiness.status).toBe(200);
    const body = (await readiness.json()) as ReadinessBody;
    const err = body.errors.find((e) => e.field === `integrations.${WILD}`);
    const { resolution } = body.integrations.find((i) => i.integration_package_id === WILD)!;
    const launch = await app.request(`/api/agents/${AGENT}/run?version=draft`, {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    return {
      blocksRun: body.blocks_run,
      code: err?.code ?? null,
      missing: err?.missing_scopes ?? [],
      required: err?.required_scopes ?? [],
      candidate: resolution.candidates.map((c) => [c.scope_fit, c.missing_scopes]),
      // The connection gate's 409, else the next gate's refusal (no model is seeded).
      launch: ((await launch.json()) as { code?: string }).code,
    };
  }

  const requiresSearchScope = {
    blocksRun: true,
    code: "insufficient_scopes",
    missing: ["search.read"],
    required: ["search.read"],
    candidate: [["missing", ["search.read"]]],
    launch: "missing_integration_connection",
  };

  it('a written `"*"` requires the scopes of every `tools_policy` entry', async () => {
    expect(await verdictOf({ config: { tools: "*" } })).toEqual(requiresSearchScope);
  });

  it("requires nothing for a tool the space blocks, then its scope once it is unblocked", async () => {
    const blocked = await verdictOf({ config: { tools: ["search"] }, blocked: ["search"] });
    expect(blocked).toMatchObject({ blocksRun: false, code: null, candidate: [["exact", []]] });
    expect(blocked.launch).not.toBe("missing_integration_connection");

    await db.delete(integrationToolBlocks);
    expect(await readVerdict()).toEqual(requiresSearchScope);
  });

  it('an inherited `"*"` requires them too: same readiness, same candidate, same 409', async () => {
    expect(await verdictOf({ defaultTools: "*" })).toEqual(requiresSearchScope);
  });

  it("an inherited array requires its tools' scopes", async () => {
    expect(await verdictOf({ defaultTools: ["search"] })).toEqual(requiresSearchScope);
  });

  it("an inherited array adds its tools' scopes to the agent's explicit scopes", async () => {
    expect(await verdictOf({ defaultTools: ["search"], config: { scopes: ["extra"] } })).toEqual({
      blocksRun: true,
      code: "insufficient_scopes",
      missing: ["search.read", "extra"],
      required: ["search.read", "extra"],
      candidate: [["missing", ["search.read", "extra"]]],
      launch: "missing_integration_connection",
    });
  });

  it("an inherited selection naming no tool that carries a scope requires none", async () => {
    expect(await verdictOf({ defaultTools: ["lookup"] })).toEqual({
      blocksRun: false,
      code: null,
      missing: [],
      required: [],
      candidate: [["exact", []]],
      launch: "model_not_configured",
    });
  });

  it("a written array requires its tools' scopes, whatever the integration defaults to", async () => {
    expect(await verdictOf({ defaultTools: "*", config: { tools: ["search"] } })).toEqual({
      blocksRun: true,
      code: "insufficient_scopes",
      missing: ["search.read"],
      required: ["search.read"],
      candidate: [["missing", ["search.read"]]],
      launch: "missing_integration_connection",
    });
  });
});

describe("connection-readiness — unauthenticated integration (AFPS §7.2)", () => {
  const OPEN = "@rdyorg/open";
  const openManifest = {
    type: "integration",
    schema_version: "0.3",
    name: OPEN,
    version: "1.0.0",
    display_name: "Open",
    source: {
      kind: "remote",
      remote: { url: "https://mcp.example.com/open/mcp", transport: "streamable-http" },
    },
    tools_policy: { search: {} },
  };
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "rdyorg" });
    await seedPackage({
      id: OPEN,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: openManifest,
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, OPEN);
    await seedPublishedVersion(OPEN, "1.0.0", { manifest: openManifest });
    await seedPackage({
      id: INTEGRATION,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: buildIntegrationManifest(INTEGRATION, false),
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, INTEGRATION);
    await seedAgent({
      id: AGENT,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      draftManifest: {
        name: AGENT,
        version: "1.0.0",
        type: "agent",
        schema_version: "0.2",
        display_name: "Readiness Agent",
        dependencies: { integrations: { [OPEN]: "^1.0.0", [INTEGRATION]: "^1.0.0" } },
        integrations_configuration: {
          [OPEN]: { tools: ["search"], required: true },
          [INTEGRATION]: { tools: ["search"], required: true },
        },
      },
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, AGENT);
  });

  it("asks no connection of it, required or not, while its authenticated sibling blocks", async () => {
    const res = await app.request(`/api/agents/${AGENT}/connection-readiness`, {
      headers: authHeaders(ctx),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      errors: Array<{ field: string }>;
      integrations: Array<{
        integration_package_id: string;
        run_blocking: boolean;
        inert: boolean;
        connection_required: boolean;
      }>;
    };
    expect(body.errors.map((e) => e.field)).toEqual([`integrations.${INTEGRATION}`]);
    const open = body.integrations.find((i) => i.integration_package_id === OPEN)!;
    expect(open).toMatchObject({ run_blocking: false, inert: false, connection_required: false });
    const sibling = body.integrations.find((i) => i.integration_package_id === INTEGRATION)!;
    expect(sibling.connection_required).toBe(true);
  });

  /** The agent saved before the integration lost its auths: the write gate never saw it. */
  async function configureOpenOnly(config: Record<string, unknown>) {
    await db
      .update(packages)
      .set({
        draftManifest: {
          name: AGENT,
          version: "1.0.0",
          type: "agent",
          schema_version: "0.2",
          display_name: "Readiness Agent",
          dependencies: { integrations: { [OPEN]: "^1.0.0" } },
          integrations_configuration: { [OPEN]: config },
        },
      })
      .where(eq(packages.id, AGENT));
  }

  async function readiness(): Promise<ReadinessBody> {
    const res = await app.request(`/api/agents/${AGENT}/connection-readiness`, {
      headers: authHeaders(ctx),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as ReadinessBody;
  }

  async function runStatus(): Promise<number> {
    const run = await app.request(`/api/agents/${AGENT}/run?version=draft`, {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    return run.status;
  }

  it("refuses an auth_key on it (AFPS §4.4): readiness blocks and the run 409s", async () => {
    await configureOpenOnly({ tools: ["search"], auth_key: "oauth" });
    const body = await readiness();
    expect(body.blocks_run).toBe(true);
    expect(body.errors).toEqual([
      expect.objectContaining({
        field: `integrations.${OPEN}`,
        code: "auth_key_on_unauthenticated_integration",
        required_auth_key: "oauth",
      }),
    ]);
    expect(await runStatus()).toBe(409);
  });

  it("refuses an auth_key that is its whole configuration", async () => {
    await configureOpenOnly({ auth_key: "oauth" });
    const body = await readiness();
    expect(body.blocks_run).toBe(true);
    expect(body.errors.map((e) => e.code)).toEqual(["auth_key_on_unauthenticated_integration"]);
    expect(await runStatus()).toBe(409);
  });

  it("reports no pin left over from an authenticated version", async () => {
    await db.insert(integrationPins).values({
      spaceId: ctx.defaultSpaceId,
      packageId: AGENT,
      integrationId: OPEN,
      userId: null,
      connectionIds: [crypto.randomUUID()],
      allowAdditionalConnections: true,
    });
    const open = (await readiness()).integrations.find((i) => i.integration_package_id === OPEN)!;
    expect(open.resolution).toMatchObject({
      admin_pinned_connection_ids: null,
      additional_connections_allowed: false,
      resolved_connection_ids: [],
      candidates: [],
    });
  });

  it("without auth_key, asks nothing even when required", async () => {
    await configureOpenOnly({ tools: ["search"], required: true });
    const body = await readiness();
    expect(body.blocks_run).toBe(false);
    expect(body.errors).toEqual([]);
  });
});

describe("connection-readiness — an integration whose connection is optional", () => {
  const OPTIONAL = "@rdyorg/browse";
  const optionalManifest = {
    type: "integration",
    schema_version: "0.3",
    name: OPTIONAL,
    version: "1.0.0",
    display_name: "Browse",
    source: {
      kind: "remote",
      remote: { url: "https://mcp.example.com/browse/mcp", transport: "streamable-http" },
    },
    auths: {
      oauth: {
        type: "oauth2",
        authorization_endpoint: "https://idp.example.com/authorize",
        token_endpoint: "https://idp.example.com/token",
        authorized_uris: ["https://mcp.example.com/**"],
        delivery: {
          http: {
            in: "header",
            name: "Authorization",
            prefix: "Bearer ",
            value: "{$credential.access_token}",
          },
        },
        _meta: { "dev.appstrate/auth": { required: false } },
      },
    },
    tools_policy: { read: {}, operate: { required_scopes: { oauth: ["browsers:operate"] } } },
    _meta: { "dev.appstrate/connection": { requirement: "optional" } },
  };
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "rdyorg" });
    await seedPackage({
      id: OPTIONAL,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: optionalManifest,
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, OPTIONAL);
    await seedPublishedVersion(OPTIONAL, "1.0.0", { manifest: optionalManifest });
    await seedAgent({
      id: AGENT,
      homeSpaceId: ctx.defaultSpaceId,
      orgId: ctx.orgId,
      createdBy: ctx.user.id,
      draftManifest: {
        name: AGENT,
        version: "1.0.0",
        type: "agent",
        schema_version: "0.2",
        display_name: "Readiness Agent",
        dependencies: { integrations: { [OPTIONAL]: "^1.0.0" } },
        integrations_configuration: { [OPTIONAL]: { tools: ["read", "operate"], required: true } },
      },
    });
    await activatePackage({ orgId: ctx.orgId, spaceId: ctx.defaultSpaceId }, AGENT);
  });

  async function readiness() {
    const res = await app.request(`/api/agents/${AGENT}/connection-readiness`, {
      headers: authHeaders(ctx),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as ReadinessBody & {
      integrations: Array<{ connection_required: boolean }>;
    };
  }

  async function launch() {
    const run = await app.request(`/api/agents/${AGENT}/run?version=draft`, {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    return { status: run.status, code: ((await run.json()) as { code?: string }).code };
  }

  const agentManifest = async () =>
    (await db.select().from(packages).where(eq(packages.id, AGENT)))[0]!.draftManifest as Record<
      string,
      unknown
    >;

  /** Rewrites the agent's configuration of the integration. */
  const configure = async (config: Record<string, unknown>) =>
    db
      .update(packages)
      .set({
        draftManifest: {
          ...(await agentManifest()),
          integrations_configuration: { [OPTIONAL]: config },
        },
      })
      .where(eq(packages.id, AGENT));

  /**
   * The run's cascade, then the spawn resolver on what it bound and the integrations it serves
   * without a connection, as the kickoff hands them over. `carry: false` withholds that list.
   */
  async function spawn({ carry = true } = {}) {
    const resolution = await resolveConnectionsForRun({
      agentManifest: await agentManifest(),
      packageId: AGENT,
      actor: { type: "user", id: ctx.user.id },
      scope: { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId },
    });
    const resolved = Object.keys(resolution.resolved).length > 0 ? resolution.resolved : null;
    return {
      resolution,
      ...(await resolveIntegrationSpawns({
        spaceId: ctx.defaultSpaceId,
        actor: { type: "user", id: ctx.user.id },
        agentManifest: await agentManifest(),
        resolvedConnections: resolved,
        ...(carry
          ? {
              servedWithoutConnection: resolution.servedWithoutConnection.map(
                (item) => item.integrationId,
              ),
            }
          : {}),
      })),
    };
  }

  /** One of the actor's own connections of the integration, on its `oauth` auth. */
  const seedOwnConnection = async (accountId: string) =>
    (
      await db
        .insert(integrationConnections)
        .values({
          integrationId: OPTIONAL,
          authKey: "oauth",
          accountId,
          label: accountId,
          orgId: ctx.orgId,
          spaceId: ctx.defaultSpaceId,
          userId: ctx.user.id,
          credentialsEncrypted: encryptCredentialEnvelope({ outputs: { access_token: "t" } }),
          scopesGranted: ["browsers:operate"],
        })
        .returning({ id: integrationConnections.id })
    )[0]!.id;

  it("serves it without a connection when nothing is in reach, required or not: the run starts without one", async () => {
    const body = await readiness();
    expect(body.blocks_run).toBe(false);
    expect(body.errors).toEqual([]);
    // It binds connections like any other: the outcome is the resolution's, not this flag's.
    expect(body.integrations[0]).toMatchObject({
      integration_package_id: OPTIONAL,
      run_blocking: false,
      inert: false,
      connection_required: true,
      resolution: {
        source: null,
        error_code: null,
        warning: { code: "integration_served_without_connection" },
        resolved_connection_ids: [],
      },
    });
    // The launch clears the connection gate and dies at the next one (no model is seeded).
    expect(await launch()).toEqual({ status: 400, code: "model_not_configured" });

    // The run's spec carries no connection: the sidecar opens the server injecting nothing, every
    // selected tool offered (the server refuses a call it wants an account for).
    const { resolution, specs, dropped } = await spawn();
    expect(resolution.servedWithoutConnection.map((e) => e.integrationId)).toEqual([OPTIONAL]);
    expect(dropped).toEqual([]);
    expect(specs).toHaveLength(1);
    expect(specs[0]).toMatchObject({ integrationId: OPTIONAL, sourceKind: "remote" });
    expect(specs[0]!.manifest.server).toMatchObject({ url: "https://mcp.example.com/browse/mcp" });
    expect(specs[0]!.connection).toBeUndefined();
    expect(specs[0]!.toolAllowlist).toEqual(["read", "operate"]);
    expect(specs[0]!.hiddenTools ?? []).toEqual([]);
    expect(resolution.warnings).toEqual([
      expect.objectContaining({
        integrationId: OPTIONAL,
        code: "integration_served_without_connection",
        authKey: "oauth",
      }),
    ]);
  });

  it("asks a choice between two of the actor's own connections, as for any integration", async () => {
    const first = await seedOwnConnection("acct-1");
    const second = await seedOwnConnection("acct-2");
    const body = await readiness();
    expect(body.blocks_run).toBe(true);
    expect(body.errors.map((e) => e.code)).toEqual(["must_choose_connection"]);
    expect(body.integrations[0]).toMatchObject({
      connection_required: true,
      run_blocking: true,
      resolution: { source: null, error_code: "must_choose_connection" },
    });
    expect(body.integrations[0]!.resolution.candidates.map((c) => c.id).sort()).toEqual(
      [first, second].sort(),
    );
    expect(await launch()).toEqual({ status: 409, code: "missing_integration_connection" });
  });

  it("serves it whatever the selection, a scope-gated tool or the wildcard", async () => {
    for (const tools of [["operate"], "*"]) {
      await configure({ tools, required: true });
      const body = await readiness();
      expect(body.blocks_run).toBe(false);
      expect(body.integrations[0]!.resolution.warning?.code).toBe(
        "integration_served_without_connection",
      );
      const { specs } = await spawn();
      expect(specs).toHaveLength(1);
      expect(specs[0]!.connection).toBeUndefined();
      expect(specs[0]!.hiddenTools ?? []).toEqual([]);
    }
  });

  it("is a broken snapshot when the kickoff names it neither bound nor served without one", async () => {
    const { specs, dropped } = await spawn({ carry: false });
    expect(specs).toEqual([]);
    expect(dropped).toEqual([
      {
        integrationId: OPTIONAL,
        reason: "resolve_error",
        detail: `integration '${OPTIONAL}' exposes tools but the run's connection snapshot binds no connection to it`,
      },
    ]);
  });

  it("asks a connection of an agent naming the auth (`auth_key`), blocking when required", async () => {
    await configure({ tools: ["read"], auth_key: "oauth", required: true });
    const body = await readiness();
    expect(body.integrations[0]).toMatchObject({
      integration_package_id: OPTIONAL,
      connection_required: true,
      run_blocking: true,
    });
    expect(body.blocks_run).toBe(true);
    expect(body.errors.map((e) => e.code)).toEqual(["not_connected"]);
    expect((await launch()).status).toBe(409);
    const { resolution } = await spawn();
    expect(resolution.servedWithoutConnection).toEqual([]);

    await configure({ tools: ["read"], auth_key: "oauth" });
    const optional = await readiness();
    expect(optional.blocks_run).toBe(false);
    expect(optional.integrations[0]).toMatchObject({ connection_required: true });
  });

  it("an admin pin to no connection still drops it: `[]` binds none", async () => {
    await db.insert(integrationPins).values({
      spaceId: ctx.defaultSpaceId,
      packageId: AGENT,
      integrationId: OPTIONAL,
      userId: null,
      connectionIds: [],
      allowAdditionalConnections: false,
    });
    const body = await readiness();
    expect(body.blocks_run).toBe(true);
    expect(body.errors.map((e) => e.code)).toEqual(["required_integration_unbound"]);
    expect((await launch()).status).toBe(409);

    // Not required: the run starts without it, and the spawn resolver drops it.
    await db
      .update(packages)
      .set({
        draftManifest: {
          name: AGENT,
          version: "1.0.0",
          type: "agent",
          schema_version: "0.2",
          display_name: "Readiness Agent",
          dependencies: { integrations: { [OPTIONAL]: "^1.0.0" } },
          integrations_configuration: { [OPTIONAL]: { tools: ["read"] } },
        },
      })
      .where(eq(packages.id, AGENT));
    const { resolution, specs, dropped } = await spawn();
    expect(resolution.servedWithoutConnection).toEqual([]);
    expect(resolution.warnings.map((w) => w.code)).toEqual(["integration_unbound"]);
    expect(specs).toEqual([]);
    expect(dropped).toEqual([{ integrationId: OPTIONAL, reason: "unbound" }]);
  });

  it("binds a connection in reach: the spec carries it", async () => {
    const id = await seedOwnConnection("acct-1");
    const { resolution, specs } = await spawn();
    expect(resolution.servedWithoutConnection).toEqual([]);
    expect(resolution.resolved[OPTIONAL]!.map((c) => c.connectionId)).toEqual([id]);
    expect(specs[0]!.connection).toBeDefined();
  });
});
