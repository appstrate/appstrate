// SPDX-License-Identifier: Apache-2.0

/**
 * The `schema_version` and shared-copy guards of `build:system-packages` (the allowlist rule
 * it also runs is `findUnboundedInjectedCredentials`, tested in
 * `packages/core/test/integration.test.ts`).
 *
 * Driven from synthetic manifests and in-memory file entries, not the repo's
 * sources: the gate must hold whatever the tree happens to hold (only the
 * symlink case needs a real directory). A guard that stops comparing passes
 * everything, so each rejection is paired with an accepted case. The last
 * block pins tenant hosts the real sources' wildcards must keep reaching.
 *
 * What is not tested: that `main` calls these guards and exits before writing
 * anything. `main` reads and writes fixed directories and calls `process.exit`;
 * `bun run build:system-packages:check` on the real tree is its check.
 */

import { describe, it, expect } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AFPS_SCHEMA_VERSION } from "@appstrate/core/validation";
import {
  collectZipEntries,
  findSchemaVersionDrift,
  findSharedCopyViolations,
} from "../build-system-packages.ts";
import {
  matchesAuthorizedUriSpec,
  wildcardMatchStaysWithinBound,
} from "@appstrate/afps-shared/authorized-uris";

const manifest = (schemaVersion?: unknown) => ({
  name: "@appstrate/zoom",
  version: "1.0.0",
  type: "integration",
  ...(schemaVersion === undefined ? {} : { schema_version: schemaVersion }),
});

const DIR = "integration-zoom-1.0.0";
/** The drift a single source dir declaring `schemaVersion` reports. */
const driftOf = (schemaVersion: unknown) =>
  findSchemaVersionDrift([[DIR, manifest(schemaVersion)]]);

describe("findSchemaVersionDrift", () => {
  it("accepts a manifest declaring AFPS_SCHEMA_VERSION", () => {
    expect(driftOf(AFPS_SCHEMA_VERSION)).toEqual([]);
  });

  it("rejects any other value, a later minor and a non-string included", () => {
    // Strict equality: the number 0.3 is not the string "0.3".
    for (const declared of ["0.4", "1.0", Number(AFPS_SCHEMA_VERSION)]) {
      expect(driftOf(declared)).toEqual([{ dirName: DIR, declared }]);
    }
  });

  it("reports every offender, not just the first, and skips the conforming ones", () => {
    // It runs before `validateManifest`, so a file that is not an object at
    // all (`null`, an array) must report as missing rather than throw.
    expect(
      findSchemaVersionDrift([
        ["integration-a-1.0.0", manifest("0.1")],
        ["integration-b-1.0.0", manifest(AFPS_SCHEMA_VERSION)],
        ["integration-c-1.0.0", manifest()],
        ["integration-d-1.0.0", manifest("0.2")],
        ["integration-e-1.0.0", null],
        ["integration-f-1.0.0", []],
      ]),
    ).toEqual([
      { dirName: "integration-a-1.0.0", declared: "0.1" },
      { dirName: "integration-c-1.0.0", declared: undefined },
      { dirName: "integration-d-1.0.0", declared: "0.2" },
      { dirName: "integration-e-1.0.0", declared: undefined },
      { dirName: "integration-f-1.0.0", declared: undefined },
    ]);
  });
});

describe("findSharedCopyViolations", () => {
  // In-memory entries, never the repo's tree: the cases below need copies and
  // references the real packages do not hold.
  const HELPER = "server/proxy-connect.ts";
  /** File entries as `collectZipEntries` returns them (relative path → bytes). */
  const files = (tree: Record<string, string>) =>
    Object.fromEntries(
      Object.entries(tree).map(([path, text]) => [path, new TextEncoder().encode(text)]),
    );
  const references = files({ [HELPER]: "export const v = 1;\n" });

  it("reports the package whose copy differs from the shared one", () => {
    expect(
      findSharedCopyViolations(references, [
        ["integration-ssh-1.1.2", files({ [HELPER]: "export const v = 1;\n" })],
        ["integration-db-1.0.0", files({ [HELPER]: "export const v = 2;\n" })],
      ]),
    ).toEqual([{ kind: "divergent", dirName: "integration-db-1.0.0", path: HELPER }]);
  });

  it("accepts identical copies and ignores a package without the file", () => {
    expect(
      findSharedCopyViolations(references, [
        ["integration-ssh-1.1.2", files({ [HELPER]: "export const v = 1;\n" })],
        ["integration-db-1.0.0", files({ [HELPER]: "export const v = 1;\n" })],
        ["integration-zoom-1.0.0", files({ "server/index.ts": "" })],
      ]),
    ).toEqual([]);
  });

  it("reports a reference that no package holds at its path", () => {
    expect(
      findSharedCopyViolations(references, [
        ["integration-ssh-1.1.2", files({ "server/index.ts": "" })],
      ]),
    ).toEqual([{ kind: "orphan", path: HELPER }]);
  });

  it("reports a file named like a reference, whatever its case, at another path", () => {
    expect(
      findSharedCopyViolations(references, [
        ["integration-ssh-1.1.2", files({ [HELPER]: "export const v = 1;\n" })],
        ["integration-db-1.0.0", files({ "server/db/proxy-connect.ts": "export const v = 1;\n" })],
        ["integration-pg-1.0.0", files({ "server/Proxy-Connect.ts": "export const v = 1;\n" })],
      ]),
    ).toEqual([
      {
        kind: "misplaced",
        dirName: "integration-db-1.0.0",
        path: "server/db/proxy-connect.ts",
        reference: HELPER,
      },
      {
        kind: "misplaced",
        dirName: "integration-pg-1.0.0",
        path: "server/Proxy-Connect.ts",
        reference: HELPER,
      },
    ]);
  });

  it("accepts a copy of each of two references that share a base name", () => {
    const twins = files({ "server/util.ts": "a\n", "lib/util.ts": "b\n" });
    expect(
      findSharedCopyViolations(twins, [
        ["integration-a-1.0.0", files({ "server/util.ts": "a\n" })],
        ["integration-b-1.0.0", files({ "lib/util.ts": "b\n" })],
      ]),
    ).toEqual([]);
  });
});

describe("collectZipEntries", () => {
  it("refuses a symlink, naming the directory it sits in", async () => {
    const root = await mkdtemp(join(tmpdir(), "collect-symlink-"));
    try {
      const dir = join(root, "integration-x-1.0.0");
      await mkdir(join(dir, "server"), { recursive: true });
      await symlink("/etc/hosts", join(dir, "server/link.ts"));
      await expect(collectZipEntries(dir)).rejects.toThrow("integration-x-1.0.0/server/link.ts");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

type Source = { auths?: Record<string, { authorized_uris?: string[] }> };
const SOURCES = `${import.meta.dir}/../system-packages`;
const wildcards: string[] = [];
for (const path of new Bun.Glob("*/manifest.json").scanSync({ cwd: SOURCES })) {
  const manifest = (await Bun.file(`${SOURCES}/${path}`).json()) as Source;
  for (const auth of Object.values(manifest.auths ?? {})) {
    wildcards.push(...(auth.authorized_uris ?? []).filter((uri) => uri.includes("*.")));
  }
}

describe("system package sources — tenant hosts under their wildcards", () => {
  // A failure here means the Public Suffix List moved under a system integration.
  it.each([
    "https://acme.zendesk.com/api/v2/tickets",
    "https://acme.my.salesforce.com/services/data/v61.0",
    "https://x.lightning.force.com/services/data",
    "https://org.crm4.dynamics.com/api/data/v9.2",
    "https://org.api.crm4.dynamics.com/api/data/v9.2",
    "https://us1.api.mailchimp.com/3.0/lists",
    "https://acme.freshdesk.com/api/v2/tickets",
    "https://acme.myfreshworks.com/crm/sales/api/contacts",
    "https://acme.freshsales.io/api/contacts",
    "https://acme.teamwork.com/projects.json",
    "https://acme.pipedrive.com/api/v1/deals",
    "https://app-eu.wrike.com/api/v4/tasks",
  ])("keeps the credential of %s", (url) => {
    const host = new URL(url).hostname;
    expect(
      wildcards.some(
        (uri) => matchesAuthorizedUriSpec(uri, url) && wildcardMatchStaysWithinBound(uri, host),
      ),
    ).toBe(true);
  });
});
