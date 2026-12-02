// SPDX-License-Identifier: Apache-2.0

/**
 * `scripts/migration/0063-rename-default-scopes.ts` against seeded manifests: nothing reads
 * `default_scopes`, so the rename is what keeps a stored integration's always-requested scopes.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "@appstrate/db/client";
import { packages, packageVersions } from "@appstrate/db/schema";
import { truncateAll } from "../../helpers/db.ts";
import { seedPackage, seedPackageVersion } from "../../helpers/seed.ts";
import { createTestContext } from "../../helpers/auth.ts";
import { PENDING_DATA_SCRIPTS } from "../../../src/lib/boot-guards/pending-data-scripts.ts";
import {
  parseArguments,
  runRenameDefaultScopes,
} from "../../../../../scripts/migration/0063-rename-default-scopes.ts";

type Manifest = Record<string, unknown>;

let orgId: string;

const integration = (id: string, auths: unknown): Manifest => ({
  name: id,
  version: "1.0.0",
  type: "integration",
  auths,
});

async function seedBoth(id: string, manifest: Manifest, orgOf: string | null = orgId) {
  await seedPackage({
    id,
    orgId: orgOf,
    type: manifest.type as (typeof packages.$inferInsert)["type"],
    source: orgOf === null ? "system" : "local",
    draftManifest: manifest,
  });
  await seedPackageVersion({ packageId: id, version: "1.0.0", manifest });
}

async function storedOf(id: string): Promise<{ draft: Manifest; version: Manifest; lock: number }> {
  const [pkg] = await db
    .select({ m: packages.draftManifest, lock: packages.lockVersion })
    .from(packages)
    .where(eq(packages.id, id));
  const [version] = await db
    .select({ m: packageVersions.manifest })
    .from(packageVersions)
    .where(eq(packageVersions.packageId, id));
  return { draft: pkg!.m as Manifest, version: version!.m as Manifest, lock: pkg!.lock };
}

const run = (apply: boolean) => runRenameDefaultScopes({ apply, out: () => {} });

/** The boot guard's own count of what the script has left to do. */
const pending = () =>
  PENDING_DATA_SCRIPTS.find((entry) => entry.script.includes("/0063-"))!.pending(db);

describe("0063 — default_scopes becomes required_scopes", () => {
  beforeEach(async () => {
    await truncateAll();
    ({ orgId } = await createTestContext({ orgSlug: "testorg" }));
  });

  it("renames the field on every auth of both stores and advances the draft lock", async () => {
    const id = "@testorg/renamed";
    await seedBoth(
      id,
      integration(id, {
        oauth: { type: "oauth2", default_scopes: ["openid", "read"], issuer: "https://idp.test" },
        key: { type: "api_key" },
      }),
    );
    const before = await storedOf(id);
    // The guard counts the draft and the published version.
    expect(await pending()).toBe(2);

    const result = await run(true);

    expect(await pending()).toBe(0);
    const after = await storedOf(id);
    const expected = {
      oauth: { type: "oauth2", required_scopes: ["openid", "read"], issuer: "https://idp.test" },
      key: { type: "api_key" },
    };
    expect(after.draft.auths).toEqual(expected);
    expect(after.version.auths).toEqual(expected);
    expect(after.lock).toBe(before.lock + 1);
    expect(result).toEqual({ package_versions: [`${id}@1.0.0`], packages: [`${id} (draft)`] });
    // A second pass finds nothing left.
    expect(await run(true)).toEqual({ package_versions: [], packages: [] });
  });

  it("drops an empty default_scopes", async () => {
    const id = "@testorg/empty";
    await seedBoth(id, integration(id, { oauth: { type: "oauth2", default_scopes: [] } }));

    await run(true);

    expect((await storedOf(id)).draft.auths).toEqual({ oauth: { type: "oauth2" } });
  });

  it("adds the list to the required_scopes an auth already declares", async () => {
    const id = "@testorg/both";
    await seedBoth(
      id,
      integration(id, {
        oauth: { type: "oauth2", required_scopes: ["openid"], default_scopes: ["read", "openid"] },
      }),
    );

    await run(true);

    expect((await storedOf(id)).draft.auths).toEqual({
      oauth: { type: "oauth2", required_scopes: ["openid", "read"] },
    });
  });

  it("writes nothing on a dry run", async () => {
    const id = "@testorg/dry";
    const manifest = integration(id, { oauth: { type: "oauth2", default_scopes: ["read"] } });
    await seedBoth(id, manifest);
    const before = await storedOf(id);

    const result = await run(false);

    expect(result.packages).toEqual([`${id} (draft)`]);
    expect(await storedOf(id)).toEqual(before);
  });

  it("leaves system packages, other package types and manifests without the field alone", async () => {
    const system = "@appstrate/system-one";
    const agent = "@testorg/agent";
    const clean = "@testorg/clean";
    const legacy = { oauth: { type: "oauth2", default_scopes: ["read"] } };
    await seedBoth(system, integration(system, legacy), null);
    await seedBoth(agent, { ...integration(agent, legacy), type: "agent" });
    await seedBoth(clean, integration(clean, { oauth: { type: "oauth2" } }));
    const before = await Promise.all([system, agent, clean].map(storedOf));

    expect(await pending()).toBe(0);
    expect(await run(true)).toEqual({ package_versions: [], packages: [] });
    expect(await Promise.all([system, agent, clean].map(storedOf))).toEqual(before);
  });
});

describe("0063 — arguments", () => {
  it("is a dry run unless --apply, and refuses an unknown flag", () => {
    expect(parseArguments([])).toEqual({ apply: false });
    expect(parseArguments(["--apply"])).toEqual({ apply: true });
    expect("refusal" in parseArguments(["--force"])).toBe(true);
  });
});
