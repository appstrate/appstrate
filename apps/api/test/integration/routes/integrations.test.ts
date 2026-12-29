// SPDX-License-Identifier: Apache-2.0

/**
 * Integration tests for `/api/integrations/*` (INTEGRATIONS_PROPOSAL
 * Phase 1.3 — marketplace UI backend).
 *
 * Covers: list/detail, activate/deactivate, OAuth client CRUD, non-OAuth
 * connect (api_key), connections list/delete, and the OAuth2 initiate
 * happy-path (response shape only — the full IdP token exchange is
 * covered hermetically in `packages/connect/test/integration-oauth.test.ts`).
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll, db } from "../../helpers/db.ts";
import {
  createTestContext,
  authHeaders,
  createTestUser,
  addOrgMember,
  memberContext,
  type TestContext,
} from "../../helpers/auth.ts";
import {
  seedOAuthClient,
  WHOLE_ORG_ACCESS,
  seedOrgOffer,
  seedPackage,
  seedPublishedVersion,
  seedSpace,
  seedUnreachableSpace,
  spaceClientChoice,
} from "../../helpers/seed.ts";
import { seedShares } from "../../helpers/connection-shares.ts";
import { expectRejectedField } from "../../helpers/body-validation.ts";
import {} from "../../helpers/integration-manifests.ts";
import { asc, eq, and } from "drizzle-orm";
import {
  auditEvents,
  integrationConnectionShares,
  integrationConnections,
  integrationOauthClients,
  integrationPins,
  packages,
  spacePackages,
} from "@appstrate/db/schema";
import type { IntegrationManifest } from "@appstrate/core/integration";
import {
  initSystemIntegrations,
  __resetSystemIntegrationsForTest,
} from "../../../src/services/integration-client-registry.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import { withRunToolDescriptions } from "../../../src/services/run-tools-mcp.ts";

const app = getTestApp();

function gmailManifest(name = "@official/gmail"): IntegrationManifest {
  return {
    type: "integration",
    schema_version: "0.1",
    name,
    version: "0.1.0",
    display_name: "Gmail",
    description: "Gmail integration",
    // AFPS: the local server is declared inline on the integration.
    source: {
      kind: "local",
      server: {
        type: "node",
        entry_point: "server/index.js",
        mcp_config: { command: "node", args: ["server/index.js"] },
      },
    },
    // AFPS §4.4 — the tool an agent inherits without an explicit selection.
    // Surfaced by the detail endpoint so an agent-builder sees the default.
    default_tools: ["api_call"],
    auths: {
      api: {
        type: "api_key",
        authorized_uris: ["https://gmail.googleapis.com/**"],
        credentials: { schema: { type: "object", properties: { api_key: { type: "string" } } } },
        delivery: {
          http: {
            in: "header",
            name: "Authorization",
            prefix: "Bearer ",
            value: "{$credential.api_key}",
          },
        },
      },
      google: {
        type: "oauth2",
        authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
        token_endpoint: "https://oauth2.googleapis.com/token",
        required_scopes: ["openid", "email"],
        authorized_uris: ["https://www.googleapis.com/**"],
        delivery: {
          http: {
            in: "header",
            name: "Authorization",
            prefix: "Bearer ",
            value: "{$credential.access_token}",
          },
        },
      },
    },
  } as unknown as IntegrationManifest;
}

/**
 * Remote MCP integration (AFPS `source.kind: "remote"`) mirroring the real
 * `@appstrate/clickup-mcp` / `@appstrate/notion-mcp` connectors: an oauth2 auth
 * that declares an `issuer` (AFPS §7.3 still requires issuer-or-endpoints) but
 * NO pre-registered client. The connect flow discovers the AS (RFC 9728 → RFC
 * 8414) and self-registers via RFC 7591 DCR. The `.invalid` TLD (RFC 6761)
 * guarantees discovery fails fast (NXDOMAIN) so the connect path is exercised
 * without a live authorization server.
 */
function remoteMcpManifest(name = "@myorg/remote-mcp"): IntegrationManifest {
  return {
    type: "integration",
    schema_version: "0.1",
    name,
    version: "1.0.0",
    display_name: "Remote MCP",
    description: "Remote MCP integration with MCP-spec auto-DCR",
    source: {
      kind: "remote",
      remote: { url: "https://mcp.invalid/mcp", transport: "streamable-http" },
    },
    auths: {
      oauth: {
        type: "oauth2",
        issuer: "https://mcp.invalid",
        // Public client (PKCE, no secret) — the MCP-spec norm that marks this
        // auth as client-auto-provisioned (CIMD/DCR).
        token_endpoint_auth_method: "none",
        required_scopes: ["read", "write"],
        authorized_uris: ["https://mcp.invalid/**"],
        delivery: {
          http: {
            in: "header",
            name: "Authorization",
            prefix: "Bearer ",
            value: "{$credential.access_token}",
          },
        },
        _meta: { "dev.appstrate/oauth": { scope_separator: " " } },
      },
      api: {
        type: "api_key",
        authorized_uris: ["https://mcp.invalid/**"],
        credentials: { schema: { type: "object", properties: { api_key: { type: "string" } } } },
        delivery: {
          http: {
            in: "header",
            name: "Authorization",
            prefix: "Bearer ",
            value: "{$credential.api_key}",
          },
        },
      },
    },
  } as unknown as IntegrationManifest;
}

/**
 * `homeSpaceId` is the PLACEMENT, not decoration: a `space_packages` row only
 * speaks for a space the package is placed in, so an integration seeded with
 * no home and activated in a space would read as inactive everywhere.
 */
async function seedIntegration(orgId: string, manifest: IntegrationManifest, homeSpaceId?: string) {
  return seedPackage({
    id: manifest.name,
    orgId,
    type: "integration",
    source: "local",
    draftManifest: manifest,
    ...(homeSpaceId ? { homeSpaceId } : {}),
  });
}

describe("GET /api/integrations", () => {
  let ctx: TestContext;
  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "myorg" });
  });
  afterEach(() => __resetSystemIntegrationsForTest());

  it("returns the org's integrations with `active: false` by default", async () => {
    await seedIntegration(ctx.orgId, gmailManifest("@myorg/gmail"));
    const res = await app.request("/api/integrations", { headers: authHeaders(ctx) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { object: string; data: unknown[]; hasMore: boolean };
    expect(body.object).toBe("list");
    const items = body.data as Array<{ id: string; active: boolean }>;
    const gmail = items.find((i) => i.id === "@myorg/gmail");
    expect(gmail).toBeDefined();
    expect(gmail?.active).toBe(false);
  });

  it("decorates `active: true` when the integration is activated in the space", async () => {
    const pkg = await seedIntegration(ctx.orgId, gmailManifest("@myorg/gmail"), ctx.defaultSpaceId);
    await db.insert(spacePackages).values({
      enabled: true,
      spaceId: ctx.defaultSpaceId,
      packageId: pkg.id,
    });
    const res = await app.request("/api/integrations", { headers: authHeaders(ctx) });
    const body = (await res.json()) as { data: Array<{ id: string; active: boolean }> };
    const gmail = body.data.find((i) => i.id === "@myorg/gmail");
    expect(gmail?.active).toBe(true);
  });

  it("decorates `active: false` for an integration named in SYSTEM_INTEGRATIONS with no install row, `true` through an offer reaching the space", async () => {
    // A SYSTEM_INTEGRATIONS entry only OFFERS an OAuth client an administrator may adopt: it
    // activates nothing.
    await seedIntegration(ctx.orgId, gmailManifest("@myorg/gmail"));
    initSystemIntegrations([
      {
        id: "@myorg/gmail",
        clients: [
          {
            id: "gmail-system",
            auth_key: "google",
            client_id: "sys-client.apps.googleusercontent.com",
            client_secret: "sys-secret",
          },
        ],
      },
    ]);
    const activeOf = async () => {
      const res = await app.request("/api/integrations", { headers: authHeaders(ctx) });
      const body = (await res.json()) as { data: Array<{ id: string; active: boolean }> };
      return body.data.find((i) => i.id === "@myorg/gmail")?.active;
    };
    expect(await activeOf()).toBe(false);
    await seedOrgOffer(ctx.orgId, "@myorg/gmail");
    expect(await activeOf()).toBe(true);
  });

  it("decorates `active: false` when a system integration is explicitly disabled", async () => {
    // Sticky opt-out: a disabled install row wins over an offer reaching every space, and never
    // silently re-activates.
    const pkg = await seedIntegration(ctx.orgId, gmailManifest("@myorg/gmail"));
    await seedOrgOffer(ctx.orgId, "@myorg/gmail");
    initSystemIntegrations([
      {
        id: "@myorg/gmail",
        clients: [
          {
            id: "gmail-system",
            auth_key: "google",
            client_id: "sys-client.apps.googleusercontent.com",
            client_secret: "sys-secret",
          },
        ],
      },
    ]);
    await db.insert(spacePackages).values({
      spaceId: ctx.defaultSpaceId,
      packageId: pkg.id,
      enabled: false,
    });
    const res = await app.request("/api/integrations", { headers: authHeaders(ctx) });
    const body = (await res.json()) as { data: Array<{ id: string; active: boolean }> };
    const gmail = body.data.find((i) => i.id === "@myorg/gmail");
    expect(gmail?.active).toBe(false);
  });

  it("projects only requested fields, dropping the heavy manifest", async () => {
    await seedIntegration(ctx.orgId, gmailManifest("@myorg/gmail"));
    const res = await app.request("/api/integrations?fields=id,source", {
      headers: authHeaders(ctx),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Record<string, unknown>[] };
    const gmail = body.data.find((i) => i.id === "@myorg/gmail");
    expect(gmail).toBeDefined();
    expect(Object.keys(gmail!).sort()).toEqual(["id", "source"]);
    expect(gmail).not.toHaveProperty("manifest");
  });

  it("rejects an unknown field in the selector with 400", async () => {
    await seedIntegration(ctx.orgId, gmailManifest("@myorg/gmail"));
    const res = await app.request("/api/integrations?fields=id,nope", {
      headers: authHeaders(ctx),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code?: string; detail?: string };
    expect(body.code).toBe("invalid_request");
    expect(body.detail).toContain("nope");
  });
});

describe("GET /api/integrations/:packageId", () => {
  let ctx: TestContext;
  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "myorg" });
  });

  it("names the integration by its draft, beside the published manifest connecting reads", async () => {
    await seedIntegration(ctx.orgId, gmailManifest("@myorg/gmail"));
    await seedPublishedVersion("@myorg/gmail", "0.1.0");
    // The author renames and re-icons the draft; no version is published since.
    await db
      .update(packages)
      .set({
        draftManifest: {
          ...gmailManifest("@myorg/gmail"),
          display_name: "Gmail (renamed)",
          icon: "logos:google-gmail",
        },
      })
      .where(eq(packages.id, "@myorg/gmail"));

    const res = await app.request("/api/integrations/@myorg/gmail", { headers: authHeaders(ctx) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      display_name: string;
      icon: string | null;
      manifest: { display_name?: string; icon?: string };
    };
    expect(body.display_name).toBe("Gmail (renamed)");
    expect(body.icon).toBe("logos:google-gmail");
    // Control: the manifest is still the published one, or the two would agree by accident.
    expect(body.manifest.display_name).toBe("Gmail");
    expect(body.manifest.icon).toBeUndefined();
  });

  it("returns the manifest + per-auth status + tool catalog", async () => {
    await seedIntegration(ctx.orgId, gmailManifest("@myorg/gmail"));
    const res = await app.request("/api/integrations/@myorg/gmail", {
      headers: authHeaders(ctx),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      manifest: { name: string };
      auths: Array<{
        auth_key: string;
        type: string;
        connections: unknown[];
        ready: boolean;
        has_oauth_client: boolean;
        client_auto_provisioned: boolean;
      }>;
      tool_catalog: Array<{ name: string; description?: string; policy?: unknown }>;
      default_tools?: string[] | "*";
    };
    expect(body.manifest.name).toBe("@myorg/gmail");
    expect(body.auths).toHaveLength(2);
    const api = body.auths.find((a) => a.auth_key === "api");
    const google = body.auths.find((a) => a.auth_key === "google");
    expect(api?.type).toBe("api_key");
    expect(api?.connections).toHaveLength(0);
    // No connection → not ready (server-authoritative usability flag).
    expect(api?.ready).toBe(false);
    expect(google?.ready).toBe(false);
    expect(api?.has_oauth_client).toBe(false);
    expect(google?.type).toBe("oauth2");
    expect(google?.has_oauth_client).toBe(false);
    // Local-source oauth2 → no auto-provisioning (endpoints are manifest-
    // declared and a client must be pre-registered).
    expect(google?.client_auto_provisioned).toBe(false);
    // The gmail fixture declares no `source.server.tools` → the catalog
    // falls back to the integration's `tools_policy` keys. Shape assertion keeps
    // the contract present without coupling to fixture catalog edits.
    expect(Array.isArray(body.tool_catalog)).toBe(true);
    // AFPS §4.4 — the manifest's declared default_tools is surfaced verbatim
    // so an agent-builder sees what tools it inherits without selecting any.
    expect(body.default_tools).toEqual(["api_call"]);
  });

  it("builds a local integration's tool catalog from its own source.server.tools", async () => {
    const manifest = gmailManifest("@myorg/gmail");
    const source = manifest.source as { server: Record<string, unknown> };
    source.server.tools = [{ name: "search", description: "Search threads" }, { name: "send" }];
    await seedIntegration(ctx.orgId, manifest);
    const res = await app.request("/api/integrations/@myorg/gmail", {
      headers: authHeaders(ctx),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { tool_catalog: unknown[]; tool_snapshot: unknown };
    expect(body.tool_snapshot).toBeNull();
    expect(body.tool_catalog).toEqual([
      {
        name: "search",
        description: "Search threads",
        status: "available",
        organization_status: "available",
        unblocked_status: "available",
        origin: "declared",
        modified: false,
      },
      {
        name: "send",
        status: "available",
        organization_status: "available",
        unblocked_status: "available",
        origin: "declared",
        modified: false,
      },
    ]);
  });

  it("describes each tool of the platform integration, whose server is the platform", async () => {
    const restore = await installRuntimeBoundSystemPackages();
    try {
      const res = await app.request("/api/integrations/@appstrate/platform", {
        headers: authHeaders(ctx),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        tool_catalog: Array<{ name: string; description?: string }>;
      };
      expect(body.tool_catalog.map((tool) => tool.name)).toContain("log");
      for (const tool of body.tool_catalog) expect(tool.description).toBeTruthy();
      // Who picks one of these for an agent reads whom it is given to, or what it makes of a run.
      const told = (name: string) =>
        body.tool_catalog.find((entry) => entry.name === name)!.description;
      expect(told("propose_settings")).toContain("any other agent");
      expect(told("ask_user")).toContain("until then the work waits");
      // And which ones a conversation goes without; the chat has a `start_run` of its own.
      const withoutInChat = body.tool_catalog.filter((tool) =>
        tool.description!.includes("goes without it in a chat conversation"),
      );
      expect(withoutInChat.map((tool) => tool.name).sort()).toEqual([
        "cancel_run",
        "log",
        "notify",
      ]);
    } finally {
      restore();
    }
  });

  it("keeps the description of a catalog entry the run tools do not define", () => {
    const detail = withRunToolDescriptions({
      manifest: { _meta: { "dev.appstrate/platform": {} } },
      tool_catalog: [{ name: "log" }, { name: "elsewhere", description: "Kept as written" }],
    });
    expect(detail.tool_catalog[0]!.description).toBeTruthy();
    expect(detail.tool_catalog[1]!.description).toBe("Kept as written");
  });

  it("lists the platform clients on offer in `system_clients` without making the auth connectable", async () => {
    // A SYSTEM_INTEGRATIONS entry for (integration, auth) is an OFFER: an administrator adopts
    // it. Un-adopted, it is not a client the auth can connect with.
    await seedIntegration(ctx.orgId, gmailManifest("@myorg/gmail"));
    initSystemIntegrations([
      {
        id: "@myorg/gmail",
        clients: [
          {
            id: "gmail-system",
            auth_key: "google",
            client_id: "sys-client.apps.googleusercontent.com",
            client_secret: "sys-secret",
          },
        ],
      },
    ]);
    try {
      const res = await app.request("/api/integrations/@myorg/gmail", {
        headers: authHeaders(ctx),
      });
      expect(res.status).toBe(200);
      const text = await res.text();
      // The real client id (a deployment secret) never reaches the wire, only the ref.
      expect(text).not.toContain("sys-client.apps.googleusercontent.com");
      expect(text).not.toContain("sys-secret");
      const body = JSON.parse(text) as {
        auths: Array<{
          auth_key: string;
          has_oauth_client: boolean;
          client_auto_provisioned: boolean;
          system_clients: Array<{
            system_client_ref: string;
            has_client_secret: boolean;
            token_endpoint_auth_method: string | null;
          }>;
        }>;
      };
      const google = body.auths.find((a) => a.auth_key === "google");
      const api = body.auths.find((a) => a.auth_key === "api");
      expect(google?.system_clients).toEqual([
        {
          system_client_ref: "gmail-system",
          has_client_secret: true,
          token_endpoint_auth_method: null,
        },
      ]);
      // Not connectable until adopted.
      expect(google?.has_oauth_client).toBe(false);
      expect(google?.client_auto_provisioned).toBe(false);
      // The api_key auth carries no client; the platform client targets `google` only.
      expect(api?.system_clients).toEqual([]);
    } finally {
      __resetSystemIntegrationsForTest();
    }
  });

  it("returns 404 for non-existent integration", async () => {
    const res = await app.request("/api/integrations/@myorg/missing", {
      headers: authHeaders(ctx),
    });
    expect(res.status).toBe(404);
  });

  it("refuses a stored manifest whose Authorization prefix is a bare auth scheme", async () => {
    // Deliberately invalid: the shape every manifest stored BEFORE the §7.6
    // prefix gate carries. `seedIntegration` is a raw insert, so this is
    // byte-for-byte what such a row looks like in `packages.draft_manifest`.
    // Every read path re-parses through `integrationManifestSchema`, so the
    // row fails LOUDLY here instead of quietly rendering `BearerTOKEN`
    // upstream.
    const stale = gmailManifest("@myorg/stale-prefix") as unknown as Record<string, unknown>;
    const auths = stale.auths as Record<string, { delivery: { http: { prefix: string } } }>;
    auths.api!.delivery.http.prefix = "Bearer";
    await seedIntegration(ctx.orgId, stale as unknown as IntegrationManifest);

    const res = await app.request("/api/integrations/@myorg/stale-prefix", {
      headers: authHeaders(ctx),
    });
    // 404, not 200: the route maps `invalid_manifest` onto "not found", so a
    // stale row presents as a missing integration rather than a bad prefix.
    expect(res.status).toBe(404);
  });

  it("flags a remote MCP oauth2 auth as client_auto_provisioned", async () => {
    await seedIntegration(ctx.orgId, remoteMcpManifest("@myorg/remote-mcp"));
    const res = await app.request("/api/integrations/@myorg/remote-mcp", {
      headers: authHeaders(ctx),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      auths: Array<{
        auth_key: string;
        type: string;
        has_oauth_client: boolean;
        client_auto_provisioned: boolean;
      }>;
    };
    const oauth = body.auths.find((a) => a.auth_key === "oauth");
    const api = body.auths.find((a) => a.auth_key === "api");
    // oauth2 on a remote MCP integration → client auto-provisioned, connectable
    // without a pre-registered client.
    expect(oauth?.type).toBe("oauth2");
    expect(oauth?.has_oauth_client).toBe(false);
    expect(oauth?.client_auto_provisioned).toBe(true);
    // api_key is not oauth2 → no auto-provisioning (it carries no client at all).
    expect(api?.type).toBe("api_key");
    expect(api?.client_auto_provisioned).toBe(false);
  });

  it("a confidential remote MCP oauth2 is NOT client_auto_provisioned (needs a registered client)", async () => {
    // Mirrors the github-mcp / gmail-mcp connectors: remote source, but a
    // confidential client (`client_secret_post`) with explicit endpoints. Such
    // an auth expects an admin-registered client and must NOT be flagged
    // auto-provisioned just because the source is remote.
    const confidentialRemote = {
      type: "integration",
      schema_version: "0.1",
      name: "@myorg/remote-confidential",
      version: "1.0.0",
      display_name: "Remote confidential",
      source: {
        kind: "remote",
        remote: { url: "https://mcp.invalid/mcp", transport: "streamable-http" },
      },
      auths: {
        oauth: {
          type: "oauth2",
          authorization_endpoint: "https://mcp.invalid/oauth/authorize",
          token_endpoint: "https://mcp.invalid/oauth/token",
          token_endpoint_auth_method: "client_secret_post",
          required_scopes: ["read"],
          authorized_uris: ["https://mcp.invalid/**"],
          delivery: {
            http: {
              in: "header",
              name: "Authorization",
              prefix: "Bearer ",
              value: "{$credential.access_token}",
            },
          },
        },
      },
    } as unknown as IntegrationManifest;
    await seedIntegration(ctx.orgId, confidentialRemote);
    const res = await app.request("/api/integrations/@myorg/remote-confidential", {
      headers: authHeaders(ctx),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      auths: Array<{ auth_key: string; client_auto_provisioned: boolean }>;
    };
    const oauth = body.auths.find((a) => a.auth_key === "oauth");
    expect(oauth?.client_auto_provisioned).toBe(false);
  });
});

describe("activation goes through the spaces doors, for an integration like anything else", () => {
  // There is no per-type activation route: activating is one act with one pair
  // of doors, whatever the package type (RBAC spec §6.10). The two behaviours
  // an integration needs — the sticky opt-out and the idempotence — are
  // properties of those doors, and this block pins them there.
  let ctx: TestContext;
  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "myorg" });
  });

  const activate = (packageId: string) =>
    app.request(`/api/spaces/${ctx.defaultSpaceId}/packages`, {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ packageId }),
    });

  const deactivate = (packageId: string) =>
    app.request(`/api/spaces/${ctx.defaultSpaceId}/packages/${packageId}`, {
      method: "DELETE",
      headers: authHeaders(ctx),
    });

  const placement = (packageId: string) =>
    db
      .select({ enabled: spacePackages.enabled })
      .from(spacePackages)
      .where(
        and(eq(spacePackages.spaceId, ctx.defaultSpaceId), eq(spacePackages.packageId, packageId)),
      );

  it("activates and deactivates the integration in the current space", async () => {
    await seedIntegration(ctx.orgId, gmailManifest("@myorg/gmail"));
    const res = await activate("@myorg/gmail");
    expect(res.status, await res.clone().text()).toBe(201);
    expect(await res.json()).toMatchObject({ object: "space_package", enabled: true });
    expect(await placement("@myorg/gmail")).toEqual([{ enabled: true }]);

    const detail = await app.request("/api/integrations/@myorg/gmail", {
      headers: authHeaders(ctx),
    });
    expect(detail.status).toBe(200);
    expect(await detail.json()).toMatchObject({ active: true });

    const off = await deactivate("@myorg/gmail");
    expect(off.status, await off.clone().text()).toBe(204);
    expect(await off.text()).toBe("");

    const detailAfter = await app.request("/api/integrations/@myorg/gmail", {
      headers: authHeaders(ctx),
    });
    expect(detailAfter.status).toBe(200);
    const detailBody = (await detailAfter.json()) as {
      active: boolean;
      manifest: { name: string };
      auths: unknown[];
      tool_catalog: unknown[];
      allow_undeclared_tools: boolean;
    };
    expect(detailBody.active).toBe(false);
    expect(detailBody.manifest.name).toBe("@myorg/gmail");
    expect(Array.isArray(detailBody.auths)).toBe(true);
    expect(Array.isArray(detailBody.tool_catalog)).toBe(true);
    expect(typeof detailBody.allow_undeclared_tools).toBe("boolean");
    // The row survives, flagged disabled — this is the sticky opt-out, not a
    // delete (deleting would let a system integration re-trigger auto-active).
    expect(await placement("@myorg/gmail")).toEqual([{ enabled: false }]);
  });

  it("is idempotent on repeat activation — 201 then 200, one row", async () => {
    await seedIntegration(ctx.orgId, gmailManifest("@myorg/gmail"));
    const first = await activate("@myorg/gmail");
    expect(first.status, await first.clone().text()).toBe(201);
    const dup = await activate("@myorg/gmail");
    expect(dup.status, await dup.clone().text()).toBe(200);
    expect(await placement("@myorg/gmail")).toEqual([{ enabled: true }]);
  });

  it("reactivates a deactivated integration (opt-out cleared)", async () => {
    await seedIntegration(ctx.orgId, gmailManifest("@myorg/gmail"));
    expect((await activate("@myorg/gmail")).status).toBe(201);
    expect((await deactivate("@myorg/gmail")).status).toBe(204);
    // 201: the status reports what the CALL did, and this one turned the
    // integration back on.
    const back = await activate("@myorg/gmail");
    expect(back.status, await back.clone().text()).toBe(201);
    expect(await placement("@myorg/gmail")).toEqual([{ enabled: true }]);
    const detail = await app.request("/api/integrations/@myorg/gmail", {
      headers: authHeaders(ctx),
    });
    expect(await detail.json()).toMatchObject({ active: true });
  });

  it("materializes the sticky opt-out of an integration the org offers on by default", async () => {
    // The shape an offered integration is in before anybody touches it: active
    // with NO placement row. Deactivating has to WRITE the row that says
    // `false`, or the deployment's default turns it back on at the next run.
    await seedPackage({
      id: "@myorg/homed",
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      homeSpaceId: ctx.defaultSpaceId,
      draftManifest: gmailManifest("@myorg/homed"),
    });
    await seedOrgOffer(ctx.orgId, "@myorg/homed");
    expect(await placement("@myorg/homed")).toEqual([]);
    expect((await deactivate("@myorg/homed")).status).toBe(204);
    expect(await placement("@myorg/homed")).toEqual([{ enabled: false }]);
  });

  it("refuses to switch off a package that is not on and has no row", async () => {
    // An offer nobody took up, or an integration the deployment does not offer:
    // there is nothing to switch off, and writing `enabled: false` would turn a
    // pending offer into a refusal its recipient never made.
    await seedPackage({
      id: "@myorg/unoffered",
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      homeSpaceId: ctx.defaultSpaceId,
      draftManifest: gmailManifest("@myorg/unoffered"),
    });
    expect((await deactivate("@myorg/unoffered")).status).toBe(404);
    expect(await placement("@myorg/unoffered")).toEqual([]);
  });

  it("refuses to deactivate a package the space has no placement for (404)", async () => {
    // The negative control on the deactivate door: it has no `shareBy` escape
    // hatch, so the placement rule is the whole answer. A package homed in
    // ANOTHER space and offered to nobody is not placed here, and the id is
    // not confirmed to exist.
    const other = await seedSpace({ orgId: ctx.orgId, name: "Other" });
    await seedPackage({
      id: "@myorg/elsewhere",
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      homeSpaceId: other.id,
      draftManifest: gmailManifest("@myorg/elsewhere"),
    });
    expect((await deactivate("@myorg/elsewhere")).status).toBe(404);
    expect(await placement("@myorg/elsewhere")).toEqual([]);
  });
});

describe("api_key connection flow", () => {
  let ctx: TestContext;
  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "myorg" });
    await seedIntegration(ctx.orgId, gmailManifest("@myorg/gmail"));
  });

  it("stores an api_key connection and surfaces it on GET /:packageId/connections", async () => {
    const post = await app.request("/api/integrations/@myorg/gmail/auths/api/connect/fields", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ credentials: { api_key: "AKIA-SECRET" } }),
    });
    expect(post.status).toBe(200);
    const conn = (await post.json()) as { id: string; auth_key: string; account_id: string };
    expect(conn.auth_key).toBe("api");
    // No identity extraction declared → account_id falls back to "default"
    expect(conn.account_id).toBe("default");

    const list = await app.request("/api/integrations/@myorg/gmail/connections", {
      headers: authHeaders(ctx),
    });
    const body = (await list.json()) as { data: Array<{ id: string }> };
    expect(body.data.map((c) => c.id)).toContain(conn.id);

    // Destructive delete moved to /me/connections/:id (single owner-scoped
    // entry point). The legacy
    // /integrations/:packageId/connections/:id route was removed in lockstep.
    const del = await app.request(`/api/me/connections/${conn.id}`, {
      method: "DELETE",
      headers: authHeaders(ctx),
    });
    expect(del.status).toBe(204);
    const after = await db
      .select()
      .from(integrationConnections)
      .where(eq(integrationConnections.id, conn.id));
    expect(after).toHaveLength(0);
  });

  it("preserves a key-only connection on an unverifiable renewal and allows a new connection", async () => {
    const first = await app.request("/api/integrations/@myorg/gmail/auths/api/connect/fields", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ credentials: { api_key: "AKIA-FIRST" } }),
    });
    expect(first.status).toBe(200);
    const created = (await first.json()) as { id: string };

    const [before] = await db
      .select()
      .from(integrationConnections)
      .where(eq(integrationConnections.id, created.id));
    const renew = await app.request("/api/integrations/@myorg/gmail/auths/api/connect/fields", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({
        credentials: { api_key: "AKIA-RENEWED" },
        connection_id: created.id,
      }),
    });
    expect(renew.status).toBe(409);
    expect(await renew.json()).toMatchObject({ code: "identity_mismatch" });
    const [unchanged] = await db
      .select()
      .from(integrationConnections)
      .where(eq(integrationConnections.id, created.id));
    expect(unchanged).toEqual(before);
    const replacement = await app.request(
      "/api/integrations/@myorg/gmail/auths/api/connect/fields",
      {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({ credentials: { api_key: "AKIA-RENEWED" } }),
      },
    );
    expect(replacement.status).toBe(200);
    expect(((await replacement.json()) as { id: string }).id).not.toBe(created.id);
  });

  it("rejects api_key flow against an oauth2 auth (400)", async () => {
    const res = await app.request("/api/integrations/@myorg/gmail/auths/google/connect/fields", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ credentials: { foo: "bar" } }),
    });
    expect(res.status).toBe(400);
  });

  it("rejects an empty credentials payload (400)", async () => {
    const res = await app.request("/api/integrations/@myorg/gmail/auths/api/connect/fields", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ credentials: {} }),
    });
    expect(res.status).toBe(400);
  });
});

describe("api_key credentials schema validation (delivery.http silent-no-op guard)", () => {
  let ctx: TestContext;

  // A manifest whose api_key auth declares `required: ["api_key"]` — the shape
  // the silent-no-op bug needs to be caught (key-casing mismatch leaves the
  // required field absent, so `delivery.http` injection resolves to "").
  function strictManifest(name = "@myorg/strict"): IntegrationManifest {
    const m = gmailManifest(name);
    m.auths!.api!.credentials = {
      schema: {
        type: "object",
        required: ["api_key"],
        properties: { api_key: { type: "string" } },
      },
    };
    return m;
  }

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "myorg" });
    await seedIntegration(ctx.orgId, strictManifest("@myorg/strict"));
  });

  it("rejects a wrong-cased credential key that misses the required field (400)", async () => {
    const res = await app.request("/api/integrations/@myorg/strict/auths/api/connect/fields", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      // `apiKey` (camelCase) instead of the declared `api_key` (snake_case):
      // would otherwise persist a healthy-looking connection whose injection
      // silently no-ops at runtime.
      body: JSON.stringify({ credentials: { apiKey: "AKIA-SECRET" } }),
    });
    expect(res.status).toBe(400);
    // Nothing persisted.
    const rows = await db
      .select()
      .from(integrationConnections)
      .where(eq(integrationConnections.integrationId, "@myorg/strict"));
    expect(rows).toHaveLength(0);
  });

  it("accepts the correctly-cased credential key (200)", async () => {
    const res = await app.request("/api/integrations/@myorg/strict/auths/api/connect/fields", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ credentials: { api_key: "AKIA-SECRET" } }),
    });
    expect(res.status).toBe(200);
  });
});

// #1627 — a templated `authorized_uris` entry must render with the submitted fields.
describe("connect/fields — templated authorized_uris render at connect time", () => {
  let ctx: TestContext;

  function templatedManifest(name: string, authorizedUris: string[]): IntegrationManifest {
    const m = gmailManifest(name);
    m.auths!.api!.authorized_uris = authorizedUris;
    m.auths!.api!.credentials = {
      schema: {
        type: "object",
        required: ["api_key", "site_url"],
        properties: { api_key: { type: "string" }, site_url: { type: "string" } },
      },
    };
    return m;
  }

  const connect = (name: string, siteUrl: string) =>
    app.request(`/api/integrations/${name}/auths/api/connect/fields`, {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ credentials: { api_key: "AKIA-SECRET", site_url: siteUrl } }),
    });

  const rowsOf = (name: string) =>
    db.select().from(integrationConnections).where(eq(integrationConnections.integrationId, name));

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "myorg" });
    await seedIntegration(ctx.orgId, templatedManifest("@myorg/wp", ["{$credential.site_url}/**"]));
    await seedIntegration(ctx.orgId, templatedManifest("@myorg/hook", ["{$credential.site_url}"]));
    await seedIntegration(
      ctx.orgId,
      templatedManifest("@myorg/plain", ["https://api.example.com/**"]),
    );
  });

  for (const bad of ["mysite.com", "https://mysite.com/?page=1", "https://user@mysite.com"]) {
    it(`refuses ${JSON.stringify(bad)} with a field-level 400 that does not echo it`, async () => {
      const res = await connect("@myorg/wp", bad);
      expect(res.status).toBe(400);
      const text = await res.text();
      expect(text).not.toContain(bad);
      const problem = JSON.parse(text) as {
        code: string;
        detail: string;
        errors: { field: string; code: string; title: string; message: string }[];
      };
      expect(problem.code).toBe("validation_failed");
      expect(problem.errors).toEqual([
        {
          field: "credentials.site_url",
          code: "unrenderable_authorized_uri",
          title: "Invalid Connection Field",
          message: expect.stringContaining("absolute http:// or https:// URL"),
        },
      ]);
      expect(problem.detail).toContain("credentials.site_url");
      expect(await rowsOf("@myorg/wp")).toHaveLength(0);
    });
  }

  // Not a local runner's rule alone: every `api_call` to such a host answers `blocked_target`, the
  // operator's allowlist notwithstanding (`credential-proxy-injection.test.ts`).
  for (const [entry, bad] of [
    ["{$credential.site_url}/**", "http://192.168.1.10:8080"],
    ["{$credential.site_url}", "https://127.0.0.1/hook?key=k"],
  ] as const) {
    it(`refuses a private host in ${entry} for an integration without a server`, async () => {
      const id = "@myorg/api-only";
      await seedIntegration(ctx.orgId, {
        ...templatedManifest(id, [entry]),
        source: { kind: "none" },
        default_tools: undefined,
      });
      const res = await connect(id, bad);
      expect(res.status).toBe(400);
      const text = await res.text();
      expect(text).not.toContain(new URL(bad).hostname);
      expect((JSON.parse(text) as { errors: unknown }).errors).toEqual([
        {
          field: "credentials.site_url",
          code: "egress_blocked",
          title: "Invalid Connection Field",
          message: expect.stringMatching(/^must name a public host/),
        },
      ]);
      expect(await rowsOf(id)).toHaveLength(0);
    });
  }

  it("accepts a URL that renders", async () => {
    expect((await connect("@myorg/wp", "https://mysite.com/blog")).status).toBe(200);
    expect(await rowsOf("@myorg/wp")).toHaveLength(1);
  });

  it("accepts a query string in the bare form only", async () => {
    const hook = "https://chat.example.com/v1/spaces/S/messages?key=k&token=t";
    expect((await connect("@myorg/hook", hook)).status).toBe(200);
    expect((await connect("@myorg/wp", hook)).status).toBe(400);
  });

  it("leaves an untemplated allowlist unaffected", async () => {
    expect((await connect("@myorg/plain", "mysite.com")).status).toBe(200);
  });
});

// R8b — importConnectionSchema accepts JSON-typed credentials (not string-only)
describe("importConnectionSchema — non-string credential values (R8b)", () => {
  let ctx: TestContext;

  /**
   * A manifest whose api_key auth accepts a numeric `port`, a boolean `tls`,
   * and an object `metadata` alongside the string `api_key`. JSON Schema
   * 2020-12 §7.5 permits any JSON type for credential values; the route-layer
   * Zod schema must not narrow to `Record<string, string>`.
   */
  function mixedTypeManifest(name = "@myorg/mixed"): IntegrationManifest {
    return {
      type: "integration",
      schema_version: "0.1",
      name,
      version: "0.1.0",
      display_name: "Mixed",
      source: {
        kind: "local",
        server: {
          type: "node",
          entry_point: "server/index.js",
          mcp_config: { command: "node", args: ["server/index.js"] },
        },
      },
      auths: {
        api: {
          type: "api_key",
          authorized_uris: ["https://api.example.com/**"],
          credentials: {
            schema: {
              type: "object",
              required: ["api_key"],
              properties: {
                api_key: { type: "string" },
                port: { type: "number" },
                tls: { type: "boolean" },
                metadata: { type: "object" },
              },
            },
          },
          delivery: {
            http: {
              in: "header",
              name: "Authorization",
              prefix: "Bearer ",
              value: "{$credential.api_key}",
            },
          },
        },
      },
    };
  }

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "myorg" });
    await seedIntegration(ctx.orgId, mixedTypeManifest("@myorg/mixed"));
  });

  it("accepts a numeric credential value (Zod no longer narrows to string)", async () => {
    const res = await app.request("/api/integrations/@myorg/mixed/auths/api/connect/fields", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ credentials: { api_key: "AKIA-SECRET", port: 5432 } }),
    });
    expect(res.status).toBe(200);
  });

  it("accepts a boolean credential value", async () => {
    const res = await app.request("/api/integrations/@myorg/mixed/auths/api/connect/fields", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ credentials: { api_key: "AKIA-SECRET", tls: true } }),
    });
    expect(res.status).toBe(200);
  });

  it("accepts an object credential value", async () => {
    const res = await app.request("/api/integrations/@myorg/mixed/auths/api/connect/fields", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({
        credentials: { api_key: "AKIA-SECRET", metadata: { region: "us-east-1" } },
      }),
    });
    expect(res.status).toBe(200);
  });
});

describe("OAuth client CRUD", () => {
  let ctx: TestContext;
  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "myorg" });
    await seedIntegration(ctx.orgId, gmailManifest("@myorg/gmail"));
  });

  /** Register a custom client via the create route; return its id. */
  async function createClient(
    clientId: string,
    clientSecret: string,
  ): Promise<{ status: number; id: string }> {
    const res = await app.request("/api/integrations/@myorg/gmail/auths/google/oauth-clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: clientId, client_secret: clientSecret }),
    });
    const body = res.status === 201 ? ((await res.json()) as { id?: string }) : {};
    return { status: res.status, id: body.id ?? "" };
  }

  interface ClientList {
    data: Array<{ client_ref: string; access: { all_team_spaces: boolean }; client_id: string }>;
    default: { client_ref: string; inherited: boolean } | null;
    org_default_ref: string | null;
  }

  async function listEnvelope(): Promise<ClientList> {
    const res = await app.request("/api/integrations/@myorg/gmail/auths/google/clients", {
      headers: authHeaders(ctx),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as ClientList;
  }

  async function listClients(): Promise<ClientList["data"]> {
    return (await listEnvelope()).data;
  }

  async function setSpaceDefault(clientRef: string): Promise<void> {
    const res = await app.request("/api/integrations/@myorg/gmail/auths/google/default-client", {
      method: "PUT",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ client_ref: clientRef }),
    });
    expect(res.status).toBe(200);
  }

  /** An org-level client flagged the org default, seeded directly; returns its id. */
  function seedOrgDefault(clientId = "org-default"): Promise<string> {
    return seedOAuthClient({
      orgId: ctx.orgId,
      access: WHOLE_ORG_ACCESS,
      integrationId: "@myorg/gmail",
      authKey: "google",
      clientId,
      isDefault: true,
    });
  }

  it("returns 404 listing clients for an unknown integration (no empty-list leak)", async () => {
    const res = await app.request("/api/integrations/@myorg/nonexistent/auths/google/clients", {
      headers: authHeaders(ctx),
    });
    expect(res.status).toBe(404);
  });

  it("creates, lists, rotates, and deletes a custom OAuth client", async () => {
    // Create
    const created = await createClient("abc", "shh");
    expect(created.status).toBe(201);
    expect(created.id).not.toBe("");

    // List — the custom client is present and, alone here, the default.
    const listed = await listEnvelope();
    expect(listed.data.find((c) => !c.access.all_team_spaces)).toMatchObject({ client_id: "abc" });
    expect(listed.default).toEqual({ client_ref: created.id, inherited: true });

    // Rotate the secret by id
    const rotate = await app.request(`/api/integrations/@myorg/gmail/oauth-clients/${created.id}`, {
      method: "PATCH",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ client_secret: "different" }),
    });
    expect(rotate.status).toBe(200);
    // The answer carries the access as the PUT takes it, and the caller's actions.
    const rotated = (await rotate.json()) as Record<string, unknown>;
    expect(rotated).toMatchObject({
      access: { all_team_spaces: false, space_ids: [] },
      allowed_actions: ["edit", "delete", "manage_access"],
    });
    expect(rotated).not.toHaveProperty("all_team_spaces");
    const clients = await listClients();
    expect(clients.find((c) => !c.access.all_team_spaces)?.client_id).toBe("abc");

    // Delete by id
    const del = await app.request(`/api/integrations/@myorg/gmail/oauth-clients/${created.id}`, {
      method: "DELETE",
      headers: authHeaders(ctx),
    });
    expect(del.status).toBe(204);
    const after = await db
      .select()
      .from(integrationOauthClients)
      .where(eq(integrationOauthClients.integrationId, "@myorg/gmail"));
    expect(after).toHaveLength(0);
  });

  it("deleting a client cascades: connections pinned to it are deleted, others survive", async () => {
    // `other`, registered first, is the space's choice: `target` can go.
    const other = await createClient("other", "s2");
    const target = await createClient("target", "s1");

    // Two connections pinned to `target` + one pinned to `other`. The `other`
    // one is the control: it must survive the `target` delete.
    await db.insert(integrationConnections).values([
      {
        integrationId: "@myorg/gmail",
        authKey: "google",
        accountId: "a@x.test",
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        credentialsEncrypted: "enc",
        label: "a@x.test",
        clientRef: target.id,
      },
      {
        integrationId: "@myorg/gmail",
        authKey: "google",
        accountId: "b@x.test",
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        credentialsEncrypted: "enc",
        label: "b@x.test",
        clientRef: target.id,
      },
      {
        integrationId: "@myorg/gmail",
        authKey: "google",
        accountId: "c@x.test",
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        credentialsEncrypted: "enc",
        label: "c@x.test",
        clientRef: other.id,
      },
    ]);

    const del = await app.request(`/api/integrations/@myorg/gmail/oauth-clients/${target.id}`, {
      method: "DELETE",
      headers: authHeaders(ctx),
    });
    expect(del.status).toBe(204);

    const conns = await db
      .select()
      .from(integrationConnections)
      .where(eq(integrationConnections.integrationId, "@myorg/gmail"));
    // The two `target` connections are gone; the `other` one remains.
    expect(conns).toHaveLength(1);
    expect(conns[0]?.clientRef).toBe(other.id);
  });

  it("registers N custom clients; with none chosen there is no default; set-default chooses", async () => {
    const a = await createClient("client-a", "sa");
    const b = await createClient("client-b", "sb");
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);

    const listed = await listEnvelope();
    expect(listed.data.filter((c) => !c.access.all_team_spaces)).toHaveLength(2);
    // Two reach the space and none is chosen: no default.
    expect(listed.default).toBeNull();

    // Promote the second.
    const setDefault = await app.request(
      "/api/integrations/@myorg/gmail/auths/google/default-client",
      {
        method: "PUT",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({ client_ref: b.id }),
      },
    );
    expect(setDefault.status).toBe(200);
    expect(((await setDefault.json()) as ClientList).default).toEqual({
      client_ref: b.id,
      inherited: false,
    });
    expect((await listEnvelope()).default).toEqual({ client_ref: b.id, inherited: false });
    expect(await spaceClientChoice(ctx.defaultSpaceId, "@myorg/gmail", "google")).toBe(b.id);
  });

  it("rejects setting an unknown client_ref as default (400, no silent fallback)", async () => {
    await createClient("client-a", "sa");
    // A well-formed-but-unregistered UUID resolves to neither a custom row nor a
    // system client → the route must 400, never silently keep/clear the default.
    const res = await app.request("/api/integrations/@myorg/gmail/auths/google/default-client", {
      method: "PUT",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ client_ref: "11111111-1111-4111-8111-111111111111" }),
    });
    expect(res.status).toBe(400);
  });

  it("rejects pinning another space's custom client as default (cross-space escalation, 400)", async () => {
    const a = await createClient("client-a", "sa"); // ctx's own client, alone: the default
    // A client owned by a DIFFERENT org/space for the same (global)
    // integration package. Inserted directly so it's genuinely foreign-scoped.
    const otherCtx = await createTestContext({ orgSlug: "other" });
    const [foreign] = await db
      .insert(integrationOauthClients)
      .values({
        orgId: otherCtx.orgId,
        allTeamSpaces: false,
        integrationId: "@myorg/gmail",
        authKey: "google",
        clientId: "foreign",
        clientSecretEncrypted: "enc",
      })
      .returning({ id: integrationOauthClients.id });

    // ctx's space must not be able to pin the foreign-space client as its default —
    // the resolver scopes custom rows to (spaceId, integration, auth).
    const res = await app.request("/api/integrations/@myorg/gmail/auths/google/default-client", {
      method: "PUT",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ client_ref: foreign!.id }),
    });
    expect(res.status).toBe(400);

    // ctx's own default is untouched by the rejected cross-space attempt.
    expect((await listEnvelope()).default).toEqual({ client_ref: a.id, inherited: true });
  });

  it("deleting the client the space chose returns it to inheriting the org default: no promotion of the other", async () => {
    const orgDefault = await seedOrgDefault();
    const a = await createClient("client-a", "sa");
    await createClient("client-b", "sb");
    await setSpaceDefault(a.id);
    expect(await spaceClientChoice(ctx.defaultSpaceId, "@myorg/gmail", "google")).toBe(a.id);
    const del = await app.request(`/api/integrations/@myorg/gmail/oauth-clients/${a.id}`, {
      method: "DELETE",
      headers: authHeaders(ctx),
    });
    expect(del.status).toBe(204);
    const listed = await listEnvelope();
    expect(listed.data.filter((c) => !c.access.all_team_spaces)).toHaveLength(1);
    // The space inherits; the remaining client is not promoted to its choice.
    expect(listed.default).toEqual({ client_ref: orgDefault, inherited: true });
    expect(await spaceClientChoice(ctx.defaultSpaceId, "@myorg/gmail", "google")).toBeUndefined();
  });

  it("lists the default envelope, and PUT default-client with null drops the space's choice", async () => {
    const orgDefault = await seedOrgDefault();
    const a = await createClient("client-a", "sa");
    await setSpaceDefault(a.id);
    expect(await listEnvelope()).toMatchObject({
      default: { client_ref: a.id, inherited: false },
      org_default_ref: orgDefault,
    });
    const res = await app.request("/api/integrations/@myorg/gmail/auths/google/default-client", {
      method: "PUT",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ client_ref: null }),
    });
    expect(res.status).toBe(200);
    const inherited = { client_ref: orgDefault, inherited: true };
    expect(((await res.json()) as ClientList).default).toEqual(inherited);
    expect((await listEnvelope()).default).toEqual(inherited);
    expect(await spaceClientChoice(ctx.defaultSpaceId, "@myorg/gmail", "google")).toBeUndefined();
  });

  // ─── "Public client" is a declaration, never an inference ────────────────
  //
  // The create body used to default `client_secret` to `""`, and the storage
  // encoder read that emptiness as "public". So a POST that declared
  // `client_secret_basic` and forgot the secret returned 201 and stored a
  // PUBLIC client: the admin declared one thing and got its opposite, and the
  // contradiction only surfaced as an HTTP 400 from the provider's token
  // endpoint on the next connect.

  it("refuses a registration with a secret-based method and no client_secret (400)", async () => {
    const res = await app.request("/api/integrations/@myorg/gmail/auths/google/oauth-clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: "abc", token_endpoint_auth_method: "client_secret_basic" }),
    });
    expect(res.status).toBe(400);
    const problem = (await res.json()) as { detail?: string };
    // Actionable in both directions: send the secret, or declare the client public.
    expect(problem.detail).toContain("client_secret is required");
    expect(problem.detail).toContain("token_endpoint_auth_method='none'");
    // Nothing was written — the refusal is not a partial registration.
    const rows = await db
      .select()
      .from(integrationOauthClients)
      .where(eq(integrationOauthClients.integrationId, "@myorg/gmail"));
    expect(rows).toHaveLength(0);
  });

  it("refuses a registration with no method and no client_secret (400)", async () => {
    // No method means "the manifest's method applies" — which for Gmail is a
    // secret-based one. An omitted secret is not a public-client declaration.
    const res = await app.request("/api/integrations/@myorg/gmail/auths/google/oauth-clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: "abc" }),
    });
    expect(res.status).toBe(400);
  });

  it("refuses a registration with an explicitly empty client_secret (400)", async () => {
    const res = await app.request("/api/integrations/@myorg/gmail/auths/google/oauth-clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: "abc", client_secret: "" }),
    });
    expect(res.status).toBe(400);
  });

  it("registers a DECLARED public client with no secret and stores 'none' (201)", async () => {
    const res = await app.request("/api/integrations/@myorg/gmail/auths/google/oauth-clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: "abc", token_endpoint_auth_method: "none" }),
    });
    expect(res.status).toBe(201);
    const [row] = await db
      .select()
      .from(integrationOauthClients)
      .where(eq(integrationOauthClients.integrationId, "@myorg/gmail"));
    expect(row!.tokenEndpointAuthMethod).toBe("none");
    // Public means NO ciphertext at all, not an encrypted empty string.
    expect(row!.clientSecretEncrypted).toBe("");
  });

  it("rotation with an ABSENT client_secret preserves the stored one", async () => {
    const created = await createClient("abc", "shh");
    expect(created.status).toBe(201);
    const before = await db
      .select()
      .from(integrationOauthClients)
      .where(eq(integrationOauthClients.id, created.id));

    const rotate = await app.request(`/api/integrations/@myorg/gmail/oauth-clients/${created.id}`, {
      method: "PATCH",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uri: "https://example.com/cb" }),
    });
    expect(rotate.status).toBe(200);

    const [after] = await db
      .select()
      .from(integrationOauthClients)
      .where(eq(integrationOauthClients.id, created.id));
    expect(after!.clientSecretEncrypted).toBe(before[0]!.clientSecretEncrypted);
    expect(after!.tokenEndpointAuthMethod).toBeNull();
    expect(after!.redirectUri).toBe("https://example.com/cb");
  });

  it("PATCH keeps an absent redirect_uri and clears a null one", async () => {
    const created = await createClient("abc", "shh");
    const patch = (body: Record<string, unknown>) =>
      app.request(`/api/integrations/@myorg/gmail/oauth-clients/${created.id}`, {
        method: "PATCH",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    const redirectUri = async () =>
      (
        await db
          .select({ redirectUri: integrationOauthClients.redirectUri })
          .from(integrationOauthClients)
          .where(eq(integrationOauthClients.id, created.id))
      )[0]!.redirectUri;

    expect((await patch({ redirect_uri: "https://example.com/cb" })).status).toBe(200);
    expect((await patch({ client_secret: "rotated" })).status).toBe(200);
    expect(await redirectUri()).toBe("https://example.com/cb");
    expect((await patch({ redirect_uri: null })).status).toBe(200);
    expect(await redirectUri()).toBeNull();
  });

  it("refuses any client_id in the update body as an unknown key", async () => {
    const created = await createClient("abc", "shh");
    const patch = (body: Record<string, unknown>) =>
      app.request(`/api/integrations/@myorg/gmail/oauth-clients/${created.id}`, {
        method: "PATCH",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

    await expectRejectedField(
      await patch({ client_id: "abc2", client_secret: "new" }),
      "client_id",
    );
    await expectRejectedField(await patch({ client_id: "abc", client_secret: "new" }), "client_id");
    const [row] = await db
      .select()
      .from(integrationOauthClients)
      .where(eq(integrationOauthClients.id, created.id));
    expect(row!.clientId).toBe("abc");
  });

  it("audits create, update and delete with before/after and never the secret", async () => {
    const created = await createClient("abc", "first-secret");
    await app.request(`/api/integrations/@myorg/gmail/oauth-clients/${created.id}`, {
      method: "PATCH",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({
        client_secret: "second-secret",
        redirect_uri: "https://example.com/cb",
      }),
    });
    await app.request(`/api/integrations/@myorg/gmail/oauth-clients/${created.id}`, {
      method: "DELETE",
      headers: authHeaders(ctx),
    });

    const rows = await db.select().from(auditEvents).where(eq(auditEvents.orgId, ctx.orgId));
    const byAction = (action: string) => rows.find((r) => r.action === action);
    const snapshot = {
      clientId: "abc",
      systemClientRef: null,
      tokenEndpointAuthMethod: null,
      hasClientSecret: true,
      registeredIssuer: null,
      registeredTokenOrigin: "https://oauth2.googleapis.com",
    };
    // Create and delete also record the client's reach: its integration's home alone by default.
    const access = {
      allTeamSpaces: false,
      spaceIds: [],
    };
    expect(byAction("integration.oauth_client.created")?.after).toEqual({
      ...snapshot,
      redirectUri: null,
      ...access,
    });
    const updated = byAction("integration.oauth_client.updated");
    expect(updated?.before).toEqual({ ...snapshot, redirectUri: null });
    expect(updated?.after).toEqual({
      ...snapshot,
      redirectUri: "https://example.com/cb",
      clientSecretReplaced: true,
    });
    expect(byAction("integration.oauth_client.deleted")?.before).toEqual({
      ...snapshot,
      redirectUri: "https://example.com/cb",
      ...access,
    });
    // One resource id per client, whatever the action.
    for (const action of ["created", "updated", "deleted"]) {
      expect(byAction(`integration.oauth_client.${action}`)?.resourceId).toBe(
        `@myorg/gmail#google#${created.id}`,
      );
    }
    const serialized = JSON.stringify(rows);
    expect(serialized).not.toContain("first-secret");
    expect(serialized).not.toContain("second-secret");
  });

  it("rotation with an empty client_secret and no public declaration is refused (400)", async () => {
    const created = await createClient("abc", "shh");
    const rotate = await app.request(`/api/integrations/@myorg/gmail/oauth-clients/${created.id}`, {
      method: "PATCH",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ client_secret: "" }),
    });
    expect(rotate.status).toBe(400);
    const problem = (await rotate.json()) as { detail?: string };
    expect(problem.detail).toContain("omit the field entirely to preserve the stored secret");
    // The credential the caller never asked to destroy is still there.
    const [after] = await db
      .select()
      .from(integrationOauthClients)
      .where(eq(integrationOauthClients.id, created.id));
    expect(after!.clientSecretEncrypted.length).toBeGreaterThan(0);
  });

  it("rejects rotating an unknown client id (404)", async () => {
    const res = await app.request(
      "/api/integrations/@myorg/gmail/oauth-clients/11111111-1111-4111-8111-111111111111",
      {
        method: "PATCH",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify({ client_secret: "y" }),
      },
    );
    expect(res.status).toBe(404);
  });

  it("rejects a non-UUID client id on the by-id routes (404)", async () => {
    const res = await app.request("/api/integrations/@myorg/gmail/oauth-clients/not-a-uuid", {
      method: "DELETE",
      headers: authHeaders(ctx),
    });
    expect(res.status).toBe(404);
  });

  it("refuses to register an OAuth client against a non-oauth2 auth (400)", async () => {
    const res = await app.request("/api/integrations/@myorg/gmail/auths/api/oauth-clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: "x", client_secret: "y" }),
    });
    expect(res.status).toBe(400);
  });

  it("refuses a manual client on an auto-provisioned (remote MCP) auth (400)", async () => {
    // The auto-DCR auth's token endpoint only accepts a public client acquired
    // via DCR/CIMD; a hand-entered client_id points at the wrong OAuth server
    // and, once stored, silently disables auto-registration. The create route
    // must reject it (mirrors the UI hiding the form) so the trap can't be
    // created via curl either.
    await seedIntegration(ctx.orgId, remoteMcpManifest("@myorg/remote-mcp"));
    const res = await app.request("/api/integrations/@myorg/remote-mcp/auths/oauth/oauth-clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: "L8NTR0830JX39XG8MWYFZ9ZV0WBARPLR", client_secret: "x" }),
    });
    expect(res.status).toBe(400);
    // Nothing persisted — DCR stays the only path.
    const rows = await db
      .select()
      .from(integrationOauthClients)
      .where(eq(integrationOauthClients.integrationId, "@myorg/remote-mcp"));
    expect(rows).toHaveLength(0);
  });

  it("forbids a non-admin member from persisting an OAuth client secret (403)", async () => {
    // POST .../oauth-clients requires `integrations:install`, which the `member`
    // role does not hold (it only has read/connect/disconnect). Persisting a
    // clientSecret must therefore be admin-gated.
    const member = await createTestUser({ email: "oauth-member@myorg.test" });
    await addOrgMember(ctx.orgId, member.id, "member");
    const memberHeaders = {
      Cookie: member.cookie,
      "X-Org-Id": ctx.orgId,
      "X-Space-Id": ctx.defaultSpaceId,
      "Content-Type": "application/json",
    };
    const res = await app.request("/api/integrations/@myorg/gmail/auths/google/oauth-clients", {
      method: "POST",
      headers: memberHeaders,
      body: JSON.stringify({ client_id: "abc", client_secret: "shh" }),
    });
    expect(res.status).toBe(403);
    // Nothing persisted.
    const rows = await db
      .select()
      .from(integrationOauthClients)
      .where(eq(integrationOauthClients.integrationId, "@myorg/gmail"));
    expect(rows).toHaveLength(0);
  });
});

describe("OAuth2 connect initiate", () => {
  let ctx: TestContext;
  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "myorg" });
    await seedIntegration(ctx.orgId, gmailManifest("@myorg/gmail"));
  });

  it("rejects connect when no OAuth client is registered (409)", async () => {
    const res = await app.request("/api/integrations/@myorg/gmail/auths/google/connect/oauth2", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(409);
  });

  it("remote MCP oauth2 with no pre-registered client takes the auto-DCR path (503 when discovery cannot reach the AS)", async () => {
    // A remote MCP integration self-registers its client at connect time, so
    // connect is attempted even with no pre-registered client (unlike a classic
    // oauth2 auth, which the UI gates earlier). Discovery against the
    // unreachable `.invalid` AS yields no registration_endpoint, so DCR is a
    // best-effort no-op and the flow falls back to the "no client" 409 — never
    // throwing. Exercises the remote auto-DCR branch end-to-end.
    await seedIntegration(ctx.orgId, remoteMcpManifest("@myorg/remote-mcp"));
    const res = await app.request(
      "/api/integrations/@myorg/remote-mcp/auths/oauth/connect/oauth2",
      {
        method: "POST",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: "{}",
      },
    );
    // An unresolvable host may be an outage: a retryable 503, not a "register manually" 403.
    expect(res.status).toBe(503);
    expect(((await res.json()) as { code: string }).code).toBe("authorization_server_unreachable");
  });

  it("returns a PKCE-protected authorize URL after registering OAuth client", async () => {
    // Register OAuth client first
    await app.request("/api/integrations/@myorg/gmail/auths/google/oauth-clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: "abc", client_secret: "shh" }),
    });
    const res = await app.request("/api/integrations/@myorg/gmail/auths/google/connect/oauth2", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { auth_url: string; state: string };
    const url = new URL(body.auth_url);
    expect(url.origin).toBe("https://accounts.google.com");
    expect(url.searchParams.get("client_id")).toBe("abc");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("scope")).toContain("openid");
    expect(body.state).toBeString();
  });

  it("rejects against a non-oauth2 auth (400)", async () => {
    const res = await app.request("/api/integrations/@myorg/gmail/auths/api/connect/oauth2", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(400);
  });
});

describe("GET /api/integrations/callback (public — no session required)", () => {
  beforeEach(async () => {
    await truncateAll();
  });

  it("is reachable without auth and renders popup-close HTML on missing params", async () => {
    // The IdP redirects the browser back to this URL without sending the
    // platform's session cookie reliably (cross-site `SameSite=Lax` may strip
    // it for top-level navigations from third-party origins). The route MUST
    // be in `skipAuth`'s public-paths allowlist; without that the popup is
    // dead-ended on a 401 problem+json instead of closing cleanly.
    const res = await app.request("/api/integrations/callback");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type") ?? "").toContain("text/html");
    const body = await res.text();
    expect(body).toContain("window.close");
  });

  // `integration-oauth-flow.test.ts` covers an error answering a flow in progress.
  it("attributes no error to a provider without the state of a flow in progress", async () => {
    for (const query of ["error=access_denied", "error=access_denied&state=never-stored"]) {
      const res = await app.request(`/api/integrations/callback?${query}`, {
        headers: { "Accept-Language": "en" },
      });
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).toContain("window.close");
      expect(body).toContain("Could not complete the connection");
      expect(body).not.toContain("access_denied");
    }
  });

  it("rejects an unknown/forged state (CSRF guard — state never written to the store)", async () => {
    // The `state` value is the CSRF binding: oauth-state-store.set() at
    // kickoff persists it, get() at callback consumes-once. Replaying a
    // state that was never persisted (or was already consumed) must NOT
    // dispatch token exchange — that's the whole CSRF protection.
    //
    // handleIntegrationOAuthCallback throws OAuthCallbackError("transient")
    // when `store.get(state)` returns null; the route renders the
    // generic "Could not complete the connection" popup HTML (NOT the
    // "expired" variant — that's keyed on `kind === "revoked"`).
    const res = await app.request(
      "/api/integrations/callback?code=any-code&state=forged-state-never-stored",
      { headers: { "Accept-Language": "en" } },
    );
    expect(res.status).toBe(200);
    const body = await res.text();
    // popup HTML is rendered (window.close present), with the generic
    // user-facing transient error — the forged state was REFUSED, not
    // silently exchanged.
    expect(body).toContain("window.close");
    expect(body).toMatch(/Could not complete the connection|try again/i);
    // Sanity foil: a token-exchange success would have shown a clean
    // close with no error text.
    expect(body).not.toContain("access_denied");
    // The page also signals waiting surfaces (chat auth card) so a full-tab
    // failure doesn't leave them spinning: postMessage + BroadcastChannel with
    // the shared message type. (Layer 1 of in-chat OAuth continuation.)
    expect(body).toContain("BroadcastChannel");
    expect(body).toContain("appstrate:integration_connection");
    expect(body).toContain("window.opener");
  });

  it("names the OAuth failure class on the error page (transient exchange failure)", async () => {
    // A forged state never reaches the token endpoint, so there is no provider
    // error code and no HTTP status — the diagnostic suffix is empty and the
    // page stays generic. Pinned as the floor: the suffix must never invent a
    // code for a failure the provider was not even asked about.
    const res = await app.request(
      "/api/integrations/callback?code=any-code&state=forged-state-never-stored",
      { headers: { "Accept-Language": "en" } },
    );
    const body = await res.text();
    expect(body).toMatch(/Could not complete the connection/i);
    expect(body).not.toMatch(/\(HTTP \d+\)/);
    expect(body).not.toMatch(/\(invalid_[a-z]+\)/);
  });

  it("rejects an empty state value (cannot bypass CSRF by omitting state)", async () => {
    // ?code=… without ?state=… — caller is treated as missing-params, not
    // exchanged. The route's pre-handler guard at `if (!code || !state)`
    // is the first line of defence.
    const res = await app.request("/api/integrations/callback?code=any-code&state=", {
      headers: { "Accept-Language": "en" },
    });
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("window.close");
    expect(body).toMatch(/Missing required parameters|try again/i);
  });
});

describe("GET/PUT/DELETE /api/integrations/:packageId/default (org default connection)", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "myorg" });
    await seedIntegration(ctx.orgId, gmailManifest("@myorg/gmail"));
  });

  /** Insert a connection owned by the org owner. `shared` shares it into the default space. */
  async function seedConn(shared: boolean): Promise<string> {
    const [row] = await db
      .insert(integrationConnections)
      .values({
        integrationId: "@myorg/gmail",
        authKey: "google",
        accountId: "acct-1",
        orgId: ctx.orgId,
        spaceId: ctx.defaultSpaceId,
        userId: ctx.user.id,
        credentialsEncrypted: "x",
        scopesGranted: ["openid", "email"],
        label: `Connexion ${crypto.randomUUID().slice(0, 8)}`,
      })
      .returning({ id: integrationConnections.id });
    await seedShares(row!.id, shared ? [ctx.defaultSpaceId] : []);
    return row!.id;
  }

  it("returns 204 when none is set", async () => {
    const res = await app.request("/api/integrations/@myorg/gmail/default", {
      headers: authHeaders(ctx),
    });
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
  });

  it("upserts a soft default and reads it back", async () => {
    const connId = await seedConn(true);
    const put = await app.request("/api/integrations/@myorg/gmail/default", {
      method: "PUT",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ connection_ids: [connId] }),
    });
    expect(put.status).toBe(200);
    const created = (await put.json()) as { connection_ids: string[]; enforce: boolean };
    expect(created.connection_ids).toEqual([connId]);
    expect(created.enforce).toBe(false);

    const get = await app.request("/api/integrations/@myorg/gmail/default", {
      headers: authHeaders(ctx),
    });
    expect(get.status).toBe(200);
    const body = (await get.json()) as { connection_ids: string[]; enforce: boolean };
    expect(body.connection_ids).toEqual([connId]);
  });

  it("upsert replaces the existing default set and honors enforce", async () => {
    const a = await seedConn(true);
    const b = await seedConn(true);
    await app.request("/api/integrations/@myorg/gmail/default", {
      method: "PUT",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ connection_ids: [a] }),
    });
    const put2 = await app.request("/api/integrations/@myorg/gmail/default", {
      method: "PUT",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ connection_ids: [b], enforce: true }),
    });
    expect(put2.status).toBe(200);
    const get = await app.request("/api/integrations/@myorg/gmail/default", {
      headers: authHeaders(ctx),
    });
    const body = (await get.json()) as { connection_ids: string[]; enforce: boolean };
    expect(body.connection_ids).toEqual([b]);
    expect(body.enforce).toBe(true);
  });

  it("audits each default write with the set before and after", async () => {
    const a = await seedConn(true);
    const b = await seedConn(true);
    const write = (method: "PUT" | "DELETE", body?: unknown) =>
      app.request("/api/integrations/@myorg/gmail/default", {
        method,
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    expect((await write("PUT", { connection_ids: [a] })).status).toBe(200);
    expect((await write("PUT", { connection_ids: [b], enforce: true })).status).toBe(200);
    expect((await write("DELETE")).status).toBe(200);

    const rows = await db
      .select({ action: auditEvents.action, before: auditEvents.before, after: auditEvents.after })
      .from(auditEvents)
      .where(eq(auditEvents.resourceType, "integration_org_default"))
      .orderBy(asc(auditEvents.id));
    expect(rows).toEqual([
      {
        action: "integration.org_default.upserted",
        before: null,
        after: { connectionIds: [a], enforce: false, level: "space", memberPinsCleared: [] },
      },
      {
        action: "integration.org_default.upserted",
        before: { connectionIds: [a], enforce: false },
        after: { connectionIds: [b], enforce: true, level: "space", memberPinsCleared: [] },
      },
      {
        action: "integration.org_default.deleted",
        before: { connectionIds: [b], enforce: true },
        after: { level: "space", memberPinsCleared: [] },
      },
    ]);
  });

  it("refuses a connection that is not shared into the space (404)", async () => {
    const connId = await seedConn(false);
    const res = await app.request("/api/integrations/@myorg/gmail/default", {
      method: "PUT",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ connection_ids: [connId] }),
    });
    expect(res.status).toBe(404);
  });

  it("deletes the default", async () => {
    const connId = await seedConn(true);
    await app.request("/api/integrations/@myorg/gmail/default", {
      method: "PUT",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ connection_ids: [connId] }),
    });
    const del = () =>
      app.request("/api/integrations/@myorg/gmail/default", {
        method: "DELETE",
        headers: authHeaders(ctx),
      });
    const removed = await del();
    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({ schedules_disabled_count: 0 });
    const get = await app.request("/api/integrations/@myorg/gmail/default", {
      headers: authHeaders(ctx),
    });
    expect(get.status).toBe(204);
    // Idempotent: nothing left to remove answers the same.
    const again = await del();
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ schedules_disabled_count: 0 });
  });

  it("forbids a non-admin member from setting the default (403)", async () => {
    const connId = await seedConn(true);
    const member = await createTestUser({ email: "member@myorg.test" });
    await addOrgMember(ctx.orgId, member.id, "member");
    const memberHeaders = {
      Cookie: member.cookie,
      "X-Org-Id": ctx.orgId,
      "X-Space-Id": ctx.defaultSpaceId,
      "Content-Type": "application/json",
    };
    const res = await app.request("/api/integrations/@myorg/gmail/default", {
      method: "PUT",
      headers: memberHeaders,
      body: JSON.stringify({ connection_ids: [connId] }),
    });
    expect(res.status).toBe(403);
  });
});

describe("PATCH/PUT/DELETE /api/integrations/:packageId/connections/:connectionId (shares)", () => {
  let ctx: TestContext;
  let spaceB: string;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "myorg" });
    await seedIntegration(ctx.orgId, gmailManifest("@myorg/gmail"), ctx.defaultSpaceId);
    spaceB = (await seedSpace({ orgId: ctx.orgId, name: "B" })).id;
  });

  /** Org-scoped (connected from the default space) unless `spaceId` scopes it to one space. */
  async function seedConn(opts: {
    userId: string;
    sharedSpaceIds?: string[];
    spaceId?: string;
  }): Promise<string> {
    const [row] = await db
      .insert(integrationConnections)
      .values({
        integrationId: "@myorg/gmail",
        authKey: "api",
        accountId: `acct-${crypto.randomUUID().slice(0, 8)}`,
        orgId: ctx.orgId,
        spaceId: opts.spaceId ?? null,
        originSpaceId: opts.spaceId ? null : ctx.defaultSpaceId,
        userId: opts.userId,
        credentialsEncrypted: "x",
        label: `Connexion ${crypto.randomUUID().slice(0, 8)}`,
      })
      .returning({ id: integrationConnections.id });
    await seedShares(row!.id, opts.sharedSpaceIds ?? []);
    return row!.id;
  }

  function patch(headers: Record<string, string>, connectionId: string, body: unknown) {
    return app.request(`/api/integrations/@myorg/gmail/connections/${connectionId}`, {
      method: "PATCH",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  function share(
    method: "PUT" | "DELETE",
    headers: Record<string, string>,
    connectionId: string,
    spaceId: string,
  ) {
    return app.request(
      `/api/integrations/@myorg/gmail/connections/${connectionId}/shares/${spaceId}`,
      { method, headers },
    );
  }

  async function sharesOf(connectionId: string): Promise<string[]> {
    const rows = await db
      .select({ spaceId: integrationConnectionShares.spaceId })
      .from(integrationConnectionShares)
      .where(eq(integrationConnectionShares.connectionId, connectionId));
    return rows.map((row) => row.spaceId).toSorted();
  }

  async function shareAudits(connectionId: string) {
    return db
      .select({
        action: auditEvents.action,
        spaceId: auditEvents.spaceId,
        after: auditEvents.after,
      })
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.resourceId, connectionId),
          eq(auditEvents.resourceType, "integration_connection"),
        ),
      )
      .orderBy(asc(auditEvents.id));
  }

  it("the owner's PATCH renames and answers the owner's view of the shares", async () => {
    const id = await seedConn({ userId: ctx.user.id, sharedSpaceIds: [ctx.defaultSpaceId] });

    const res = await patch(authHeaders(ctx), id, { label: "Renamed" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      scope: string;
      label: string;
      shared_here: boolean;
      shared_space_ids: string[];
      access: { all_team_spaces: boolean; space_ids: string[] };
    };
    expect(body).toMatchObject({ scope: "org", label: "Renamed", shared_here: true });
    expect(body.shared_space_ids).toEqual([ctx.defaultSpaceId]);
    expect(body.access).toEqual({ all_team_spaces: false, space_ids: [ctx.defaultSpaceId] });
  });

  it("refuses shared_space_ids on the PATCH: a share is its own sub-resource (400)", async () => {
    const id = await seedConn({ userId: ctx.user.id });

    const res = await patch(authHeaders(ctx), id, { shared_space_ids: [spaceB] });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe("validation_failed");
    expect(await sharesOf(id)).toEqual([]);
  });

  it("PUT …/access replaces the axis and the chosen spaces together (200), audited access_changed; the identical body records nothing", async () => {
    const id = await seedConn({ userId: ctx.user.id });
    const put = (body: unknown) =>
      app.request(`/api/integrations/@myorg/gmail/connections/${id}/access`, {
        method: "PUT",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

    const first = await put({ all_team_spaces: false, space_ids: [spaceB] });
    expect(first.status, await first.clone().text()).toBe(200);
    expect(await first.json()).toEqual({ all_team_spaces: false, space_ids: [spaceB] });
    expect(await sharesOf(id)).toEqual([spaceB]);
    expect((await put({ all_team_spaces: false, space_ids: [spaceB] })).status).toBe(200);
    const changed = (await shareAudits(id)).filter(
      (e) => e.action === "integration.connection.access_changed",
    );
    expect(changed).toHaveLength(1);

    // Leaving the axis keeps exactly the spaces named.
    expect((await put({ all_team_spaces: true, space_ids: [] })).status).toBe(200);
    expect(await sharesOf(id)).toEqual([]);
    expect((await put({ all_team_spaces: false, space_ids: [spaceB] })).status).toBe(200);
    expect(await sharesOf(id)).toEqual([spaceB]);

    // Strict, complete body.
    expect((await put({ all_team_spaces: false })).status).toBe(400);
    expect(
      (await put({ all_team_spaces: false, space_ids: [], personal_spaces: "all" })).status,
    ).toBe(400);
  });

  it("the team axis stands alone: beside a space it is a 400, turned on it clears the shares, and no single space is added or withdrawn under it (409)", async () => {
    const id = await seedConn({ userId: ctx.user.id, sharedSpaceIds: [spaceB] });
    const put = (body: unknown) =>
      app.request(`/api/integrations/@myorg/gmail/connections/${id}/access`, {
        method: "PUT",
        headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    const both = await put({ all_team_spaces: true, space_ids: [spaceB] });
    expect(both.status).toBe(400);
    expect(
      ((await both.json()) as { errors: { field: string }[] }).errors.map((e) => e.field),
    ).toEqual(["space_ids"]);
    expect(await sharesOf(id)).toEqual([spaceB]);

    const on = await put({ all_team_spaces: true, space_ids: [] });
    expect(on.status, await on.clone().text()).toBe(200);
    expect(await sharesOf(id)).toEqual([]);
    for (const method of ["PUT", "DELETE"] as const) {
      const res = await share(method, authHeaders(ctx), id, spaceB);
      expect(res.status).toBe(409);
      expect(((await res.json()) as { code: string }).code).toBe("space_covered_by_axis");
    }
    expect(await sharesOf(id)).toEqual([]);
  });

  it("PUT shares into a space with 204, audited as the access door audits it; a repeat is idempotent", async () => {
    const id = await seedConn({ userId: ctx.user.id });

    expect((await share("PUT", authHeaders(ctx), id, spaceB)).status).toBe(204);
    expect(await sharesOf(id)).toEqual([spaceB]);
    expect((await share("PUT", authHeaders(ctx), id, spaceB)).status).toBe(204);

    const audits = await shareAudits(id);
    expect(audits.map(({ action, spaceId }) => ({ action, spaceId }))).toEqual([
      { action: "integration.connection.access_changed", spaceId: null },
      { action: "integration.connection.space_entered", spaceId: spaceB },
    ]);
    expect(audits[0]!.after).toMatchObject({ enteredSpaceIds: [spaceB], leftSpaceIds: [] });
    expect(audits[1]!.after).toEqual({ spaceId: spaceB });
  });

  it("DELETE withdraws with 204, audited as the access door audits it", async () => {
    const id = await seedConn({
      userId: ctx.user.id,
      sharedSpaceIds: [ctx.defaultSpaceId, spaceB],
    });

    expect((await share("DELETE", authHeaders(ctx), id, ctx.defaultSpaceId)).status).toBe(204);
    expect(await sharesOf(id)).toEqual([spaceB]);
    expect((await share("DELETE", authHeaders(ctx), id, ctx.defaultSpaceId)).status).toBe(204);

    const audits = await shareAudits(id);
    expect(audits.map(({ action, spaceId }) => ({ action, spaceId }))).toEqual([
      { action: "integration.connection.access_changed", spaceId: null },
      { action: "integration.connection.space_left", spaceId: ctx.defaultSpaceId },
    ]);
    expect(audits[0]!.after).toMatchObject({
      leftSpaceIds: [ctx.defaultSpaceId],
      enteredSpaceIds: [],
    });
    expect(audits[1]!.after).toEqual({ spaceId: ctx.defaultSpaceId });
  });

  it("lets a governor withdraw a member's connection from this space only", async () => {
    const member = await memberContext(ctx, "member");
    const id = await seedConn({
      userId: member.user.id,
      sharedSpaceIds: [ctx.defaultSpaceId, spaceB],
    });

    // Another space's share is not the governor's to withdraw, and the row stays reachable here.
    expect((await share("DELETE", authHeaders(ctx), id, spaceB)).status).toBe(403);
    expect((await share("DELETE", authHeaders(ctx), id, ctx.defaultSpaceId)).status).toBe(204);
    expect(await sharesOf(id)).toEqual([spaceB]);
  });

  it("refuses a governor sharing a colleague's connection (403)", async () => {
    const member = await memberContext(ctx, "member");
    const id = await seedConn({ userId: member.user.id, sharedSpaceIds: [ctx.defaultSpaceId] });

    expect((await share("PUT", authHeaders(ctx), id, spaceB)).status).toBe(403);
    expect(await sharesOf(id)).toEqual([ctx.defaultSpaceId]);
  });

  it("refuses a governor renaming an org-scoped connection, allows a space-scoped one (U9)", async () => {
    const member = await memberContext(ctx, "member");
    const orgRow = await seedConn({ userId: member.user.id, sharedSpaceIds: [ctx.defaultSpaceId] });
    const spaceRow = await seedConn({
      userId: member.user.id,
      spaceId: ctx.defaultSpaceId,
      sharedSpaceIds: [ctx.defaultSpaceId],
    });

    expect((await patch(authHeaders(ctx), orgRow, { label: "Renamed" })).status).toBe(403);
    expect((await patch(authHeaders(ctx), spaceRow, { label: "Renamed" })).status).toBe(200);
  });

  it("refuses a target outside the org, or another space for a space-scoped row (400)", async () => {
    const otherOrg = await createTestContext({ orgSlug: "otherorg" });
    const orgRow = await seedConn({ userId: ctx.user.id });
    const spaceRow = await seedConn({ userId: ctx.user.id, spaceId: ctx.defaultSpaceId });

    const outside = await share("PUT", authHeaders(ctx), orgRow, otherOrg.defaultSpaceId);
    expect(outside.status).toBe(400);
    expect(((await outside.json()) as { code: string }).code).toBe("invalid_share_target");
    const foreign = await share("PUT", authHeaders(ctx), spaceRow, spaceB);
    expect(foreign.status).toBe(400);
    expect(await sharesOf(orgRow)).toEqual([]);
    expect(await sharesOf(spaceRow)).toEqual([]);
  });

  it("refuses a team space the owner does not reach (409)", async () => {
    // An org owner/admin reaches every team space, so the owner is a plain member.
    const member = await memberContext(ctx, "member", "builder");
    const id = await seedConn({ userId: member.user.id });
    const closed = (await seedSpace({ orgId: ctx.orgId, name: "Closed", visibility: "private" }))
      .id;

    const res = await share("PUT", authHeaders(member), id, closed);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe("connection_owner_without_access");
    expect(await sharesOf(id)).toEqual([]);
  });

  it("refuses a personal space as a share target (400)", async () => {
    const id = await seedConn({ userId: ctx.user.id });
    const personal = await seedUnreachableSpace(ctx.orgId);

    const res = await share("PUT", authHeaders(ctx), id, personal);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { code: string }).code).toBe("invalid_share_target");
    expect(await sharesOf(id)).toEqual([]);
  });

  it("refuses withdrawing a space whose admin pin names the connection, not another (409)", async () => {
    const id = await seedConn({
      userId: ctx.user.id,
      sharedSpaceIds: [ctx.defaultSpaceId, spaceB],
    });
    await seedPackage({ id: "@myorg/agent", orgId: ctx.orgId, type: "agent", source: "local" });
    await db.insert(integrationPins).values({
      spaceId: ctx.defaultSpaceId,
      packageId: "@myorg/agent",
      integrationId: "@myorg/gmail",
      userId: null,
      connectionIds: [id],
    });

    const locked = await share("DELETE", authHeaders(ctx), id, ctx.defaultSpaceId);
    expect(locked.status).toBe(409);
    expect(await locked.json()).toMatchObject({
      code: "connection_pinned",
      layer: "admin_pin",
      level: "space",
      spaceId: ctx.defaultSpaceId,
      agent_package_id: "@myorg/agent",
    });
    expect((await share("DELETE", authHeaders(ctx), id, spaceB)).status).toBe(204);
    expect(await sharesOf(id)).toEqual([ctx.defaultSpaceId]);
  });

  it("answers 404 for a connection that does not reach this space", async () => {
    const id = await seedConn({ userId: ctx.user.id, spaceId: spaceB });
    expect((await patch(authHeaders(ctx), id, { label: "x" })).status).toBe(404);
    expect((await share("PUT", authHeaders(ctx), id, ctx.defaultSpaceId)).status).toBe(404);
  });

  it("refuses an empty PATCH body (400)", async () => {
    const id = await seedConn({ userId: ctx.user.id });
    expect((await patch(authHeaders(ctx), id, {})).status).toBe(400);
  });
});

describe("multi-client: list + platform-client connect", () => {
  let ctx: TestContext;
  const SYSTEM_ID = "gmail-system";

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "myorg" });
    await seedIntegration(ctx.orgId, gmailManifest("@myorg/gmail"));
    __resetSystemIntegrationsForTest();
  });

  afterEach(() => __resetSystemIntegrationsForTest());

  function seedSystem() {
    initSystemIntegrations([
      {
        id: "@myorg/gmail",
        clients: [
          {
            id: SYSTEM_ID,
            auth_key: "google",
            client_id: "sys-client.apps.googleusercontent.com",
            client_secret: "sys-secret",
          },
        ],
      },
    ]);
  }

  async function listClients() {
    const res = await app.request("/api/integrations/@myorg/gmail/auths/google/clients", {
      headers: authHeaders(ctx),
    });
    return res;
  }

  it("GET clients returns an empty list when nothing is configured", async () => {
    const res = await listClients();
    expect(res.status).toBe(200);
    const body = (await res.json()) as { object: string; data: unknown[] };
    expect(body.object).toBe("list");
    expect(body.data).toEqual([]);
  });

  /** Adopt the platform client at the space tier through the route; returns the created client. */
  async function adopt() {
    const res = await app.request("/api/integrations/@myorg/gmail/auths/google/oauth-clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ system_client_ref: SYSTEM_ID }),
    });
    expect(res.status, await res.clone().text()).toBe(201);
    return (await res.json()) as { id: string; client_id: string };
  }

  it("GET clients lists nothing for a platform client nobody adopted", async () => {
    seedSystem();
    const res = await listClients();
    const body = (await res.json()) as { data: unknown[] };
    expect(body.data).toEqual([]);
  });

  it("GET clients surfaces an adopted platform client as default, with no secret nor real client_id", async () => {
    seedSystem();
    const adopted = await adopt();
    const res = await listClients();
    const body = (await res.json()) as {
      data: Array<{
        client_ref: string;
        access: { all_team_spaces: boolean };
        client_id: string | null;
        client_id_fingerprint: string | null;
        system_client_ref: string | null;
        available: boolean;
      }>;
      default: { client_ref: string; inherited: boolean } | null;
    };
    expect(body.data).toHaveLength(1);
    expect(body.data[0]).toMatchObject({
      client_ref: adopted.id,
      access: { all_team_spaces: false },
      system_client_ref: SYSTEM_ID,
      available: true,
    });
    expect(body.default).toEqual({ client_ref: adopted.id, inherited: true });
    expect(JSON.stringify(body.data)).not.toContain("sys-secret");
    // Neither the secret NOR the real system client_id leaks — an adoption has no
    // `client_id` of its own and carries an opaque `sys_` fingerprint instead.
    expect(JSON.stringify(body.data)).not.toContain("sys-client.apps.googleusercontent.com");
    expect(body.data[0]!.client_id).toBeNull();
    expect(body.data[0]!.client_id_fingerprint).toMatch(/^sys_[0-9a-f]{16}$/);
  });

  it("GET clients lists the custom client + the adoption once an org registers its own app, neither a default until chosen", async () => {
    seedSystem();
    const adopted = await adopt();
    const put = await app.request("/api/integrations/@myorg/gmail/auths/google/oauth-clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: "org-client", client_secret: "org-secret" }),
    });
    expect(put.status).toBe(201);

    const body = (await (await listClients()).json()) as {
      data: Array<{
        client_ref: string;
        access: { all_team_spaces: boolean };
        system_client_ref: string | null;
      }>;
      default: { client_ref: string; inherited: boolean } | null;
    };
    expect(body.data).toHaveLength(2);
    // Both reach their home space only, and none is chosen: no default.
    expect(body.data.every((c) => !c.access.all_team_spaces)).toBe(true);
    expect(body.data.find((c) => c.system_client_ref === SYSTEM_ID)?.client_ref).toBe(adopted.id);
    expect(body.default).toBeNull();
  });

  it("connects with an adopted platform client, authorising with the PLATFORM client_id", async () => {
    seedSystem();
    await adopt();
    const res = await app.request("/api/integrations/@myorg/gmail/auths/google/connect/oauth2", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { auth_url: string; state: string };
    // The authorize URL carries the platform client_id — the shared app.
    expect(body.auth_url).toContain("client_id=sys-client.apps.googleusercontent.com");
    expect(body.state).toBeTruthy();
  });

  it("refuses to connect with a platform client nobody adopted (409, as for no client)", async () => {
    seedSystem();
    const res = await app.request("/api/integrations/@myorg/gmail/auths/google/connect/oauth2", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(409);
  });

  it("connects with the org's custom client by default when one is registered", async () => {
    seedSystem();
    await app.request("/api/integrations/@myorg/gmail/auths/google/oauth-clients", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: "org-client", client_secret: "org-secret" }),
    });
    // No per-connect picker — the first registered client becomes the default; the declared
    // platform client, unadopted, plays no part.
    const res = await app.request("/api/integrations/@myorg/gmail/auths/google/connect/oauth2", {
      method: "POST",
      headers: { ...authHeaders(ctx), "Content-Type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { auth_url: string };
    // Uses the ORG client_id, NOT the platform one.
    expect(body.auth_url).toContain("client_id=org-client");
    expect(body.auth_url).not.toContain("sys-client");
  });
});
