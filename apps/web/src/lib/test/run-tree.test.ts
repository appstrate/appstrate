// SPDX-License-Identifier: Apache-2.0

/** The nesting of a run tree's flat rows, and the rows an unfolded list shows of it. */

import { describe, expect, it } from "bun:test";
import type { OriginRun } from "@appstrate/shared-types";
import { buildRunTree, runAncestors, unfoldedRows, type RunTreeNode } from "../run-tree.ts";

const row = (id: string, origin_run_id: string | null, started_at: string | null = "10:00") => ({
  id,
  origin_run_id,
  started_at,
});
type Row = ReturnType<typeof row>;
const ROOT = { id: "root", root_run_id: null };
const inside = (id: string) => ({ id, root_run_id: "root" });

/** `a(b c)`: the tree as text. */
const shape = (nodes: RunTreeNode<Row>[] | null): string =>
  nodes!
    .map(({ run, children }) => run.id + (children.length ? `(${shape(children)})` : ""))
    .join(" ");

describe("buildRunTree", () => {
  it("nests every run under the one that launched it", () => {
    const rows = [row("c", "a"), row("a", "root"), row("d", "c"), row("b", "root")];
    expect(shape(buildRunTree(rows, ROOT))).toBe("a(c(d)) b");
  });

  it("orders children by launch, then id, a run not started yet last", () => {
    const rows = [
      row("z", "root", null),
      row("b", "root", "10:02"),
      row("d", "root", "10:01"),
      row("c", "root", "10:01"),
    ];
    expect(shape(buildRunTree(rows, ROOT))).toBe("c d b z");
  });

  it("hangs a run whose parent was deleted from the root, its own sub-runs with it", () => {
    const rows = [
      row("a", "root", "10:01"),
      row("orphan", null, "10:02"),
      row("b", "orphan"),
      row("lost", "gone", "10:03"),
    ];
    expect(shape(buildRunTree(rows, ROOT))).toBe("a orphan(b) lost");
  });

  it("keeps only what is below a run inside the tree", () => {
    const rows = [row("a", "root"), row("b", "a"), row("c", "b"), row("d", "root"), row("e", null)];
    expect(shape(buildRunTree(rows, inside("a")))).toBe("b(c)");
    expect(shape(buildRunTree(rows, inside("c")))).toBe("");
  });

  it("says nothing of a sub-run the rows lack, never what is below the root", () => {
    const rows = [row("a", "root"), row("b", "a")];
    expect(buildRunTree(rows, inside("new"))).toBeNull();
    expect(buildRunTree([], inside("new"))).toBeNull();
    expect(buildRunTree([], ROOT)).toEqual([]);
  });

  it("leaves the rows it reads as they were", () => {
    const rows = [row("b", "root", "10:02"), row("a", "root", "10:01")];
    buildRunTree(rows, ROOT);
    expect(rows.map((r) => r.id)).toEqual(["b", "a"]);
  });
});

describe("unfoldedRows", () => {
  const tree = buildRunTree(
    [row("a", "root"), row("b", "a"), row("c", "b"), row("d", "root", "10:01")],
    ROOT,
  )!;
  const shown = (...unfolded: string[]) =>
    unfoldedRows(tree, (id) => unfolded.includes(id)).map(({ run, level }) => `${run.id}${level}`);

  it("shows the direct sub-runs, each level only under a run that is unfolded", () => {
    expect(shown()).toEqual(["a1", "d1"]);
    expect(shown("a")).toEqual(["a1", "b2", "d1"]);
    expect(shown("a", "b")).toEqual(["a1", "b2", "c3", "d1"]);
  });

  it("shows nothing of a run unfolded under a folded one", () => {
    expect(shown("b")).toEqual(["a1", "d1"]);
  });
});

describe("runAncestors", () => {
  const named = (id: string): OriginRun => ({
    id,
    runNumber: 1,
    spaceId: "spc_a",
    packageId: `@acme/${id}`,
    agent_name: id,
    package_ephemeral: false,
  });
  /** A run below `root`; its row names its parent unless told the reader may not read it. */
  const sub = (
    id: string,
    parent: string | null,
    origin: OriginRun | null | undefined = undefined,
  ) => ({
    ...named(id),
    origin_run_id: parent,
    root_run_id: "root",
    origin_run: origin === undefined && parent !== null ? named(parent) : (origin ?? null),
  });
  const chain = (run: ReturnType<typeof sub>, rows: ReturnType<typeof sub>[] = []) =>
    runAncestors(run, rows).map((ancestor) => ancestor.id);

  it("is the root alone for a direct sub-run, off its own row", () => {
    expect(chain(sub("a", "root"))).toEqual(["root"]);
    expect(runAncestors(sub("a", "root"), [])).toEqual([named("root")]);
  });

  it("goes from the root to the parent for a run deeper in the tree", () => {
    const rows = [sub("c", "b"), sub("a", "root"), sub("b", "a")];
    expect(chain(sub("c", "b"), rows)).toEqual(["root", "a", "b"]);
  });

  it("is the parent alone until the tree's rows are read", () => {
    expect(chain(sub("c", "b"))).toEqual(["b"]);
  });

  it("goes from the root to what is left of the chain once a run of it was deleted", () => {
    // `a` is gone: deleting it left `b` without a parent.
    const rows = [sub("b", null), sub("c", "b"), sub("d", "root")];
    expect(chain(sub("c", "b"), rows)).toEqual(["root", "b"]);
    expect(chain(sub("b", null), rows)).toEqual(["root"]);
  });

  it("leaves out what the reader may not read, and names the root no row names", () => {
    expect(chain(sub("a", "root", null))).toEqual([]);
    expect(chain(sub("b", "a"), [sub("a", "root", null)])).toEqual(["a"]);
    expect(chain(sub("b", null), [])).toEqual([]);
  });

  it("is empty for a root, one launched through MCP included", () => {
    expect(chain({ ...sub("m", "x"), root_run_id: null as unknown as string })).toEqual([]);
  });
});
