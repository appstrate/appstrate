#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0

/**
 * 0080 — the integrations this release no longer ships (`RETIRED_API_INTEGRATIONS`) leave the
 * database: each organization that uses one keeps it as a package of its own, and the system
 * package goes. Run after `0079` and before the platform serves: it refuses to boot while one is
 * left (the `0080` entry of `PENDING_DATA_SCRIPTS`,
 * `apps/api/src/lib/boot-guards/pending-data-scripts.ts`). What moves, what it refuses, and
 * rollback: scripts/migration/README.md, "0080".
 *
 *   set -a && . ./.env && set +a && bun scripts/migration/0080-retire-api-integrations.ts [--apply]
 *
 * Reads and writes the package archives: it needs the platform's storage variables too, and stops
 * when the archive it copies is not there.
 *
 * One transaction. Dry run by default (rolled back, nothing uploaded); `--apply` commits and exits 1
 * unless the boot guard's count is then 0; a second `--apply` writes nothing. Targets `DATABASE_URL`
 * or `PGLITE_DATA_DIR`, exits 2 with neither (`lib/database-target.ts`).
 */

import { parseArgs } from "node:util";
import { sql, type SQL } from "drizzle-orm";
import { normaliseMcpToolNamespace } from "@appstrate/afps-shared/mcp-naming";
import { getErrorMessage } from "@appstrate/core/errors";
import { computeIntegrity } from "@appstrate/core/integrity";
import { isReservedScope, parseScopedName } from "@appstrate/core/naming";
import { asRecord } from "@appstrate/core/safe-json";
import { caretRange, resolveVersionFromCatalog } from "@appstrate/core/semver";
import { zipArtifact } from "@appstrate/core/zip";
import { describeDatabaseTarget, exitUnlessDatabaseNamed } from "./lib/database-target.ts";
import { table } from "./lib/report-table.ts";

class DryRunRollback extends Error {}

/** One organization's copy of one retired integration. */
export interface Handover {
  integration: string;
  orgId: string;
  copy: string;
  homeSpaceId: string;
  /** Agents and versions whose version range the shipped package ignored and a copy would not. */
  repinned: number;
  /** Packages whose text quotes the former id or tool names, which the script leaves as written. */
  quotedBy: string[];
}

/** Tables a package's own versions live in: they go with it, and the copy writes its own. */
const OWN_TABLES = ["package_versions", "package_dist_tags"];

/** Where an integration's id is a JSON key or value, beside the manifests; `touch`: an `ETag`. */
const JSON_COLUMNS: readonly { table: string; columns: readonly string[]; touch?: true }[] = [
  {
    table: "package_schedules",
    columns: ["connection_overrides", "dependency_overrides"],
    touch: true,
  },
  {
    table: "runs",
    columns: [
      "connection_overrides",
      "dependency_overrides",
      "resolved_connections",
      "resolved_integration_versions",
      "integrations_unbound",
    ],
  },
  { table: "assistant_proposals", columns: ["changes"] },
  { table: "notifications", columns: ["payload"] },
];

export async function runRetireApiIntegrations(options: {
  apply: boolean;
  out: (line: string) => void;
}): Promise<Handover[]> {
  const { apply, out } = options;
  // Imported here: `@appstrate/db/client` opens its database on import, after the entry guard.
  const { db, toRows } = await import("@appstrate/db/client");
  const { packageDistTags, packageVersions } = await import("@appstrate/db/schema");
  const { PENDING_DATA_SCRIPTS, RETIRED_API_INTEGRATIONS } =
    await import("../../apps/api/src/lib/boot-guards/pending-data-scripts.ts");
  const { createOrgItem } = await import("../../apps/api/src/services/package-items/crud.ts");
  const { CONFIG_BY_TYPE } = await import("../../apps/api/src/services/package-items/config.ts");
  const { uploadPackageFiles } =
    await import("../../apps/api/src/services/package-items/storage.ts");
  const { downloadVersionZip, uploadPackageZip } =
    await import("../../apps/api/src/services/package-storage.ts");
  const { unzipPackageArchive } = await import("../../apps/api/src/services/package-archive.ts");
  const { resolveSpaceDefaults } =
    await import("../../apps/api/src/services/oauth-client-defaults.ts");
  const { updateSpacePackage } = await import("../../apps/api/src/services/space-packages.ts");
  const { PLATFORM_WRITER } = await import("../../apps/api/src/services/assistant/lock.ts");
  out(await describeDatabaseTarget());

  type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
  const handovers: Handover[] = [];

  /** Every column with a foreign key to `packages`, read from the database: none is forgotten. */
  async function references(tx: Tx) {
    const rows = toRows<{ table: string; column: string; has_org: boolean }>(
      await tx.execute(sql`SELECT t.relname AS "table", a.attname AS "column",
          EXISTS (SELECT 1 FROM pg_attribute o
            WHERE o.attrelid = t.oid AND o.attname = 'org_id' AND NOT o.attisdropped) AS has_org
        FROM pg_constraint c
        JOIN pg_class t ON t.oid = c.conrelid
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
        WHERE c.contype = 'f' AND c.confrelid = 'public.packages'::regclass
        ORDER BY 1, 2`),
    );
    return rows
      .filter((row) => !OWN_TABLES.includes(row.table))
      .map((row) => ({
        table: row.table,
        name: sql.identifier(row.table),
        column: sql.identifier(row.column),
        org: row.has_org
          ? sql`r.org_id`
          : sql`(SELECT s.org_id FROM spaces s WHERE s.id = r.space_id)`,
      }));
  }

  /** The version the platform runs today, whatever an agent pins, with its files. */
  async function shippedVersion(tx: Tx, integration: string) {
    const [row] = toRows<{ version: string; manifest: unknown; integrity: string }>(
      await tx.execute(sql`SELECT v.version, v.manifest, v.integrity FROM package_dist_tags t
        JOIN package_versions v ON v.id = t.version_id
        WHERE t.package_id = ${integration} AND t.tag = 'latest'`),
    );
    const zip = row && (await downloadVersionZip(integration, row.version, row.integrity));
    if (!zip) {
      throw new Error(
        `the archive of ${integration} is not in the storage this process reads: run it with the ` +
          "platform's S3_*, AWS_* or FS_STORAGE_PATH variables",
      );
    }
    return {
      version: row.version,
      manifest: asRecord(row.manifest),
      files: unzipPackageArchive(zip),
    };
  }

  /** The first free id under the organization's scope: `name`, `name-api`, `name-api-2`… */
  async function freeId(tx: Tx, slug: string, name: string): Promise<string> {
    const scope = isReservedScope(slug) ? `${slug}-org` : slug;
    for (let n = 0; ; n++) {
      const id = `@${scope}/${name}${n === 0 ? "" : n === 1 ? "-api" : `-api-${n}`}`;
      const taken = toRows(await tx.execute(sql`SELECT 1 FROM packages WHERE id = ${id}`));
      if (taken.length === 0) return id;
    }
  }

  /** The default OAuth client of each space where `integration` has a row, and of `home`. */
  async function clientDefaults(tx: Tx, integration: string, orgId: string, home: string) {
    const spaceIds = toRows<{ id: string }>(
      await tx.execute(sql`SELECT s.id FROM spaces s WHERE s.org_id = ${orgId}
        AND (s.id = ${home} OR EXISTS (SELECT 1 FROM space_packages sp
          WHERE sp.space_id = s.id AND sp.package_id = ${integration}))`),
    ).map((row) => row.id);
    const authKeys = toRows<{ auth_key: string }>(
      await tx.execute(sql`SELECT DISTINCT auth_key FROM integration_oauth_clients
        WHERE org_id = ${orgId} AND integration_package_id = ${integration}`),
    ).map((row) => row.auth_key);
    const defaultOf = await resolveSpaceDefaults(orgId, [integration], spaceIds, tx);
    const defaults = new Map<string, { spaceId: string; authKey: string; clientId: string }>();
    for (const spaceId of spaceIds) {
      for (const authKey of authKeys) {
        const client = defaultOf(spaceId, integration, authKey);
        if (client)
          defaults.set(`${spaceId} ${authKey}`, { spaceId, authKey, clientId: client.id });
      }
    }
    return defaults;
  }

  async function handOver(
    tx: Tx,
    integration: string,
    shipped: Awaited<ReturnType<typeof shippedVersion>>,
    org: { id: string; slug: string },
    refs: Awaited<ReturnType<typeof references>>,
  ): Promise<Handover> {
    const { scope, name } = parseScopedName(integration)!;
    const copy = await freeId(tx, org.slug, name);
    const own = parseScopedName(copy)!;
    const [state] = toRows<{ home: string; offered: boolean }>(
      // A team space where it is on, the default one first; else the default space, where it is off.
      await tx.execute(sql`SELECT s.id AS home, o.package_id IS NOT NULL AS offered FROM spaces s
        LEFT JOIN org_package_offers o ON o.org_id = s.org_id AND o.package_id = ${integration}
        LEFT JOIN space_packages sp ON sp.space_id = s.id AND sp.package_id = ${integration}
        WHERE s.org_id = ${org.id} AND s.owner_user_id IS NULL
        ORDER BY COALESCE(sp.enabled, o.package_id IS NOT NULL) DESC, s.is_default DESC,
          s.created_at, s.id
        LIMIT 1`),
    );
    if (!state) throw new Error(`organization ${org.id} has no team space`);
    const { home, offered } = state;
    const defaultsBefore = await clientDefaults(tx, integration, org.id, home);

    const manifest: Record<string, unknown> = { ...shipped.manifest, name: copy };
    const manifestText = JSON.stringify(manifest, null, 2);
    // The retired archives hold `manifest.json` alone, which is then the draft's content too.
    const files = { ...shipped.files, "manifest.json": new TextEncoder().encode(manifestText) };
    const zip = zipArtifact(files, 6);
    await createOrgItem(
      org.id,
      { id: copy, content: manifestText, homeSpaceId: home },
      CONFIG_BY_TYPE.integration,
      manifest,
      undefined,
      tx,
    );
    const [version] = await tx
      .insert(packageVersions)
      .values({
        packageId: copy,
        version: shipped.version,
        integrity: computeIntegrity(zip),
        artifactSize: zip.byteLength,
        manifest,
        // Not `now()`, the transaction's start: the draft written above would read as unpublished.
        createdAt: new Date(),
      })
      .returning({ id: packageVersions.id });
    await tx
      .insert(packageDistTags)
      .values({ packageId: copy, tag: "latest", versionId: version!.id });

    for (const ref of refs) {
      await tx.execute(sql`UPDATE ${ref.name} r SET ${ref.column} = ${copy}
        WHERE r.${ref.column} = ${integration} AND ${ref.org} = ${org.id}`);
    }
    // A system package is placed everywhere, so a row on it only switches it. The copy is placed by
    // its rows: each becomes one, except where the organization's offer places it already.
    await tx.execute(sql`UPDATE space_packages sp
      SET placed_by_offer = (${offered} AND s.owner_user_id IS NULL AND s.id <> ${home})
      FROM spaces s WHERE s.id = sp.space_id AND sp.package_id = ${copy}`);
    await tx.execute(sql`UPDATE connection_calls SET integration_id = ${copy}
      WHERE integration_id = ${integration} AND org_id = ${org.id}`);
    await tx.execute(sql`UPDATE webhooks SET package_id = ${copy}, updated_at = now()
      WHERE package_id = ${integration} AND org_id = ${org.id}`);

    // Its clients reach the home through the integration, which is then never one of their chosen
    // spaces. Where a client that did not serve a space now does, the space keeps its default.
    await tx.execute(sql`DELETE FROM integration_oauth_client_spaces cs
      USING integration_oauth_clients c
      WHERE c.id = cs.client_id AND c.integration_package_id = ${copy} AND cs.space_id = ${home}`);
    const defaultsAfter = await clientDefaults(tx, copy, org.id, home);
    for (const [key, { spaceId, authKey, clientId }] of defaultsBefore) {
      if (defaultsAfter.get(key)?.clientId === clientId) continue;
      await updateSpacePackage(
        PLATFORM_WRITER,
        { orgId: org.id, spaceId },
        copy,
        { oauthClientDefault: { authKey, clientId } },
        { tx },
      );
    }

    // An id is a whole JSON string wherever it is stored; quoted, it is never part of another.
    const [from, to] = [JSON.stringify(integration), JSON.stringify(copy)];
    const renamed = (column: SQL) => sql`replace(${column}::text, ${from}, ${to})::jsonb`;
    const names = (column: SQL) => sql`strpos(${column}::text, ${from}) > 0`;
    const orgVersions = sql`v.package_id IN (SELECT id FROM packages WHERE org_id = ${org.id})`;
    await tx.execute(sql`UPDATE packages SET lock_version = lock_version + 1,
        draft_manifest = ${renamed(sql`draft_manifest`)}
      WHERE org_id = ${org.id} AND ${names(sql`draft_manifest`)}`);
    await tx.execute(sql`UPDATE package_versions v SET manifest = ${renamed(sql`v.manifest`)}
      WHERE ${orgVersions} AND ${names(sql`v.manifest`)}`);
    await tx.execute(sql`UPDATE package_version_dependencies d
      SET dep_scope = ${`@${own.scope}`}, dep_name = ${own.name}
      FROM package_versions v
      WHERE v.id = d.version_id AND ${orgVersions}
        AND d.dep_type = 'integration' AND d.dep_scope = ${`@${scope}`} AND d.dep_name = ${name}`);
    for (const { table: target, columns, touch } of JSON_COLUMNS) {
      const cols = columns.map((column) => sql`${sql.identifier(column)}`);
      const sets = cols.map((column) => sql`${column} = ${renamed(column)}`);
      if (touch) sets.push(sql`updated_at = now()`);
      await tx.execute(sql`UPDATE ${sql.identifier(target)} SET ${sql.join(sets, sql`, `)}
        WHERE org_id = ${org.id} AND (${sql.join(cols.map(names), sql` OR `)})`);
    }

    // The platform ran the shipped version whatever the range said; a copy's range is obeyed.
    const pinned = sql`ARRAY['dependencies', 'integrations', ${copy}::text]`;
    const override = sql`ARRAY[${copy}::text]`;
    const pins = [
      { target: sql`packages`, column: sql`draft_manifest`, at: pinned },
      { target: sql`package_versions`, column: sql`manifest`, at: pinned },
      { target: sql`package_schedules`, column: sql`dependency_overrides`, at: override },
      { target: sql`runs`, column: sql`dependency_overrides`, at: override },
    ];
    const kept = caretRange(shipped.version);
    const catalog = [{ id: 1, version: shipped.version }];
    let repinned = 0;
    for (const { target, column, at } of pins) {
      const ranges = toRows<{ range: string }>(
        await tx.execute(sql`SELECT DISTINCT ${column} #>> ${at} AS range FROM ${target}
          WHERE jsonb_typeof(${column} #> ${at}) = 'string'`),
      ).map((row) => row.range);
      for (const range of ranges) {
        if (resolveVersionFromCatalog(range, catalog, [{ tag: "latest", versionId: 1 }]) !== null)
          continue;
        repinned += toRows(
          await tx.execute(sql`UPDATE ${target}
            SET ${column} = jsonb_set(${column}, ${at}, to_jsonb(${kept}::text))
            WHERE ${column} #>> ${at} = ${range} RETURNING 1`),
        ).length;
        await tx.execute(sql`UPDATE package_version_dependencies SET version_range = ${kept}
          WHERE dep_type = 'integration' AND dep_scope = ${`@${own.scope}`} AND dep_name = ${own.name}
            AND version_range = ${range}`);
      }
    }

    const quoted = `${integration}(?![a-z0-9-])|${normaliseMcpToolNamespace(integration)}__`;
    const quotedBy = toRows<{ id: string }>(
      await tx.execute(sql`SELECT id FROM packages
        WHERE org_id = ${org.id} AND NOT ephemeral AND draft_content ~ ${quoted} ORDER BY id`),
    ).map((row) => row.id);

    if (apply) {
      await uploadPackageFiles("integrations", org.id, copy, files);
      await uploadPackageZip(copy, shipped.version, zip);
    }
    return { integration, orgId: org.id, copy, homeSpaceId: home, repinned, quotedBy };
  }

  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '5s'`);
      await tx.execute(sql`SET LOCAL statement_timeout = '300s'`);
      const retired = sql.join(
        RETIRED_API_INTEGRATIONS.map((id) => sql`${id}`),
        sql`, `,
      );
      const present = toRows<{ id: string }>(
        await tx.execute(sql`SELECT id FROM packages
          WHERE org_id IS NULL AND id IN (${retired}) ORDER BY id FOR UPDATE`),
      ).map((row) => row.id);

      // The deployment's own OAuth client serves the id it is configured for, never a copy.
      const adopted = toRows<{ org_id: string; integration: string }>(
        await tx.execute(sql`SELECT DISTINCT org_id, integration_package_id AS integration
          FROM integration_oauth_clients
          WHERE system_client_ref IS NOT NULL AND integration_package_id IN (${retired})
          ORDER BY 1, 2`),
      );
      if (adopted.length > 0) {
        table(
          ["organization", "uses the platform's OAuth client of"],
          adopted.map((row) => [row.org_id, row.integration]),
        ).forEach(out);
        throw new Error("an organization uses the platform's OAuth client: see README, 0080");
      }

      const refs = await references(tx);
      for (const integration of present) {
        const quoted = JSON.stringify(integration);
        const uses = [
          ...refs.map(
            (ref) => sql`SELECT ${ref.org} AS org_id FROM ${ref.name} r
              WHERE r.${ref.column} = ${integration}
              ${ref.table === "space_packages" ? sql`AND r.enabled` : sql``}`,
          ),
          sql`SELECT org_id FROM packages
            WHERE NOT ephemeral AND strpos(draft_manifest::text, ${quoted}) > 0`,
          sql`SELECT p.org_id FROM packages p JOIN package_versions v ON v.package_id = p.id
            WHERE NOT p.ephemeral AND strpos(v.manifest::text, ${quoted}) > 0`,
        ];
        const users = toRows<{ id: string; slug: string }>(
          await tx.execute(sql`SELECT id, slug FROM organizations
            WHERE id IN (${sql.join(uses, sql` UNION `)}) ORDER BY id`),
        );
        const shipped = users.length > 0 ? await shippedVersion(tx, integration) : null;
        for (const org of users)
          handovers.push(await handOver(tx, integration, shipped!, org, refs));
        // What is left are organizations that never used it: the rows that keep it off cascade, a
        // webhook filtered on it has nothing left to report.
        await tx.execute(sql`UPDATE webhooks SET enabled = false, updated_at = now()
          WHERE package_id = ${integration}`);
        await tx.execute(sql`DELETE FROM packages WHERE id = ${integration} AND org_id IS NULL`);
      }

      table(
        ["integration", "organization", "copy", "its tools start with", "home", "ranges rewritten"],
        handovers.map((h) => [
          h.integration,
          h.orgId,
          h.copy,
          `${normaliseMcpToolNamespace(h.copy)}__`,
          h.homeSpaceId,
          `${h.repinned}`,
        ]),
      ).forEach(out);
      out(`system packages deleted: ${present.join(", ") || "none"}`);
      const quoting = handovers.flatMap((h) =>
        h.quotedBy.map((id) => [h.orgId, id, h.integration, h.copy]),
      );
      if (quoting.length > 0) {
        table(["organization", "text to correct by hand", "still names", "now"], quoting).forEach(
          out,
        );
      }
      if (!apply) throw new DryRunRollback();
    });
  } catch (error) {
    if (!(error instanceof DryRunRollback)) throw error;
    out("0080: DRY RUN — rolled back, nothing written. Re-run with --apply to commit.");
    return handovers;
  }
  const left = await PENDING_DATA_SCRIPTS.find(
    (e) => e.script === "scripts/migration/0080-retire-api-integrations.ts",
  )!.pending(db);
  out(`retired integrations left: ${left}`);
  if (left !== 0) throw new Error("retired integrations are left");
  out("0080: APPLIED — committed.");
  return handovers;
}

if (import.meta.main) {
  exitUnlessDatabaseNamed();
  let code = 1;
  let closeDb: (() => Promise<void>) | undefined;
  try {
    const { values } = parseArgs({
      args: process.argv.slice(2),
      options: { apply: { type: "boolean" } },
      strict: true,
    });
    const apply = values.apply === true;
    ({ closeDb } = await import("@appstrate/db/client"));
    const out = (line: string) => process.stdout.write(`${line}\n`);
    out(`0080 — ${apply ? "APPLY" : "DRY RUN"}`);
    await runRetireApiIntegrations({ apply, out });
    code = 0;
  } catch (error) {
    process.stdout.write(`0080: FAILED — ${getErrorMessage(error)}\n`);
  } finally {
    await closeDb?.();
  }
  process.exit(code);
}
