// SPDX-License-Identifier: Apache-2.0

/**
 * A call naming a run, drawn as that run wherever it is (`run-call.ts`, `nested-run.tsx`): folded,
 * its header and what the run is at; opened, its transcript, read from then on; never opened
 * again inside itself. SSR only: the read's effect does not run here, its request does show.
 */

import { describe, expect, it } from "bun:test";
import type * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { PublicTranscriptEntry } from "@appstrate/core/transcript";
import {
  isRunCall,
  isRunLaunchCall,
  runCallLabel,
  runCallOf,
  runSummary,
} from "../src/transcript/run-call.ts";
import { NestedRunBlock, OpenRunScope } from "../src/transcript/nested-run.tsx";
import { NestedRunHostContext, type NestedRunHost } from "../src/transcript/nested-run-host.ts";
import {
  transcriptBlocks,
  transcriptItems,
  type ToolCallItem,
} from "../src/transcript/transcript-rows.ts";
import { TranscriptTextContext } from "../src/transcript/transcript-text.ts";
import { TranscriptView } from "../src/transcript/transcript-view.tsx";

const t = (key: string, params?: Record<string, string | number>) =>
  params?.count === undefined ? key : `${key}:${params.count}`;

function call(
  name: string,
  args: unknown,
  response?: { response: unknown; runId?: string; is_error?: boolean },
  state: ToolCallItem["state"] = response ? "success" : "running",
): ToolCallItem {
  return {
    kind: "tool",
    id: "tool:c1",
    entryId: "e1",
    responseEntryId: response ? "e2" : null,
    callId: "c1",
    name,
    arguments: args,
    lookup: false,
    ...(response
      ? {
          response: {
            type: "tool_call_response",
            id: "c1",
            is_error: response.is_error ?? false,
            response: response.response,
            ...(response.runId ? { runId: response.runId } : {}),
          },
        }
      : {}),
    state,
    live: false,
  };
}

const AGENT = { scope: "@acme", name: "digest" };
const launched = (status: string) =>
  call("run_and_wait", AGENT, {
    response: { id: "run_1", status, packageId: "@acme/digest" },
    runId: "run_1",
  });

describe("runCallOf", () => {
  it("knows a launch from its first chunk, whatever namespace its tool carries", () => {
    expect(isRunLaunchCall("run_and_wait", {})).toBe(true);
    expect(isRunLaunchCall("appstrate__run_and_wait", {})).toBe(true);
    expect(isRunLaunchCall("invoke_operation", { operation_id: "runAgent" })).toBe(true);
    expect(isRunLaunchCall("invoke_operation", { operation_id: "runInline" })).toBe(true);
    expect(isRunLaunchCall("invoke_operation", { operation_id: "listRuns" })).toBe(false);
    expect(runCallOf(call("run_and_wait", AGENT))).toEqual({ runId: null, launchFailed: false });
  });

  it("reads the run a response names: its id, status, space and agent", () => {
    const item = call(
      "invoke_operation",
      { operation_id: "runAgent" },
      {
        response: { status: 201, body: { id: "run_9", status: "pending", spaceId: "spc_2" } },
      },
    );
    expect(runCallOf(item)).toEqual({
      runId: "run_9",
      status: "pending",
      spaceId: "spc_2",
      launchFailed: false,
    });
    // Any call whose response stamps a run is that run.
    expect(isRunCall(call("get_run", {}, { response: {}, runId: "run_3" }))).toBe(true);
  });

  it("says a launch that started no run failed, and leaves every other call alone", () => {
    const refused = call("run_and_wait", AGENT, { response: "409", is_error: true }, "error");
    expect(runCallOf(refused)).toEqual({ runId: null, launchFailed: true });
    // A read returning a run resource is not that run.
    expect(runCallOf(call("get_run", {}, { response: { id: "run_x" } }))).toBeNull();
    expect(runCallOf(call("search", {}, { response: { results: [] } }))).toBeNull();
  });

  it("names the run its arguments launch", () => {
    expect(runCallLabel(AGENT)).toBe("@acme/digest");
    expect(runCallLabel({ path_params: { scope: "@a", name: "b" } })).toBe("@a/b");
    expect(runCallLabel({ manifest: { display_name: "Rapport" } })).toBe("Rapport");
    expect(runCallLabel({})).toBeUndefined();
  });

  it("sums a run up: starting, running, its outcome, and its steps once read", () => {
    expect(runSummary(t, { launching: true })).toBe("run.starting");
    expect(runSummary(t, { status: "running", launching: false, steps: 12 })).toBe(
      "transcript.run.running · transcript.run.steps:12",
    );
    expect(runSummary(t, { status: "failed", launching: false })).toBe("run.status.failed");
  });
});

describe("a run among a transcript's blocks", () => {
  it("is a block of its own, never a step of an activity", () => {
    const entries: PublicTranscriptEntry[] = [
      {
        id: "1",
        kind: "message",
        role: "assistant",
        parts: [
          { type: "tool_call", id: "a", name: "search", arguments: {} },
          {
            type: "tool_call",
            id: "b",
            name: "invoke_operation",
            arguments: { operation_id: "runAgent" },
          },
          { type: "tool_call", id: "c", name: "search", arguments: {} },
        ],
      },
    ];
    const blocks = transcriptBlocks(transcriptItems(entries, [], { running: true }), {
      fold: true,
    });
    expect(blocks.map((block) => block.kind)).toEqual(["activity", "tool", "activity"]);
  });
});

const host: NestedRunHost = {
  orgId: "org_1",
  spaceId: "spc_1",
  readPage: async () => ({ data: [], hasMore: false }),
  runHref: ({ runId, packageId }) => `/agents/${packageId}/runs/${runId}`,
};

function render(node: React.ReactNode, withHost = true) {
  return renderToStaticMarkup(
    <TranscriptTextContext value={{ t, locale: "en" }}>
      {withHost ? <NestedRunHostContext value={host}>{node}</NestedRunHostContext> : node}
    </TranscriptTextContext>,
  );
}

function block(
  item: ToolCallItem,
  open?: boolean,
  { aroundRunning = false, status }: { aroundRunning?: boolean; status?: string } = {},
) {
  return (
    <NestedRunBlock
      item={item}
      call={runCallOf(item)!}
      open={open}
      onOpenChange={() => {}}
      aroundRunning={aroundRunning}
      slot={status ? { status } : undefined}
    />
  );
}

describe("NestedRunBlock", () => {
  it("folded, says the run and what it is at, its page one click away", () => {
    const html = render(block(launched("running")));
    expect(html).toContain("@acme/digest");
    expect(html).toContain("transcript.run.running");
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('href="/agents/@acme/digest/runs/run_1"');
    expect(html).toContain('data-run-id="run_1"');
    // Nothing is read while folded.
    expect(html).not.toContain("transcript.run.loading");
  });

  it("states a settled run's outcome, a failure with its cross", () => {
    expect(render(block(launched("success")))).toContain("run.status.success");
    const failed = render(block(launched("failed")));
    expect(failed).toContain("run.status.failed");
    expect(failed).toContain("text-destructive");
  });

  it("shows a call with no response yet as a run starting, with nothing to open", () => {
    const html = render(block(call("run_and_wait", AGENT)));
    expect(html).toContain("run.starting");
    expect(html).toContain("shimmer-text");
    expect(html).not.toContain("aria-expanded");
  });

  it("opened, reads the run's transcript", () => {
    const html = render(block(launched("running"), true));
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain("transcript.run.loading");
  });

  it("reads open while the host reports the run running, folded once it settled", () => {
    const running = render(block(launched("pending"), undefined, { status: "running" }));
    expect(running).toContain('aria-expanded="true"');
    expect(running).toContain("transcript.run.loading");
    const settled = render(block(launched("pending"), undefined, { status: "success" }));
    expect(settled).toContain('aria-expanded="false"');
  });

  it("reads a launch open while the transcript around it runs, never from a settled one", () => {
    expect(render(block(launched("pending"), undefined, { aroundRunning: true }))).toContain(
      'aria-expanded="true"',
    );
    // A stored `pending` says nothing of the run once the transcript that launched it settled.
    expect(render(block(launched("pending")))).toContain('aria-expanded="false"');
    expect(render(block(launched("success"), undefined, { aroundRunning: true }))).toContain(
      'aria-expanded="false"',
    );
  });

  it("keeps the reader's choice over its default", () => {
    const folded = render(block(launched("running"), false, { status: "running" }));
    expect(folded).toContain('aria-expanded="false"');
    expect(folded).not.toContain("transcript.run.loading");
    expect(render(block(launched("success"), true))).toContain('aria-expanded="true"');
  });

  it("opens nothing without a host to read runs from", () => {
    const html = render(block(launched("running"), true), false);
    expect(html).not.toContain("aria-expanded");
    expect(html).not.toContain("transcript.run.loading");
  });

  it("across spaces, opens a run in the space its call names, and only such a run", () => {
    const acrossSpaces = (node: React.ReactNode) =>
      renderToStaticMarkup(
        <TranscriptTextContext value={{ t, locale: "en" }}>
          <NestedRunHostContext value={{ ...host, spaceId: null }}>{node}</NestedRunHostContext>
        </TranscriptTextContext>,
      );
    const named = call("run_and_wait", AGENT, {
      response: { id: "run_1", status: "running", packageId: "@acme/digest", spaceId: "spc_2" },
      runId: "run_1",
    });
    const opened = acrossSpaces(block(named, true));
    expect(opened).toContain('aria-expanded="true"');
    expect(opened).toContain("transcript.run.loading");
    expect(opened).toContain('href="/agents/@acme/digest/runs/run_1"');
    const unnamed = acrossSpaces(block(launched("running"), true));
    expect(unnamed).not.toContain("aria-expanded");
    expect(unnamed).not.toContain("transcript.run.loading");
  });

  it("never opens a run inside itself: it says so instead, its page still linked", () => {
    const html = render(
      <OpenRunScope runId="run_1">{block(launched("running"), true)}</OpenRunScope>,
    );
    expect(html).toContain("transcript.run.alreadyOpen");
    expect(html).not.toContain("transcript.run.loading");
    expect(html).toContain('href="/agents/@acme/digest/runs/run_1"');
  });

  it("is what the shared view draws for a run call, at any depth", () => {
    const items = transcriptItems(
      [
        {
          id: "1",
          kind: "message",
          role: "assistant",
          parts: [{ type: "tool_call", id: "c1", name: "run_and_wait", arguments: AGENT }],
        },
        {
          id: "2",
          kind: "message",
          role: "tool",
          parts: [
            {
              type: "tool_call_response",
              id: "c1",
              response: { id: "run_1", status: "success" },
              is_error: false,
              runId: "run_1",
            },
          ],
        },
      ],
      [],
      { running: false },
    );
    const html = render(
      <TranscriptView
        blocks={transcriptBlocks(items, { fold: true })}
        open={{ "tool:c1": true }}
        onOpenChange={() => {}}
        running={false}
        aria-label="Journal"
      />,
    );
    expect(html).toContain('data-run-id="run_1"');
    expect(html).toContain("run.status.success");
    expect(html).toContain("transcript.run.loading");
  });

  it("in a running transcript, draws a run it launched open until the reader folds it", () => {
    const items = transcriptItems(
      [
        {
          id: "1",
          kind: "message",
          role: "assistant",
          parts: [
            {
              type: "tool_call",
              id: "c1",
              name: "invoke_operation",
              arguments: { operation_id: "runAgent" },
            },
          ],
        },
        {
          id: "2",
          kind: "message",
          role: "tool",
          parts: [
            {
              type: "tool_call_response",
              id: "c1",
              response: { status: 201, body: { id: "run_1", status: "pending" } },
              is_error: false,
              runId: "run_1",
            },
          ],
        },
      ],
      [],
      { running: true },
    );
    const view = (open: Record<string, boolean>, running: boolean) =>
      render(
        <TranscriptView
          blocks={transcriptBlocks(items, { fold: true })}
          open={open}
          onOpenChange={() => {}}
          running={running}
        />,
      );
    expect(view({}, true)).toContain('aria-expanded="true"');
    expect(view({ "tool:c1": false }, true)).toContain('aria-expanded="false"');
    expect(view({}, false)).toContain('aria-expanded="false"');
  });
});
