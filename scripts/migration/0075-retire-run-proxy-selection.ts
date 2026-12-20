#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0

/**
 * 0075 — retire the run proxy selection (#2666). The release's only upstream route is the
 * instance's `PROXY_URL` (`http://` only), and it reads none of what this script clears: the
 * `org_proxies` rows, `organizations.default_proxy_id`, `org_package_settings.proxy_id`,
 * `space_packages.proxy_id`, `package_schedules.proxy_id_override`, the `proxies:read|write|delete`
 * grants and the `url` of the proxy audit events. It refuses to boot while one is left (the `0075`
 * entry of `PENDING_DATA_SCRIPTS`, whose `RETIRED_RUN_PROXY_SELECTION` this script imports); the
 * follow-up release drops the table and the columns. Run with the release's image (or checkout):
 * the dry run first, also on the live previous release to choose the route; `--apply` after the
 * release's migrations, before it serves, with a `pg_dump` taken. Upgrade order and rollback:
 * scripts/migration/README.md, "0075".
 *
 *   set -a && . ./.env && set +a && bun scripts/migration/0075-retire-run-proxy-selection.ts [--apply]
 *
 * Dry run (default): a read-only audit, one READ ONLY transaction. Per organization: its custom
 * proxies, its default pointer, every package's selection at the organization and space levels and
 * every schedule override (each `custom`, `system`, `none` or a stale reference), and the
 * `proxies:read|write|delete` grants of API keys and space roles; then the same strings in the other
 * permission-bearing columns, and the count of `proxy.created` / `proxy.updated` audit events whose
 * `after` records a `url`. Before the database it reads the instance's `SYSTEM_PROXIES` and
 * `PROXY_URL` from `process.env` (`PROXY_URL` judged by the release's own rule,
 * `parseUpstreamProxyUrl`) and prints the route every run takes after the upgrade. It never prints
 * a proxy URL, host or credential.
 *
 * `--apply`, one transaction: deletes every `org_proxies` row, sets each selection column and the
 * default pointer NULL, removes the three permission strings from the permission-bearing columns
 * and the `url` key from those audit events' `after`, each `WHERE` exactly the condition it
 * removes; then verifies nothing is left, or rolls back. It takes no input, so the unattended
 * `appstrate-data-scripts` service may run it. It touches no run (`runs.proxy_label` is history,
 * the follow-up release drops it), no `device_codes.scope` (an anonymous `/device/code` request
 * writes one at will, and the token exchange narrows it) and writes no `PROXY_URL`. Removing the
 * `url` key is the one rewrite of an audit event's `after` (drizzle `0046` rules it out otherwise):
 * the key held the proxy's URL as typed, credentials included, in clear.
 *
 * Rows: UNMEASURED. Record the counts of the release rehearsal on a production replica in the Log
 * of scripts/migration/README.md.
 *
 * Exit: 0 nothing to retire; 1 something `--apply` would change is left (dry run), a
 * `SYSTEM_PROXIES` key (dry run), or a failure (an unusable `PROXY_URL` is one, dry run or
 * `--apply`: the audit names it, then the database client's import refuses it); 2 usage, or neither
 * `DATABASE_URL` nor `PGLITE_DATA_DIR` set (`lib/database-target.ts`). `--apply` exits 0 once
 * nothing is left in the database; the environment stays the operator's to change.
 */

import { parseArgs } from "node:util";
import { sql } from "drizzle-orm";
import { getErrorMessage } from "@appstrate/core/errors";
import { parseUpstreamProxyUrl } from "@appstrate/afps-shared/upstream-proxy";
import type { RetiredProxyItem } from "../../apps/api/src/lib/boot-guards/pending-data-scripts.ts";
import { describeDatabaseTarget, exitUnlessDatabaseNamed } from "./lib/database-target.ts";

function retireStatement(
  r: RetiredProxyItem,
  where: string,
  permissions: readonly string[],
): string {
  const touched = r.touch ? ", updated_at = now()" : "";
  switch (r.kind) {
    case "rows":
      return `DELETE FROM ${r.table} RETURNING 1`;
    case "selection":
      return `UPDATE ${r.table} SET ${r.column} = NULL${touched} WHERE ${where} RETURNING 1`;
    case "array": {
      const removed = permissions.reduce((c, p) => `array_remove(${c}, '${p}')`, r.column);
      return `UPDATE ${r.table} SET ${r.column} = ${removed}${touched} WHERE ${where} RETURNING 1`;
    }
    case "delimited":
      return `UPDATE ${r.table} SET ${r.column} = (SELECT string_agg(tok, ' ' ORDER BY ord)
          FROM regexp_split_to_table(${r.column}, '\\s+') WITH ORDINALITY AS x(tok, ord)
          WHERE tok <> '' AND tok NOT IN (${permissions.map((p) => `'${p}'`).join(", ")}))${touched}
        WHERE ${where} RETURNING 1`;
    case "audit-url":
      return `UPDATE ${r.table} SET ${r.column} = ${r.column} - 'url' WHERE ${where} RETURNING 1`;
  }
}

const name = (r: RetiredProxyItem) => `${r.table}.${r.column}`;

// ─── Instance environment ────────────────────────────────────────────────────

export type ProxyUrlState =
  | { state: "unset" | "empty" }
  | { state: "usable"; credentials: boolean }
  | { state: "unusable"; reason: string };

/** The raw `PROXY_URL` judged by the release's own rule. Names no part of it, nor does the reason. */
export function readProxyUrl(raw: string | undefined): ProxyUrlState {
  const parsed = parseUpstreamProxyUrl(raw);
  if (!parsed.ok) return { state: "unusable", reason: parsed.reason };
  if (parsed.proxy === null) return { state: raw === undefined ? "unset" : "empty" };
  return { state: "usable", credentials: parsed.proxy.authorization !== null };
}

export interface SystemProxy {
  id: string | null;
  label: string | null;
  isDefault: boolean;
  enabled: boolean;
}

export type SystemProxiesState =
  { state: "unset" | "unparseable" } | { state: "listed"; entries: SystemProxy[] };

/**
 * The raw `SYSTEM_PROXIES`, never its urls. Empty is unset, as the release's unread-key warning
 * reads it; `[]` is a key still set. A parse error is not printed: it may quote the value.
 */
export function readSystemProxies(raw: string | undefined): SystemProxiesState {
  if (raw === undefined || raw === "") return { state: "unset" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { state: "unparseable" };
  }
  if (!Array.isArray(parsed)) return { state: "unparseable" };
  return {
    state: "listed",
    entries: parsed.map((entry: unknown) => {
      const e =
        typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>) : {};
      return {
        id: typeof e.id === "string" ? e.id : null,
        label: typeof e.label === "string" ? e.label : null,
        isDefault: e.isDefault === true,
        enabled: e.enabled !== false,
      };
    }),
  };
}

/** The one route every run takes after the upgrade. */
export function routeAfterUpgrade(proxyUrl: ProxyUrlState): string {
  switch (proxyUrl.state) {
    case "usable":
      return `PROXY_URL (http://, ${proxyUrl.credentials ? "with" : "without"} credentials)`;
    case "unset":
    case "empty":
      return `direct, no upstream proxy (PROXY_URL is ${proxyUrl.state})`;
    case "unusable":
      return `none until PROXY_URL is fixed (the release refuses it: ${proxyUrl.reason}); set an http:// URL or unset it`;
  }
}

/** An id as stored, or a placeholder for a value that is not one (a typed URL is never echoed). */
const printableId = (value: string) =>
  /^[A-Za-z0-9._:-]{1,64}$/.test(value) ? value : "<a value that is not an id>";
const quoted = (label: string | null) => (label === null ? "(no label)" : JSON.stringify(label));

function auditEnvironment(out: (line: string) => void): {
  systemProxies: Map<string, string | null>;
  systemKnown: boolean;
  route: string;
  remains: string[];
} {
  const proxyUrl = readProxyUrl(process.env.PROXY_URL);
  const system = readSystemProxies(process.env.SYSTEM_PROXIES);
  const route = routeAfterUpgrade(proxyUrl);
  const remains: string[] = [];
  out("instance:");
  out(
    `  PROXY_URL: ${
      proxyUrl.state === "usable"
        ? `an http:// URL, ${proxyUrl.credentials ? "with" : "without"} credentials`
        : proxyUrl.state === "unusable"
          ? `UNUSABLE — the release refuses it: ${proxyUrl.reason}`
          : proxyUrl.state
    }`,
  );
  const systemProxies = new Map<string, string | null>();
  if (system.state === "unparseable") {
    out("  SYSTEM_PROXIES: set but not a JSON array — its entries cannot be listed");
    remains.push("SYSTEM_PROXIES is set");
  } else if (system.state === "listed") {
    out(
      `  SYSTEM_PROXIES: ${system.entries.length} entry(ies), retired: the release does not read it, remove it from the environment`,
    );
    for (const [i, entry] of system.entries.entries()) {
      if (entry.id !== null) systemProxies.set(entry.id, entry.label);
      const flags = [entry.isDefault ? "default" : null, entry.enabled ? "enabled" : "disabled"];
      out(
        `    ${entry.id === null ? `entry #${i + 1} without an id` : `system ${printableId(entry.id)}`} ${quoted(entry.label)} (${flags.filter(Boolean).join(", ")})`,
      );
    }
    const fallback = system.entries.find((e) => e.isDefault && e.enabled);
    if (fallback) {
      out(
        `    today every run with no selection and no organization default leaves through system ${printableId(fallback.id ?? "")} ${quoted(fallback.label)}`,
      );
    }
    remains.push("SYSTEM_PROXIES is set");
  } else {
    out("  SYSTEM_PROXIES: unset");
  }
  out(`  after the upgrade every run of every organization leaves through: ${route}`);
  return { systemProxies, systemKnown: system.state === "listed", route, remains };
}

// ─── Database ────────────────────────────────────────────────────────────────

async function runRetireRunProxySelection(options: {
  apply: boolean;
  out: (line: string) => void;
}): Promise<{ remains: boolean }> {
  const { apply, out } = options;
  const env = auditEnvironment(out);
  // Imported here: `@appstrate/db/client` opens its database on import, after the entry guard.
  const { db, toRows } = await import("@appstrate/db/client");
  const {
    RETIRED_RUN_PROXY_SELECTION: RETIRED,
    RETIRED_PROXY_PERMISSIONS,
    retiredProxyWhere: retiredWhere,
  } = await import("../../apps/api/src/lib/boot-guards/pending-data-scripts.ts");
  out(await describeDatabaseTarget());

  const left = await db.transaction(async (tx) => {
    if (!apply) await tx.execute("SET TRANSACTION READ ONLY");
    await tx.execute("SET LOCAL lock_timeout = '5s'");
    await tx.execute("SET LOCAL statement_timeout = '300s'");
    const read = async <T>(text: string) => toRows<T>(await tx.execute(sql.raw(text)));

    const orgs = await read<{ id: string; slug: string; default_proxy_id: string | null }>(
      "SELECT id::text AS id, slug, default_proxy_id FROM organizations ORDER BY slug, id",
    );
    const custom = await read<{ id: string; org_id: string; label: string; enabled: boolean }>(
      "SELECT id::text AS id, org_id::text AS org_id, label, enabled FROM org_proxies ORDER BY org_id, label, id",
    );
    const orgSelections = await read<{ org_id: string; package_id: string; proxy_id: string }>(
      `SELECT org_id::text AS org_id, package_id, proxy_id FROM org_package_settings
        WHERE proxy_id IS NOT NULL ORDER BY org_id, package_id`,
    );
    const spaceSelections = await read<{
      org_id: string;
      space_id: string;
      space_name: string;
      package_id: string;
      proxy_id: string;
    }>(
      `SELECT s.org_id::text AS org_id, sp.space_id, s.name AS space_name, sp.package_id, sp.proxy_id
        FROM space_packages sp JOIN spaces s ON s.id = sp.space_id
        WHERE sp.proxy_id IS NOT NULL ORDER BY s.org_id, sp.space_id, sp.package_id`,
    );
    const schedules = await read<{
      org_id: string;
      id: string;
      name: string | null;
      space_id: string;
      package_id: string;
      enabled: boolean;
      proxy_id: string;
    }>(
      `SELECT org_id::text AS org_id, id, name, space_id, package_id, enabled,
          proxy_id_override AS proxy_id
        FROM package_schedules WHERE proxy_id_override IS NOT NULL
        ORDER BY org_id, enabled DESC, id`,
    );
    const keys = await read<{ org_id: string; id: string; name: string; scopes: string[] }>(
      `SELECT org_id::text AS org_id, id, name, scopes FROM api_keys
        WHERE ${retiredWhere(RETIRED.find((r) => name(r) === "api_keys.scopes")!)}
        ORDER BY org_id, id`,
    );
    const roles = await read<{ org_id: string; id: string; key: string; permissions: string[] }>(
      `SELECT org_id::text AS org_id, id, key, permissions FROM space_roles
        WHERE ${retiredWhere(RETIRED.find((r) => name(r) === "space_roles.permissions")!)}
        ORDER BY org_id, id`,
    );

    const customById = new Map(custom.map((row) => [row.id, row]));
    /** What a stored proxy id names in organization `orgId`, as the retired resolver read it. */
    const kind = (orgId: string, value: string) => {
      if (value === "none") return "none (no proxy)";
      if (env.systemProxies.has(value)) {
        return `system ${printableId(value)} ${quoted(env.systemProxies.get(value) ?? null)}`;
      }
      const row = customById.get(value);
      if (row && row.org_id === orgId) {
        return `custom ${row.id} ${quoted(row.label)}${row.enabled ? "" : " (disabled)"}`;
      }
      return `stale reference ${printableId(value)}${env.systemKnown ? "" : " (or a system proxy: SYSTEM_PROXIES is not set here)"}`;
    };
    const lines = new Map<string, string[]>();
    const add = (orgId: string, line: string) => {
      const list = lines.get(orgId) ?? [];
      list.push(`  ${line}`);
      lines.set(orgId, list);
    };
    const retiredOf = (grants: string[]) =>
      grants.filter((g) => (RETIRED_PROXY_PERMISSIONS as readonly string[]).includes(g)).join(", ");

    for (const org of orgs) {
      const own = custom.filter((row) => row.org_id === org.id);
      if (own.length > 0) {
        const enabled = own.filter((row) => row.enabled).length;
        add(
          org.id,
          `custom proxies: ${own.length} (${enabled} enabled, ${own.length - enabled} disabled): ${own
            .map((row) => `${quoted(row.label)}${row.enabled ? "" : " (disabled)"}`)
            .join(", ")}`,
        );
      }
      if (org.default_proxy_id !== null) {
        const pointer = kind(org.id, org.default_proxy_id);
        add(
          org.id,
          `default: ${pointer.startsWith("stale") ? `dangling ${pointer.slice(6)}` : pointer}`,
        );
      }
    }
    for (const row of orgSelections) {
      add(row.org_id, `organization level: ${row.package_id} → ${kind(row.org_id, row.proxy_id)}`);
    }
    for (const row of spaceSelections) {
      add(
        row.org_id,
        `space ${row.space_id} ${quoted(row.space_name)}: ${row.package_id} → ${kind(row.org_id, row.proxy_id)}`,
      );
    }
    for (const row of schedules) {
      const head = `schedule ${row.id} ${quoted(row.name)} (${row.package_id}, space ${row.space_id})`;
      add(
        row.org_id,
        row.enabled
          ? `${head} ENABLED → ${kind(row.org_id, row.proxy_id)} — it may depend on a fixed IP; after the upgrade it leaves through ${env.route}`
          : `${head} disabled → ${kind(row.org_id, row.proxy_id)}`,
      );
    }
    for (const row of keys) {
      add(row.org_id, `api key ${row.id} ${quoted(row.name)}: ${retiredOf(row.scopes)}`);
    }
    for (const row of roles) {
      add(row.org_id, `space role ${row.id} (${row.key}): ${retiredOf(row.permissions)}`);
    }
    for (const org of orgs) {
      const found = lines.get(org.id);
      if (!found) continue;
      out(`organization ${org.id} (${org.slug})`);
      for (const line of found) out(line);
      out(`  after the upgrade its runs leave through: ${env.route}`);
    }

    const elsewhere = RETIRED.filter(
      (r) =>
        (r.kind === "array" || r.kind === "delimited") &&
        r.table !== "api_keys" &&
        r.table !== "space_roles",
    );
    for (const r of elsewhere) {
      const [count] = await read<{ n: number }>(
        `SELECT count(*)::int AS n FROM ${r.table} WHERE ${retiredWhere(r)}`,
      );
      if (count!.n > 0) {
        out(`${name(r)}: ${count!.n} row(s) hold ${RETIRED_PROXY_PERMISSIONS.join("|")}`);
      }
    }
    for (const r of RETIRED.filter((r) => r.kind === "audit-url")) {
      const [count] = await read<{ n: number }>(
        `SELECT count(*)::int AS n FROM ${r.table} WHERE ${retiredWhere(r)}`,
      );
      if (count!.n > 0) {
        out(`${name(r)}: ${count!.n} proxy.created|proxy.updated event(s) record a proxy url`);
      }
    }
    const enabledSchedules = schedules.filter((row) => row.enabled).length;
    out(
      `custom proxies: ${custom.length}, default pointers: ${orgs.filter((o) => o.default_proxy_id !== null).length}, ` +
        `organization-level selections: ${orgSelections.length}, space-level selections: ${spaceSelections.length}, ` +
        `schedule overrides: ${schedules.length} (${enabledSchedules} enabled), ` +
        `api keys: ${keys.length}, space roles: ${roles.length}`,
    );

    if (apply) {
      for (const r of RETIRED) {
        const statement = retireStatement(r, retiredWhere(r), RETIRED_PROXY_PERMISSIONS);
        const written = toRows(await tx.execute(sql.raw(statement))).length;
        const verb =
          r.kind === "rows" ? "deleted" : r.kind === "audit-url" ? "url removed" : "cleared";
        if (written > 0) out(`  ${name(r)}: ${verb} in ${written} row(s)`);
      }
    }
    const remaining: string[] = [];
    for (const r of RETIRED) {
      const [row] = await read<{ left: boolean }>(
        `SELECT EXISTS (SELECT 1 FROM ${r.table} WHERE ${retiredWhere(r)}) AS left`,
      );
      if (row!.left) remaining.push(name(r));
    }
    if (apply && remaining.length > 0) {
      throw new Error(`left after the writes, rolled back: ${remaining.join(", ")}`);
    }
    return remaining;
  });

  if (left.length > 0 || env.remains.length > 0) {
    out(
      "Choose the instance route (PROXY_URL, http:// only, or none) for every organization at once. A site-specific need " +
        "(a geolocation, a fixed IP) moves to the service that visits the page: Firecrawl's own proxy or location " +
        "setting, a remote browser's. A tenant's proxy is never promoted to the instance by this script.",
    );
  }
  if (!apply) {
    const remains = [
      ...env.remains,
      ...(left.length > 0 ? [`in the database: ${left.join(", ")}`] : []),
    ];
    out(remains.length > 0 ? `left to retire: ${remains.join("; ")}` : "nothing to retire");
    out(
      "0075: DRY RUN — nothing written. Re-run with --apply to retire the rows above (pg_dump first: their values are lost).",
    );
    return { remains: remains.length > 0 };
  }
  if (env.remains.length > 0) {
    out(`left in the environment, the operator's to change: ${env.remains.join("; ")}`);
  }
  out("0075: APPLIED — committed.");
  return { remains: false };
}

if (import.meta.main) {
  let apply = false;
  try {
    const { values } = parseArgs({
      args: process.argv.slice(2),
      options: { apply: { type: "boolean" } },
      strict: true,
    });
    apply = values.apply === true;
  } catch (error) {
    process.stdout.write(
      `0075: ${getErrorMessage(error)} — usage: 0075-retire-run-proxy-selection.ts [--apply]\n`,
    );
    process.exit(2);
  }
  exitUnlessDatabaseNamed();
  let code = 1;
  try {
    const out = (line: string) => process.stdout.write(`${line}\n`);
    out(`0075 — ${apply ? "APPLY" : "DRY RUN"}`);
    // The environment is audited before the database client loads: its import validates the
    // platform's env schema, which may refuse the very `PROXY_URL` the audit names.
    const { remains } = await runRetireRunProxySelection({ apply, out });
    code = remains ? 1 : 0;
  } catch (error) {
    process.stdout.write(`0075: FAILED — ${getErrorMessage(error)}\n`);
  } finally {
    const client = await import("@appstrate/db/client").catch(() => null);
    await client?.closeDb();
  }
  process.exit(code);
}
