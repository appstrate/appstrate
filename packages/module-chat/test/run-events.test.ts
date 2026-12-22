// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { runProducedFilesPath } from "@appstrate/core/start-run-client";
import {
  requestInSpace,
  extractRunFiles,
  mergeRunFiles,
  orgSpaceFromHeaders,
  parseRunResource,
  producedFilesFromFileList,
  resolveAttachmentContent,
  runFactsOf,
  runFailureMessage,
  runOutcomeText,
} from "../src/ui/run-events.ts";

describe("run-events helpers", () => {
  it("settles a failed or timed-out run on its own error, any other end on its label", () => {
    expect(runFailureMessage("failed", "Gmail refused the token")).toBe("Gmail refused the token");
    expect(runFailureMessage("timeout", "No answer in 300 s")).toBe("No answer in 300 s");
    expect(runFailureMessage("failed", undefined)).toBeUndefined();
    expect(runFailureMessage("failed", "")).toBeUndefined();
    expect(runFailureMessage("cancelled", "stopped")).toBeUndefined();
    expect(runFailureMessage("success", "stale")).toBeUndefined();
  });

  it("reads a run's outcome: its failure, else its status's label", () => {
    const t = (key: string) => `<${key}>`;
    expect(runOutcomeText("pending", undefined, t)).toBe("<common:status.pending>");
    expect(runOutcomeText("running", "stale", t)).toBe("<common:status.running>");
    expect(runOutcomeText("failed", "Gmail refused the token", t)).toBe("Gmail refused the token");
    expect(runOutcomeText("failed", undefined, t)).toBe("<common:status.failed>");
    expect(runOutcomeText("cancelled", "stopped", t)).toBe("<common:status.cancelled>");
    expect(runOutcomeText("success", undefined, t)).toBe("<common:status.success>");
  });

  it("parses a GET /runs/:id run resource down to the lifecycle subset", () => {
    // A running run's resource carries extra fields (agent_scope, cost, …) that
    // the lifecycle subset drops. This is what seeds the badge on a mid-run
    // reload so it reads the live status, not the persisted "pending".
    // Spelled as `runRowToWireDto` emits it: snake_case timestamps.
    const run = parseRunResource({
      id: "run_1",
      status: "success",
      packageId: "@inline/run",
      started_at: "2026-06-30T00:00:00Z",
      completed_at: "2026-06-30T00:00:42Z",
      duration: 42_000,
      agent_scope: "@inline",
      agent_name: "Weekly digest",
      cost: 0,
      tool_call_count: 14,
      root_run_id: null,
      sub_runs: { total: 3, active: 1, failed: 1, cost: 0.2, tool_call_count: 40 },
    });
    expect(run).toEqual({
      id: "run_1",
      status: "success",
      packageId: "@inline/run",
      agentName: "Weekly digest",
      startedAt: "2026-06-30T00:00:00Z",
      duration: 42_000,
      toolCalls: 14,
      subRuns: { total: 3, active: 1, failed: 1 },
    });
    // A failed run's own message is kept: the line settles on it.
    expect(parseRunResource({ id: "run_2", status: "failed", error: "boom" }).error).toBe("boom");
    // What was not recorded stays unknown, never zero.
    const bare = { id: "run_3", status: "success", tool_call_count: null, sub_runs: null };
    expect(runFactsOf(parseRunResource(bare))).toEqual({
      status: "success",
      name: null,
      duration: null,
      toolCalls: null,
      subRuns: null,
    });
    // Malformed body (no status): a failed read, which leaves what is held as it is.
    expect(() => parseRunResource({ id: "run_1" })).toThrow();
    expect(() => parseRunResource(null)).toThrow();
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

/**
 * The authoritative produced-file source (issue #1177 follow-up). The log
 * window is capped and ascending, so the end-of-run publication frames of a
 * chatty run fall outside it; `GET /api/files?runId=…` is the source that
 * cannot be truncated away, and it is what the run page reads too.
 */
describe("producedFilesFromFileList", () => {
  const row = (over: Record<string, unknown>) => ({
    id: "file_x",
    name: "x.md",
    mime: "text/markdown",
    size: 3,
    purpose: "agent_output",
    runId: "run_1",
    ...over,
  });

  it("maps the list rows to chips, deriving the canonical uri from the id", () => {
    const payload = { object: "list", data: [row({ id: "file_a", name: "a.md" })] };
    expect(producedFilesFromFileList(payload, "run_1")).toEqual({
      files: [
        { id: "file_a", uri: "appfile://file_a", name: "a.md", mime: "text/markdown", size: 3 },
      ],
      hasMore: false,
    });
  });

  it("reports a truncated page instead of hiding it", () => {
    // The route clamps `limit` to 100 and answers `hasMore` with no cursor
    // field. Discarding it would truncate a >100-file run's chips row silently,
    // so surfacing it is the whole fix.
    const payload = { object: "list", data: [row({ id: "file_a" })], hasMore: true };
    expect(producedFilesFromFileList(payload, "run_1").hasMore).toBe(true);
  });

  it("drops a file the run only CONSUMED, even though it is `agent_output`", () => {
    // `GET /api/files?runId=X` answers the run's whole container: a file
    // chained in from an earlier run via `appfile://` is listed here and still
    // carries `purpose: "agent_output"` — it was produced by that earlier run,
    // and listing it under this run would misattribute it.
    const payload = {
      data: [
        row({ id: "file_in", runId: "run_0" }),
        row({ id: "file_out" }),
        row({ id: "file_upload", purpose: "user_upload" }),
      ],
    };
    expect(producedFilesFromFileList(payload, "run_1").files.map((f) => f.id)).toEqual([
      "file_out",
    ]);
  });

  it("throws on a malformed or errored payload", () => {
    // Union-never-subtract: nothing is added to the line, which keeps the
    // files it already lists. And a failure is NOT an empty page: "the run
    // produced nothing" and "the read did not answer" stay distinct.
    expect(() => producedFilesFromFileList(undefined, "run_1")).toThrow();
    expect(() => producedFilesFromFileList({ error: "boom" }, "run_1")).toThrow();
    expect(() => producedFilesFromFileList({ data: "nope" }, "run_1")).toThrow();
  });

  it("treats an envelope listing ZERO files as a real, complete answer", () => {
    // A run that produced nothing is a legitimate outcome, not a failure.
    expect(producedFilesFromFileList({ object: "list", data: [] }, "run_1")).toEqual({
      files: [],
      hasMore: false,
    });
  });
});

describe("the produced-file read", () => {
  it("names the run and asks for what runs output, never what it only consumed", () => {
    const path = runProducedFilesPath("run_abc");
    expect(path).toContain("purpose=agent_output");
    expect(path).toContain("runId=run_abc");
  });
});

/**
 * The readers accept the canonical spellings only: `event: "file"` frames and the `files`
 * list of a `start_run` result. A `document` frame (`document_id`) or `documents` list is
 * ignored.
 *
 * Asserted because the failure is silent: a reader that quietly accepted a second wire
 * vocabulary would show nothing wrong.
 */
describe("retired `document` wire shapes", () => {
  it("treats a retired `document://` attachment URI as inert, not as a file", () => {
    // The scheme stopped being parseable when the id prefix moved to `file_`:
    // a part persisted before #1177 addresses a `doc_` id, so there is nothing
    // for it to resolve to. It degrades to `inert` with the raw URI carried
    // along, the same as an unmaterialized `upload://` — never to a `file`
    // chip pointing at an id that does not exist.
    expect(
      resolveAttachmentContent([{ type: "image", image: "document://file_abcd1234" }]),
    ).toEqual({ kind: "inert", uri: "document://file_abcd1234" });
    expect(resolveAttachmentContent([{ type: "file", data: "document://doc_efgh5678" }])).toEqual({
      kind: "inert",
      uri: "document://doc_efgh5678",
    });
  });

  it("ignores a tool-result item keyed by `document_id`", () => {
    expect(
      extractRunFiles({
        body: { id: "run_1", files: [{ document_id: "file_x", name: "x.md" }] },
      }),
    ).toEqual([]);
    // Positive control: the same item under the canonical key is read.
    expect(
      extractRunFiles({ body: { id: "run_1", files: [{ id: "file_x", name: "x.md" }] } }),
    ).toEqual([{ id: "file_x", uri: "appfile://file_x", name: "x.md" }]);
  });

  it("ignores a tool-result list sitting under `documents`", () => {
    expect(
      extractRunFiles({
        id: "run_1",
        status: "success",
        done: true,
        documents: [{ id: "file_1", name: "report.html" }],
      }),
    ).toEqual([]);
    expect(
      extractRunFiles({ body: { id: "run_1", documents: [{ id: "file_2", name: "a.pdf" }] } }),
    ).toEqual([]);
  });

  it("reads the canonical `files` key and ignores a `documents` sibling", () => {
    expect(
      extractRunFiles({
        files: [{ id: "file_new", name: "new.md" }],
        documents: [{ id: "file_old", name: "old.md" }],
      }).map((f) => f.id),
    ).toEqual(["file_new"]);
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
