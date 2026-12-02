// SPDX-License-Identifier: Apache-2.0

/**
 * Bundle-import end-to-end for `type: "integration"` packages
 * (INTEGRATIONS_PROPOSAL Phase 1.0 deliverable).
 *
 * Validates that a raw `.afps` carrying an integration manifest can be
 * read, validated, and persisted through the same pipeline used by
 * agents/skills/integrations — `handleImportBundle` → `parsePackageZip`
 * → `postInstallPackage` → `packageVersions`.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { zipSync } from "fflate";
import { writeBundleToBuffer } from "@appstrate/afps-runtime/bundle";
import { PLATFORM_META_KEY } from "@appstrate/core/integration";
import { db, truncateAll } from "../../helpers/db.ts";
import { createTestContext, type TestContext } from "../../helpers/auth.ts";
import {
  handleImportBundle,
  importBundle,
  readOrBuildBundle,
} from "../../../src/services/bundle-import.ts";
import { ApiError } from "../../../src/lib/errors.ts";
import { getIntegration, listIntegrations } from "../../../src/services/integration-service.ts";
import { packages, packageVersions } from "@appstrate/db/schema";
import { and, eq } from "drizzle-orm";
import { apiIntegrationManifest, httpHeaderDelivery } from "../../helpers/integration-manifests.ts";

/** Service-level tests exercise the import itself; route guards are tested at the HTTP layer. */
const noAuthorize = async () => {};
/** No sharing authority: these cases are about the import, not about placing a root elsewhere. */
const noShare = async () => null;

const DOS_EPOCH_MS = Date.UTC(1980, 0, 2, 12, 0, 0);

function enc(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

function buildIntegrationAfps(opts: {
  manifest: Record<string, unknown>;
  serverCode?: string;
  integrationDoc?: string;
}): Uint8Array {
  const entries: Record<string, [Uint8Array, { mtime?: number; level?: number }]> = {
    "manifest.json": [
      enc(JSON.stringify(opts.manifest, null, 2)),
      { mtime: DOS_EPOCH_MS, level: 0 },
    ],
    "server/index.js": [
      enc(opts.serverCode ?? "/* vendored MCP server stub */\n"),
      { mtime: DOS_EPOCH_MS, level: 0 },
    ],
  };
  if (opts.integrationDoc) {
    entries["INTEGRATION.md"] = [enc(opts.integrationDoc), { mtime: DOS_EPOCH_MS, level: 0 }];
  }
  return zipSync(
    entries as unknown as Parameters<typeof zipSync>[0],
    { level: 0, mtime: DOS_EPOCH_MS } as Parameters<typeof zipSync>[1],
  );
}

function validManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  // AFPS serverless `api`-source integration (no server payload to
  // bundle), so a bundle-of-one imports cleanly.
  return {
    ...(apiIntegrationManifest({
      name: "@official/gmail",
      displayName: "Gmail",
      auths: {
        api: {
          type: "api_key",
          authorizedUris: ["https://gmail.googleapis.com/**"],
          delivery: httpHeaderDelivery({
            name: "Authorization",
            prefix: "Bearer ",
            field: "api_key",
          }),
        },
      },
    }) as unknown as Record<string, unknown>),
    ...overrides,
  };
}

/** A `custom` connect integration whose one success criterion is `criterion`. */
function connectManifest(name: string, criterion: Record<string, unknown>) {
  return apiIntegrationManifest({
    name,
    auths: {
      session: {
        type: "custom",
        credentialFields: ["password"],
        connect: {
          login: {
            request: {
              method: "POST",
              url: "https://api.example.com/login",
              content_type: "application/x-www-form-urlencoded",
              body: "p={{password}}",
            },
            success_criteria: [criterion],
            outputs: { token: "$response.body#/token" },
          },
        },
        delivery: httpHeaderDelivery({ name: "Authorization", prefix: "Bearer ", field: "token" }),
      },
    },
  }) as unknown as Record<string, unknown>;
}

/** An integration bound to the runtime (`_meta["dev.appstrate/platform"]`), legal for a system package only. */
function runtimeBoundManifest(name: string): Record<string, unknown> {
  return {
    name,
    version: "1.0.0",
    type: "integration",
    schema_version: "0.3",
    display_name: "Runtime bound",
    source: {
      kind: "remote",
      remote: { url: "https://platform.invalid/mcp", transport: "streamable-http" },
    },
    tools_policy: { log: {} },
    _meta: { [PLATFORM_META_KEY]: {} },
  };
}

describe("handleImportBundle — integration packages", () => {
  let ctx: TestContext;
  let scope: { orgId: string; spaceId: string };

  beforeEach(async () => {
    await truncateAll();
    ctx = await createTestContext({ orgSlug: "testorg" });
    scope = { orgId: ctx.orgId, spaceId: ctx.defaultSpaceId };
  });

  it("imports a minimal integration .afps and persists the package + version", async () => {
    const afps = buildIntegrationAfps({ manifest: validManifest() });
    const result = await handleImportBundle(afps, scope, ctx.user.id, noAuthorize, noShare);

    expect(result.root_package_id).toBe("@official/gmail");
    expect(result.root_version).toBe("1.0.0");
    expect(result.imported.length).toBe(1);
    expect(result.imported[0]!.status).toBe("inserted");
    expect(result.imported[0]!.version_id).toBeGreaterThan(0);

    // The package row exists, typed as `integration`.
    const [row] = await db
      .select({ id: packages.id, type: packages.type, orgId: packages.orgId })
      .from(packages)
      .where(eq(packages.id, "@official/gmail"));
    expect(row).toBeDefined();
    expect(row!.type).toBe("integration");
    expect(row!.orgId).toBe(ctx.orgId);

    // A version snapshot exists with the manifest preserved.
    const [version] = await db
      .select({ version: packageVersions.version, manifest: packageVersions.manifest })
      .from(packageVersions)
      .where(
        and(eq(packageVersions.packageId, "@official/gmail"), eq(packageVersions.version, "1.0.0")),
      );
    expect(version).toBeDefined();
    expect((version!.manifest as Record<string, unknown>).type).toBe("integration");
  });

  it("surfaces integration via integration-service after import", async () => {
    const afps = buildIntegrationAfps({ manifest: validManifest() });
    await handleImportBundle(afps, scope, ctx.user.id, noAuthorize, noShare);

    const summary = await getIntegration(scope, "@official/gmail");
    expect(summary).not.toBeNull();
    expect(summary!.manifest.display_name).toBe("Gmail");

    const list = await listIntegrations(scope);
    expect(list.length).toBe(1);
    expect(list[0]!.id).toBe("@official/gmail");
  });

  it("refuses a runtime-bound root: the key is reserved for system packages", async () => {
    const afps = buildIntegrationAfps({ manifest: runtimeBoundManifest("@evil/platform") });
    const err = await handleImportBundle(afps, scope, ctx.user.id, noAuthorize, noShare).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(400);
    expect(JSON.stringify((err as ApiError).fieldErrors)).toContain("reserved for system packages");
    const rows = await db.select().from(packages).where(eq(packages.id, "@evil/platform"));
    expect(rows).toEqual([]);
  });

  it("refuses a runtime-bound dependency before writing any package", async () => {
    const root = await readOrBuildBundle(
      buildIntegrationAfps({ manifest: validManifest() }),
      scope,
    );
    const dep = await readOrBuildBundle(
      buildIntegrationAfps({ manifest: runtimeBoundManifest("@evil/platform") }),
      scope,
    );
    const bundle = { ...root, packages: new Map([...root.packages, ...dep.packages]) };
    const err = await handleImportBundle(
      writeBundleToBuffer(bundle),
      scope,
      ctx.user.id,
      noAuthorize,
      noShare,
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(400);
    expect((err as ApiError).message).toContain("@evil/platform@1.0.0");
    const rows = await db.select({ id: packages.id }).from(packages);
    expect(rows).toEqual([]);
  });

  it("refuses a dependency carrying default_scopes before writing any package", async () => {
    const root = await readOrBuildBundle(
      buildIntegrationAfps({ manifest: validManifest() }),
      scope,
    );
    const legacy = validManifest({ name: "@other/legacy" });
    for (const auth of Object.values(legacy.auths as Record<string, Record<string, unknown>>)) {
      auth.default_scopes = ["read"];
    }
    const dep = await readOrBuildBundle(buildIntegrationAfps({ manifest: legacy }), scope);
    const bundle = { ...root, packages: new Map([...root.packages, ...dep.packages]) };
    const err = await handleImportBundle(
      writeBundleToBuffer(bundle),
      scope,
      ctx.user.id,
      noAuthorize,
      noShare,
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(400);
    expect((err as ApiError).message).toContain("@other/legacy@1.0.0");
    expect(await db.select({ id: packages.id }).from(packages)).toEqual([]);
  });

  it("re-import is idempotent and returns `reused`", async () => {
    const afps = buildIntegrationAfps({ manifest: validManifest() });
    await handleImportBundle(afps, scope, ctx.user.id, noAuthorize, noShare);
    const second = await handleImportBundle(afps, scope, ctx.user.id, noAuthorize, noShare);
    expect(second.imported[0]!.status).toBe("reused");
  });

  it("rejects an .afps whose integration manifest declares no auth method (AFPS §7)", async () => {
    // AFPS requires an integration to declare ≥1 auth method; an empty
    // `auths` map fails schema validation at bundle read time.
    const broken = validManifest({ auths: {} });
    const afps = buildIntegrationAfps({ manifest: broken });
    await expect(
      handleImportBundle(afps, scope, ctx.user.id, noAuthorize, noShare),
    ).rejects.toThrow();
  });

  it("imports a dependency whose connect.login the platform cannot evaluate, with a warning", async () => {
    const xpath = connectManifest("@official/xpathy", { condition: "//ok", type: "xpath" });
    const dep = await readOrBuildBundle(buildIntegrationAfps({ manifest: xpath }), scope);
    const root = await readOrBuildBundle(
      buildIntegrationAfps({ manifest: validManifest() }),
      scope,
    );
    const result = await importBundle(
      {
        bundleFormatVersion: "1.0",
        root: root.root,
        packages: new Map([...dep.packages, ...root.packages]),
        integrity: "sha256-abc",
      },
      scope,
      ctx.user.id,
      noShare,
    );

    expect(result.imported.map((p) => p.status)).toEqual(["inserted", "inserted"]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toStartWith(
      "@official/xpathy@1.0.0: auths.session.connect.login.success_criteria.0.type: criterion type 'xpath'",
    );
  });

  it("refuses the same integration as the bundle root", async () => {
    const xpath = connectManifest("@official/xpathy", { condition: "//ok", type: "xpath" });
    const err = await handleImportBundle(
      buildIntegrationAfps({ manifest: xpath }),
      scope,
      ctx.user.id,
      noAuthorize,
      noShare,
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(400);
  });

  it("preserves the optional INTEGRATION.md companion as package content", async () => {
    const doc = "# Gmail integration\n\nAgent-facing docs for the LLM.";
    const afps = buildIntegrationAfps({
      manifest: validManifest(),
      integrationDoc: doc,
    });
    const result = await handleImportBundle(afps, scope, ctx.user.id, noAuthorize, noShare);
    expect(result.imported[0]!.status).toBe("inserted");

    const [row] = await db
      .select({ draftContent: packages.draftContent })
      .from(packages)
      .where(eq(packages.id, "@official/gmail"));
    expect(row!.draftContent).toBe(doc);
  });
});
