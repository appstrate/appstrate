#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0

/**
 * Lists what a launch without its required file reaches in one database: the agents whose draft or a
 * published version requires a file field, the schedules on them, and the runs of the last 90 days
 * that began without the file, by agent and by door. From this release each of those launches is
 * refused, where the release before started the agent on nothing. To run before the upgrade, with
 * this release's image, on the database as the release before left it.
 *
 *   set -a && . ./.env && set +a && bun scripts/migration/required-file-fields.ts
 *
 * It only reads, which the read-only transaction holds it to, so the app may be serving. It prints
 * identifiers, names of fields and counts, never a value a run or a schedule was given.
 *
 * - A run is judged on the definition it names: a draft may have changed since, a version cannot.
 * - A run that continues another is not counted: it needs no file.
 * - A run whose definition is gone is counted apart: nothing says what it asked for.
 * - The door is what the run records: a schedule, a remote run (the command line running the agent
 *   itself), a tool call of a chat or of an agent, a message of a conversation, an API key, else a
 *   person (the dashboard, the command line, an MCP client).
 *
 * Targets `DATABASE_URL` or `PGLITE_DATA_DIR`, exits 2 with neither (`lib/database-target.ts`).
 */

import { parseArgs } from "node:util";
import { sql, type SQL } from "drizzle-orm";
import { getErrorMessage } from "@appstrate/core/errors";
import { asJSONSchemaObject, isFileField } from "@appstrate/core/form";
import type { Db } from "@appstrate/db/client";
import { describeDatabaseTarget, exitUnlessDatabaseNamed } from "./lib/database-target.ts";
import { table } from "./lib/report-table.ts";

interface Definition {
  id: string;
  orgId: string | null;
  /** The definition of one inline run, which no agent holds. */
  inline: boolean;
  /** As `runs.version_ref` names it: a published version, or `draft`. */
  version: string;
  schema: unknown;
}

export interface RequiredFileReport {
  agents: { orgId: string; id: string; definitions: string[]; fields: string[] }[];
  /** `version` is the one the schedule names; without one, it runs the agent's own. */
  schedules: { orgId: string; id: string; agent: string; version: string; enabled: boolean }[];
  /** `began` counts the runs that continue no other, `without` those of them that lack a file. */
  runs: { orgId: string; agent: string; door: string; began: number; without: number }[];
  /** Runs that continue no other, whose definition is gone. */
  unjudged: number;
}

const requiredFiles = (schema: unknown): string[] => {
  const { properties, required } = asJSONSchemaObject(schema);
  return Array.isArray(required) ? required.filter((key) => isFileField(properties?.[key])) : [];
};

/** `pageSize`: the agents read at a time, with every version of each. */
export async function listRequiredFileFields(db: Db, pageSize = 200): Promise<RequiredFileReport> {
  // Imported here: `@appstrate/db/client` opens its database on import, after the entry guard.
  const { toRows } = await import("@appstrate/db/client");
  return db.transaction(
    async (tx) => {
      const rows = async <T>(query: SQL) => toRows<T>(await tx.execute(query));
      await tx.execute(sql`SET LOCAL statement_timeout = '300s'`);

      const columns = await rows<{ name: string }>(sql`SELECT column_name AS name
        FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'runs'`);
      /** `column` of a run holds something, which no run does before the release that adds it. */
      const has = (column: string) =>
        columns.some(({ name }) => name === column)
          ? sql`r.${sql.identifier(column)} IS NOT NULL`
          : sql`false`;
      const began = sql`r.started_at >= now() - interval '90 days'
        AND NOT (${has("previous_run_id")} OR ${has("exchange_id")})`;

      const agents = new Map<string, RequiredFileReport["agents"][number]>();
      const runs = new Map<string, RequiredFileReport["runs"][number]>();
      for (let after: string | undefined = ""; after !== undefined;) {
        const page: Definition[] = await rows<Definition>(sql`WITH page AS (
            SELECT p.id, p.org_id, p.ephemeral, p.draft_manifest FROM packages p
            WHERE p.type = 'agent' AND p.id > ${after} ORDER BY p.id LIMIT ${pageSize}::int)
          SELECT id, org_id::text AS "orgId", ephemeral AS inline, 'draft' AS version,
            draft_manifest #> '{input,schema}' AS schema
          FROM page
          UNION ALL
          SELECT page.id, page.org_id::text, false, v.version, v.manifest #> '{input,schema}'
          FROM page JOIN package_versions v ON v.package_id = page.id
          ORDER BY id, version`);
        after = page.at(-1)?.id;

        const asking = page.flatMap(({ schema, ...definition }) => {
          const fields = schema ? requiredFiles(schema) : [];
          return fields.length > 0 ? [{ ...definition, fields }] : [];
        });
        if (asking.length === 0) continue;
        for (const { id, orgId, inline, version, fields } of asking) {
          if (inline) continue;
          const known = agents.get(id);
          const agent = known ?? { orgId: orgId ?? "system", id, definitions: [], fields: [] };
          agent.definitions.push(version);
          agent.fields = [...new Set([...agent.fields, ...fields])];
          agents.set(id, agent);
        }

        const counted = await rows<RequiredFileReport["runs"][number]>(sql`SELECT
            r.org_id::text AS "orgId", door.name AS door,
            CASE WHEN a.inline THEN 'inline runs' ELSE a.id END AS agent,
            count(*)::int AS began, count(*) FILTER (WHERE EXISTS (
              SELECT 1 FROM jsonb_array_elements_text(a.fields) f(name)
              WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(
                CASE jsonb_typeof(r.input -> f.name) WHEN 'array' THEN r.input -> f.name
                  ELSE jsonb_build_array(r.input -> f.name) END) given(value)
                WHERE given.value NOT IN ('null', '""'))))::int AS without
          FROM jsonb_to_recordset(${JSON.stringify(asking)}::jsonb)
            AS a(id text, version text, inline boolean, fields jsonb)
          JOIN runs r ON r.package_id = a.id AND r.version_ref = a.version
          CROSS JOIN LATERAL (SELECT CASE
            WHEN ${has("message_session_id")} THEN 'conversation'
            WHEN r.schedule_id IS NOT NULL THEN 'schedule'
            WHEN r.run_origin = 'remote' THEN 'remote run'
            WHEN ${has("origin_chat_session_id")} OR ${has("origin_run_id")} THEN 'chat or agent'
            WHEN r.api_key_id IS NOT NULL THEN 'API key'
            ELSE 'person' END AS name) door
          WHERE ${began}
          GROUP BY 1, 2, 3`);
        for (const row of counted) {
          const key = [row.orgId, row.agent, row.door].join(" ");
          const total = runs.get(key);
          runs.set(key, {
            ...row,
            began: row.began + (total?.began ?? 0),
            without: row.without + (total?.without ?? 0),
          });
        }
      }

      const schedules = await rows<RequiredFileReport["schedules"][number]>(sql`SELECT
          s.org_id::text AS "orgId", s.id, s.package_id AS agent, s.enabled,
          COALESCE(s.version_override, 'the agent''s own') AS version
        FROM package_schedules s
        WHERE s.package_id IN
          (SELECT jsonb_array_elements_text(${JSON.stringify([...agents.keys()])}::jsonb))
        ORDER BY s.org_id, s.package_id, s.id`);
      const [gone] = await rows<{ count: number }>(sql`SELECT count(*)::int AS count FROM runs r
        LEFT JOIN packages p ON p.id = r.package_id
        LEFT JOIN package_versions v ON v.package_id = r.package_id AND v.version = r.version_ref
        WHERE ${began}
          AND CASE r.version_ref WHEN 'draft' THEN p.draft_manifest ELSE v.manifest END IS NULL`);
      return {
        agents: [...agents.values()],
        schedules,
        runs: [...runs.values()].sort(
          (a, b) =>
            b.without - a.without || (a.agent + a.door).localeCompare(b.agent + b.door, "en"),
        ),
        unjudged: gone!.count,
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

export const describeRequiredFiles = ({
  agents,
  schedules,
  runs,
  unjudged,
}: RequiredFileReport): string[] => [
  ...table(
    ["organization", "agent that requires a file", "in", "fields"],
    agents.map((a) => [a.orgId, a.id, a.definitions.join(", "), a.fields.join(", ")]),
  ),
  `agents: ${agents.length}`,
  ...table(
    ["organization", "schedule on one of them", "agent", "version", "state"],
    schedules.map((s) => [s.orgId, s.id, s.agent, s.version, s.enabled ? "on" : "off"]),
  ),
  `schedules: ${schedules.length}`,
  ...table(
    ["organization", "agent", "door", "runs begun in 90 days", "without the file"],
    runs.map((r) => [r.orgId, r.agent, r.door, String(r.began), String(r.without)]),
  ),
  `runs begun without the file: ${runs.reduce((sum, { without }) => sum + without, 0)}`,
  `runs not judged, their definition gone: ${unjudged}`,
];

if (import.meta.main) {
  exitUnlessDatabaseNamed();
  let code = 1;
  let closeDb: (() => Promise<void>) | undefined;
  try {
    parseArgs({ args: process.argv.slice(2), options: {}, strict: true });
    const client = await import("@appstrate/db/client");
    closeDb = client.closeDb;
    const lines = [await describeDatabaseTarget()];
    lines.push(...describeRequiredFiles(await listRequiredFileFields(client.db)));
    process.stdout.write(`${lines.join("\n")}\n`);
    code = 0;
  } catch (error) {
    process.stdout.write(`required-file-fields: FAILED — ${getErrorMessage(error)}\n`);
  } finally {
    await closeDb?.();
  }
  process.exit(code);
}
