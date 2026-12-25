// SPDX-License-Identifier: Apache-2.0

/**
 * Spawn resolver — `source.kind: "remote"` (Phase 7 Streamable HTTP MCP) and
 * the source-discriminant error guards. A remote integration sets the spec's
 * `sourceKind: "remote"`, emits a server spec of `{ url }` (no
 * `type` sentinel — dispatch keys on `sourceKind`), and deliberately drops
 * `httpDelivery` (the run's loop injects the token directly, no MITM
 * listener). A remote source missing its `source.remote` block yields no
 * spawn.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { integrationConnections } from "@appstrate/db/schema";
import { encryptCredentialEnvelope } from "@appstrate/connect";
import { resolveIntegrationSpawns } from "../../helpers/spawn-resolver.ts";
import { truncateAll, db } from "../../helpers/db.ts";
import { bindAllConnections } from "../../helpers/bound-connections.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import { seedPackage, seedSpacePackage } from "../../helpers/seed.ts";
import {
  remoteIntegrationManifest,
  localIntegrationManifest,
  httpHeaderDelivery,
} from "../../helpers/integration-manifests.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";
import platformManifest from "../../../../../scripts/system-packages/integration-platform-1.3.0/manifest.json";

const INTEG = "@orga/remote-mcp";

function manifest(withRemote = true) {
  return remoteIntegrationManifest({
    name: INTEG,
    version: "0.1.0",
    withRemote,
    url: "https://mcp.example.com/mcp/v1",
    auths: {
      primary: {
        type: "api_key",
        authorizedUris: ["https://mcp.example.com/**"],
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

function agentManifest(): Record<string, unknown> {
  return {
    schema_version: "0.2",
    type: "agent",
    name: "@orga/agent",
    version: "0.1.0",
    display_name: "Agent",
    dependencies: { integrations: { [INTEG]: "^0.1.0" } },
    integrations_configuration: { [INTEG]: { tools: ["search"] } },
  };
}

describe("resolveIntegrationSpawns — remote source", () => {
  let ctx: TestContext;

  async function seed(withRemote: boolean) {
    await seedPackage({
      id: INTEG,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: manifest(withRemote),
    });
    await seedSpacePackage(ctx.defaultSpaceId, INTEG);
    // An api_key connection so resolveDeliveries finds a row and the resolver
    // proceeds to the source-discriminant block.
    await db.insert(integrationConnections).values({
      integrationId: INTEG,
      authKey: "primary",
      accountId: "default",
      label: "default",
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      endUserId: null,
      credentialsEncrypted: encryptCredentialEnvelope({ outputs: { api_key: "k-123" } }),
      identityClaims: {},
      scopesGranted: [],
      needsReconnection: false,
      expiresAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "orga" });
  });

  it("emits sourceKind=remote with a { url } server spec and drops httpDelivery", async () => {
    await seed(true);
    const { specs } = await resolveIntegrationSpawns({
      spaceId: ctx.defaultSpaceId,
      actor: { type: "user", id: ctx.user.id },
      agentManifest: agentManifest(),
      resolvedConnections: await bindAllConnections(INTEG),
    });
    expect(specs.length).toBe(1);
    const spec = specs[0]!;
    expect(spec.sourceKind).toBe("remote");
    expect(spec.manifest.server).toEqual({ url: "https://mcp.example.com/mcp/v1" });
    // Remote HTTP MCP bypasses the per-integration MITM listener.
    expect(spec.httpDelivery).toBeUndefined();
  });

  it("does not start a stored integration on the SSE transport, and says why", async () => {
    const stored = manifest(true);
    (stored.source as { remote: { transport: string } }).remote.transport = "sse";
    await seedPackage({
      id: INTEG,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: stored,
    });
    await seedSpacePackage(ctx.defaultSpaceId, INTEG);
    const { specs, dropped } = await resolveIntegrationSpawns({
      spaceId: ctx.defaultSpaceId,
      actor: { type: "user", id: ctx.user.id },
      agentManifest: agentManifest(),
      // What the launch gate leaves an optional one: bound to none.
      resolvedConnections: { [INTEG]: [] },
    });
    expect(specs).toEqual([]);
    expect(dropped).toEqual([
      {
        integrationId: INTEG,
        reason: "remote_source_invalid",
        detail: "its server uses the SSE transport; only Streamable HTTP is supported",
      },
    ]);
  });

  it("yields no spawn when a remote source omits source.remote.url", async () => {
    await seed(false);
    const { specs } = await resolveIntegrationSpawns({
      spaceId: ctx.defaultSpaceId,
      actor: { type: "user", id: ctx.user.id },
      agentManifest: agentManifest(),
      resolvedConnections: await bindAllConnections(INTEG),
    });
    expect(specs.length).toBe(0);
  });
});

describe("resolveIntegrationSpawns — local source error guards", () => {
  const LOCAL = "@orga/local-integ";
  let ctx: TestContext;

  function localManifest() {
    return localIntegrationManifest({
      name: LOCAL,
      server: { type: "node", entryPoint: "./server.ts", appstrateRuntime: "bun" },
      version: "0.1.0",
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

  function localAgent(): Record<string, unknown> {
    return {
      schema_version: "0.2",
      type: "agent",
      name: "@orga/agent",
      version: "0.1.0",
      display_name: "Agent",
      dependencies: { integrations: { [LOCAL]: "^0.1.0" } },
      integrations_configuration: { [LOCAL]: { tools: ["search"] } },
    };
  }

  async function seedConnection() {
    await db.insert(integrationConnections).values({
      integrationId: LOCAL,
      authKey: "primary",
      accountId: "default",
      label: "default",
      orgId: ctx.orgId,
      spaceId: ctx.defaultSpaceId,
      userId: ctx.user.id,
      endUserId: null,
      credentialsEncrypted: encryptCredentialEnvelope({ outputs: { api_key: "k-123" } }),
      identityClaims: {},
      scopesGranted: [],
      needsReconnection: false,
      expiresAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "orga" });
  });

  it("applies the integration _meta runtime override to the spawn spec server type", async () => {
    await seedPackage({
      id: LOCAL,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: localManifest(),
    });
    await seedSpacePackage(ctx.defaultSpaceId, LOCAL);
    await seedConnection();

    const { specs } = await resolveIntegrationSpawns({
      spaceId: ctx.defaultSpaceId,
      actor: { type: "user", id: ctx.user.id },
      agentManifest: localAgent(),
      resolvedConnections: await bindAllConnections(LOCAL),
      integrationVersions: { [LOCAL]: { source: "version", version: "0.1.0" } },
    });
    expect(specs.length).toBe(1);
    // The bytes are the integration's own, at the version the run froze.
    expect(specs[0]!.manifest.server).toEqual({
      type: "bun",
      entry_point: "./server.ts",
      version: "0.1.0",
    });
  });
});

describe("resolveIntegrationSpawns — unauthenticated integration (AFPS §7.2)", () => {
  const OPEN = "@orga/open-mcp";
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "orga" });
  });

  it("yields exactly one connectionless spec, nothing injected", async () => {
    await seedPackage({
      id: OPEN,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: {
        type: "integration",
        schema_version: "0.3",
        name: OPEN,
        version: "0.1.0",
        display_name: "Open",
        source: {
          kind: "remote",
          remote: { url: "https://mcp.example.com/open/mcp", transport: "streamable-http" },
        },
        tools_policy: { search: {} },
      } as never,
    });
    await seedSpacePackage(ctx.defaultSpaceId, OPEN);

    // The cascade binds nothing for it: the snapshot has no key.
    const { specs, dropped } = await resolveIntegrationSpawns({
      spaceId: ctx.defaultSpaceId,
      actor: { type: "user", id: ctx.user.id },
      agentManifest: {
        schema_version: "0.2",
        type: "agent",
        name: "@orga/agent",
        version: "0.1.0",
        display_name: "Agent",
        dependencies: { integrations: { [OPEN]: "^0.1.0" } },
        integrations_configuration: { [OPEN]: { tools: ["search"], required: true } },
      },
      resolvedConnections: {},
    });
    expect(dropped).toEqual([]);
    expect(specs).toEqual([
      {
        integrationId: OPEN,
        namespace: OPEN,
        sourceKind: "remote",
        manifest: {
          name: OPEN,
          version: "0.1.0",
          server: { url: "https://mcp.example.com/open/mcp" },
        },
        spawnEnv: {},
        toolAllowlist: ["search"],
      },
    ]);
  });
});

describe("resolveIntegrationSpawns — an optional connection served without a credential", () => {
  let ctx: TestContext;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "orga" });
    await seedPackage({
      id: INTEG,
      orgId: ctx.orgId,
      type: "integration",
      source: "local",
      draftManifest: {
        ...manifest(),
        _meta: { "dev.appstrate/connection": { requirement: "optional" } },
      } as never,
    });
    await seedSpacePackage(ctx.defaultSpaceId, INTEG);
  });

  const spawn = (servedWithoutConnection?: string[]) =>
    resolveIntegrationSpawns({
      spaceId: ctx.defaultSpaceId,
      actor: { type: "user", id: ctx.user.id },
      agentManifest: agentManifest(),
      resolvedConnections: {},
      ...(servedWithoutConnection ? { servedWithoutConnection } : {}),
    });

  it("builds one spec with no connection when the kickoff serves it without one", async () => {
    const { specs, dropped } = await spawn([INTEG]);
    expect(dropped).toEqual([]);
    expect(specs).toEqual([
      {
        integrationId: INTEG,
        namespace: INTEG,
        sourceKind: "remote",
        manifest: {
          name: INTEG,
          version: "0.1.0",
          server: { url: "https://mcp.example.com/mcp/v1" },
        },
        spawnEnv: {},
        toolAllowlist: ["search"],
      },
    ]);
  });

  it("builds none when the kickoff neither bound nor served it", async () => {
    const { specs, dropped } = await spawn();
    expect(specs).toEqual([]);
    expect(dropped.map((d) => d.reason)).toEqual(["resolve_error"]);
  });
});

describe("resolveIntegrationSpawns — integration bound to the runtime", () => {
  const PLATFORM = "@appstrate/platform";
  let ctx: TestContext;
  let restore: () => void;

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "orga" });
    restore = await installRuntimeBoundSystemPackages();
  });

  afterEach(() => restore());

  it("emits the platform-endpoint marker in place of the declared URL, active without a space row", async () => {
    const { specs, dropped } = await resolveIntegrationSpawns({
      spaceId: ctx.defaultSpaceId,
      actor: { type: "user", id: ctx.user.id },
      agentManifest: {
        schema_version: "0.2",
        type: "agent",
        name: "@orga/agent",
        version: "0.1.0",
        display_name: "Agent",
        dependencies: { integrations: { [PLATFORM]: "^1.0.0" } },
        integrations_configuration: { [PLATFORM]: { tools: ["log"] } },
      },
      resolvedConnections: {},
    });
    expect(dropped).toEqual([]);
    expect(specs).toEqual([
      {
        integrationId: PLATFORM,
        namespace: PLATFORM,
        sourceKind: "remote",
        manifest: {
          name: PLATFORM,
          version: platformManifest.version,
          server: { platformEndpoint: true },
        },
        spawnEnv: {},
        toolAllowlist: ["log"],
      },
    ]);
  });
});
