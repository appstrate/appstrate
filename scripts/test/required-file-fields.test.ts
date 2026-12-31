// SPDX-License-Identifier: Apache-2.0

/**
 * The listing of agents that require a file, on databases the release's own migrations have not
 * reached: the last release's, where no run continues another, and one migration before this release.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import * as schema from "@appstrate/db/schema";
import {
  describeRequiredFiles,
  listRequiredFileFields,
} from "../migration/required-file-fields.ts";
import { journalPGlite } from "../../apps/api/test/helpers/journal.ts";

const ORG = "00000000-0000-4000-a000-000000000001";
const DOC = { type: "string", format: "uri", contentMediaType: "application/pdf" };
const manifest = (required: string[]) => ({
  input: {
    schema: {
      type: "object",
      properties: { doc: DOC, docs: { type: "array", items: DOC }, topic: { type: "string" } },
      required,
    },
  },
});
const json = (value: unknown) => `'${JSON.stringify(value)}'::jsonb`;

const agent = (id: string, draft: unknown, ephemeral = false) =>
  `INSERT INTO packages (id, org_id, home_space_id, type, draft_manifest, ephemeral) VALUES
    ('${id}', '${ORG}', ${ephemeral ? "NULL" : "'spc_1'"}, 'agent', ${draft ? json(draft) : "NULL"}, ${ephemeral});`;
const version = (id: string, name: string, of: unknown) =>
  `INSERT INTO package_versions (package_id, version, integrity, artifact_size, manifest)
    VALUES ('${id}', '${name}', 'sha256-x', 1, ${json(of)});`;
const schedule = (id: string, of: string, values = "NULL, true") =>
  `INSERT INTO package_schedules (id, package_id, org_id, space_id, user_id, cron_expression,
      version_override, enabled)
    VALUES ('${id}', '${of}', '${ORG}', 'spc_1', 'usr_1', '0 * * * *', ${values});`;

let count = 0;
const run = (
  of: string | null,
  input: unknown,
  { ref = "draft", ...columns }: Record<string, string> = {},
) => {
  const named = Object.entries({ version_ref: ref, ...columns });
  return `INSERT INTO runs (id, package_id, org_id, space_id, status, input,
      ${named.map(([name]) => name).join(", ")})
    VALUES ('run_${++count}', ${of ? `'${of}'` : "NULL"}, '${ORG}', 'spc_1', 'success',
      ${input ? json(input) : "NULL"}, ${named.map(([, value]) => `'${value}'`).join(", ")});`;
};

const SECRET = "nobody reads this";
const SEED = [
  `INSERT INTO organizations (id, name, slug) VALUES ('${ORG}', 'Acme', 'acme');
   INSERT INTO spaces (id, org_id, name, is_default) VALUES ('spc_1', '${ORG}', 'Home', true);
   INSERT INTO "user" (id, name, email) VALUES ('usr_1', 'Ada', 'ada@example.com');
   INSERT INTO api_keys (id, org_id, space_id, name, key_hash, key_prefix, scopes)
     VALUES ('key_1', '${ORG}', 'spc_1', 'CI', 'x', 'ask_x', '{}');`,
  agent("@acme/asks", manifest(["doc", "docs", "topic"])),
  version("@acme/asks", "1.0.0", manifest(["topic"])),
  version("@acme/asks", "2.0.0", manifest(["doc"])),
  agent("@acme/former", manifest([])),
  version("@acme/former", "1.0.0", manifest(["doc"])),
  agent("@acme/free", manifest(["topic"])),
  agent("@inline/r-1", manifest(["doc"]), true),
  agent("@inline/r-2", null, true),
  schedule("sched_asks", "@acme/asks"),
  schedule("sched_former", "@acme/former", "'1.0.0', false"),
  schedule("sched_free", "@acme/free"),
  // The draft requires both fields: a list needs one file, and a blank value is none.
  run("@acme/asks", { doc: "appfile://a", docs: ["appfile://b"], topic: SECRET }),
  run("@acme/asks", { doc: "appfile://a", docs: [], topic: SECRET }),
  run("@acme/asks", { doc: "", docs: ["appfile://b"], topic: SECRET }),
  run("@acme/asks", { doc: null, docs: ["appfile://b"] }),
  run("@acme/asks", null, { api_key_id: "key_1" }),
  run("@acme/asks", {}, { schedule_id: "sched_asks" }),
  run("@acme/asks", { topic: SECRET }, { started_at: "2020-01-01" }),
  run("@acme/asks", {}, { ref: "1.0.0" }),
  run("@acme/asks", {}, { ref: "2.0.0" }),
  run("@acme/former", {}, { ref: "1.0.0", run_origin: "remote" }),
  run("@acme/free", {}),
  run("@inline/r-1", {}, { origin_run_id: "run_1" }),
  run("@inline/r-1", { doc: "[inline]" }),
  // A deleted agent, a compacted inline run and a deleted version.
  run(null, {}),
  run("@inline/r-2", {}),
  run("@acme/free", {}, { ref: "9.9.9" }),
].join("\n");

/** Agent, door, runs begun, those without the file. */
const RUNS = [
  ["@acme/asks", "API key", 1, 1],
  ["@acme/asks", "person", 5, 4],
  ["@acme/asks", "schedule", 1, 1],
  ["@acme/former", "remote run", 1, 1],
  ["inline runs", "chat or agent", 1, 1],
  ["inline runs", "person", 1, 0],
];

const TABLES = ["packages", "package_versions", "package_schedules", "runs"];
const everything = (pg: PGlite) =>
  Promise.all(TABLES.map(async (name) => (await pg.query(`SELECT * FROM ${name}`)).rows));

describe.each([
  ["the last release's database", "0138_oauth_client_default_enforced", ""],
  [
    "one where a run may continue another, which is not counted",
    "0155_run_exchange_id",
    [
      run("@acme/asks", {}, { previous_run_id: "run_1", exchange_id: "run_1" }),
      // The run it continued is deleted since.
      run("@acme/asks", {}, { exchange_id: "run_0" }),
    ].join("\n"),
  ],
])("on %s", (_, through, more) => {
  let pg: PGlite;
  beforeAll(async () => {
    pg = await journalPGlite({ through });
    await pg.exec(SEED + more);
  });
  afterAll(() => pg.close());
  const list = (page?: number) => listRequiredFileFields(drizzle({ client: pg, schema }), page);

  it("names each agent, where it requires a file, and the schedules on it", async () => {
    const { agents, schedules } = await list();
    expect(agents).toEqual([
      {
        orgId: ORG,
        id: "@acme/asks",
        definitions: ["2.0.0", "draft"],
        fields: ["doc", "docs"],
      },
      { orgId: ORG, id: "@acme/former", definitions: ["1.0.0"], fields: ["doc"] },
    ]);
    expect(schedules.map(({ id, version, enabled }) => [id, version, enabled])).toEqual([
      ["sched_asks", "the agent's own", true],
      ["sched_former", "1.0.0", false],
    ]);
  });

  it("counts the runs of 90 days begun without the file, by agent and by door", async () => {
    const { runs, unjudged } = await list();
    const counted = runs.map(({ agent, door, began, without }) => [agent, door, began, without]);
    expect(counted.sort()).toEqual(RUNS);
    expect(unjudged).toBe(3);
  });

  it("reads the same whatever the size of its pages", async () => {
    expect(await list(1)).toEqual(await list());
  });

  it("prints identifiers and counts alone, and writes nothing", async () => {
    const before = await everything(pg);
    const printed = describeRequiredFiles(await list()).join("\n");
    expect(await everything(pg)).toEqual(before);
    expect(printed).toContain("runs begun without the file: 8");
    expect(printed).not.toContain(SECRET);
    expect(printed).not.toContain("appfile://");
  });
});
