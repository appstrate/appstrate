// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import {
  requestInSpace,
  extractRunFiles,
  mergeRunFiles,
  orgSpaceFromHeaders,
  parseFilePage,
  parseRunPage,
  producedFilesOf,
  resolveAttachmentContent,
  runFactsOf,
} from "../src/ui/run-events.ts";

describe("run-events helpers", () => {
  it("parses a page of a run list down to the lifecycle subset", () => {
    // A row carries extra fields the lifecycle subset drops, spelled as `runRowToWireDto` emits it.
    const page = (row: unknown) => parseRunPage({ object: "list", data: [row], hasMore: false });
    const run = page({
      id: "run_1",
      status: "success",
      packageId: "@inline/run",
      started_at: "2026-06-30T00:00:00Z",
      duration: 42_000,
      agent_name: "Weekly digest",
      tool_call_count: 14,
      sub_runs: { total: 3, active: 1, failed: 1, cost: 0.2, tool_call_count: 40 },
    });
    expect(run).toEqual({
      data: [
        {
          id: "run_1",
          status: "success",
          packageId: "@inline/run",
          agentName: "Weekly digest",
          duration: 42_000,
          toolCalls: 14,
          subRuns: { total: 3, active: 1, failed: 1 },
        },
      ],
      hasMore: false,
    });
    // What was not recorded stays unknown, never zero.
    const bare = { id: "run_3", status: "success", tool_call_count: null, sub_runs: null };
    expect(runFactsOf(page(bare).data[0]!)).toEqual({
      status: "success",
      name: null,
      duration: null,
      toolCalls: null,
      subRuns: null,
      answered: false,
    });
    const answered = { id: "run_4", status: "input_required", answered_by_run_id: "run_5" };
    expect(runFactsOf(page(answered).data[0]!).answered).toBe(true);
    // Malformed (a row without its status, no page): a failed read, which leaves what is held as it is.
    expect(() => page({ id: "run_1" })).toThrow();
    expect(() => parseRunPage(null)).toThrow();
  });

  it("extracts published files from the persisted start_run result", () => {
    // Top-level (start_run tool result shape).
    expect(
      extractRunFiles({
        id: "run_1",
        status: "success",
        done: true,
        files: [
          {
            id: "file_1",
            uri: "appfile://file_1",
            name: "report.html",
            mime: "text/html",
            size: 12,
          },
        ],
      }),
    ).toEqual([
      { id: "file_1", uri: "appfile://file_1", name: "report.html", mime: "text/html", size: 12 },
    ]);

    // Nested under the invoke_operation envelope's `body`.
    expect(
      extractRunFiles({
        body: { id: "run_1", files: [{ id: "file_2", uri: "appfile://file_2", name: "a.pdf" }] },
      }),
    ).toEqual([{ id: "file_2", uri: "appfile://file_2", name: "a.pdf" }]);

    // No files → empty.
    expect(extractRunFiles({ id: "run_1", status: "success" })).toEqual([]);
    expect(extractRunFiles(null)).toEqual([]);
  });

  it("merges regular file lists without projecting any featured flag", () => {
    const persisted = [{ id: "file_1", uri: "appfile://file_1", name: "report" }];
    const live = [
      {
        id: "file_1",
        uri: "appfile://file_1",
        name: "report.html",
        mime: "text/html",
      },
      { id: "file_2", uri: "appfile://file_2", name: "data.json" },
    ];
    const merged = mergeRunFiles(persisted, live);
    expect(merged.map((d) => d.id)).toEqual(["file_1", "file_2"]);
    expect(merged[0]).toEqual({
      id: "file_1",
      uri: "appfile://file_1",
      name: "report.html",
      mime: "text/html",
    });
  });

  it("resolves a sent attachment's content to a downloadable file or inert", () => {
    // Image part: the converter puts the URI in the `image` field.
    const image = { type: "image", image: "appfile://file_abcd1234", filename: "photo.png" };
    expect(resolveAttachmentContent([image])).toEqual({ kind: "file", id: "file_abcd1234" });

    // File part: the URI lives in the `data` field instead.
    expect(resolveAttachmentContent([{ type: "file", data: "appfile://file_efgh5678" }])).toEqual({
      kind: "file",
      id: "file_efgh5678",
    });
    // The stored entry names the file's space: the chip opens it there.
    expect(
      resolveAttachmentContent([
        { type: "file", data: "appfile://file_efgh5678", spaceId: "spc_personal" },
      ]),
    ).toEqual({ kind: "file", id: "file_efgh5678", spaceId: "spc_personal" });

    // Just-sent optimistic upload:// (not yet materialized to appfile://) →
    // inert, but the raw URI is kept so the staged-image cache can be probed.
    expect(resolveAttachmentContent([{ type: "file", data: "upload://upl_abcd1234" }])).toEqual({
      kind: "inert",
      uri: "upload://upl_abcd1234",
    });

    // …until the turn's stream names the file it became: then it is that file.
    const resolved = new Map([
      ["upload://upl_abcd1234", { id: "file_sent1234", spaceId: "spc_a" }],
    ]);
    expect(
      resolveAttachmentContent([{ type: "image", image: "upload://upl_abcd1234" }], resolved),
    ).toEqual({ kind: "file", id: "file_sent1234", spaceId: "spc_a" });
    expect(
      resolveAttachmentContent([{ type: "file", data: "upload://upl_other123" }], resolved),
    ).toEqual({ kind: "inert", uri: "upload://upl_other123" });

    // Malformed / missing / empty content → inert (never throws).
    expect(resolveAttachmentContent([{ type: "image", image: "not-a-uri" }])).toEqual({
      kind: "inert",
      uri: "not-a-uri",
    });
    expect(resolveAttachmentContent([{ type: "file" }])).toEqual({ kind: "inert" });
    expect(resolveAttachmentContent([])).toEqual({ kind: "inert" });
    expect(resolveAttachmentContent(undefined)).toEqual({ kind: "inert" });
  });

  it("reads the scoping context out of the host's headers", () => {
    expect(orgSpaceFromHeaders({ "X-Org-Id": "o", "X-Space-Id": "a" })).toEqual({
      orgId: "o",
      spaceId: "a",
      viewAs: undefined,
    });
    expect(orgSpaceFromHeaders({ "x-ORG-id": "o2", "x-Space-iD": "a2" })).toEqual({
      orgId: "o2",
      spaceId: "a2",
      viewAs: undefined,
    });
    expect(orgSpaceFromHeaders({ "X-View-As": "org_role=guest" }).viewAs).toBe("org_role=guest");
  });
});

describe("the files of a run, among the rows of a `runId` list", () => {
  const row = (over: Record<string, unknown>) => ({
    id: "file_x",
    name: "x.md",
    mime: "text/markdown",
    size: 3,
    purpose: "agent_output",
    runId: "run_1",
    ...over,
  });

  it("maps the rows to chips, deriving the canonical uri from the id", () => {
    expect(producedFilesOf([row({ id: "file_a", name: "a.md" })], "run_1")).toEqual([
      { id: "file_a", uri: "appfile://file_a", name: "a.md", mime: "text/markdown", size: 3 },
    ]);
    expect(producedFilesOf([], "run_1")).toEqual([]);
  });

  it("drops a file the run only CONSUMED, even though it is `agent_output`", () => {
    // The filter lists a run's whole container: a file chained in from an earlier run via
    // `appfile://` is there too, and listing it under this run would misattribute it.
    const rows = [
      row({ id: "file_in", runId: "run_0" }),
      row({ id: "file_out" }),
      row({ id: "file_upload", purpose: "user_upload" }),
    ];
    expect(producedFilesOf(rows, "run_1").map((f) => f.id)).toEqual(["file_out"]);
  });

  it("throws on a body that is no page: no answer is not « produced nothing »", () => {
    const page = { object: "list", data: [row({})], hasMore: true };
    expect(parseFilePage(page)).toMatchObject({ data: [{ id: "file_x" }], hasMore: true });
    expect(() => parseFilePage(undefined)).toThrow();
    expect(() => parseFilePage({ error: "boom" })).toThrow();
    expect(() => parseFilePage({ data: "nope", hasMore: false })).toThrow();
  });
});

describe("requestInSpace", () => {
  const seen: { path: string; space: string | null }[] = [];
  const request = async (path: string, init?: RequestInit) => {
    seen.push({ path, space: new Headers(init?.headers).get("X-Space-Id") });
    return Response.json({});
  };

  it("asks in the space a run ran in, over the working space's headers", async () => {
    await requestInSpace(request, "spc_b")("/api/runs/run_1", {
      headers: { "X-Space-Id": "spc_a", Accept: "application/json" },
    });
    expect(seen.at(-1)).toEqual({ path: "/api/runs/run_1", space: "spc_b" });
  });

  it("leaves a call without a space as it was", async () => {
    expect(requestInSpace(request, undefined)).toBe(request);
  });
});
