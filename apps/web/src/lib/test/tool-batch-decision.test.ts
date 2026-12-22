// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { ApiError } from "../../api/errors.ts";
import type { ToolPolicy } from "../integration-tool-policy.ts";
import {
  approvalsOf,
  followToolBatch,
  groupBatchTools,
  selectionState,
  splitBySelection,
  toolBatch,
  withTicked,
  writeToolDecision,
  type ToolApprovalItem,
  type ToolBatchReview,
  type ToolDecisionSenders,
} from "../tool-batch-decision.ts";

type Listed = ToolPolicy["listed"][number];
type PolicyTool = ToolPolicy["tools"][number];

const listed = (name: string, annotations?: object, fingerprint = `fp-${name}`): Listed => ({
  name,
  fingerprint,
  definition: { name, description: `Does ${name}`, ...(annotations && { annotations }) },
});
const tool = (name: string, status: PolicyTool["organization_status"] = "pending"): PolicyTool => ({
  name,
  status,
  organization_status: status,
  unblocked_status: "pending",
  admitted_by_auto: false,
  origin: "listed",
  modified: false,
  approval: null,
  block: null,
});
const batchOf = (listings: Listed[], extra: Partial<ToolPolicy> = {}) =>
  toolBatch({
    tools: [...new Set(listings.map((entry) => entry.name))].map((name) => tool(name)),
    listed: listings,
    approvals: [],
    ...extra,
  });

describe("toolBatch", () => {
  it("keeps the pending tools alone, one entry per name", () => {
    const { tools, undecidable } = batchOf([listed("a"), listed("b"), listed("c")], {
      tools: [tool("a"), tool("b", "available"), tool("c", "blocked")],
    });
    expect(tools.map((entry) => entry.name)).toEqual(["a"]);
    expect(tools[0]).toMatchObject({ description: "Does a", approved: null });
    expect(undecidable).toEqual([]);
  });

  it("gathers a tool's unapproved definitions, and approves each", () => {
    const { tools } = batchOf([listed("a", undefined, "fp-1"), listed("a", undefined, "fp-2")]);
    expect(tools).toHaveLength(1);
    expect(approvalsOf(tools)).toEqual([
      { name: "a", fingerprint: "fp-1" },
      { name: "a", fingerprint: "fp-2" },
    ]);
  });

  it("carries the approval a changed definition replaces", () => {
    const { tools } = batchOf([listed("a")], {
      approvals: [
        {
          tool_name: "a",
          fingerprint: "fp-old",
          definition: { name: "a" },
          approved_by: "u_1",
          approved_at: "2026-12-01T00:00:00.000Z",
        },
      ],
    });
    expect(tools[0]?.approved?.fingerprint).toBe("fp-old");
  });

  it("sets aside a tool with no definition to approve, with its reason", () => {
    const { tools, undecidable } = batchOf([{ ...listed("huge"), definition: null }], {
      tools: [tool("huge"), tool("gone")],
    });
    expect(tools).toEqual([]);
    expect(undecidable).toEqual([
      { name: "huge", reason: "tooLarge" },
      { name: "gone", reason: "notListed" },
    ]);
  });

  it("never sends the definition it could not show", () => {
    const { tools, undecidable } = batchOf([
      { ...listed("a", undefined, "fp-huge"), definition: null },
      listed("a", undefined, "fp-1"),
    ]);
    expect(undecidable).toEqual([]);
    expect(tools[0]?.items).toHaveLength(2);
    expect(approvalsOf(tools)).toEqual([{ name: "a", fingerprint: "fp-1" }]);
  });
});

describe("groupBatchTools", () => {
  const groups = (listings: Listed[]) =>
    groupBatchTools(batchOf(listings).tools).map((group) => [
      group.id,
      group.tools.map((entry) => entry.name),
    ]);

  it("reads as read-only what is annotated so, and nothing contradictory or silent", () => {
    expect(
      groups([
        listed("silent"),
        listed("read", { readOnlyHint: true }),
        listed("contradictory", { readOnlyHint: true, destructiveHint: true }),
        listed("safe", { readOnlyHint: true, destructiveHint: false }),
        listed("write", { readOnlyHint: false }),
        listed("truthy", { readOnlyHint: "true" }),
      ]),
    ).toEqual([
      ["readOnly", ["read", "safe"]],
      ["write", ["silent", "contradictory", "write", "truthy"]],
    ]);
  });

  it("needs every waiting definition to be read-only", () => {
    const readOnly = { readOnlyHint: true };
    expect(groups([listed("a", readOnly, "fp-1"), listed("a", undefined, "fp-2")])).toEqual([
      ["write", ["a"]],
    ]);
    expect(groups([listed("a", readOnly, "fp-1"), listed("a", readOnly, "fp-2")])).toEqual([
      ["readOnly", ["a"]],
    ]);
  });
});

describe("the selection", () => {
  const { tools } = batchOf([listed("a"), listed("b")]);

  it("unticks and ticks a tool or a whole group, without touching the others", () => {
    const start: ReadonlySet<string> = new Set(["other"]);
    const one = withTicked(start, ["a"], false);
    expect([...one]).toEqual(["other", "a"]);
    expect([...withTicked(one, ["a", "b"], true)]).toEqual(["other"]);
    expect([...start]).toEqual(["other"]);
  });

  it("tells all, some and none", () => {
    expect(selectionState(tools, new Set(["gone"]))).toBe("all");
    expect(selectionState(tools, new Set(["a"]))).toBe("some");
    expect(selectionState(tools, new Set(["a", "b"]))).toBe("none");
  });

  it("splits the tools shown, a name no longer among them left out", () => {
    const { selected, unselected } = splitBySelection(tools, new Set(["a", "gone"]));
    expect(selected.map((entry) => entry.name)).toEqual(["b"]);
    expect(unselected.map((entry) => entry.name)).toEqual(["a"]);
  });
});

describe("followToolBatch", () => {
  const NEVER = { isPending: false, submittedAt: 0 };
  const first = batchOf([listed("a"), listed("b")]);
  /** `b` changed its definition, and `c` arrived. */
  const later = batchOf([listed("b", undefined, "fp-2"), listed("c")]);
  const empty = batchOf([]);
  const shown = followToolBatch(null, first, NEVER);
  const selected = (review: ToolBatchReview | null) =>
    splitBySelection(review!.batch.tools, review!.unticked).selected.map((tool) => tool.name);

  it("ticks everything at first, and shows nothing while the tools are read", () => {
    expect(selected(shown)).toEqual(["a", "b"]);
    expect(followToolBatch(null, null, NEVER)).toBeNull();
  });

  it("keeps what was shown whatever the policy becomes, until the decision settles", () => {
    expect(followToolBatch(shown, later, NEVER)).toBe(shown);
    expect(followToolBatch(shown, empty, NEVER)).toBe(shown);
    expect(followToolBatch(shown, later, { isPending: true, submittedAt: 5 })).toBe(shown);
  });

  it("then shows what still waits, a changed or new tool unticked, and keeps that", () => {
    const settled = { isPending: false, submittedAt: 5 };
    const next = followToolBatch(shown, later, settled)!;
    expect(next.batch).toBe(later);
    expect(selected(next)).toEqual([]);
    expect(followToolBatch(next, first, settled)).toBe(next);
  });

  it("keeps the ticks of a write that failed, its blocks gone through or not", () => {
    const failed = { isPending: false, submittedAt: 5 };
    const three = batchOf([listed("a"), listed("b"), listed("c")]);
    const picked = { ...followToolBatch(null, three, NEVER)!, unticked: new Set(["c"]) };
    const retried = followToolBatch(
      picked,
      batchOf([listed("a"), listed("b"), listed("c")]),
      failed,
    );
    expect(selected(retried)).toEqual(["a", "b"]);
    expect(selected(followToolBatch(picked, first, failed))).toEqual(["a", "b"]);
  });

  it("unticks a refused tool, though its definition is the one shown", () => {
    const data = { refused: [{ name: "b", code: "tool_approvals_limit" as const }] };
    const written = { isPending: false, submittedAt: 5, data };
    expect(selected(followToolBatch(shown, first, written))).toEqual(["a"]);
  });

  it("unticks a tool that waits at one more definition than shown", () => {
    const more = batchOf([listed("a"), listed("b"), listed("b", undefined, "fp-2")]);
    const settled = { isPending: false, submittedAt: 5 };
    expect(selected(followToolBatch(shown, more, settled))).toEqual(["a"]);
  });

  it("takes in the first tools to come: ticked, unless a decision was already made", () => {
    const settled = { isPending: false, submittedAt: 5 };
    expect(selected(followToolBatch(followToolBatch(null, empty, NEVER), first, NEVER))).toEqual([
      "a",
      "b",
    ]);
    const done = followToolBatch(shown, empty, settled);
    expect(selected(followToolBatch(done, later, settled))).toEqual([]);
  });

  it("starts afresh after a new read of the server", () => {
    const settled = { isPending: false, submittedAt: 5 };
    const decided = followToolBatch(shown, later, settled);
    const reading = followToolBatch(decided, null, settled);
    expect(selected(followToolBatch(reading, later, settled))).toEqual(["b", "c"]);
  });
});

const items = (count: number, prefix = "t"): ToolApprovalItem[] =>
  Array.from({ length: count }, (_, i) => ({ name: `${prefix}${i}`, fingerprint: `fp${i}` }));
const refusal = (code: string, tools?: unknown, status = 409) =>
  new ApiError(code, "refused", status, undefined, tools === undefined ? undefined : { tools });

/** Senders that record their calls; `answer` throws what the server refuses. */
function recorder(answer: (tools: ToolApprovalItem[]) => void = () => {}) {
  const calls: [string, unknown][] = [];
  const send: ToolDecisionSenders = {
    block: async (names) => void calls.push(["block", names]),
    approve: async (tools) => {
      calls.push(["approve", tools.map((entry) => entry.name)]);
      answer(tools);
    },
    setRule: async (rule) => void calls.push(["rule", rule]),
  };
  return { calls, send };
}

describe("writeToolDecision", () => {
  it("blocks, then approves, then sets the rule", async () => {
    const { calls, send } = recorder();
    const result = await writeToolDecision({ approve: items(1), block: ["x"], rule: "auto" }, send);
    expect(calls).toEqual([
      ["block", ["x"]],
      ["approve", ["t0"]],
      ["rule", "auto"],
    ]);
    expect(result).toEqual({ refused: [] });
  });

  it("sends nothing for an empty part", async () => {
    const { calls, send } = recorder();
    await writeToolDecision({ approve: [], block: [] }, send);
    expect(calls).toEqual([]);
  });

  it("splits past 100 tools, in order, blocks and approvals alike", async () => {
    const { calls, send } = recorder();
    const names = items(201, "b").map((entry) => entry.name);
    await writeToolDecision({ approve: items(150), block: names }, send);
    expect(calls.map(([kind, sent]) => [kind, (sent as string[]).length])).toEqual([
      ["block", 100],
      ["block", 100],
      ["block", 1],
      ["approve", 100],
      ["approve", 50],
    ]);
    expect(calls.slice(0, 3).flatMap(([, sent]) => sent)).toEqual(names);
  });

  it("sends the others again without the refused ones, each kept with its code", async () => {
    const { calls, send } = recorder((tools) => {
      const names = tools.map((entry) => entry.name);
      if (names.includes("t1")) throw refusal("tool_snapshot_stale", ["t1"]);
      if (names.includes("t2")) throw refusal("tool_approvals_limit", ["t2"]);
    });
    const result = await writeToolDecision({ approve: items(4), block: [], rule: "auto" }, send);
    // The rule would approve what was refused: it is not written.
    expect(calls).toEqual([
      ["approve", ["t0", "t1", "t2", "t3"]],
      ["approve", ["t0", "t2", "t3"]],
      ["approve", ["t0", "t3"]],
    ]);
    expect(result.refused).toEqual([
      { name: "t1", code: "tool_snapshot_stale" },
      { name: "t2", code: "tool_approvals_limit" },
    ]);
  });

  it("goes on with the next request, dropping a refused tool's other definitions from it", async () => {
    const approve = [
      ...items(99),
      { name: "twice", fingerprint: "fp-1" },
      { name: "twice", fingerprint: "fp-2" },
      { name: "last", fingerprint: "fp" },
    ];
    const { calls, send } = recorder((tools) => {
      if (tools.some((entry) => entry.name === "twice")) {
        throw refusal("tool_definition_unavailable", ["twice"]);
      }
    });
    const { refused } = await writeToolDecision({ approve, block: [] }, send);
    expect(calls.map(([, sent]) => (sent as string[]).length)).toEqual([100, 99, 1]);
    expect(calls[2]).toEqual(["approve", ["last"]]);
    expect(refused).toEqual([{ name: "twice", code: "tool_definition_unavailable" }]);
  });

  it("sends nothing more once every tool of a request is refused", async () => {
    const { calls, send } = recorder((tools) => {
      throw refusal(
        "tool_hidden",
        tools.map((entry) => entry.name),
      );
    });
    const { refused } = await writeToolDecision({ approve: items(2), block: [] }, send);
    expect(calls).toHaveLength(1);
    expect(refused.map((entry) => entry.name)).toEqual(["t0", "t1"]);
  });

  for (const [what, error] of [
    ["names no tool", refusal("tool_snapshot_stale")],
    ["names a tool not sent", refusal("tool_snapshot_stale", ["other"])],
    ["is another conflict", refusal("another_conflict", ["t0"])],
    ["is not a conflict", refusal("tool_snapshot_stale", ["t0"], 500)],
    ["is no answer", new Error("network")],
  ] as const) {
    it(`throws a failure that ${what}, and sets no rule`, async () => {
      const { calls, send } = recorder(() => {
        throw error;
      });
      await expect(
        writeToolDecision({ approve: items(2), block: [], rule: "auto" }, send),
      ).rejects.toBe(error);
      expect(calls).toHaveLength(1);
    });
  }

  it("approves nothing when a block fails", async () => {
    const { calls, send } = recorder();
    const error = refusal("tool_blocks_limit", ["x"]);
    const refusing = { ...send, block: () => Promise.reject(error) };
    await expect(
      writeToolDecision({ approve: items(1), block: ["x"], rule: "auto" }, refusing),
    ).rejects.toBe(error);
    expect(calls).toEqual([]);
  });
});
