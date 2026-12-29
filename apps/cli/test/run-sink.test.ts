// SPDX-License-Identifier: Apache-2.0

/**
 * Tests for the run command's console EventSinks (JSONL + human).
 *
 * Output is read back through the sink's own `writeStdout` / `writeStderr`
 * injection points — never by reassigning the global `process.stdout.write`
 * / `process.stderr.write`. That is issue #1180: `bun test` runs every
 * package in one process, so a buffer installed on a global stream also
 * collects writes from concurrent suites, and `expect(...).toBe("")` becomes
 * a coin flip that names an innocent test when it fails. The buffers below
 * belong to exactly one sink, so what they hold is evidence about that sink
 * and nothing else.
 */

import { describe, it, expect, beforeEach } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createConsoleSink } from "../src/commands/run/sink.ts";
import type { EventSink } from "@appstrate/afps-runtime/interfaces";
import type { RunEvent } from "@appstrate/afps-runtime/types";
import type { RunResult, TerminalRunResult } from "@appstrate/afps-runtime/runner";
import { transcriptEntryEvent, transcriptStep } from "@appstrate/afps-runtime/events";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";

/**
 * `SinkOptions` is intentionally not exported from `sink.ts` (nothing outside
 * needs to name it), so derive it from the factory instead of duplicating the
 * shape here — it then tracks any future option for free.
 */
type SinkOptions = NonNullable<Parameters<typeof createConsoleSink>[0]>;

interface MemoryStreams {
  /** Everything this sink wrote to stdout, in write order. */
  readonly stdout: string;
  /** Everything this sink wrote to stderr, in write order. */
  readonly stderr: string;
  /**
   * Build a sink wired to these buffers. Takes the sink's own options so a
   * test reads exactly as it did against `createConsoleSink` — only the
   * writers are supplied for it.
   */
  sink(opts?: Omit<SinkOptions, "writeStdout" | "writeStderr">): EventSink;
}

function memoryStreams(): MemoryStreams {
  const out: string[] = [];
  const err: string[] = [];
  return {
    get stdout() {
      return out.join("");
    },
    get stderr() {
      return err.join("");
    },
    sink(opts = {}) {
      return createConsoleSink({
        ...opts,
        writeStdout: (chunk) => {
          out.push(chunk);
        },
        writeStderr: (chunk) => {
          err.push(chunk);
        },
      });
    },
  };
}

const RUN_ID = "run_sink_test";

function entryEvent(entry: TranscriptEntryBody): RunEvent {
  return transcriptEntryEvent(RUN_ID, entry, () => 0);
}

function assistantText(content: string): RunEvent {
  return entryEvent({ kind: "message", role: "assistant", parts: [{ type: "text", content }] });
}

const CALL_ID = "call_abcd1234efgh5678";

function toolCall(
  name: string,
  args: unknown,
  extra: { id?: string; presentation?: unknown } = {},
): RunEvent {
  return entryEvent({
    kind: "message",
    role: "assistant",
    parts: [
      {
        type: "tool_call",
        id: extra.id ?? CALL_ID,
        name,
        arguments: args,
        ...(extra.presentation ? { presentation: extra.presentation } : {}),
      },
    ],
  } as TranscriptEntryBody);
}

function toolResponse(response: unknown, isError = false, id = CALL_ID): RunEvent {
  return entryEvent({
    kind: "message",
    role: "tool",
    parts: [{ type: "tool_call_response", id, response, is_error: isError }],
  });
}

function stepEvent(
  type: Parameters<typeof transcriptStep>[0],
  level: Parameters<typeof transcriptStep>[1],
  data: Record<string, unknown>,
): RunEvent {
  return entryEvent(transcriptStep(type, level, data));
}

function emptyResult(): TerminalRunResult {
  return {
    output: null,
    status: "success",
  };
}

describe("createConsoleSink — JSONL mode", () => {
  let streams: MemoryStreams;
  beforeEach(() => {
    streams = memoryStreams();
  });

  it("emits one JSON line per event, the transcript entry as sent", async () => {
    const sink = streams.sink({ json: true });
    await sink.handle(assistantText("hello"));
    await sink.handle(stepEvent("output", "info", { output: { ok: true } }));

    const lines = streams.stdout.trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!)).toEqual({
      type: "appstrate.transcript.entry",
      timestamp: 0,
      runId: RUN_ID,
      entry: { kind: "message", role: "assistant", parts: [{ type: "text", content: "hello" }] },
    });
    expect(JSON.parse(lines[1]!).entry).toEqual({
      kind: "step",
      type: "output",
      level: "info",
      data: { output: { ok: true } },
    });
  });

  it("emits the launch prompt and reasoning too: JSONL has no verbosity", async () => {
    const sink = streams.sink({ json: true });
    await sink.handle(
      entryEvent({ kind: "message", role: "user", parts: [{ type: "text", content: "Sort it." }] }),
    );
    await sink.handle(
      entryEvent({
        kind: "message",
        role: "assistant",
        parts: [{ type: "reasoning", content: "thinking" }],
      }),
    );
    const lines = streams.stdout.trim().split("\n");
    expect(lines.map((l) => JSON.parse(l).entry.role)).toEqual(["user", "assistant"]);
  });

  it("writes no signature: it never leaves the run", async () => {
    const sink = streams.sink({ json: true });
    await sink.handle(
      entryEvent({
        kind: "message",
        role: "assistant",
        parts: [
          { type: "reasoning", content: "thinking", signature: "sig-123" },
          { type: "tool_call", id: "c1", name: "read", arguments: {}, signature: "sig-123" },
        ],
      }),
    );
    expect(streams.stdout).not.toContain("sig-123");
    expect(JSON.parse(streams.stdout).entry.parts).toEqual([
      { type: "reasoning", content: "thinking" },
      { type: "tool_call", id: "c1", name: "read", arguments: {} },
    ]);
  });

  it("never prints an entry that fails validation: its signatures cannot be stripped", async () => {
    const sink = streams.sink({ json: true });
    await sink.handle(
      entryEvent({
        kind: "message",
        role: "assistant",
        parts: [
          { type: "reasoning", content: "thinking", signature: "sig-123" },
          { type: "not_a_part_type", content: "x" },
        ],
      } as unknown as TranscriptEntryBody),
    );
    expect(streams.stdout).not.toContain("sig-123");
    const line = JSON.parse(streams.stdout);
    expect(line.entry).toBeUndefined();
    expect(typeof line.entry_error).toBe("string");
  });

  it("emits a terminal appstrate.finalize envelope on finalize", async () => {
    const sink = streams.sink({ json: true });
    const result = emptyResult();
    await sink.finalize(result);

    const lines = streams.stdout.trim().split("\n");
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]!) as { type: string; result: RunResult };
    expect(parsed.type).toBe("appstrate.finalize");
    expect(parsed.result).toEqual(result);
  });

  it("writes final result to outputPath when provided", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "sink-test-"));
    const out = path.join(dir, "result.json");
    const sink = streams.sink({ json: true, outputPath: out });
    await sink.finalize({ ...emptyResult(), output: { hello: true } });
    const read = await fs.readFile(out, "utf8");
    expect(read).toContain('"hello": true');
    await fs.rm(dir, { recursive: true, force: true });
  });
});

describe("createConsoleSink — human mode, messages", () => {
  let streams: MemoryStreams;
  beforeEach(() => {
    streams = memoryStreams();
  });

  it("reports an unreadable entry on stderr, and in JSONL as an event without its entry", async () => {
    const raw = {
      type: "appstrate.transcript.entry",
      timestamp: 0,
      runId: RUN_ID,
      entry: { kind: "message", role: "assistant", parts: [{ type: "text" }] },
    };
    await streams.sink().handle(raw);
    expect(streams.stdout).toBe("");
    expect(streams.stderr).toContain("⚠ unreadable transcript entry");
    await streams.sink({ json: true }).handle(raw);
    const line = JSON.parse(streams.stdout);
    expect(line).toMatchObject({ type: raw.type, runId: RUN_ID });
    expect(line.entry).toBeUndefined();
    expect(typeof line.entry_error).toBe("string");
  });

  it("writes assistant text to stdout with the → glyph, in quiet mode too", async () => {
    await streams.sink({ verbosity: "quiet" }).handle(assistantText("doing stuff"));
    expect(streams.stdout).toBe("→ doing stuff\n");
  });

  it("leaves a message that already starts with a glyph as it is", async () => {
    await streams.sink().handle(assistantText("✓ done"));
    expect(streams.stdout).toBe("✓ done\n");
  });

  it("renders the parts of one message in their order", async () => {
    await streams.sink().handle(
      entryEvent({
        kind: "message",
        role: "assistant",
        parts: [
          { type: "text", content: "Reading it." },
          { type: "tool_call", id: CALL_ID, name: "read", arguments: { path: "a.md" } },
        ],
      }),
    );
    const lines = streams.stdout.split("\n").filter(Boolean);
    expect(lines[0]).toBe("→ Reading it.");
    expect(lines[1]).toContain("→ tool: read");
  });

  it("hides the launch prompt unless verbose", async () => {
    const prompt = entryEvent({
      kind: "message",
      role: "user",
      parts: [{ type: "text", content: "Sort my inbox.\nThen report." }],
    });
    await streams.sink().handle(prompt);
    await streams.sink({ verbosity: "quiet" }).handle(prompt);
    expect(streams.stdout).toBe("");
    await streams.sink({ verbosity: "verbose" }).handle(prompt);
    expect(streams.stdout).toBe("› Sort my inbox.\n  Then report.\n");
  });

  it("prints the system instructions as their size, in full when verbose, nothing when quiet", async () => {
    const system = entryEvent({
      kind: "message",
      role: "system",
      parts: [{ type: "text", content: "## System\nYou are an agent." }],
    });
    await streams.sink({ verbosity: "quiet" }).handle(system);
    expect(streams.stdout).toBe("");
    await streams.sink().handle(system);
    expect(streams.stdout).toBe("[system] 27 chars\n");
    await streams.sink({ verbosity: "verbose" }).handle(system);
    expect(streams.stdout).toBe("[system] 27 chars\n[system] ## System\n  You are an agent.\n");
  });

  it("shows reasoning only in verbose mode, a withheld block as such", async () => {
    const reasoning = entryEvent({
      kind: "message",
      role: "assistant",
      parts: [
        { type: "reasoning", content: "First, list.", signature: "sig" },
        { type: "reasoning", content: "", redacted: true },
      ],
    });
    await streams.sink().handle(reasoning);
    expect(streams.stdout).toBe("");
    await streams.sink({ verbosity: "verbose" }).handle(reasoning);
    expect(streams.stdout).toBe("∴ First, list.\n∴ reasoning withheld\n");
    expect(streams.stdout).not.toContain("sig");
  });

  it("prints nothing for an assistant message without parts", async () => {
    await streams
      .sink()
      .handle(
        entryEvent({ kind: "message", role: "assistant", parts: [], finish_reason: "error" }),
      );
    expect(streams.stdout).toBe("");
    expect(streams.stderr).toBe("");
  });
});

describe("createConsoleSink — human mode, tool calls", () => {
  let streams: MemoryStreams;
  beforeEach(() => {
    streams = memoryStreams();
  });

  it("writes the tool name, the short call id and the args (normal verbosity)", async () => {
    await streams.sink().handle(toolCall("read_file", { path: "/tmp/x", limit: 10 }));
    expect(streams.stdout).toBe("→ tool: read_file #efgh5678\n  args  path: /tmp/x, limit: 10\n");
    // The long-form id never leaks.
    expect(streams.stdout).not.toContain("call_abcd");
  });

  it("labels a call with the presentation its source stamped", async () => {
    await streams.sink().handle(
      toolCall(
        "gmail__api_call",
        { requests: [] },
        {
          presentation: {
            call: "proxied_request",
            method: "GET",
            requests: 3,
            subject: { kind: "integration", id: "@appstrate/gmail", display_name: "Gmail" },
          },
        },
      ),
    );
    expect(streams.stdout).toContain("→ tool: gmail__api_call (Gmail GET ×3) #efgh5678");
  });

  it("truncates args at the compact limit (200 chars)", async () => {
    await streams.sink().handle(toolCall("t", { data: "x".repeat(500) }));
    expect(streams.stdout).toContain("...");
    expect(streams.stdout.includes("x".repeat(500))).toBe(false);
  });

  it("renders the producer's truncation marker of the arguments as a size", async () => {
    await streams.sink().handle(
      toolCall("t", {
        __truncated: true,
        reason: "size",
        bytes: 90_000,
        limit: 65_536,
        preview: '{"q":"abc',
      }),
    );
    expect(streams.stdout).toContain("→ tool: t");
    expect(streams.stdout).toContain("  args  (truncated 88 KB > 64 KB)");
    expect(streams.stdout).not.toContain("__truncated");
  });

  it("pretty-prints args as multi-line JSON in verbose mode", async () => {
    await streams
      .sink({ verbosity: "verbose" })
      .handle(toolCall("read_file", { path: "/tmp/x", nested: { a: 1 } }));
    expect(streams.stdout).toContain('"path"');
    expect(streams.stdout).toContain('"nested"');
    expect(streams.stdout).toMatch(/\n {4,}"a": 1/);
  });

  it("renders a call with no args as just the name", async () => {
    await streams.sink().handle(toolCall("ping", {}));
    expect(streams.stdout).toBe("→ tool: ping #efgh5678\n");
  });

  it("writes a ✓ result line carrying the call's short id", async () => {
    await streams.sink().handle(toolResponse("total 8"));
    expect(streams.stdout).toBe("✓ result #efgh5678 total 8\n");
  });

  it("writes a ✗ error line on a failed call", async () => {
    await streams.sink().handle(toolResponse("command not found", true));
    expect(streams.stdout).toBe("✗ error  #efgh5678 command not found\n");
  });

  it("names the tool of an empty response from its call", async () => {
    const sink = streams.sink();
    await sink.handle(toolCall("ping", {}));
    await sink.handle(toolResponse(null));
    expect(streams.stdout.split("\n")[1]).toBe("✓ result #efgh5678 (ping)");
  });

  it("collapses multi-line results to a single line in normal mode", async () => {
    await streams.sink().handle(toolResponse("line1\nline2\nline3"));
    const lines = streams.stdout.split("\n").filter((l) => l.includes("result"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("↵");
  });

  it("preserves multi-line results in verbose mode (indented)", async () => {
    await streams.sink({ verbosity: "verbose" }).handle(toolResponse("line1\nline2\nline3"));
    expect(streams.stdout).toBe("✓ result #efgh5678 line1\n         line2\n         line3\n");
  });

  it("renders the producer's truncation marker as a human-readable size", async () => {
    await streams
      .sink()
      .handle(toolResponse({ __truncated: true, reason: "size", bytes: 9999, limit: 2048 }));
    expect(streams.stdout).toContain("truncated");
    expect(streams.stdout).toContain("9.8 KB");
    expect(streams.stdout).not.toContain("__truncated");
  });

  it("unwraps an MCP envelope inside a truncation marker's preview", async () => {
    await streams.sink().handle(
      toolResponse({
        __truncated: true,
        reason: "size",
        bytes: 12244,
        limit: 2048,
        preview: JSON.stringify({
          content: [{ type: "text", text: "Logged [info]: deep content" }],
        }),
      }),
    );
    expect(streams.stdout).toContain("12 KB");
    expect(streams.stdout).toContain("Logged [info]: deep content");
    expect(streams.stdout).not.toContain('"__truncated"');
    expect(streams.stdout).not.toContain('\\"content\\"');
  });

  it("renders MCP envelope results without leaking the JSON framing", async () => {
    await streams
      .sink()
      .handle(toolResponse({ content: [{ type: "text", text: "Logged [info]: hello" }] }));
    expect(streams.stdout).toContain("Logged [info]: hello");
    expect(streams.stdout).not.toContain('"content"');
  });

  it("matches parallel calls with their responses by short id", async () => {
    const sink = streams.sink({ verbosity: "verbose" });
    await sink.handle(
      entryEvent({
        kind: "message",
        role: "assistant",
        parts: [
          { type: "tool_call", id: "call_aaaaaaaaaaaaaaaa", name: "api_call", arguments: {} },
          { type: "tool_call", id: "call_bbbbbbbbbbbbbbbb", name: "api_call", arguments: {} },
        ],
      }),
    );
    await sink.handle(toolResponse("ok", false, "call_aaaaaaaaaaaaaaaa"));
    const lines = streams.stdout.split("\n").filter((l) => l.includes("aaaaaaaa"));
    expect(lines).toHaveLength(2);
  });

  it("suppresses tool calls and responses in quiet mode", async () => {
    const sink = streams.sink({ verbosity: "quiet" });
    await sink.handle(toolCall("read_file", { path: "/tmp/x" }));
    await sink.handle(toolResponse("data"));
    await sink.handle(toolResponse("boom", true));
    expect(streams.stdout).toBe("");
  });
});

describe("createConsoleSink — human mode, steps", () => {
  let streams: MemoryStreams;
  beforeEach(() => {
    streams = memoryStreams();
  });

  it("routes an error step to stderr with ⚠ (advisory), not ✗, in quiet mode too", async () => {
    // A failed model call is advisory: the agent can recover, and the
    // terminal `[run failed]` is the only fatal indicator.
    await streams
      .sink({ verbosity: "quiet" })
      .handle(stepEvent("error", "error", { message: "boom", error_category: "rate_limit" }));
    expect(streams.stderr).toBe("⚠ boom\n");
    expect(streams.stdout).toBe("");
  });

  it("routes a warning step to stderr, by its message or else its code", async () => {
    const sink = streams.sink();
    await sink.handle(stepEvent("warning", "warn", { message: "descriptor reduced", code: "x" }));
    await sink.handle(stepEvent("warning", "warn", { code: "entry_truncated" }));
    expect(streams.stderr).toBe("⚠ descriptor reduced\n⚠ entry_truncated\n");
    expect(streams.stdout).toBe("");
  });

  it("prints the output step's object", async () => {
    await streams
      .sink({ verbosity: "quiet" })
      .handle(stepEvent("output", "info", { output: { greeting: "hi" } }));
    expect(streams.stdout).toBe('✓ output: {"greeting":"hi"}\n');
  });

  it("prints a published file with its size, type and URI", async () => {
    await streams.sink().handle(
      stepEvent("file_published", "info", {
        file_id: "fil_1",
        uri: "appfile://fil_1",
        name: "report.pdf",
        mime: "application/pdf",
        size: 2048,
        sha256: "abc",
      }),
    );
    expect(streams.stdout).toBe("✓ file: report.pdf (2.0 KB, application/pdf) appfile://fil_1\n");
  });

  it("prints a deadline nudge from its fraction and remaining time", async () => {
    await streams.sink().handle(
      stepEvent("deadline", "warn", {
        message: "You have about 60 seconds left.",
        fraction: 0.8,
        remaining_seconds: 60,
      }),
    );
    expect(streams.stdout).toBe("→ Deadline nudge at 80% of the run budget — ~60s left\n");
  });

  it("prints a re-prompt, with the instruction only in verbose mode", async () => {
    const reprompt = stepEvent("reprompt", "warn", {
      message: "Call `output` now.",
      attempt: 1,
      max_attempts: 1,
    });
    await streams.sink().handle(reprompt);
    expect(streams.stdout).toBe("→ Agent finished without calling `output` — re-prompting (1/1)\n");
    const verbose = memoryStreams();
    await verbose.sink({ verbosity: "verbose" }).handle(reprompt);
    expect(verbose.stdout).toContain("  Call `output` now.\n");
  });

  it("prints a compaction with its token counts", async () => {
    await streams.sink().handle(
      stepEvent("compaction", "info", {
        summary: "…",
        tokens_before: 90_000,
        tokens_after: 12_000,
      }),
    );
    expect(streams.stdout).toBe("→ Context summarized — 90000 → 12000 tokens\n");
  });

  it("prints the boot time", async () => {
    const boot = { total_to_ready_ms: 39, session_setup_ms: 8 };
    await streams.sink().handle(stepEvent("runtime_ready", "info", boot));
    expect(streams.stdout).toBe("→ runtime ready in 39ms\n");
  });

  it("prints a message of the `log` tool", async () => {
    await streams.sink().handle(stepEvent("log", "info", { message: "3 invoices filed" }));
    expect(streams.stdout).toBe("→ 3 invoices filed\n");
  });

  it("prints the run a call launched, hidden in quiet mode like the call", async () => {
    const launched = stepEvent("run_launched", "info", {
      tool_call_id: "toolu_0123456789",
      runId: "run_child",
      spaceId: "spc_1",
      packageId: "@acme/digest",
    });
    await streams.sink().handle(launched);
    expect(streams.stdout).toBe("→ run launched: run_child #23456789\n");
    const quiet = memoryStreams();
    await quiet.sink({ verbosity: "quiet" }).handle(launched);
    expect(quiet.stdout).toBe("");
  });
});

describe("createConsoleSink — human mode, other events", () => {
  let streams: MemoryStreams;
  beforeEach(() => {
    streams = memoryStreams();
  });

  it("prints run complete on successful finalize", async () => {
    await streams.sink().finalize(emptyResult());
    expect(streams.stdout).toContain("run complete");
  });

  it("prints failure line when result has error", async () => {
    await streams
      .sink()
      .finalize({ ...emptyResult(), status: "failed", error: { message: "bad" } });
    expect(streams.stdout).toContain("bad");
    expect(streams.stdout).toContain("failed");
  });

  describe("a run that ended on a question", () => {
    const question = (id: string, args: Record<string, unknown>) =>
      entryEvent({
        kind: "message",
        role: "assistant",
        parts: [{ type: "tool_call", id, name: "ask_user", arguments: args, question: true }],
      });
    const ask = question("c1", {
      questions: [
        {
          question: "Which mailbox?",
          choices: [{ label: "Work", help: "the shared inbox" }, { label: "Personal" }],
          multiple: true,
        },
        { question: "Since when?" },
      ],
    });
    const asked = (callId: string) =>
      entryEvent({
        kind: "step",
        type: "question_asked",
        level: "info",
        data: { entry_id: "1", tool_call_id: callId },
      });

    for (const verbosity of ["quiet", "normal", "verbose"] as const) {
      it(`prints its questions and their choices, in ${verbosity}`, async () => {
        const sink = streams.sink({ verbosity });
        await sink.handle(ask);
        const before = streams.stdout;
        await sink.handle(asked("c1"));
        expect(streams.stdout).toBe(before);
        await sink.finalize({ ...emptyResult(), status: "input_required" });
        const end = streams.stdout.slice(streams.stdout.indexOf("[waiting for an answer]"));
        expect(end).toContain(
          "  1. Which mailbox?\n     - Work: the shared inbox\n     - Personal\n",
        );
        expect(end).toContain("several choices possible");
        expect(end).toContain("  2. Since when?\n");
        expect(streams.stdout).not.toMatch(/run (complete|failed)/);
      });
    }

    it("leaves out a question that got its response", async () => {
      const sink = streams.sink();
      await sink.handle(question("c0", { questions: [{ question: "Refused?" }] }));
      await sink.handle(
        entryEvent({
          kind: "message",
          role: "tool",
          parts: [
            {
              type: "tool_call_response",
              id: "c0",
              name: "ask_user",
              response: { content: [] },
              is_error: true,
            },
          ],
        }),
      );
      await sink.handle(ask);
      await sink.handle(asked("c1"));
      await sink.finalize({ ...emptyResult(), status: "input_required" });
      const end = streams.stdout.slice(streams.stdout.indexOf("[waiting for an answer]"));
      expect(end).toContain("Which mailbox?");
      expect(end).not.toContain("Refused?");
    });

    it("leaves out a question whose refusal was lost", async () => {
      const lost = (id: string) => question(id, { questions: [{ question: "Refused?" }] });
      for (const calls of [
        [ask, lost("c2")],
        [lost("c1"), ask],
      ]) {
        const sink = streams.sink();
        for (const call of calls) await sink.handle(call);
        await sink.handle(asked("c1"));
        await sink.finalize({ ...emptyResult(), status: "input_required" });
        const end = streams.stdout.slice(streams.stdout.lastIndexOf("[waiting for an answer]"));
        expect(end).toContain("Which mailbox?");
        expect(end).not.toContain("Refused?");
      }
    });

    it("says it asks when the question could not be read", async () => {
      await streams.sink().finalize({ ...emptyResult(), status: "input_required" });
      expect(streams.stdout).toContain("[waiting for an answer] the agent asks a question");
      expect(streams.stdout).not.toContain("run complete");
    });
  });

  it("formats metric with token counts + cost", async () => {
    await streams.sink().handle({
      type: "appstrate.metric",
      timestamp: 0,
      runId: RUN_ID,
      usage: { input_tokens: 100, output_tokens: 50 },
      cost: 0.0125,
    } as RunEvent);
    expect(streams.stdout).toContain("in=100");
    expect(streams.stdout).toContain("out=50");
    expect(streams.stdout).toContain("0.0125");
  });

  it("remains silent on events that are not transcript or metric (no stdout, no stderr)", async () => {
    const sink = streams.sink();
    await sink.handle({
      type: "@my-org/audit.logged",
      timestamp: 0,
      runId: RUN_ID,
      actor: "u_1",
    } as RunEvent);
    expect(streams.stdout).toBe("");
    expect(streams.stderr).toBe("");
  });
});

// ---------------------------------------------------------------------------
// writeStdout injection
// ---------------------------------------------------------------------------
//
// These three tests wire the two writers by hand rather than through
// `memoryStreams()` — the injection itself is the subject here, so it has to
// be visible at the call site. Each also pins the *neighbouring* channel:
// a chunk that lands on the wrong stream would corrupt the JSONL contract
// (stderr text inside `--json` output) or hide an advisory error in the
// machine-readable stream.

describe("createConsoleSink — writeStdout injection", () => {
  it("routes JSONL emissions through the injected writer, leaving stderr untouched", async () => {
    const captured: string[] = [];
    const stderrChunks: string[] = [];
    const sink = createConsoleSink({
      json: true,
      writeStdout: (chunk) => {
        captured.push(chunk);
      },
      writeStderr: (chunk) => {
        stderrChunks.push(chunk);
      },
    });
    await sink.handle(assistantText("hello"));
    await sink.handle(stepEvent("error", "error", { message: "boom" }));
    await sink.finalize(emptyResult());
    // Exactly three writes, all on the injected stdout writer.
    expect(captured).toHaveLength(3);
    expect(captured[0]!.includes('"hello"')).toBe(true);
    expect(captured[1]!.includes('"boom"')).toBe(true);
    expect(captured[2]!.includes("appstrate.finalize")).toBe(true);
    expect(stderrChunks.join("")).toBe("");
  });

  it("routes human-mode emissions through the injected writer, leaving stderr untouched", async () => {
    const captured: string[] = [];
    const stderrChunks: string[] = [];
    const sink = createConsoleSink({
      writeStdout: (chunk) => {
        captured.push(chunk);
      },
      writeStderr: (chunk) => {
        stderrChunks.push(chunk);
      },
    });
    await sink.handle(assistantText("doing stuff"));
    await sink.finalize(emptyResult());
    expect(captured.join("")).toContain("doing stuff");
    expect(captured.join("")).toContain("run complete");
    expect(stderrChunks.join("")).toBe("");
  });

  it("keeps error steps on stderr (writeStdout is stdout-only)", async () => {
    const captured: string[] = [];
    const stderrChunks: string[] = [];
    const sink = createConsoleSink({
      writeStdout: (chunk) => {
        captured.push(chunk);
      },
      writeStderr: (chunk) => {
        stderrChunks.push(chunk);
      },
    });
    await sink.handle(stepEvent("error", "error", { message: "boom" }));
    expect(captured).toHaveLength(0);
    expect(stderrChunks.join("")).toContain("boom");
  });
});
