// SPDX-License-Identifier: Apache-2.0

/** What `db:squash` decides without a database; the command rehearses the rest on real ones. */

import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { baselineSql, diffObjects, dumpObjects, planSquash, rewriteTree } from "../db-squash.ts";
import type { DrizzleJournal } from "../lib/drizzle-snapshots.ts";

const journal = (...idxs: number[]): DrizzleJournal => ({
  entries: idxs.map((idx) => ({ idx, tag: `000${idx}_m`, when: 1000 + idx })),
});

const FUNCTION = `CREATE FUNCTION public.f() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
UPDATE t
SET n = 1;
-- kept
RETURN NEW;
END;
$$;`;

const DUMP = `--
-- PostgreSQL database dump
--

\\restrict abc123

-- Dumped from database version 16.16
-- Dumped by pg_dump version 18.3

SET statement_timeout = 0;
SET transaction_timeout = 0;
SELECT pg_catalog.set_config('search_path', '', false);

--
-- Name: f(); Type: FUNCTION; Schema: public; Owner: -
--

${FUNCTION}


SET default_tablespace = '';

--
-- Name: t; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.t (
    n integer
);
ALTER TABLE ONLY public.t ALTER COLUMN n SET (pg_attver=26559112);


--
-- PostgreSQL database dump complete
--

\\unrestrict abc123
`;

describe("dumpObjects", () => {
  it("keeps the objects alone, function bodies untouched", () => {
    expect(dumpObjects(DUMP)).toEqual([FUNCTION, "CREATE TABLE public.t (\n    n integer\n);"]);
  });

  it("refuses a setting it does not know rather than drop or replay it", () => {
    const dump = DUMP.replace("SET statement_timeout = 0;", "SET new_setting = 0;");
    expect(() => dumpObjects(dump)).toThrow("SET new_setting = 0;");
  });

  it("keeps a column option an author set", () => {
    const dump = DUMP.replace("pg_attver=26559112", "n_distinct=5");
    expect(dumpObjects(dump)[1]).toContain("SET (n_distinct=5)");
  });
});

describe("diffObjects", () => {
  it("names both sides and ignores the order", () => {
    expect(diffObjects(["a", "b"], ["b", "a"])).toEqual({ missing: [], extra: [] });
    expect(diffObjects(["a", "b"], ["b", "c"])).toEqual({ missing: ["a"], extra: ["c"] });
  });
});

describe("planSquash", () => {
  it("cuts at the last migration of the release", () => {
    const plan = planSquash(journal(0, 1, 2, 3), journal(0, 1, 2));
    expect(plan.floor.idx).toBe(2);
    expect(plan.folded.map((e) => e.idx)).toEqual([0, 1]);
    expect(plan.kept.map((e) => e.idx)).toEqual([2, 3]);
  });

  it("cuts a journal an earlier squash already shortened", () => {
    expect(planSquash(journal(1, 2, 3), journal(0, 1, 2)).folded.map((e) => e.idx)).toEqual([1]);
  });

  it("refuses when the journal already starts at the floor", () => {
    expect(() => planSquash(journal(2, 3), journal(0, 1, 2))).toThrow("nothing to fold");
  });

  it("refuses a release whose last migration the journal does not hold", () => {
    expect(() => planSquash(journal(0, 1), journal(0, 1, 2))).toThrow("no entry 0002_m");
  });

  it("refuses a floor dated otherwise in the release: its databases would replay it", () => {
    const moved = journal(0, 1);
    moved.entries[1]!.when += 1;
    expect(() => planSquash(moved, journal(0, 1))).toThrow("0001_m is dated 1002 here and 1001");
  });
});

describe("baselineSql", () => {
  it("refuses a database below the floor before it creates anything", () => {
    const [refusal, first] = baselineSql("v1", ["CREATE TABLE a ();"]).split(
      "--> statement-breakpoint",
    );
    expect(refusal).toContain("below the upgrade floor v1");
    expect(first?.trim()).toBe("CREATE TABLE a ();");
  });
});

describe("rewriteTree", () => {
  let folder = "";
  afterEach(() => rm(folder, { recursive: true, force: true }));

  it("leaves the baseline under the floor's name, and what follows as it was", async () => {
    folder = await mkdtemp(join(tmpdir(), "db-squash-test-"));
    const before = { version: "7", ...journal(0, 1, 2) };
    await Bun.write(join(folder, "meta/_journal.json"), JSON.stringify(before));
    for (const { tag } of before.entries) await Bun.write(join(folder, `${tag}.sql`), tag);
    // No snapshot for 0000: one that is already gone is no failure.
    await Bun.write(join(folder, "meta/0001_snapshot.json"), "{}");
    await Bun.write(join(folder, "meta/0002_snapshot.json"), "{}");

    await rewriteTree(folder, planSquash(before, journal(0, 1)), "baseline");

    expect((await readdir(folder)).sort()).toEqual(["0001_m.sql", "0002_m.sql", "meta"]);
    expect(await Bun.file(join(folder, "0001_m.sql")).text()).toBe("baseline");
    expect(await Bun.file(join(folder, "0002_m.sql")).text()).toBe("0002_m");
    expect((await readdir(join(folder, "meta"))).sort()).toEqual([
      "0001_snapshot.json",
      "0002_snapshot.json",
      "_journal.json",
    ]);
    expect(await Bun.file(join(folder, "meta/_journal.json")).json()).toEqual({
      version: "7",
      ...journal(1, 2),
    });
  });
});
