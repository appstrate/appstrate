#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0

/**
 * 0081 — what a personal assistant is told outside the chat leaves two parameters of its input,
 * `message` and `history`, for its own place. For an instance that ran a build of `main` between two
 * releases: a release creates an assistant in the form this script gives it. Run after `0080` with
 * the app STOPPED (a run it executes meanwhile would be rewritten under it) and before the platform
 * serves: it refuses to boot while an assistant is as that build created it (the `0081` entry of
 * `PENDING_DATA_SCRIPTS`). Rollback: scripts/migration/README.md, "0081".
 *
 *   set -a && . ./.env && set +a && bun scripts/migration/0081-assistant-message.ts [--apply]
 *
 * - The definition (`packages.draft_manifest`, its only copy) loses the two fields, and its whole
 *   `input` when it held nothing else, and declares a required message with attachments. An editor
 *   tab opened before is refused its save. The values and locks stored for the two fields go.
 * - A schedule's text becomes its message, word for word. One that gives no text is given the value
 *   stored for the field, which each of its runs was sent. What else its input holds stays there, a
 *   `history` included. One left without a message stays on or off and is listed: while on, each of
 *   its runs fails with `message_required`.
 * - A run's text becomes its message, `message_authored` when its record says the person gave that
 *   field, and its history its `reported_history`. A deleted assistant's too: its runs are read.
 * - A blank text is no message. A history that holds a line other than
 *   `{ role: user or assistant, text }` stays whole in the input, and is counted.
 * - Each field is told by the form the platform gave it, and goes on its own. A property of either
 *   name in another form is a parameter its owner wrote: it stays, with its values, its lock and what
 *   schedules and runs hold under that name.
 *
 * An assistant whose owner removed or changed both fields takes no message: it is counted and left,
 * with its schedules and runs. No other agent is touched, nor any of its versions, schedules or runs.
 *
 * While one assistant is as that build created it, those their owners saved are converted too. Once
 * none is, a row in the old form is a member's own (`ASSISTANT_MESSAGE.awaited`): the script says so
 * and writes nothing.
 *
 * One transaction, whose statements bring no text into this process: it exits 1, nothing written,
 * if a row would be left. Dry run by default (rolled back); `--apply` commits. Targets
 * `DATABASE_URL` or `PGLITE_DATA_DIR`, exits 2 with neither (`lib/database-target.ts`).
 */

import { parseArgs } from "node:util";
import { sql, type SQL } from "drizzle-orm";
import { describeDatabaseTarget, exitUnlessDatabaseNamed } from "./lib/database-target.ts";
import { reasonOf } from "./lib/failure-reason.ts";
import { table } from "./lib/report-table.ts";

class DryRunRollback extends Error {}

/** The JSON value `text` is a text that says something: `isBlankMessage` trims the same characters. */
const says = (text: SQL) =>
  sql`(jsonb_typeof(${text}) = 'string' AND (${text} #>> '{}') ~ ${sql.raw(
    String.raw`'[^\u0009-\u000D\u0020\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]'`,
  )})`;

/** The manifest of the assistant `a` without its former fields, nor a list they leave empty. */
const WITHOUT_FORMER = [
  sql`'{input,schema,properties}'`,
  sql`'{input,schema,required}'`,
  sql`'{input,ui_hints}'`,
  sql`'{input,property_order}'`,
].reduce(
  (manifest, path) => sql`jsonb_set_lax(${manifest}, ${path},
    NULLIF((a.manifest #> ${path}) - a.former, '[]'), false, 'delete_key')`,
  sql`a.manifest`,
);

export interface AssistantMessageReport {
  /** The assistants converted; `settings`: the levels whose stored values or locks went with it. */
  assistants: { orgId: string; id: string; settings: string[] }[];
  /** Assistants in neither form, which take no message: left as they are. */
  takeNone: number;
  schedules: { texts: number; blank: number; stored: number };
  /** Every schedule of an assistant that lacks the message it requires. */
  silent: { orgId: string; id: string; enabled: boolean }[];
  runs: { total: number; texts: number; authored: number; histories: number };
  /** Runs whose history stays in their input. */
  keptHistories: number;
}

/** `null` when nothing is awaited. */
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
  const { assistants, definitions, required, schedules, runFields } = ASSISTANT_MESSAGE;
  out(await describeDatabaseTarget());

  const said = sql`('message' = ANY (moved.fields) AND ${says(sql`(r.input -> 'message')`)})`;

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

      const changedRuns = await row<AssistantMessageReport["runs"]>(sql`WITH changed AS (
          UPDATE runs r SET
            message = CASE WHEN ${said}
              THEN jsonb_build_object('text', r.input -> 'message', 'files', '[]'::jsonb) END,
            message_authored = CASE WHEN ${said}
              THEN COALESCE('message' = ANY (r.authored_fields), false) END,
            reported_history = CASE WHEN 'history' = ANY (moved.fields) THEN (SELECT jsonb_agg(
                jsonb_build_object('role', line -> 'role', 'content', line -> 'text') ORDER BY n)
              FROM jsonb_array_elements(r.input -> 'history') WITH ORDINALITY lines(line, n)) END,
            input = NULLIF(r.input - moved.fields, '{}'),
            authored_fields = CASE WHEN r.authored_fields IS NOT NULL THEN
              ARRAY(SELECT field FROM unnest(r.authored_fields) WITH ORDINALITY given(field, n)
                WHERE field <> ALL (moved.fields) ORDER BY n) END
          FROM (SELECT id, array_agg(name) AS fields
            FROM ${runFields} field WHERE told GROUP BY id) moved
          WHERE r.id = moved.id
          RETURNING r.message IS NOT NULL AS said, r.message_authored AS authored,
            r.reported_history IS NOT NULL AS reported
        )
        SELECT count(*)::int AS total, count(*) FILTER (WHERE said)::int AS texts,
          count(*) FILTER (WHERE authored)::int AS authored,
          count(*) FILTER (WHERE reported)::int AS histories
        FROM changed`);
      const { keptHistories } = await row<{ keptHistories: number }>(sql`SELECT
          count(*)::int AS "keptHistories"
        FROM ${runFields} field WHERE name = 'history'`);

      // Before the texts move: a schedule whose own is blank gives one.
      const stored = await rows(sql`UPDATE package_schedules ps SET
          updated_at = now(), message = jsonb_build_object('text', given.text)
        FROM (SELECT a.id, COALESCE(
              sp.input_settings #> '{values,message}',
              op.input_values -> 'message',
              a.manifest #> '{input,schema,properties,message,default}') AS text
            FROM ${assistants} a
            LEFT JOIN space_packages sp ON sp.package_id = a.id AND sp.space_id = a.space_id
            LEFT JOIN org_package_settings op ON op.package_id = a.id AND op.org_id = a.org_id
            WHERE ${definitions} AND 'message' = ANY (a.former)) given
        WHERE ps.package_id = given.id
          AND NOT COALESCE(ps.input ? 'message', false) AND ${says(sql`given.text`)}
        RETURNING ps.id`);
      const texts = await rows<{ said: boolean }>(sql`UPDATE package_schedules ps
        SET updated_at = now(), input = ps.input - 'message',
          message = CASE WHEN ${says(sql`(ps.input -> 'message')`)}
            THEN jsonb_build_object('text', ps.input -> 'message') END
        FROM ${assistants} a WHERE ${schedules}
        RETURNING ps.message IS NOT NULL AS said`);

      const settings = await rows<{ id: string; level: string }>(sql`WITH space AS (
          UPDATE space_packages sp SET updated_at = now(), input_settings = jsonb_build_object(
            'values', (sp.input_settings -> 'values') - a.former,
            'locked', (sp.input_settings -> 'locked') - a.former)
          FROM ${assistants} a WHERE sp.package_id = a.id AND ${definitions}
            AND (sp.input_settings -> 'values' ?| a.former
              OR sp.input_settings -> 'locked' ?| a.former)
          RETURNING a.id
        ), organization AS (
          UPDATE org_package_settings op SET updated_at = now(),
            input_values = op.input_values - a.former
          FROM ${assistants} a WHERE op.package_id = a.id AND ${definitions}
            AND op.input_values ?| a.former
          RETURNING a.id
        )
        SELECT id, 'space' AS level FROM space
        UNION ALL SELECT id, 'organization' FROM organization`);
      // Last: which schedules, runs and settings are an assistant's to change is told by its fields.
      const converted = await rows<{ orgId: string; id: string }>(sql`WITH converted AS (
          UPDATE packages p SET lock_version = p.lock_version + 1, draft_manifest = jsonb_set(
            CASE (a.manifest #> '{input,schema,properties}') - a.former
              WHEN '{}' THEN a.manifest - 'input' ELSE ${WITHOUT_FORMER} END,
            '{_meta}', COALESCE(a.manifest -> '_meta', '{}') || jsonb_build_object(
              'dev.appstrate/interaction',
              COALESCE(a.manifest #> '{_meta,dev.appstrate/interaction}', '{}')
                || '{"message": {"required": true, "attachments": true}}'))
          FROM ${assistants} a WHERE p.id = a.id AND ${definitions}
          RETURNING p.org_id, p.id
        )
        SELECT org_id AS "orgId", id FROM converted ORDER BY org_id, id`);
      const { takeNone } = await row<{ takeNone: number }>(sql`SELECT count(*)::int AS "takeNone"
        FROM ${assistants} a
        WHERE a.manifest #> '{_meta,dev.appstrate/interaction,message}' IS NULL`);
      const silent = await rows<AssistantMessageReport["silent"][number]>(sql`SELECT
          ps.org_id AS "orgId", ps.id, ps.enabled
        FROM package_schedules ps JOIN ${assistants} a ON a.id = ps.package_id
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
        },
        silent,
        runs: changedRuns,
        keptHistories,
      };
      describe(report).forEach(out);
      // Before the commit, and not through the guard: only an untouched assistant makes it count.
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
      : "0081: no assistant is as a build of `main` created it, so nothing is awaited: nothing written.",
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
    `${r.schedules.blank} blank texts dropped`,
  ...table(
    ["organization", "schedule without a message", "state"],
    r.silent.map(({ orgId, id, enabled }) => [orgId, id, enabled ? "on, its runs fail" : "off"]),
  ),
  `runs: ${r.runs.total} changed, ${r.runs.texts} texts moved, ${r.runs.authored} written by the ` +
    `person, ${r.runs.histories} histories moved`,
  `runs whose history stays in their input: ${r.keptHistories}`,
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
