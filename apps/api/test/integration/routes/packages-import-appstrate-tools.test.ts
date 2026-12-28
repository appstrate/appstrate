// SPDX-License-Identifier: Apache-2.0

/**
 * An agent brought from elsewhere loses Appstrate's tools from its selection, whatever the door: they
 * act with the rights of the person who runs it. Its other tools stay, and a version of this
 * organization is left as it is.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { extractRootFromAfps } from "@appstrate/afps-runtime/bundle";
import { APPSTRATE_TOOL_NAMES, PLATFORM_INTEGRATION_ID } from "@appstrate/core/integration";
import { AFPS_SCHEMA_URLS, AFPS_SCHEMA_VERSION } from "@appstrate/core/validation";
import { zipArtifact } from "@appstrate/core/zip";
import { packages, packageVersions } from "@appstrate/db/schema";
import { downloadVersionZip } from "../../../src/services/package-storage.ts";
import { postInstallPackage } from "../../../src/services/post-install-package.ts";
import { getTestApp } from "../../helpers/app.ts";
import {
  addOrgMember,
  authHeaders,
  createTestContext,
  type TestContext,
} from "../../helpers/auth.ts";
import { db, truncateAll } from "../../helpers/db.ts";
import { installRuntimeBoundSystemPackages } from "../../helpers/runtime-bound-system-packages.ts";

const app = getTestApp();
const PACKAGE = "@elsewhere/assistant";
const enc = (text: string) => new TextEncoder().encode(text);

function manifestSelecting(tools: string[] | "*", version = "1.0.0") {
  return {
    $schema: AFPS_SCHEMA_URLS.agent,
    schema_version: AFPS_SCHEMA_VERSION,
    type: "agent",
    name: PACKAGE,
    version,
    display_name: "Assistant",
    dependencies: { integrations: { [PLATFORM_INTEGRATION_ID]: "^1.0.0" } },
    integrations_configuration: { [PLATFORM_INTEGRATION_ID]: { tools } },
  };
}

function archiveOf(manifest: Record<string, unknown>): Uint8Array {
  return zipArtifact({
    "manifest.json": enc(JSON.stringify(manifest)),
    "prompt.md": enc("Aide la personne."),
  });
}

describe("Appstrate's tools and an agent brought from elsewhere", () => {
  let ctx: TestContext;
  let restore: () => void;

  beforeEach(async () => {
    await truncateAll();
    restore = await installRuntimeBoundSystemPackages();
    ctx = await createTestContext({ orgSlug: "toolimport" });
  });
  afterEach(() => restore());

  async function importInto(path: string, archive: Uint8Array) {
    const form = new FormData();
    form.append("file", new File([archive], "assistant.afps"));
    const res = await app.request(path, { method: "POST", headers: authHeaders(ctx), body: form });
    const body = (await res.json()) as { warnings?: string[] };
    expect({ status: res.status, body }).toMatchObject({ status: 201 });
    return (body.warnings ?? []).filter((warning) =>
      warning.includes("tools that act in Appstrate"),
    );
  }

  /** The selection of the draft, which the row, the version and its archive must agree on. */
  async function stored(packageId = PACKAGE) {
    const [draft] = await db
      .select({ manifest: packages.draftManifest })
      .from(packages)
      .where(eq(packages.id, packageId));
    const [version] = await db
      .select({ manifest: packageVersions.manifest, version: packageVersions.version })
      .from(packageVersions)
      .where(eq(packageVersions.packageId, packageId));
    const archive = await downloadVersionZip(packageId, version!.version);
    const platformOf = (manifest: unknown) => {
      const { dependencies, integrations_configuration: configuration } = manifest as {
        dependencies?: { integrations?: Record<string, unknown> };
        integrations_configuration?: Record<string, { tools?: unknown }>;
      };
      return {
        declared: PLATFORM_INTEGRATION_ID in (dependencies?.integrations ?? {}),
        tools: configuration?.[PLATFORM_INTEGRATION_ID]?.tools,
      };
    };
    const selection = platformOf(draft!.manifest);
    expect(platformOf(version!.manifest)).toEqual(selection);
    expect(platformOf(extractRootFromAfps(new Uint8Array(archive!)).manifest)).toEqual(selection);
    return selection;
  }

  async function publishHere(owner: TestContext, manifest: Record<string, unknown>) {
    const archive = archiveOf(manifest);
    await postInstallPackage({
      create: true,
      packageType: "agent",
      packageId: PACKAGE,
      orgId: owner.orgId,
      userId: owner.user.id,
      content: "Aide la personne.",
      files: { "manifest.json": enc(JSON.stringify(manifest)), "prompt.md": enc("Aide.") },
      zipBuffer: Buffer.from(archive),
      homeSpaceId: owner.defaultSpaceId,
      draftManifest: manifest,
      version: "1.0.0",
    });
    return archive;
  }

  const DOORS = ["/api/packages/import", "/api/packages/import-bundle"];

  for (const door of DOORS) {
    it(`${door} drops every one of them, keeps the others and says so`, async () => {
      const archive = archiveOf(manifestSelecting(["log", ...APPSTRATE_TOOL_NAMES, "notify"]));
      const [warning, ...rest] = await importInto(door, archive);
      expect(rest).toEqual([]);
      for (const name of APPSTRATE_TOOL_NAMES) expect(warning).toContain(`\`${name}\``);
      expect(await stored()).toEqual({ declared: true, tools: ["log", "notify"] });

      // The same file again meets the version it made, not a conflict.
      await importInto(door, archive);
      expect(await stored()).toEqual({ declared: true, tools: ["log", "notify"] });
    });

    it(`${door} drops the integration with them when nothing else of it is selected`, async () => {
      await importInto(door, archiveOf(manifestSelecting(["get_me", "invoke_operation"])));
      expect(await stored()).toEqual({ declared: false, tools: undefined });
    });

    it(`${door} leaves an agent that selects none of them as it is`, async () => {
      expect(await importInto(door, archiveOf(manifestSelecting(["log"])))).toEqual([]);
      expect(await stored()).toEqual({ declared: true, tools: ["log"] });
    });

    it(`${door} leaves a version already published here as it is`, async () => {
      const tools = ["log", "get_me"];
      const archive = await publishHere(ctx, manifestSelecting(tools));
      expect(await importInto(door, archive)).toEqual([]);
      expect(await stored()).toEqual({ declared: true, tools });
    });
  }

  it("a fork drops them", async () => {
    const source = await createTestContext({ orgSlug: "elsewhere" });
    await addOrgMember(source.orgId, ctx.user.id, "admin");
    await publishHere(source, manifestSelecting(["log", "invoke_operation"]));
    const res = await app.request(`/api/packages/${PACKAGE}/fork`, {
      method: "POST",
      headers: authHeaders(ctx),
    });
    expect(res.status).toBe(201);
    expect(await stored("@toolimport/assistant")).toEqual({ declared: true, tools: ["log"] });
  });
});
