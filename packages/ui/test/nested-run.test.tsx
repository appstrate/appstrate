// SPDX-License-Identifier: Apache-2.0

/**
 * A call naming a run, drawn as that run wherever it is (`run-call.ts`, `nested-run.tsx`): folded,
 * its header and what the run is at; opened, what it did on the activity rail, read from then on;
 * never opened again inside itself. SSR only: the read's effect does not run here, its request
 * does show; what a read run draws is its items by the shared renderer, drawn here from entries.
 */

import { afterEach, describe, expect, it } from "bun:test";
import type * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { platformToolName } from "@appstrate/core/integration";
import type { PublicTranscriptEntry, RunLaunchedStepData } from "@appstrate/core/transcript";
import {
  isRunCall,
  isRunLaunchCall,
  runCallLabel,
  runCallOf,
  runSummary,
} from "../src/transcript/run-call.ts";
import { NestedRunBlock } from "../src/transcript/nested-run.tsx";
import { OpenRunScope } from "../src/transcript/run-work.tsx";
import {
  NestedRunHostContext,
  type NestedRunHost,
  type RunFacts,
} from "../src/transcript/nested-run-host.ts";
import {
  nestedRunItems,
  transcriptBlocks,
  transcriptItems,
  type ToolCallItem,
} from "../src/transcript/transcript-rows.ts";
import { setActivityAutoOpenEnabled } from "../src/transcript/activity-auto-open.ts";
import { ActivityRail } from "../src/transcript/activity-line.tsx";
import { TranscriptMarkdownContext } from "../src/transcript/transcript-markdown.ts";
import { TranscriptTextContext } from "../src/transcript/transcript-text.ts";
import { TranscriptBlocks } from "../src/transcript/transcript-view.tsx";

const t = (key: string, params?: Record<string, string | number>) =>
  params?.count === undefined ? key : `${key}:${Object.values(params).join("/")}`;
const TEXT = { t, locale: "en" };

const facts = (over: Partial<RunFacts> = {}): RunFacts => ({
  status: "success",
  name: null,
  duration: null,
  toolCalls: null,
  subRuns: null,
  ...over,
});

function call(
  name: string,
  args: unknown,
  response?: { response: unknown; is_error?: boolean },
  state: ToolCallItem["state"] = response ? "success" : "running",
  launched?: RunLaunchedStepData,
): ToolCallItem {
  return {
    kind: "tool",
    id: "e1:0",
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
          },
        }
      : {}),
    ...(launched ? { launched } : {}),
    state,
  };
}

const AGENT = { scope: "@acme", name: "digest" };
const launched = (status: string) =>
  call("start_run", AGENT, {
    response: { id: "run_1", status, packageId: "@acme/digest" },
  });
/** The platform's record of `c1` launching `run_1` (a `run_launched` step). */
const LAUNCH: RunLaunchedStepData = {
  tool_call_id: "c1",
  runId: "run_1",
  spaceId: "spc_2",
  packageId: "@acme/digest",
};

describe("runCallOf", () => {
  it("knows a launch from its first chunk, by the platform's own tool names only", () => {
    expect(isRunLaunchCall("start_run", {})).toBe(true);
    expect(isRunLaunchCall("continue_run", {})).toBe(true);
    expect(isRunLaunchCall("x__start_run", {})).toBe(false);
    expect(isRunLaunchCall("x__continue_run", {})).toBe(false);
    expect(isRunLaunchCall("x__invoke_operation", { operation_id: "runAgent" })).toBe(false);
    expect(isRunLaunchCall("invoke_operation", { operation_id: "runAgent" })).toBe(true);
    expect(isRunLaunchCall("invoke_operation", { operation_id: "runInline" })).toBe(true);
    expect(isRunLaunchCall("invoke_operation", { operation_id: "answerRun" })).toBe(true);
    expect(isRunLaunchCall("invoke_operation", { operation_id: "listRuns" })).toBe(false);
    for (const [tool, args] of [
      ["start_run", {}],
      ["continue_run", {}],
      ["invoke_operation", { operation_id: "runInline" }],
      ["invoke_operation", { operation_id: "listRuns" }],
      ["search", {}],
    ] as const) {
      expect(isRunLaunchCall(platformToolName(tool), args)).toBe(isRunLaunchCall(tool, args));
    }
    for (const name of ["start_run", platformToolName("start_run")]) {
      expect(runCallOf(call(name, AGENT))).toEqual({ runId: null, launchFailed: false });
    }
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
    // A call the platform recorded launching a run is that run, whatever its name.
    expect(isRunCall(call("appstrate__call", {}, { response: {} }, "success", LAUNCH))).toBe(true);
  });

  it("names the run before the call returns, from the platform's record of the launch", () => {
    expect(runCallOf(call("start_run", AGENT, undefined, "running", LAUNCH))).toEqual({
      runId: "run_1",
      spaceId: "spc_2",
      packageId: "@acme/digest",
      launchFailed: false,
    });
    // Once there, the response is what the call says of its run.
    const answered = call(
      "start_run",
      AGENT,
      { response: { id: "run_1", status: "success", spaceId: "spc_2" } },
      "success",
      LAUNCH,
    );
    expect(runCallOf(answered)).toEqual({
      runId: "run_1",
      status: "success",
      spaceId: "spc_2",
      packageId: "@acme/digest",
      launchFailed: false,
    });
    // A launch that failed after its run was created still names that run.
    const failed = call(
      "start_run",
      AGENT,
      { response: "timeout", is_error: true },
      "error",
      LAUNCH,
    );
    expect(runCallOf(failed)).toMatchObject({ runId: "run_1", launchFailed: false });
  });

  it("reads the status a recorded launch's response states, whatever the tool's name", () => {
    // Its name says nothing of a launch: the platform's record alone does.
    const hosted = (response: unknown, is_error = false) =>
      runCallOf(
        call(
          "appstrate__call",
          AGENT,
          { response, is_error },
          is_error ? "error" : "success",
          LAUNCH,
        ),
      );
    const result = (run: object) => ({ content: [{ type: "text", text: JSON.stringify(run) }] });
    expect(hosted(result({ id: "run_1", status: "success" }))).toMatchObject({
      runId: "run_1",
      status: "success",
    });
    // A child that failed is answered as an error, and is still that run.
    expect(hosted(result({ id: "run_1", status: "failed" }), true)).toMatchObject({
      status: "failed",
      launchFailed: false,
    });
    // Another run than the recorded one is not it.
    const other = hosted({ id: "run_2", status: "failed", spaceId: "spc_9", packageId: "@x/y" });
    expect(other).toEqual({
      runId: "run_1",
      spaceId: "spc_2",
      packageId: "@acme/digest",
      launchFailed: false,
    });
  });

  it("says a launch that started no run failed, and leaves every other call alone", () => {
    const refused = call("start_run", AGENT, { response: "409", is_error: true }, "error");
    expect(runCallOf(refused)).toEqual({ runId: null, launchFailed: true });
    // An answer is refused with the run it was meant for: that one is none it launched.
    const answer = { operation_id: "answerRun", path_params: { id: "run_1" } };
    const closed = { status: 409, body: { code: "run_already_answered", answered_by_run_id: "r" } };
    expect(runCallOf(call("invoke_operation", answer, { response: closed }, "error"))).toEqual({
      runId: null,
      launchFailed: true,
    });
    // A read returning a run resource is not that run.
    expect(runCallOf(call("get_run", {}, { response: { id: "run_x" } }))).toBeNull();
    expect(runCallOf(call("search", {}, { response: { results: [] } }))).toBeNull();
  });

  it("names the run its arguments launch", () => {
    expect(runCallLabel(AGENT)).toBe("@acme/digest");
    expect(runCallLabel({ path_params: { scope: "@a", name: "b" } })).toBe("@a/b");
    expect(runCallLabel({ manifest: { display_name: "Rapport" } })).toBe("Rapport");
    expect(runCallLabel({ agent: "digest" })).toBe("digest");
    expect(runCallLabel({ agent: "digest" }, "@acme/digest")).toBe("@acme/digest");
    // The package of an inline run names nothing a reader knows.
    expect(runCallLabel({ agent: "Rapport" }, "@inline/r-1")).toBe("Rapport");
    expect(runCallLabel({ manifest: { name: "Rapport" } }, "@inline/r-1")).toBe("Rapport");
    expect(runCallLabel({})).toBeUndefined();
    // Its call was lost: only the record of the launch names it.
    expect(runCallLabel(undefined, "@acme/digest")).toBe("@acme/digest");
    expect(runCallLabel(undefined, "@inline/r-1")).toBeUndefined();
  });

  describe("sums a run up", () => {
    const base = { launching: false, running: false, ended: false };
    const known = { duration: 72_000, toolCalls: 14, subRuns: { total: 3, failed: 0 } };

    it("settled: its outcome, how long it took, its tools, its sub-agents", () => {
      expect(runSummary(TEXT, { ...base, status: "success", facts: facts(known) })).toEqual([
        "transcript.run.ended",
        "1 min 12 sec",
        "transcript.run.tools:14",
        "transcript.run.subAgents:3",
      ]);
      expect(
        runSummary(TEXT, { ...base, status: "failed", facts: facts({ duration: 2600 }) }),
      ).toEqual(["common:status.failed", "2.6 sec"]);
      // It waits for an answer: neither « terminé » nor a failure.
      expect(runSummary(TEXT, { ...base, status: "input_required" })).toEqual([
        "common:status.input_required",
      ]);
      const answered = facts({ answered: true });
      expect(runSummary(TEXT, { ...base, status: "input_required", facts: answered })).toEqual([
        "common:status.answered",
      ]);
    });

    it("names the runs below it as the page does", () => {
      const line = runSummary(
        { ...TEXT, runsAs: "runs" },
        { ...base, status: "success", facts: facts(known) },
      );
      expect(line.at(-1)).toBe("transcript.run.subRuns:3");
    });

    it("leaves out what is zero or was not recorded", () => {
      expect(runSummary(TEXT, { ...base, status: "success", facts: facts() })).toEqual([
        "transcript.run.ended",
      ]);
      const zero = facts({ duration: 0, toolCalls: 0, subRuns: { total: 0, failed: 0 } });
      expect(runSummary(TEXT, { ...base, status: "success", facts: zero })).toEqual([
        "transcript.run.ended",
      ]);
      expect(runSummary(TEXT, { ...base, status: "cancelled" })).toEqual([
        "common:status.cancelled",
      ]);
    });

    it("in flight: its sub-agents, its tools only as its open transcript counts them", () => {
      const live = facts({ ...known, status: "running" });
      expect(runSummary(TEXT, { ...base, status: "running", running: true, facts: live })).toEqual([
        "common:status.running",
        "transcript.run.subAgents:3",
      ]);
      expect(
        runSummary(TEXT, { ...base, status: "running", running: true, facts: live, heldTools: 5 }),
      ).toEqual(["common:status.running", "transcript.run.tools:5", "transcript.run.subAgents:3"]);
    });

    it("says no more than is known: starting, waiting, over with no outcome told", () => {
      expect(runSummary(TEXT, { ...base, launching: true })).toEqual(["run.starting"]);
      expect(
        runSummary(TEXT, { ...base, status: "pending", running: true, waiting: true }),
      ).toEqual(["common:status.pending"]);
      // A stored `pending` that nothing says goes on is not « en cours ».
      expect(runSummary(TEXT, { ...base, status: "pending" })).toEqual([]);
      expect(runSummary(TEXT, { ...base, status: "pending", ended: true, heldTools: 2 })).toEqual([
        "transcript.run.ended",
        "transcript.run.tools:2",
      ]);
    });
  });
});

describe("a run among a transcript's blocks", () => {
  it("is a block of its own, never a step of an activity", () => {
    const entries: PublicTranscriptEntry[] = [
      {
        id: "1",
        turn_id: "trn_1",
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
    const blocks = transcriptBlocks(transcriptItems(entries, [], { running: true }));
    expect(blocks.map((block) => block.kind)).toEqual(["activity", "runs", "activity"]);
  });

  const launchStep = (id: string): PublicTranscriptEntry => ({
    id,
    turn_id: "trn_1",
    kind: "step",
    type: "run_launched",
    level: "info",
    data: { ...LAUNCH },
  });
  const waitCall: PublicTranscriptEntry = {
    id: "1",
    turn_id: "trn_1",
    kind: "message",
    role: "assistant",
    parts: [{ type: "tool_call", id: "c1", name: "start_run", arguments: AGENT }],
  };

  it("gives an unanswered launch its run from the platform's record, which draws no line", () => {
    // The record may be stored before the call's own message: it is read wherever it sits.
    for (const entries of [
      [waitCall, launchStep("2")],
      [launchStep("1"), { ...waitCall, id: "2" }],
    ]) {
      const items = transcriptItems(entries, [], { running: true });
      expect(items.map((item) => item.kind)).toEqual(["tool"]);
      expect(runCallOf(items[0] as ToolCallItem)).toMatchObject({ runId: "run_1" });
    }
  });

  it("gives a launch that did not wait the end a later step tells, in a run and a conversation", () => {
    const answered: PublicTranscriptEntry = {
      id: "3",
      turn_id: "trn_1",
      kind: "message",
      role: "tool",
      parts: [
        {
          type: "tool_call_response",
          id: "c1",
          response: { id: "run_1", status: "pending" },
          is_error: false,
        },
      ],
    };
    const told = (
      type: "child_run_ended" | "reprompt",
      runs: unknown,
      reason?: string,
    ): PublicTranscriptEntry => ({
      id: "4",
      turn_id: "trn_1",
      kind: "step",
      type,
      level: "info",
      data: { runs, ...(reason ? { reason } : {}) },
    });
    const launch = (...after: PublicTranscriptEntry[]) =>
      transcriptItems([waitCall, launchStep("2"), answered, ...after], [], {
        running: true,
      })[0] as ToolCallItem;
    const failed = [{ id: "run_1", packageId: "@acme/digest", status: "failed" }];

    expect(runCallOf(launch())?.status).toBe("pending");
    for (const step of [told("child_run_ended", failed), told("reprompt", failed, "runs_ended")]) {
      const item = launch(step);
      expect(runCallOf(item)?.status).toBe("failed");
      const html = render(block(item, false, { aroundRunning: true }));
      expect(html).toContain("common:status.failed");
      expect(html).not.toContain("common:status.running");
      // A host following the run has the last word.
      expect(
        render(block(item, false, { aroundRunning: true, known: facts({ status: "success" }) })),
      ).toContain("transcript.run.ended");
    }
    // Another run's end, an end that could not be read, another re-prompt: nothing said of this one.
    for (const step of [
      told("child_run_ended", [{ id: "run_2", status: "failed" }]),
      told("child_run_ended", [{ id: "run_1", status: null }]),
      told("reprompt", failed, "output"),
    ]) {
      expect(runCallOf(launch(step))?.status).toBe("pending");
    }
  });

  it("draws a read of a run launched earlier as an ordinary call, never a second run", () => {
    const items = transcriptItems(
      [
        waitCall,
        launchStep("2"),
        {
          id: "3",
          turn_id: "trn_1",
          kind: "message",
          role: "tool",
          parts: [
            {
              type: "tool_call_response",
              id: "c1",
              response: { id: "run_1", status: "success" },
              is_error: false,
            },
          ],
        },
        {
          id: "4",
          turn_id: "trn_1",
          kind: "message",
          role: "assistant",
          parts: [
            {
              type: "tool_call",
              id: "c2",
              name: "invoke_operation",
              arguments: { operation_id: "getRun", path_params: { runId: "run_1" } },
            },
          ],
        },
        {
          id: "5",
          turn_id: "trn_1",
          kind: "message",
          role: "tool",
          parts: [
            {
              type: "tool_call_response",
              id: "c2",
              response: { status: 200, body: { id: "run_1", status: "success" } },
              is_error: false,
            },
          ],
        },
      ],
      [],
      { running: false },
    );
    const runs = items.filter((item) => item.kind === "tool" && isRunCall(item));
    expect(runs.map((item) => (item as ToolCallItem).callId)).toEqual(["c1"]);
    const blocks = transcriptBlocks(items);
    expect(blocks.map((block) => block.kind)).toEqual(["runs", "activity"]);
  });
});

const host: NestedRunHost = {
  orgId: "org_1",
  spaceId: "spc_1",
  readPage: async () => ({ data: [], hasMore: false }),
  runHref: ({ runId, packageId }) => `/agents/${packageId}/runs/${runId}`,
};

function render(node: React.ReactNode, on: NestedRunHost | null = host) {
  return renderToStaticMarkup(
    <TranscriptTextContext value={TEXT}>
      {on ? <NestedRunHostContext value={on}>{node}</NestedRunHostContext> : node}
    </TranscriptTextContext>,
  );
}

function block(
  item: ToolCallItem,
  open?: boolean,
  { aroundRunning = false, known }: { aroundRunning?: boolean; known?: RunFacts } = {},
) {
  const line = (
    <NestedRunBlock
      item={item}
      call={runCallOf(item)!}
      open={open}
      onOpenChange={() => {}}
      aroundRunning={aroundRunning}
    />
  );
  return known ? (
    <NestedRunHostContext value={{ ...host, runs: new Map([["run_1", known]]) }}>
      {line}
    </NestedRunHostContext>
  ) : (
    line
  );
}

afterEach(() => setActivityAutoOpenEnabled(false));

describe("NestedRunBlock", () => {
  it("folded, says the run and what it is at, its page one click away", () => {
    const html = render(block(launched("running"), false, { known: facts({ status: "running" }) }));
    expect(html).toContain("@acme/digest");
    expect(html).toContain("common:status.running");
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('href="/agents/@acme/digest/runs/run_1"');
    expect(html).toContain('data-run-id="run_1"');
    // Nothing is read while folded.
    expect(html).not.toContain("transcript.run.loading");
  });

  it("is named by its row once the host has it, its button too, by its arguments until then", () => {
    const named = facts({ name: "Weekly digest" });
    const html = render(block(launched("success"), false, { known: named }));
    const button = /<button[^>]*>(.*?)<\/button>/s.exec(html)?.[1] ?? "";
    expect(button).toContain("Weekly digest");
    expect(html).not.toContain(">@acme/digest<");
    expect(render(block(launched("success"), false, { known: facts() }))).toContain(
      ">@acme/digest<",
    );
  });

  it("where its line opens elsewhere, unfolds by its chevron alone", () => {
    const item = launched("success");
    const html = render(
      <NestedRunBlock
        item={item}
        call={runCallOf(item)!}
        open={undefined}
        onOpenChange={() => {}}
        onOpen={() => {}}
        aroundRunning={false}
      />,
    );
    const [name, chevron, ...others] = html.match(/<button.*?<\/button>/gs)!;
    expect(others).toEqual([]);
    expect(name).toContain("@acme/digest");
    expect(name).not.toContain("aria-expanded");
    expect(chevron).toContain('aria-expanded="false"');
    expect(chevron).toContain('aria-label="transcript.run.unfold"');
  });

  it("does not call a launch « en cours » once nothing says it goes", () => {
    const pending = render(block(launched("pending")));
    expect(pending).not.toContain("common:status.running");
    expect(pending).not.toContain("shimmer-text");
    const interrupted = render(
      block({ ...call("start_run", AGENT), state: "interrupted" }, undefined, {
        aroundRunning: true,
      }),
    );
    expect(interrupted).not.toContain("shimmer-text");
    expect(interrupted).toContain("run.launchInterrupted");
    expect(interrupted).not.toContain("run.starting");
    // While the transcript around it runs, a pending launch goes.
    expect(render(block(launched("pending"), false, { aroundRunning: true }))).toContain(
      "common:status.running",
    );
  });

  it("says a run waits when the host reports it pending", () => {
    const html = render(
      block(launched("pending"), false, {
        aroundRunning: true,
        known: facts({ status: "pending" }),
      }),
    );
    expect(html).toContain("common:status.pending");
    expect(html).not.toContain("common:status.running");
  });

  it("states a settled run's outcome, a failure with its cross", () => {
    expect(render(block(launched("success")))).toContain("transcript.run.ended");
    const failed = render(block(launched("failed")));
    expect(failed).toContain("common:status.failed");
    expect(failed).toContain("text-destructive");
    const asks = render(block(launched("input_required")));
    expect(asks).toContain("common:status.input_required");
    expect(asks).not.toContain("text-destructive");
    expect(asks).not.toContain("transcript.run.ended");
  });

  it("takes the end the host tells over a launch's `pending`, never undoing one the call tells", () => {
    for (const aroundRunning of [false, true]) {
      const html = render(
        block(launched("pending"), false, { aroundRunning, known: facts({ status: "cancelled" }) }),
      );
      expect(html).toContain("common:status.cancelled");
      expect(html).not.toContain("common:status.running");
    }
    // A row read before the end is behind the response that tells it.
    const late = render(block(launched("failed"), false, { known: facts({ status: "running" }) }));
    expect(late).toContain("common:status.failed");
    expect(late).not.toContain("shimmer-text");
  });

  it("says a failure below a run that succeeded, folded, in words", () => {
    const below = facts({ toolCalls: 6, subRuns: { total: 3, failed: 1 } });
    const text = (html: string) => html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
    const html = render(block(launched("success"), false, { known: below }));
    expect(text(html)).toContain(
      "transcript.run.ended · transcript.run.tools:6 · transcript.run.subAgents:3 (transcript.run.failures:1)",
    );
    const clean = facts({ subRuns: { total: 3, failed: 0 } });
    expect(render(block(launched("success"), false, { known: clean }))).not.toContain("failures");
  });

  it("breaks its figures between two of them only, a refusal anywhere", () => {
    const known = facts({ toolCalls: 6, subRuns: { total: 3, failed: 0 } });
    const html = render(block(launched("success"), false, { known }));
    for (const figure of ["transcript.run.ended ·", "transcript.run.tools:6 ·"]) {
      expect(html).toContain(`<span class="whitespace-nowrap">${figure}</span> `);
    }
    expect(html).toContain('<span class="whitespace-nowrap">transcript.run.subAgents:3</span>');
    const refused = render(
      block(call("start_run", AGENT, { response: "409", is_error: true }, "error")),
    );
    expect(refused).toContain("run.launchFailed");
    expect(refused).not.toContain("whitespace-nowrap");
  });

  it("shows a call with no response yet as a run starting, with nothing to open", () => {
    const html = render(block(call("start_run", AGENT)));
    expect(html).toContain("run.starting");
    expect(html).toContain("shimmer-text");
    expect(html).not.toContain("aria-expanded");
  });

  it("draws a launch the platform recorded, before its call returns, as that run running", () => {
    const item = call("start_run", AGENT, undefined, "running", LAUNCH);
    const html = render(block(item, undefined, { aroundRunning: true }));
    expect(html).not.toContain("run.starting");
    expect(html).toContain("common:status.running");
    expect(html).toContain('data-run-id="run_1"');
    // Folded on its status line, nothing read, for a reader who does not follow the work.
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain("transcript.run.loading");
    setActivityAutoOpenEnabled(true);
    const followed = render(block(item, undefined, { aroundRunning: true }));
    expect(followed).toContain('aria-expanded="true"');
    expect(followed).toContain("transcript.run.loading");
    expect(html).toContain('href="/agents/@acme/digest/runs/run_1"');
  });

  it("opened, reads the run's transcript", () => {
    const html = render(block(launched("running"), true));
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain("transcript.run.loading");
  });

  it("opened, lays what it says on the activity rail, in the flow: no list or scroll of its own", () => {
    const html = render(block(launched("running"), true));
    expect(html).toMatch(
      /ml-2 border-l pl-\[15px\]"><div[^>]*>[^<]*<span[^>]*>transcript\.run\.loading/,
    );
    expect(html).not.toContain('role="log"');
    expect(html).not.toContain("overflow-y-auto");
    expect(html).not.toContain("max-height");
  });

  it("stays folded in flight for a reader who does not follow the work, their click opening it", () => {
    const running = render(
      block(launched("pending"), undefined, { known: facts({ status: "running" }) }),
    );
    expect(running).toContain('aria-expanded="false"');
    expect(running).toContain("common:status.running");
    expect(running).not.toContain("transcript.run.loading");
    expect(
      render(block(launched("pending"), true, { known: facts({ status: "running" }) })),
    ).toContain('aria-expanded="true"');
  });

  it("reads open while the host reports the run running, folded once it settled", () => {
    setActivityAutoOpenEnabled(true);
    const running = render(
      block(launched("pending"), undefined, { known: facts({ status: "running" }) }),
    );
    expect(running).toContain('aria-expanded="true"');
    expect(running).toContain("transcript.run.loading");
    const settled = render(
      block(launched("pending"), undefined, { known: facts({ status: "success" }) }),
    );
    expect(settled).toContain('aria-expanded="false"');
  });

  it("reads a launch open while the transcript around it runs, never from a settled one", () => {
    setActivityAutoOpenEnabled(true);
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
    const folded = render(
      block(launched("running"), false, { known: facts({ status: "running" }) }),
    );
    expect(folded).toContain('aria-expanded="false"');
    expect(folded).not.toContain("transcript.run.loading");
    expect(render(block(launched("success"), true))).toContain('aria-expanded="true"');
  });

  it("opens nothing without a host to read runs from", () => {
    const html = render(block(launched("running"), true), null);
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
    const named = call("start_run", AGENT, {
      response: { id: "run_1", status: "running", packageId: "@acme/digest", spaceId: "spc_2" },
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
          turn_id: "trn_1",
          kind: "message",
          role: "assistant",
          parts: [{ type: "tool_call", id: "c1", name: "start_run", arguments: AGENT }],
        },
        {
          id: "2",
          turn_id: "trn_1",
          kind: "message",
          role: "tool",
          parts: [
            {
              type: "tool_call_response",
              id: "c1",
              response: { id: "run_1", status: "success" },
              is_error: false,
            },
          ],
        },
      ],
      [],
      { running: false },
    );
    const html = render(
      <TranscriptBlocks
        blocks={transcriptBlocks(items)}
        open={{ "1:0": true }}
        onOpenChange={() => {}}
        running={false}
      />,
    );
    expect(html).toContain('data-run-id="run_1"');
    expect(html).toContain("transcript.run.ended");
    expect(html).toContain("transcript.run.loading");
  });

  it("in a running transcript, draws a run it launched open until the reader folds it", () => {
    const items = transcriptItems(
      [
        {
          id: "1",
          turn_id: "trn_1",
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
          turn_id: "trn_1",
          kind: "message",
          role: "tool",
          parts: [
            {
              type: "tool_call_response",
              id: "c1",
              response: { status: 201, body: { id: "run_1", status: "pending" } },
              is_error: false,
            },
          ],
        },
      ],
      [],
      { running: true },
    );
    const view = (open: Record<string, boolean>, running: boolean) =>
      render(
        <TranscriptBlocks
          blocks={transcriptBlocks(items)}
          open={open}
          onOpenChange={() => {}}
          running={running}
        />,
      );
    expect(view({}, true)).toContain('aria-expanded="false"');
    expect(view({ "1:0": true }, true)).toContain('aria-expanded="true"');
    setActivityAutoOpenEnabled(true);
    expect(view({}, true)).toContain('aria-expanded="true"');
    expect(view({ "1:0": false }, true)).toContain('aria-expanded="false"');
    expect(view({}, false)).toContain('aria-expanded="false"');
  });
});

describe("what an open run draws", () => {
  const entries: PublicTranscriptEntry[] = [
    {
      id: "1",
      turn_id: "trn_1",
      kind: "message",
      role: "system",
      parts: [{ type: "text", content: "SYSTEM PROMPT" }],
    },
    { id: "2", turn_id: "trn_1", kind: "step", type: "runtime_ready", level: "info", data: {} },
    {
      id: "3",
      turn_id: "trn_1",
      kind: "message",
      role: "user",
      parts: [{ type: "text", content: "Lis le CRM" }],
    },
    {
      id: "4",
      turn_id: "trn_1",
      kind: "message",
      role: "assistant",
      parts: [
        { type: "reasoning", content: "Je cherche." },
        { type: "tool_call", id: "s1", name: "search", arguments: {} },
      ],
    },
    {
      id: "5",
      turn_id: "trn_1",
      kind: "message",
      role: "tool",
      parts: [{ type: "tool_call_response", id: "s1", response: { results: [] }, is_error: false }],
    },
    {
      id: "6",
      turn_id: "trn_1",
      kind: "message",
      role: "assistant",
      parts: [{ type: "text", content: "| a | b |\n|---|---|\n| **1** | 2 |" }],
    },
  ];
  const items = nestedRunItems(entries, [], { running: false });
  const lines = (markdown?: (text: string) => React.ReactNode) => {
    const rail = (
      <ActivityRail>
        <TranscriptBlocks
          blocks={transcriptBlocks(items)}
          open={{}}
          onOpenChange={() => {}}
          running={false}
        />
      </ActivityRail>
    );
    return render(
      markdown ? (
        <TranscriptMarkdownContext value={markdown}>{rail}</TranscriptMarkdownContext>
      ) : (
        rail
      ),
    );
  };

  it("is what the chat draws of its turn: never the run's system or user-role messages", () => {
    expect(items.some((item) => item.kind === "message" && item.role !== "assistant")).toBe(false);
    expect(items.map((item) => item.kind)).toEqual(["step", "reasoning", "tool", "message"]);
    const html = lines();
    expect(html).not.toContain("SYSTEM PROMPT");
    expect(html).not.toContain("Lis le CRM");
    // Its activity on the rail, as an activity's steps sit on theirs.
    expect(html).toContain("ml-2 border-l pl-[15px]");
    expect(html).not.toContain("transcript.step.runtime_ready");
  });

  it("draws the model's text through the host's markdown, as written without one", () => {
    const html = lines((text) => <div data-markdown="">{text}</div>);
    expect(html).toContain('<div data-markdown="">| a | b |');
    expect(html).not.toContain("whitespace-pre-wrap");
    expect(lines()).toContain("whitespace-pre-wrap");
  });
});
