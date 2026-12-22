// SPDX-License-Identifier: Apache-2.0

/** The nesting of a run tree's flat rows, and the rows an unfolded list shows of it. */

import { describe, expect, it } from "bun:test";
import { buildRunTree, unfoldedRows, type RunTreeNode } from "../run-tree.ts";

const row = (id: string, origin_run_id: string | null, started_at: string | null = "10:00") => ({
  id,
  origin_run_id,
  started_at,
});
type Row = ReturnType<typeof row>;

/** `a(b c)`: the tree as text. */
const shape = (nodes: RunTreeNode<Row>[]): string =>
  nodes
    .map(({ run, children }) => run.id + (children.length ? `(${shape(children)})` : ""))
    .join(" ");

describe("buildRunTree", () => {
  it("nests every run under the one that launched it", () => {
    const rows = [row("c", "a"), row("a", "root"), row("d", "c"), row("b", "root")];
    expect(shape(buildRunTree(rows, "root"))).toBe("a(c(d)) b");
  });

  it("orders children by launch, then id, a run not started yet last", () => {
    const rows = [
      row("z", "root", null),
      row("b", "root", "10:02"),
      row("d", "root", "10:01"),
      row("c", "root", "10:01"),
    ];
    expect(shape(buildRunTree(rows, "root"))).toBe("c d b z");
  });

  it("hangs a run whose parent was deleted from the root, its own sub-runs with it", () => {
    const rows = [
      row("a", "root", "10:01"),
      row("orphan", null, "10:02"),
      row("b", "orphan"),
      row("lost", "gone", "10:03"),
    ];
    expect(shape(buildRunTree(rows, "root"))).toBe("a orphan(b) lost");
  });

  it("keeps only what is below a run inside the tree", () => {
    const rows = [row("a", "root"), row("b", "a"), row("c", "b"), row("d", "root"), row("e", null)];
    expect(shape(buildRunTree(rows, "a"))).toBe("b(c)");
    expect(shape(buildRunTree(rows, "c"))).toBe("");
  });

  it("leaves the rows it reads as they were", () => {
    const rows = [row("b", "root", "10:02"), row("a", "root", "10:01")];
    buildRunTree(rows, "root");
    expect(rows.map((r) => r.id)).toEqual(["b", "a"]);
  });
});

describe("unfoldedRows", () => {
  const tree = buildRunTree(
    [row("a", "root"), row("b", "a"), row("c", "b"), row("d", "root", "10:01")],
    "root",
  );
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
