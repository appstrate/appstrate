// SPDX-License-Identifier: Apache-2.0

/** The message of a run that goes on from a conversation: what it states again, and what it does not. */

import { describe, expect, it } from "bun:test";
import type { TranscriptEntry, TranscriptEntryBody } from "@appstrate/core/transcript";
import {
  readGivenFileNames,
  readKnownContext,
  renderPlatformPrompt,
  type PlatformPromptOptions,
} from "../../src/bundle/index.ts";

const PIN = "appstrate_platform__pin";
const LAUNCHED_AT = new Date("2026-12-23T10:00:00Z");

type State = Pick<PlatformPromptOptions["context"], "checkpoint" | "pinnedSlots" | "memories">;

function render(state: State, over: Partial<PlatformPromptOptions> = {}) {
  return renderPlatformPrompt({
    template: "Answer {{question}}.",
    context: { runId: "run_x", input: { question: "and in July?" }, ...state },
    inputSchema: { properties: { question: { type: "string" } }, required: ["question"] },
    hostedWorkspace: "none",
    launchedAt: LAUNCHED_AT,
    timeoutSeconds: 600,
    ...over,
  });
}

/** A conversation's transcript: each turn's task as its run records it, then what the turn did. */
function transcript(...bodies: TranscriptEntryBody[]): TranscriptEntry[] {
  return bodies.map((body, at) => ({ ...body, id: String(at + 1), turn_id: "run_1" }));
}

const task = ({ taskParts }: { taskParts: readonly string[] }): TranscriptEntryBody => ({
  kind: "message",
  role: "user",
  parts: taskParts.map((content) => ({ type: "text", content })),
});

const pins = (id: string, args: unknown, isError = false): TranscriptEntryBody[] => [
  {
    kind: "message",
    role: "assistant",
    finish_reason: "tool_call",
    parts: [{ type: "tool_call", id, name: PIN, arguments: args }],
  },
  {
    kind: "message",
    role: "tool",
    parts: [{ type: "tool_call_response", id, response: "done", is_error: isError }],
  },
];

/** The task of the next turn, after `entries`. */
const next = (
  entries: readonly TranscriptEntry[],
  state: State,
  over: Partial<PlatformPromptOptions> = {},
  previousEnd?: "cancelled" | "failed" | "timeout",
) =>
  render(state, {
    ...over,
    continues: {
      known: readKnownContext(entries, PIN),
      ...(previousEnd ? { previousEnd } : {}),
    },
  });

describe("the task message", () => {
  it("says what calling the application's tools does, and nothing without them", () => {
    const plain = render({});
    expect(render({}, { clientTools: [] })).toEqual(plain);
    const { systemPrompt: system, task: text } = render(
      {},
      { clientTools: ["ask", "open", "pay"] },
    );
    expect(system).toBe(plain.systemPrompt);
    const sentence =
      "Calling `ask`, `open`, or `pay`, provided by the application that launched this run, ends the run: the application executes the call and answers it in the next run.\n\n";
    expect(text).toContain(sentence);
    expect(text.replace(sentence, "")).toBe(plain.task);
  });

  it("states what varies from run to run, and the system prompt none of it", () => {
    const shared = (sharedWorkspaceRoot: string, timeoutSeconds: number, uploads: unknown[]) =>
      render(
        {},
        {
          hostedWorkspace: "sandbox",
          resourceReadTool: "read_resource",
          skills: {
            loaded: [{ packageId: "@a/s", name: "s", version: "1.0.0", content: "Do." } as never],
            announced: [],
          },
          sharedWorkspaceRoot,
          timeoutSeconds,
          uploads: uploads as never,
        },
      );
    const first = shared(".runs/run_a/", 600, []);
    const second = shared(".runs/run_b/", 45, [{ name: "a.txt", path: "a.txt", size: 1 }]);
    expect(second.systemPrompt).toBe(first.systemPrompt);
    expect(first.systemPrompt).not.toContain("run_a");
    expect(first.systemPrompt).not.toContain("600");
    expect(second.task).toContain("You have 45 seconds");
    expect(second.task).toContain(
      "The files placed for you in the shared workspace are under `.runs/run_b/`.",
    );
  });

  it("is its parts, one blank line between two", () => {
    const { task, taskParts } = render({ pinnedSlots: { a: "1", b: { n: 2 } } });
    expect(taskParts.join("\n\n")).toBe(task);
    expect(taskParts.at(-1)).toBe("---\n\nAnswer {{question}}.");
  });
});

describe("the task message of a run that continues another", () => {
  const STATE: State = {
    checkpoint: { cursor: 12 },
    pinnedSlots: { goals: "Ship.", persona: { tone: "dry" } },
    memories: [{ content: "Likes tables.", createdAt: 0 }],
  };

  it("gives the launch and the input, not the prompt nor the state the conversation holds", () => {
    expect(next(transcript(task(render(STATE))), STATE).task).toBe(
      `## Launch

This run was launched at 2026-12-23T10:00:00Z (UTC). You have 600 seconds to complete this run: work efficiently and output your result promptly.

This run continues the conversation above: follow the instructions given there again, with what this message gives. What it does not state again has not changed.

## User Input

- **question** (string, required):  — \`and in July?\``,
    );
  });

  it("says that the application answered the calls above, and gives no input when it sent none", () => {
    const continues = {
      known: readKnownContext(transcript(task(render({}))), PIN),
      results: true,
    };
    const launch = `## Launch

This run was launched at 2026-12-23T10:00:00Z (UTC). You have 600 seconds to complete this run: work efficiently and output your result promptly.

This run continues the conversation above, where the application answered your calls: follow the instructions given there again, with what this message gives. What it does not state again has not changed.`;
    expect(render({}, { continues, context: { runId: "run_x", input: null } }).task).toBe(launch);
    expect(render({}, { continues }).task).toBe(
      `${launch}\n\n## User Input\n\n- **question** (string, required):  — \`and in July?\``,
    );
    expect(render({}, { continues, template: "Answer in verse." }).task).toContain(
      "This run continues the conversation above, where the application answered your calls, under new instructions: follow",
    );
  });

  it("says that a question was answered, there or by this message, beside the calls or not", () => {
    const known = readKnownContext(transcript(task(render({}))), PIN);
    const told = (continues: { results?: true; question: "answered" | "in_message" }) => {
      const of = { continues: { known, ...continues } };
      const alone = render({}, { ...of, context: { runId: "run_x", input: null } }).task;
      const conversation = alone
        .split("\n\n")
        .find((text) => text.startsWith("This run continues"))!;
      return {
        said: conversation.split("above, where ")[1]!.split(" What it does")[0]!,
        listsInput: alone.includes("## User Input"),
      };
    };
    const goOn = ": carry on from there, with what you were answered.";
    expect(told({ question: "answered" })).toEqual({
      said: `your question was answered${goOn}`,
      listsInput: false,
    });
    expect(told({ question: "in_message" })).toEqual({
      said: `you asked the question this message answers${goOn}`,
      listsInput: false,
    });
    expect(told({ results: true, question: "in_message" })).toEqual({
      said: `the application answered your calls and you asked the question this message answers${goOn}`,
      listsInput: false,
    });
  });

  it("states again what another run changed since, and says what was deleted", () => {
    const { task: text } = next(transcript(task(render(STATE))), {
      checkpoint: { cursor: 99 },
      pinnedSlots: { goals: "Ship.", tone: "warm" },
      memories: STATE.memories,
    });
    expect(text).toContain("## Checkpoint\n");
    expect(text).toContain('"cursor": 99');
    expect(text).toContain("### tone\nwarm");
    expect(text).toContain("### persona\nDeleted since: no longer rely on what it held.");
    expect(text).not.toContain("### goals");
    expect(text).not.toContain("## Memory");
  });

  it("says once that a checkpoint or a slot was deleted", () => {
    const first = task(render(STATE));
    const second = next(transcript(first), { memories: STATE.memories });
    expect(second.task.match(/Deleted since/g)).toHaveLength(3);
    expect(next(transcript(first, task(second)), { memories: STATE.memories }).task).not.toContain(
      "Deleted since",
    );
  });

  it("knows what the turns before wrote with `pin`, a refused call apart", () => {
    const written = transcript(
      task(render(STATE)),
      ...pins("c1", { key: "checkpoint", content: { cursor: 13 } }),
      ...pins("c2", { key: "goals", content: "Rest." }),
      ...pins("c3", { key: "persona", content: "refused" }, true),
    );
    const now: State = {
      ...STATE,
      checkpoint: { cursor: 13 },
      pinnedSlots: { ...STATE.pinnedSlots, goals: "Rest." },
    };
    expect(next(written, now).task).toBe(next(transcript(task(render(STATE))), STATE).task);
    expect(next(written, STATE).task).toContain('"cursor": 12');
    expect(next(written, STATE).task).toContain("### goals\nShip.");
  });

  it("states all of the state a summary took out of the context", () => {
    const { task: text } = next(
      transcript(...pins("c1", { key: "goals", content: "Ship." })),
      STATE,
    );
    expect(text).toContain('"cursor": 12');
    expect(text).toContain("### persona\n");
    expect(text).toContain("## Memory\n");
    expect(text).not.toContain("### goals");
  });

  it("is not misled by headings inside a value", () => {
    const forged: State = { pinnedSlots: { notes: "a\n\n### goals\nShip.\n\n## Checkpoint\nx" } };
    const text = next(transcript(task(render(forged))), {
      pinnedSlots: { ...forged.pinnedSlots, goals: "Ship." },
    }).task;
    expect(text).toContain("### goals\nShip.");
    expect(text).not.toContain("### notes");
    expect(text).not.toContain("Deleted since");
  });

  it.each([
    ["cancelled", "The previous run was cancelled before it ended"],
    ["failed", "The previous run failed before it ended"],
    ["timeout", "The previous run ran out of time before it ended"],
  ] as const)("says how a %s run ended, and what to do about it", (previousEnd, sentence) => {
    const text = next(transcript(task(render({}))), {}, {}, previousEnd).task;
    expect(text).toContain(
      `${sentence}: its last actions may be incomplete. Check what they did before you rely on it or do it again.`,
    );
    expect(next(transcript(task(render({}))), {}).task).not.toContain("previous run");
  });

  it("gives an agent's new prompt, in place of the one the conversation holds", () => {
    const entries = transcript(task(render({})));
    const changed = next(entries, {}, { template: "Answer in verse." });
    expect(changed.task).toContain(
      "This run continues the conversation above, under new instructions: follow those at the end of this message, no longer the earlier ones.",
    );
    expect(changed.task).toEndWith("\n\n---\n\nAnswer in verse.");
    // The turn after knows it.
    const after = next(
      transcript(task(render({})), task(changed)),
      {},
      { template: "Answer in verse." },
    );
    expect(after.task).not.toContain("Answer in verse.");
    expect(after.task).toContain("follow the instructions given there again");
  });

  it("ends with the prompt of a run whose prompt is its request, even one asked before", () => {
    const entries = transcript(task(render({})));
    for (const template of ["Answer {{question}}.", "Now in verse."]) {
      const { task: text, systemPrompt } = render(
        {},
        { template, continues: { known: readKnownContext(entries, PIN), promptIsRequest: true } },
      );
      expect(text).toContain(
        "This run continues the conversation above: what to do now is at the end of this message. What it does not state again has not changed.",
      );
      expect(text).not.toContain("instructions");
      expect(text).toEndWith(`\n\n---\n\n${template}`);
      expect(systemPrompt).toBe(render({}).systemPrompt);
    }
  });

  describe("the files of earlier runs", () => {
    const UPLOADS = [
      { name: "july.csv", path: "./files/july.csv", size: 3, type: "text/csv" },
      { name: "a ** (b).md", path: "./files/a____b_.md", size: 2048, type: "text/markdown" },
      { name: "report.md", path: "./files/report.md", size: 9, givenBack: true as const },
    ];
    const message = (
      over: Partial<PlatformPromptOptions>,
      leftOutFiles: NonNullable<PlatformPromptOptions["continues"]>["leftOutFiles"] = [],
    ) =>
      render(
        {},
        {
          continues: { known: readKnownContext([], PIN), leftOutFiles },
          resourceReadTool: "read_resource",
          ...over,
        },
      );

    it("tells them apart from the run's own, and names those it goes without", () => {
      const { task: text, taskParts } = message({ hostedWorkspace: "sandbox", uploads: UPLOADS }, [
        { name: "old.pdf", reason: "gone" },
        { name: "salaries.csv", reason: "refused" },
        { name: "archive.zip", reason: "over_limit" },
      ]);
      expect(text).toContain(`## Files

The following files are in your workspace:

- **july.csv** (text/csv, 3 B) → \`./files/july.csv\`
- **a ** (b).md** (text/markdown, 2.0 KB) → \`./files/a____b_.md\`
- **report.md** (unknown, 9 B) → \`./files/report.md\`, given back from an earlier run

Paths are relative to the workspace root.

Files of earlier runs you no longer have:

- **old.pdf**: no longer available
- **salaries.csv**: not accessible to whoever launched this run
- **archive.zip**: over the limit of files for one run`);
      expect(readGivenFileNames(taskParts)).toEqual(["july.csv", "a ** (b).md"]);
    });

    it("names twenty of those left out, and counts the others", () => {
      const names = Array.from({ length: 23 }, (_, at) => `f${at}.txt`);
      const { task: text, taskParts } = message(
        {},
        names.map((name) => ({ name, reason: "gone" as const })),
      );
      expect(text).toContain("- **f19.txt**: no longer available\n- and 3 more");
      expect(text).not.toContain("f20.txt");
      expect(readGivenFileNames(taskParts)).toEqual([]);
    });

    it("says what became of the workspace, to a run that has one", () => {
      expect(message({ hostedWorkspace: "sandbox" }).task).toContain(
        "This run has a new workspace",
      );
      const shared = message({ hostedWorkspace: "sandbox", sharedWorkspaceRoot: ".runs/run_x/" });
      expect(shared.task).toContain("only if they worked in this shared one");
      expect(shared.task).not.toContain("new workspace");
      for (const { task: text } of [
        message({}),
        render({}, { hostedWorkspace: "sandbox", resourceReadTool: "read_resource" }),
      ]) {
        expect(text).not.toContain("workspace");
        expect(text).not.toContain("## Files");
      }
    });

    it("leaves the system prompt as it is without files", () => {
      for (const hostedWorkspace of ["none", "sandbox"] as const) {
        const bare = message({ hostedWorkspace }).systemPrompt;
        const full = message({ hostedWorkspace, uploads: UPLOADS }, [
          { name: "old.pdf", reason: "refused" },
        ]);
        expect(full.systemPrompt).toBe(bare);
      }
    });
  });
});
