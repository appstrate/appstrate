#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0

/**
 * 0081 — what a personal assistant is told outside the chat leaves two parameters of its input,
 * `message` and `history`, for its own place. For an instance that ran a build of `main` between two
 * releases: a release creates an assistant in the form this script gives it. Run after `0080` with
 * the app STOPPED (a run it executes meanwhile would be rewritten under it) and before the platform
 * serves: it refuses to boot while a row is left (the `0081` entry of `PENDING_DATA_SCRIPTS`,
 * `apps/api/src/lib/boot-guards/pending-data-scripts.ts`). Rollback: scripts/migration/README.md,
 * "0081".
 *
 *   set -a && . ./.env && set +a && bun scripts/migration/0081-assistant-message.ts [--apply]
 *
 * - The definition (`packages.draft_manifest`, its only copy: an assistant has no version) loses the
 *   two fields, and its whole `input` when it held nothing else, and declares a required message
 *   with attachments. `lock_version` is incremented, so an editor tab opened before is refused its
 *   save. The values and locks stored for the two fields go, as the next save would prune them.
 * - A schedule's text becomes its message, word for word. One that gives no text is given the value
 *   stored for the field, which each of its runs was sent. What else its input holds stays there, a
 *   `history` included: each run shows it to the model as before. One left without a message stays
 *   on or off and is listed: while on, each of its runs fails with `message_required`.
 * - A run's text becomes its message, `message_authored` when its record says the person gave that
 *   field, and its history its `reported_history`. A deleted assistant's too: its runs are read.
 * - A blank text is no message. A history moves whole or not at all: with one line whose role is
 *   neither `user` nor `assistant`, that lacks its role or its text, or that holds anything else, it
 *   stays in the input, every line as it was, and is counted.
 *
 * An assistant whose owner removed or changed both fields takes no message: it is counted and left,
 * with its schedules and runs. No other agent is touched, nor any of its versions, schedules or runs.
 *
 * Once a message is stored where this release keeps one, the conversion is behind the instance
 * (`ASSISTANT_MESSAGE.awaited`): a row of the old form is then a member's own, and the script says so
 * and writes nothing. A second `--apply` ends there too, or finds nothing to change.
 *
 * One transaction, whose statements bring no text into this process: it exits 1, nothing written,
 * if a row would be left. Dry run by default (rolled back); `--apply` commits. Targets
 * `DATABASE_URL` or `PGLITE_DATA_DIR`, exits 2 with neither (`lib/database-target.ts`).
 */

import { parseArgs } from "node:util";
import { sql, type SQL } from "drizzle-orm";
import { AGENT_MESSAGE_MAX_BYTES } from "@appstrate/core/agent-message";
import { describeDatabaseTarget, exitUnlessDatabaseNamed } from "./lib/database-target.ts";
import { reasonOf } from "./lib/failure-reason.ts";
import { table } from "./lib/report-table.ts";

class DryRunRollback extends Error {}

const FIELDS = sql`'{message,history}'::text[]`;

/** The JSON value `text` is a text that says something: `isBlankMessage` trims the same characters. */
const says = (text: SQL) =>
  sql`(jsonb_typeof(${text}) = 'string' AND (${text} #>> '{}') ~ ${sql.raw(
    String.raw`'[^\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]'`,
  )})`;

/** The manifest `m` without the two fields in the list it holds at `path`, or without an emptied one. */
const withoutFields = (m: SQL, path: SQL) => sql`CASE
  WHEN jsonb_typeof(${m} #> ${path}) IS DISTINCT FROM 'array' THEN ${m}
  WHEN (${m} #> ${path}) - ${FIELDS} = '[]' THEN ${m} #- ${path}
  ELSE jsonb_set(${m}, ${path}, (${m} #> ${path}) - ${FIELDS}) END`;

export interface AssistantMessageReport {
  /** The assistants converted; `settings`: the levels whose stored values or locks went with it. */
  assistants: { orgId: string; id: string; settings: string[] }[];
  /** Assistants in neither form, which take no message: left as they are. */
  takeNone: number;
  schedules: { texts: number; blank: number; stored: number; keepOther: number };
  /** Every schedule of an assistant that lacks the message it requires. */
  silent: { orgId: string; id: string; enabled: boolean }[];
  runs: {
    total: number;
    texts: number;
    authored: number;
    blank: number;
    histories: number;
    ofDeleted: number;
    /** Over what a launch takes: run again, they are refused with `message_too_large`. */
    tooLarge: number;
  };
  /** Runs whose history stays in their input, and the lines that are no message. */
  keptHistories: { runs: number; lines: number };
}

/** `null` when the conversion is behind this instance. */
export async function runAssistantMessage(options: {
  apply: boolean;
  out: (line: string) => void;
}): Promise<AssistantMessageReport | null> {
  const { apply, out } = options;
  // Imported here: `@appstrate/db/client` opens its database on import, after the entry guard.
  const { db, toRows } = await import("@appstrate/db/client");
  // The boot guard's own predicates: what it counts is exactly what this script changes.
  const { ASSISTANT_MESSAGE } =
    await import("../../apps/api/src/lib/boot-guards/pending-data-scripts.ts");
  const { definitions, schedules, runs, history, historyLine, required } = ASSISTANT_MESSAGE;
  out(await describeDatabaseTarget());

  const text = sql`(r.input -> 'message')`;
  const lines = sql`jsonb_array_elements(CASE jsonb_typeof(r.input -> 'history')
    WHEN 'array' THEN r.input -> 'history' END)`;
  const authored = sql`COALESCE('message' = ANY(r.authored_fields), false)`;
  const moved = sql`array_remove(ARRAY[
    CASE jsonb_typeof(${text}) WHEN 'string' THEN 'message' END,
    CASE WHEN ${history} THEN 'history' END], NULL)`;

  let report: AssistantMessageReport | undefined;
  try {
    await db.transaction(async (tx) => {
      const rows = async <T>(query: SQL) => toRows<T>(await tx.execute(query));
      const row = async <T>(query: SQL) => (await rows<T>(query))[0]!;
      await tx.execute(sql`SET LOCAL lock_timeout = '5s'`);
      await tx.execute(sql`SET LOCAL statement_timeout = '300s'`);
      const { awaited } = await row<{ awaited: boolean }>(
        sql`SELECT ${ASSISTANT_MESSAGE.awaited} AS awaited`,
      );
      if (!awaited) return;

      const changedRuns = await row<AssistantMessageReport["runs"]>(sql`SELECT
          count(*)::int AS total,
          count(*) FILTER (WHERE said)::int AS texts,
          count(*) FILTER (WHERE said AND authored)::int AS authored,
          count(*) FILTER (WHERE NOT said AND has_text)::int AS blank,
          count(*) FILTER (WHERE lines > 0)::int AS histories,
          count(*) FILTER (WHERE of_deleted)::int AS "ofDeleted",
          count(*) FILTER (WHERE bytes > ${AGENT_MESSAGE_MAX_BYTES}::int)::int AS "tooLarge"
        FROM (SELECT ${says(text)} AS said, jsonb_typeof(${text}) = 'string' AS has_text,
            ${authored} AS authored, told.lines,
            COALESCE(octet_length(r.input ->> 'message'), 0) + told.bytes AS bytes,
            NOT EXISTS (SELECT 1 FROM spaces s WHERE s.assistant_package_id = r.package_id)
              AS of_deleted
          FROM runs r
          CROSS JOIN LATERAL (SELECT count(*) AS lines,
              COALESCE(sum(octet_length(line ->> 'text')), 0) AS bytes
            FROM ${lines} line WHERE ${history}) told
          WHERE ${runs}) changed`);
      await tx.execute(sql`UPDATE runs r SET
          message = CASE WHEN ${says(text)}
            THEN jsonb_build_object('text', ${text}, 'files', '[]'::jsonb) END,
          message_authored = CASE WHEN ${says(text)} THEN ${authored} END,
          reported_history = CASE WHEN ${history} THEN (SELECT jsonb_agg(
              jsonb_build_object('role', line -> 'role', 'content', line -> 'text') ORDER BY n)
            FROM ${lines} WITH ORDINALITY told(line, n)) END,
          input = NULLIF(r.input - ${moved}, '{}'),
          authored_fields = CASE WHEN r.authored_fields IS NOT NULL THEN
            ARRAY(SELECT field FROM unnest(r.authored_fields) WITH ORDINALITY given(field, n)
              WHERE field <> ALL (${moved}) ORDER BY n) END
        WHERE ${runs}`);
      const keptHistories = await row<AssistantMessageReport["keptHistories"]>(sql`SELECT
          count(*)::int AS runs,
          COALESCE(sum((SELECT count(*) FROM ${lines} line WHERE NOT ${historyLine})), 0)::int AS lines
        FROM runs r
        WHERE r.of_assistant AND r.message_session_id IS NULL AND r.input ? 'history'`);

      // Before the texts move: a schedule whose own is blank gives one.
      const stored = await rows(sql`UPDATE package_schedules ps SET
          updated_at = now(), message = jsonb_build_object('text', given.text)
        FROM (SELECT p.id, COALESCE(
              sp.input_settings #> '{values,message}',
              op.input_values -> 'message',
              p.draft_manifest #> '{input,schema,properties,message,default}') AS text
            FROM packages p
            LEFT JOIN space_packages sp ON sp.package_id = p.id AND sp.space_id =
              (SELECT s.id FROM spaces s WHERE s.assistant_package_id = p.id)
            LEFT JOIN org_package_settings op ON op.package_id = p.id AND op.org_id = p.org_id
            WHERE ${definitions}) given
        WHERE ps.package_id = given.id
          AND NOT COALESCE(ps.input ? 'message', false) AND ${says(sql`given.text`)}
        RETURNING ps.id`);
      const texts = await rows<{ said: boolean; other: boolean }>(sql`UPDATE package_schedules ps
        SET updated_at = now(), input = ps.input - 'message',
          message = CASE WHEN ${says(sql`(ps.input -> 'message')`)}
            THEN jsonb_build_object('text', ps.input -> 'message') END
        WHERE ${schedules}
        RETURNING ps.message IS NOT NULL AS said, ps.input <> '{}' AS other`);

      const settings = await rows<{ id: string; level: string }>(sql`WITH space AS (
          UPDATE space_packages sp SET updated_at = now(), input_settings = jsonb_set(
            sp.input_settings #- '{values,message}' #- '{values,history}',
            '{locked}', COALESCE(sp.input_settings -> 'locked', '[]') - ${FIELDS})
          FROM packages p WHERE sp.package_id = p.id AND ${definitions}
            AND (sp.input_settings -> 'values' ?| ${FIELDS}
              OR sp.input_settings -> 'locked' ?| ${FIELDS})
          RETURNING p.id
        ), organization AS (
          UPDATE org_package_settings op SET updated_at = now(),
            input_values = op.input_values - ${FIELDS}
          FROM packages p WHERE op.package_id = p.id AND ${definitions}
            AND op.input_values ?| ${FIELDS}
          RETURNING p.id
        )
        SELECT id, 'space' AS level FROM space
        UNION ALL SELECT id, 'organization' FROM organization`);
      // Last: which schedules, runs and settings are an assistant's to change is told by its fields.
      const converted = await rows<{ orgId: string; id: string }>(sql`WITH converted AS (
          UPDATE packages p SET lock_version = p.lock_version + 1, draft_manifest = (
            SELECT jsonb_set(d.m, '{_meta}', COALESCE(d.m -> '_meta', '{}') || jsonb_build_object(
              'dev.appstrate/interaction',
              COALESCE(d.m #> '{_meta,dev.appstrate/interaction}', '{}')
                || '{"message": {"required": true, "attachments": true}}'))
            FROM (SELECT p.draft_manifest
                #- '{input,schema,properties,message}' #- '{input,schema,properties,history}'
                #- '{input,ui_hints,message}' #- '{input,ui_hints,history}' AS m) a
              CROSS JOIN LATERAL
                (SELECT ${withoutFields(sql`a.m`, sql`'{input,schema,required}'`)} AS m) b
              CROSS JOIN LATERAL
                (SELECT ${withoutFields(sql`b.m`, sql`'{input,property_order}'`)} AS m) c
              CROSS JOIN LATERAL (SELECT CASE c.m #> '{input,schema,properties}'
                WHEN '{}' THEN c.m - 'input' ELSE c.m END AS m) d)
          WHERE ${definitions}
          RETURNING p.org_id, p.id
        )
        SELECT org_id AS "orgId", id FROM converted ORDER BY org_id, id`);
      const { takeNone } = await row<{ takeNone: number }>(sql`SELECT count(*)::int AS "takeNone"
        FROM packages p JOIN spaces s ON s.assistant_package_id = p.id
        WHERE p.draft_manifest #> '{_meta,dev.appstrate/interaction,message}' IS NULL`);
      const silent = await rows<AssistantMessageReport["silent"][number]>(sql`SELECT
          ps.org_id AS "orgId", ps.id, ps.enabled
        FROM package_schedules ps JOIN spaces s ON s.assistant_package_id = ps.package_id
          JOIN packages p ON p.id = ps.package_id
        WHERE ps.message IS NULL AND ${required} ORDER BY ps.org_id, ps.id`);

      report = {
        assistants: converted.map(({ orgId, id }) => ({
          orgId,
          id,
          settings: settings.filter((level) => level.id === id).map(({ level }) => level),
        })),
        takeNone,
        schedules: {
          texts: texts.filter(({ said }) => said).length,
          blank: texts.filter(({ said }) => !said).length,
          stored: stored.length,
          keepOther: texts.filter(({ other }) => other).length,
        },
        silent,
        runs: changedRuns,
        keptHistories,
      };
      describe(report).forEach(out);
      // Before the commit, and not through the guard: it takes the first message stored as the proof.
      const { left } = await row<{ left: number }>(sql`SELECT ${ASSISTANT_MESSAGE.left} AS left`);
      out(`assistants, schedules and runs left: ${left}`);
      if (left !== 0) throw new Error("rows would be left in the old form: nothing written");
      if (!apply) throw new DryRunRollback();
    });
  } catch (error) {
    if (!(error instanceof DryRunRollback)) throw error;
    out("0081: DRY RUN — rolled back, nothing written. Re-run with --apply to commit.");
    return report!;
  }
  out(
    report
      ? "0081: APPLIED — committed."
      : "0081: messages are stored here already, so the conversion is behind this instance: nothing written.",
  );
  return report ?? null;
}

const describe = (r: AssistantMessageReport): string[] => [
  ...table(
    ["organization", "assistant converted", "stored values or locks removed"],
    r.assistants.map(({ orgId, id, settings }) => [orgId, id, settings.join(", ") || "none"]),
  ),
  `assistants: ${r.assistants.length} converted, ${r.takeNone} that take no message left as they are`,
  `schedules: ${r.schedules.texts} texts moved, ${r.schedules.stored} given the stored value, ` +
    `${r.schedules.blank} blank texts dropped, ${r.schedules.keepOther} with other values, kept`,
  ...table(
    ["organization", "schedule without a message", "state"],
    r.silent.map(({ orgId, id, enabled }) => [orgId, id, enabled ? "on, its runs fail" : "off"]),
  ),
  `runs: ${r.runs.total} changed, ${r.runs.ofDeleted} of a deleted assistant`,
  `  ${r.runs.texts} texts moved, ${r.runs.authored} written by the person; ` +
    `${r.runs.blank} blank texts dropped; ${r.runs.histories} histories moved`,
  `  ${r.runs.tooLarge} larger than a launch takes: moved whole, refused if run again`,
  `runs whose history stays in their input: ${r.keptHistories.runs}, ` +
    `for ${r.keptHistories.lines} lines that are no message`,
];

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
    out(`0081 — ${apply ? "APPLY" : "DRY RUN"}`);
    await runAssistantMessage({ apply, out });
    code = 0;
  } catch (error) {
    process.stdout.write(`0081: FAILED — ${reasonOf(error)}\n`);
  } finally {
    await closeDb?.();
  }
  process.exit(code);
}
