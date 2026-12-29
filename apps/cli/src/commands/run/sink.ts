// SPDX-License-Identifier: Apache-2.0

/**
 * Console EventSinks for `appstrate run`.
 *
 * Two modes:
 *   - JSONL (`--json`): one RunEvent per line on stdout, as it comes
 *     (`appstrate.transcript.entry`, `appstrate.metric`, …), finalize
 *     event last. A transcript entry is written without its reasoning
 *     signatures. Composable with `jq` and other JSONL tools.
 *   - Human (default): the run's transcript, one settled entry at a
 *     time (never token by token), then a summary. Colours via ANSI
 *     escapes — disabled automatically when stdout is not a TTY or when
 *     the user sets `NO_COLOR` (standard contract).
 *
 * Human mode, by entry and verbosity (`quiet` / `normal` / `verbose`):
 *   - the system instructions (`system` message): hidden in `quiet`; one
 *     line with their size in `normal` (`[system] 12345 chars`); in full in
 *     `verbose`
 *   - the launch prompt (`user` message): `verbose` only — the person typed it
 *   - assistant text: always
 *   - reasoning: `verbose` only (collapsed otherwise, as in the dashboard)
 *   - tool calls and responses: hidden in `quiet`; name + presentation
 *     label + args (200 chars) + result (100 chars) in `normal`;
 *     pretty-printed args + result up to ~2 KB in `verbose`
 *   - `error` / `warning` steps: always, `⚠` on stderr
 *   - `output` / `file_published` steps: always, `✓` on stdout
 *   - `deadline` / `reprompt` / `compaction` / `log` steps and the boot
 *     time of `runtime_ready`: always, `→` on stdout
 *   - `run_launched` (the run a tool call launched, before its response):
 *     hidden in `quiet`, like the call; `→ run launched: <run> #<call>` otherwise
 *   - the summary of a run that ended on a question (`input_required`): always, with the questions
 *
 * The sinks never touch the network and swallow no errors silently —
 * any thrown exception bubbles up to the run command's top-level handler.
 *
 * **Writer injection.** Every byte this module emits goes through one
 * of two caller-supplied writers, `writeStdout` / `writeStderr`, each
 * defaulting to the matching `process.*.write`. The sink itself never
 * names a global stream.
 *
 * The writers close the seam so tests can observe both channels without
 * swapping the *global* `process.stdout.write` / `process.stderr.write`.
 * Global-stream capture is unsafe: `bun test` runs every package in one
 * process, so a buffer installed on a global stream collects writes from
 * concurrent suites and `expect(captured).toBe("")` becomes a coin flip
 * that blames an innocent test.
 */

import type { EventSink } from "@appstrate/afps-runtime/interfaces";
import type { RunEvent } from "@appstrate/afps-runtime/types";
import type { RunResult } from "@appstrate/afps-runtime/runner";
import { readRunMetric, readTranscriptEntryEvent } from "@appstrate/afps-runtime/events";
import { formatBytes } from "@appstrate/core/format";
import {
  questionAskedStepDataSchema,
  withoutProviderState,
  type TranscriptEntryBody,
} from "@appstrate/core/transcript";
import { isTruncationMarker } from "@appstrate/core/bounded-content";
import { askedQuestions, type AskedQuestion } from "@appstrate/core/question";
import {
  formatToolArgsCompact,
  formatToolArgsVerbose,
  formatToolPresentation,
  formatToolResult,
  type Verbosity,
} from "./format.ts";

interface SinkOptions {
  /** Emit JSONL on stdout. When false, human-readable output is used. */
  json?: boolean;
  /** Write the final RunResult JSON to this path. Optional. */
  outputPath?: string;
  /**
   * Tool-call rendering verbosity. `normal` (default) previews args and
   * result; `verbose` reveals full args + result;
   * `quiet` suppresses tool lines entirely (assistant text + errors
   * still print so the run is never silent).
   */
  verbosity?: Verbosity;
  /** Writer used for all stdout output. Defaults to `process.stdout.write`. */
  writeStdout?: (chunk: string) => void;
  /**
   * Writer used for all stderr output. Defaults to
   * `process.stderr.write`. Production leaves it unset, so this is the
   * seam tests use to read back the `error` / `warning` step lines
   * without patching the global stream. See module docstring for why the
   * global is off limits.
   */
  writeStderr?: (chunk: string) => void;
}

const USE_COLOR = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;

function colorise(code: string, text: string): string {
  return USE_COLOR ? `\x1b[${code}m${text}\x1b[0m` : text;
}
const dim = (s: string) => colorise("2", s);
const red = (s: string) => colorise("31", s);
const green = (s: string) => colorise("32", s);
const yellow = (s: string) => colorise("33", s);
const cyan = (s: string) => colorise("36", s);

const defaultWriteStdout = (chunk: string): void => {
  process.stdout.write(chunk);
};

const defaultWriteStderr = (chunk: string): void => {
  process.stderr.write(chunk);
};

export function createConsoleSink(opts: SinkOptions = {}): EventSink {
  const writeStdout = opts.writeStdout ?? defaultWriteStdout;
  // JSONL mode is stdout-only by contract (one machine-readable line per
  // event), so only the human sink is handed the stderr writer.
  if (opts.json) return createJsonlSink(opts, writeStdout);
  return createHumanSink(opts, writeStdout, opts.writeStderr ?? defaultWriteStderr);
}

type Writer = (chunk: string) => void;
type AssistantPart = Extract<TranscriptEntryBody, { role: "assistant" }>["parts"][number];
type ToolCallPart = Extract<AssistantPart, { type: "tool_call" }>;
type ToolResponsePart = Extract<TranscriptEntryBody, { role: "tool" }>["parts"][number];
type StepEntry = Extract<TranscriptEntryBody, { kind: "step" }>;

/** Short call-id tag, so a response can be matched with its (possibly parallel) call. */
function callTag(id: string): string {
  return ` ${dim(`#${id.slice(-8)}`)}`;
}

/** `text` on lines, `head` before the first and the others indented to its width. */
function hang(head: string, text: string, indent: number): string {
  return (
    text
      .split("\n")
      .map((line, idx) => (idx === 0 ? `${head}${line}` : `${" ".repeat(indent)}${line}`))
      .join("\n") + "\n"
  );
}

/** `→ <message>`, unless the message already starts with a glyph. */
function arrow(message: string): string {
  const glyphed = /^[→✓✗⚠]/.test(message) ? message : `→ ${message}`;
  return glyphed.endsWith("\n") ? glyphed : glyphed + "\n";
}

function stringField(data: Record<string, unknown>, key: string): string | undefined {
  const value = data[key];
  return typeof value === "string" && value ? value : undefined;
}

function numberField(data: Record<string, unknown>, key: string): number | undefined {
  const value = data[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** `→ tool: <name> (<label>) #<id>`, then its arguments. */
function renderToolCall(part: ToolCallPart, verbosity: Verbosity, writeStdout: Writer): void {
  const label = part.presentation
    ? ` ${dim(`(${formatToolPresentation(part.presentation)})`)}`
    : "";
  writeStdout(cyan(`→ tool: ${part.name}`) + label + callTag(part.id) + "\n");
  const args = part.arguments;
  if (args === undefined || args === null) return;
  // Arguments over the producer's budget arrive as its truncation marker.
  const argsText = isTruncationMarker(args)
    ? formatToolResult(args, verbosity === "verbose" ? "verbose" : "normal")
    : verbosity === "verbose"
      ? formatToolArgsVerbose(args)
      : formatToolArgsCompact(args as Record<string, unknown>);
  if (!argsText) return;
  writeStdout(dim(hang("  args  ", argsText, 8)));
}

/** `✓ result #<id> <preview>` or `✗ error #<id> <preview>`. */
function renderToolResponse(
  part: ToolResponsePart,
  toolName: string | undefined,
  verbosity: Exclude<Verbosity, "quiet">,
  writeStdout: Writer,
): void {
  const glyph = part.is_error ? red("✗") : green("✓");
  const head = `${glyph} ${part.is_error ? "error " : "result"}${callTag(part.id)} `;
  const resultText = formatToolResult(part.response, verbosity);
  if (!resultText) {
    writeStdout(`${head}${dim(`(${toolName ?? "tool"})`)}\n`);
    return;
  }
  writeStdout(verbosity === "verbose" ? hang(head, resultText, 9) : `${head}${dim(resultText)}\n`);
}

/** The end of a run that waits for an answer; `asked` is empty when its questions could not be read. */
function renderAsked(asked: readonly AskedQuestion[]): string {
  const lines = asked.flatMap(({ question, choices, multiple }, index) => [
    hang(`  ${index + 1}. `, question, 5),
    ...(choices ?? []).map(({ label, help }) =>
      hang("     - ", help ? `${label}: ${help}` : label, 7),
    ),
    ...(multiple ? ["     (several choices possible)\n"] : []),
  ]);
  return yellow("\n[waiting for an answer] the agent asks a question\n") + lines.join("");
}

/** The line a step prints, on its stream; `null` when the verbosity hides it. */
function renderStep(
  step: StepEntry,
  verbosity: Verbosity,
): { stream: "stdout" | "stderr"; text: string } | null {
  const data = step.data;
  const message = stringField(data, "message");
  switch (step.type) {
    case "error":
      // Advisory `⚠`, not `✗`: the agent can recover from a failed model call, and a
      // terminal failure prints `[run failed]` at finalize. stderr keeps it out of stdout.
      return { stream: "stderr", text: yellow(`⚠ ${message ?? "error"}\n`) };
    case "warning":
      return {
        stream: "stderr",
        text: yellow(`⚠ ${message ?? stringField(data, "code") ?? "warning"}\n`),
      };
    case "output":
      return {
        stream: "stdout",
        text: green(`✓ output: ${JSON.stringify(data.output ?? null)}\n`),
      };
    case "file_published": {
      const size = numberField(data, "size");
      const details = [
        size !== undefined ? formatBytes(size) : undefined,
        stringField(data, "mime"),
      ]
        .filter(Boolean)
        .join(", ");
      const name = stringField(data, "name") ?? "file";
      const uri = stringField(data, "uri");
      return {
        stream: "stdout",
        text: green(`✓ file: ${name}${details ? ` (${details})` : ""}${uri ? ` ${uri}` : ""}\n`),
      };
    }
    case "deadline": {
      const remaining = numberField(data, "remaining_seconds");
      const fraction = numberField(data, "fraction");
      if (remaining === undefined || fraction === undefined) return null;
      return {
        stream: "stdout",
        text: arrow(
          `Deadline nudge at ${Math.round(fraction * 100)}% of the run budget — ~${remaining}s left`,
        ),
      };
    }
    case "reprompt": {
      const attempt = numberField(data, "attempt");
      const max = numberField(data, "max_attempts");
      const head = arrow(
        `Agent finished without calling \`output\` — re-prompting${attempt !== undefined && max !== undefined ? ` (${attempt}/${max})` : ""}`,
      );
      return {
        stream: "stdout",
        text: verbosity === "verbose" && message ? head + dim(hang("  ", message, 2)) : head,
      };
    }
    case "compaction": {
      const before = numberField(data, "tokens_before");
      const after = numberField(data, "tokens_after");
      return {
        stream: "stdout",
        text: arrow(
          before !== undefined && after !== undefined
            ? `Context summarized — ${before} → ${after} tokens`
            : "Context summarized",
        ),
      };
    }
    case "runtime_ready": {
      const boot = numberField(data, "total_to_ready_ms");
      return boot === undefined
        ? null
        : { stream: "stdout", text: arrow(`runtime ready in ${boot}ms`) };
    }
    case "run_launched": {
      const runId = stringField(data, "runId");
      const call = stringField(data, "tool_call_id");
      if (verbosity === "quiet" || !runId) return null;
      return {
        stream: "stdout",
        text: arrow(`run launched: ${runId}${call ? callTag(call) : ""}`),
      };
    }
    case "log":
    case "retry":
      return { stream: "stdout", text: arrow(message ?? step.type) };
    case "child_run_ended":
    case "child_run_alert":
      // Of runs launched with `start_run`; the CLI's loop launches none.
      return null;
    case "question_asked":
      // The question prints at finalize.
      return null;
    case "turn_end":
      // A conversation's turn boundary: a run's end prints at finalize.
      return null;
  }
}

function createJsonlSink(opts: SinkOptions, writeStdout: Writer): EventSink {
  return {
    async handle(event: RunEvent): Promise<void> {
      // A provider's state serves its model only: it never leaves the run. An entry that fails
      // validation cannot be stripped, so it is not printed at all.
      const read = readTranscriptEntryEvent(event);
      let line: object = event;
      if (read?.ok) line = { ...event, entry: withoutProviderState(read.entry) };
      else if (read) {
        const { entry: _unreadable, ...rest } = event;
        line = { ...rest, entry_error: read.error };
      }
      writeStdout(JSON.stringify(line) + "\n");
    },
    async finalize(result: RunResult): Promise<void> {
      // Emit finalize as a terminal envelope so downstream jq pipelines
      // can pick the boundary without process-exit polling.
      writeStdout(JSON.stringify({ type: "appstrate.finalize", result }) + "\n");
      await writeOutputIfRequested(opts.outputPath, result);
    },
  };
}

function createHumanSink(opts: SinkOptions, writeStdout: Writer, writeStderr: Writer): EventSink {
  const verbosity: Verbosity = opts.verbosity ?? "normal";
  // The calls still unanswered, by id: a response names its call by id only.
  const pendingCalls = new Map<string, ToolCallPart>();
  // By id, the last call that asks a question: a run ends on the one it asked, so none after it bears
  // its id.
  const questionCalls = new Map<string, ToolCallPart>();
  let asked: ToolCallPart | undefined;

  const renderEntry = (entry: TranscriptEntryBody): void => {
    if (entry.kind === "step") {
      if (entry.type === "question_asked") {
        const named = questionAskedStepDataSchema.safeParse(entry.data).data;
        asked = named && questionCalls.get(named.tool_call_id);
      }
      const line = renderStep(entry, verbosity);
      if (line) (line.stream === "stderr" ? writeStderr : writeStdout)(line.text);
      return;
    }
    switch (entry.role) {
      case "system": {
        // The platform's instructions, as long as they are: their size, in full on request.
        if (verbosity === "quiet") return;
        const text = entry.parts.map((part) => part.content).join("\n");
        writeStdout(
          dim(
            verbosity === "verbose"
              ? hang("[system] ", text, 2)
              : `[system] ${text.length} chars\n`,
          ),
        );
        return;
      }
      case "user":
        // The person typed the launch prompt: echoed back only on request.
        if (verbosity !== "verbose") return;
        for (const part of entry.parts) {
          if (part.type === "text") writeStdout(dim(hang("› ", part.content, 2)));
          else if (part.type === "file") writeStdout(dim(`› file: ${part.name ?? part.uri}\n`));
        }
        return;
      case "assistant":
        for (const part of entry.parts) {
          switch (part.type) {
            case "text":
              if (part.content) writeStdout(arrow(part.content));
              break;
            case "reasoning":
              // Collapsed by default, as the dashboard shows it.
              if (verbosity !== "verbose") break;
              writeStdout(
                dim(part.redacted ? "∴ reasoning withheld\n" : hang("∴ ", part.content, 2)),
              );
              break;
            case "tool_call":
              pendingCalls.set(part.id, part);
              if (part.question) questionCalls.set(part.id, part);
              if (verbosity !== "quiet") renderToolCall(part, verbosity, writeStdout);
              break;
          }
        }
        return;
      case "tool":
        for (const part of entry.parts) {
          const toolName = pendingCalls.get(part.id)?.name;
          pendingCalls.delete(part.id);
          if (verbosity !== "quiet") renderToolResponse(part, toolName, verbosity, writeStdout);
        }
        return;
    }
  };

  return {
    async handle(event: RunEvent): Promise<void> {
      const read = readTranscriptEntryEvent(event);
      if (read) {
        // Advisory, on stderr: the JSONL stream still carries the event as sent.
        if (!read.ok) writeStderr(yellow(`⚠ unreadable transcript entry: ${read.error}\n`));
        else renderEntry(read.entry);
        return;
      }
      const metric = readRunMetric(event);
      if (metric) {
        const cost = metric.cost ?? 0;
        const input = metric.usage?.input_tokens ?? 0;
        const output = metric.usage?.output_tokens ?? 0;
        writeStdout(dim(`∑ tokens in=${input} out=${output}  $${cost.toFixed(4)}\n`));
      }
      // Other event types stay quiet: JSONL mode exposes them fully.
    },
    async finalize(result: RunResult): Promise<void> {
      if (result.status === "input_required") {
        writeStdout(renderAsked(askedQuestions(asked?.arguments)));
      } else if (result.error) {
        writeStdout(red(`\n[run failed] ${result.error.message}\n`));
      } else {
        writeStdout(green(`\n[run complete]\n`));
      }
      await writeOutputIfRequested(opts.outputPath, result);
    },
  };
}

async function writeOutputIfRequested(
  outputPath: string | undefined,
  result: RunResult,
): Promise<void> {
  if (!outputPath) return;
  const fs = await import("node:fs/promises");
  await fs.writeFile(outputPath, JSON.stringify(result, null, 2) + "\n", "utf8");
}
