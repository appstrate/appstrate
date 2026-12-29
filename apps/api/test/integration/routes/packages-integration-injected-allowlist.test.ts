// SPDX-License-Identifier: Apache-2.0

/**
 * An auth that injects a credential over HTTP must bound its hosts (#1641): every path that
 * writes an integration manifest refuses `allow_all_uris` or a host-unbounded `authorized_uris`
 * entry on it (`CONFIG_BY_TYPE.checkManifest`), and accepts an auth the proxy injects nothing for.
 * The same gate refuses an expression the platform does not evaluate, a `default_tools` entry the
 * platform can prove the integration does not expose (`findUnexposedDefaultTools`), an
 * optional connection the manifest cannot honour (`findInvalidConnectionRequirement`), an unknown
 * `_meta["dev.appstrate/connect"]` key (`findInvalidConnectMeta`), a misdeclared
 * `_meta["dev.appstrate/files"]` (`findInvalidFilesMeta`), a replacement that is not another
 * package (`findInvalidReplacement`) and the SSE transport (`findUnsupportedRemoteTransport`).
 */

import { etagVersion, ifMatch } from "../../helpers/etag.ts";
import { describe, it, expect, beforeEach } from "bun:test";
import { zipSync } from "fflate";
import { eq } from "drizzle-orm";
import { getTestApp } from "../../helpers/app.ts";
import { truncateAll, db } from "../../helpers/db.ts";
import { createTestContext, authHeaders, type TestContext } from "../../helpers/auth.ts";
import { packages, packageVersions } from "@appstrate/db/schema";
import { _resetCacheForTesting as resetEnvCache } from "@appstrate/env";
import type { IntegrationManifest } from "@appstrate/core/integration";
import { asRecord } from "@appstrate/core/safe-json";
import {
  apiIntegrationManifest,
  connectToolBlock,
  envDelivery,
  localIntegrationManifest,
  remoteIntegrationManifest,
} from "../../helpers/integration-manifests.ts";

const app = getTestApp();

const ID = "@alloworg/api";

function manifest(auth: {
  type: "api_key" | "custom";
  authorizedUris?: string[];
  allowAll?: true;
}) {
  return apiIntegrationManifest({
    name: ID,
    auths: {
      api: {
        type: auth.type,
        ...(auth.authorizedUris ? { authorizedUris: auth.authorizedUris } : {}),
        ...(auth.allowAll ? { allowAllUris: true } : {}),
        ...(auth.type === "custom" ? { delivery: envDelivery({ TOKEN: "api_key" }) } : {}),
      },
    },
  }) as unknown as Record<string, unknown>;
}

interface ProblemBody {
  errors?: { field?: string; code?: string }[];
}

async function expectRefused(res: Response, field: string) {
  expect(res.status).toBe(400);
  const body = (await res.json()) as ProblemBody;
  expect(body.errors?.[0]).toMatchObject({ field, code: "invalid_manifest" });
}

let ctx: TestContext;

beforeEach(async () => {
  await truncateAll();
  ctx = await createTestContext({ orgSlug: "alloworg" });
});

function create(m: Record<string, unknown>) {
  return app.request("/api/packages/integrations", {
    method: "POST",
    headers: authHeaders(ctx, { "Content-Type": "application/json" }),
    body: JSON.stringify({ manifest: m }),
  });
}

describe("writing an injecting auth's allowlist", () => {
  it("create refuses allow_all_uris and writes nothing", async () => {
    await expectRefused(
      await create(manifest({ type: "api_key", allowAll: true })),
      "manifest.auths.api.allow_all_uris",
    );
    expect(await db.select({ id: packages.id }).from(packages)).toEqual([]);
  });

  it("create refuses an expression the platform does not evaluate", async () => {
    const m = manifest({ type: "api_key" }) as { auths: { api: { delivery: unknown } } };
    m.auths.api.delivery = { http: { in: "header", name: "X-Key", value: "{$outputs.api_key}" } };
    await expectRefused(await create(m), "manifest.auths.api.delivery.http.value");
  });

  it("create refuses a plain http:// entry, and accepts it for a host the operator designated", async () => {
    const cleartext = manifest({
      type: "api_key",
      authorizedUris: ["https://api.example.com/**", "http://vault.internal/**"],
    });
    await expectRefused(await create(cleartext), "manifest.auths.api.authorized_uris.1");
    expect(await db.select({ id: packages.id }).from(packages)).toEqual([]);

    const previous = process.env.EGRESS_ALLOW_INTERNAL_HOSTS;
    process.env.EGRESS_ALLOW_INTERNAL_HOSTS = "vault.internal";
    resetEnvCache();
    try {
      expect((await create(cleartext)).status).toBe(201);
    } finally {
      if (previous === undefined) delete process.env.EGRESS_ALLOW_INTERNAL_HOSTS;
      else process.env.EGRESS_ALLOW_INTERNAL_HOSTS = previous;
      resetEnvCache();
    }
  });

  it("create accepts allow_all_uris on an auth the proxy injects nothing for", async () => {
    expect((await create(manifest({ type: "custom", allowAll: true }))).status).toBe(201);
  });

  it("draft save refuses a host-unbounded entry and leaves the draft untouched", async () => {
    const created = await create(manifest({ type: "api_key" }));
    expect(created.status).toBe(201);
    const res = await app.request(`/api/packages/integrations/${ID}`, {
      method: "PATCH",
      headers: authHeaders(ctx, {
        "Content-Type": "application/json",
        ...ifMatch(etagVersion(created)),
      }),
      body: JSON.stringify({
        manifest: manifest({ type: "api_key", authorizedUris: ["https://**"] }),
      }),
    });
    await expectRefused(res, "manifest.auths.api.authorized_uris.0");
    const [row] = await db
      .select({ draftManifest: packages.draftManifest })
      .from(packages)
      .where(eq(packages.id, ID));
    expect(row?.draftManifest).toMatchObject({
      auths: { api: { authorized_uris: ["https://api.example.com/**"] } },
    });
  });
});

describe("a default_tools entry the integration provably does not expose", () => {
  const auths = { api: { type: "api_key" as const } };

  async function expectNothingWritten() {
    expect(await db.select({ id: packages.id }).from(packages).where(eq(packages.id, ID))).toEqual(
      [],
    );
  }

  it("refuses a remote default naming a hidden tool, writing nothing", async () => {
    const hidden = {
      ...remoteIntegrationManifest({ name: ID, auths }),
      hidden_tools: ["send"],
      default_tools: ["search", "send"],
    };
    await expectRefused(await create(hidden), "manifest.default_tools");
    await expectNothingWritten();
  });

  it("refuses a remote default naming a tool its tools_policy does not list", async () => {
    const policed = (defaultTools: string[]) => ({
      ...remoteIntegrationManifest({ name: ID, auths, tools_policy: { search: {} } }),
      default_tools: defaultTools,
    });
    const res = await create(policed(["search", "serach"]));
    expect(res.status).toBe(400);
    const body = (await res.json()) as { errors?: Record<string, unknown>[] };
    expect(body.errors).toEqual([
      expect.objectContaining({
        field: "manifest.default_tools",
        code: "invalid_manifest",
        message: 'default_tools contains "serach" which is not a tool this integration exposes',
      }),
    ]);
    await expectNothingWritten();
    expect((await create(policed(["search"]))).status).toBe(201);
  });

  it("accepts any remote default name when the integration declares no tools_policy", async () => {
    const res = await create({
      ...remoteIntegrationManifest({ name: ID, auths }),
      default_tools: ["anything"],
    });
    expect(res.status).toBe(201);
  });

  it("judges a local default against the tools its own server declares: create, import", async () => {
    const local = (defaultTools: string[]) => ({
      ...localIntegrationManifest({
        name: ID,
        server: { tools: [{ name: "search" }, { name: "send" }] },
        auths,
      }),
      default_tools: defaultTools,
    });
    const payload = [{ op: "write", path: "server/index.js", text: "// server\n" }];
    const createWithPayload = (m: Record<string, unknown>) =>
      app.request("/api/packages/integrations", {
        method: "POST",
        headers: authHeaders(ctx, { "Content-Type": "application/json" }),
        body: JSON.stringify({ manifest: m, operations: payload }),
      });

    const unexposed = local(["search", "draft_only"]);
    await expectRefused(await createWithPayload(unexposed), "manifest.default_tools");
    const form = new FormData();
    const zip = zipSync({
      "manifest.json": new TextEncoder().encode(JSON.stringify(unexposed)),
      "server/index.js": new TextEncoder().encode("// server\n"),
    });
    form.append("file", new File([new Uint8Array(zip)], "local.afps"));
    await expectRefused(
      await app.request("/api/packages/import", {
        method: "POST",
        headers: authHeaders(ctx),
        body: form,
      }),
      "manifest.default_tools",
    );
    await expectNothingWritten();

    expect((await createWithPayload(local(["search", "send"]))).status).toBe(201);
  });

  it("accepts a none default another vendor's root _meta key may supply, and reads it back", async () => {
    const api = apiIntegrationManifest({
      name: ID,
      auths,
      apiCall: { authKey: "api" },
      defaultTools: ["api_call", "vendor_tool"],
    }) as unknown as Record<string, unknown>;
    await expectRefused(await create(api), "manifest.default_tools");
    const foreign = { ...api, _meta: { ...asRecord(api._meta), "com.example/tools": {} } };
    expect((await create(foreign)).status).toBe(201);

    const res = await app.request(`/api/integrations/${ID}`, { headers: authHeaders(ctx) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { manifest: { default_tools: string[] } };
    expect(body.manifest.default_tools).toEqual(["api_call", "vendor_tool"]);
  });

  it("still reads a published version carrying a default the write paths refuse", async () => {
    const exposed = {
      ...remoteIntegrationManifest({ name: ID, auths }),
      default_tools: ["search"],
    };
    expect((await create(exposed)).status).toBe(201);
    const stored = { ...exposed, hidden_tools: ["search"] };
    await expectRefused(await create({ ...stored, name: `${ID}-two` }), "manifest.default_tools");
    await db
      .update(packageVersions)
      .set({ manifest: stored })
      .where(eq(packageVersions.packageId, ID));

    const res = await app.request(`/api/integrations/${ID}`, { headers: authHeaders(ctx) });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { manifest: { hidden_tools: string[] } };
    expect(body.manifest.hidden_tools).toEqual(["search"]);
  });
});

describe("an optional connection the manifest cannot honour", () => {
  const optional = (m: Record<string, unknown>) => ({
    ...m,
    _meta: { "dev.appstrate/connection": { requirement: "optional" } },
  });

  it("create refuses it on a local source, writing nothing, and accepts it on a remote one", async () => {
    const auths = { api: { type: "api_key" as const } };
    const local = optional(
      localIntegrationManifest({ name: ID, auths }) as unknown as Record<string, unknown>,
    );
    await expectRefused(await create(local), "manifest._meta.dev.appstrate/connection.requirement");
    expect(await db.select({ id: packages.id }).from(packages)).toEqual([]);

    const remote = optional(
      remoteIntegrationManifest({ name: ID, auths }) as unknown as Record<string, unknown>,
    );
    expect((await create(remote)).status).toBe(201);
  });
});

describe("the replacement an integration announces", () => {
  it("create refuses one that is not another package, and accepts another's id", async () => {
    const announcing = (integration: string) => ({
      ...manifest({ type: "api_key", authorizedUris: ["https://api.example.com/**"] }),
      _meta: { "dev.appstrate/replaced-by": { integration } },
    });
    const field = "manifest._meta.dev.appstrate/replaced-by.integration";
    await expectRefused(await create(announcing("not-an-id")), field);
    await expectRefused(await create(announcing(ID)), field);
    expect((await create(announcing("@alloworg/api-mcp"))).status).toBe(201);
  });
});

describe("a manifest the platform reads but no longer lets be written", () => {
  const auths = { api: { type: "api_key" as const } };
  const sse = remoteIntegrationManifest({ name: ID, auths, transport: "sse" });
  const login = (connect: Record<string, unknown>) =>
    localIntegrationManifest({
      name: ID,
      auths: { session: { type: "custom", delivery: envDelivery({ TOKEN: "token" }), connect } },
    });
  const known = connectToolBlock({ tool: "login", produces: ["token"] });
  const misspelt = { tool: {}, _meta: { "dev.appstrate/connect": { outputs: ["token"] } } };
  const answering = (data: string) => ({
    ...remoteIntegrationManifest({ name: ID, auths }),
    _meta: { "dev.appstrate/files": { tools: { get: { result: { data } } } } },
  });
  const cases: [string, IntegrationManifest, string, IntegrationManifest][] = [
    [
      "the SSE transport",
      sse,
      "manifest.source.remote.transport",
      remoteIntegrationManifest({ name: ID, auths }),
    ],
    [
      "an unknown connect _meta key",
      login(misspelt),
      "manifest.auths.session.connect._meta.dev.appstrate/connect",
      login(known),
    ],
    [
      "a file declared at no path of the answer",
      answering("content"),
      "manifest._meta.dev.appstrate/files.tools.get.result.data",
      answering("$.content"),
    ],
  ];

  for (const [what, refused, field, accepted] of cases) {
    const wire = (m: IntegrationManifest) => m as unknown as Record<string, unknown>;

    it(`refuses ${what} at create, draft save and publish, and still reads a published one`, async () => {
      await expectRefused(await create(wire(refused)), field);
      expect(await db.select({ id: packages.id }).from(packages)).toEqual([]);

      const created = await create(wire(accepted));
      expect(created.status).toBe(201);
      const patched = await app.request(`/api/packages/integrations/${ID}`, {
        method: "PATCH",
        headers: authHeaders(ctx, {
          "Content-Type": "application/json",
          ...ifMatch(etagVersion(created)),
        }),
        body: JSON.stringify({ manifest: refused }),
      });
      await expectRefused(patched, field);

      await db
        .update(packages)
        .set({ draftManifest: { ...wire(refused), version: "1.1.0" } })
        .where(eq(packages.id, ID));
      const published = await app.request(`/api/packages/integrations/${ID}/versions`, {
        method: "POST",
        headers: authHeaders(ctx, { "Content-Type": "application/json" }),
        body: "{}",
      });
      await expectRefused(published, field);

      await db
        .update(packageVersions)
        .set({ manifest: wire(refused) })
        .where(eq(packageVersions.packageId, ID));
      const read = await app.request(`/api/integrations/${ID}`, { headers: authHeaders(ctx) });
      expect(read.status).toBe(200);
      const { manifest: stored } = (await read.json()) as { manifest: IntegrationManifest };
      expect(stored.source).toEqual(refused.source);
      expect(stored.auths).toEqual(refused.auths);
    });
  }
});
