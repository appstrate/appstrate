// SPDX-License-Identifier: Apache-2.0

/**
 * Turn-budget propagation (A1) and budget visibility (A5).
 *
 * Companion to `packages/runner-pi/test/call-limit.test.ts`: that file covers what ENDS a turn,
 * this one covers how long a run launched inside one is waited for, and the budget
 * the model is shown on every step.
 */

import { describe, expect, it } from "bun:test";
import {
  CHAT_MAX_STEPS,
  CHAT_TURN_DEADLINE_MS,
  CHAT_TURN_SAFETY_MARGIN_MS,
  formatTurnBudgetNote,
} from "@appstrate/core/chat-turn-metadata";
import type { StartRunStep } from "@appstrate/core/start-run-client";
import { startRunStepsWithinTurnBudget } from "../../../../src/services/chat-messages/run-budget.ts";
import { withTurnBudgetNote } from "@appstrate/runner-pi/platform-result";
import { blockText } from "../../../../../../packages/runner-pi/test/helpers.ts";

const NOW = 1_800_000_000_000;

describe("startRunStepsWithinTurnBudget", () => {
  const LAUNCH = { kind: "agent", scope: "@acme", name: "writer" };

  /** The wait and the arguments the run client is given for a call made with `leftMs` to go. */
  async function handedDown(args: Record<string, unknown>, leftMs: number) {
    const seen: { args: unknown; maxMs: number | undefined }[] = [];
    async function* fakeSteps(
      given: unknown,
      opts: { maxMs?: number },
    ): AsyncGenerator<StartRunStep> {
      seen.push({ args: given, maxMs: opts.maxMs });
      yield { payload: { id: "run_1" } };
    }
    const steps: StartRunStep[] = [];
    for await (const step of startRunStepsWithinTurnBudget(
      args,
      {
        origin: "https://test.local",
        headers: {},
        fetch,
        budget: { turnDeadlineAt: NOW + leftMs, now: () => NOW },
      },
      fakeSteps as never,
    )) {
      steps.push(step);
    }
    return { seen, steps };
  }

  it("waits what the turn has left, less the closing reply's reserve", async () => {
    const { seen } = await handedDown(LAUNCH, CHAT_TURN_DEADLINE_MS);
    expect(seen).toEqual([
      { args: LAUNCH, maxMs: CHAT_TURN_DEADLINE_MS - CHAT_TURN_SAFETY_MARGIN_MS },
    ]);
  });

  it("waits what the model asked for, never past the turn", async () => {
    const waits = async (wait: number) => (await handedDown({ ...LAUNCH, wait }, 120_000)).seen[0];
    expect(await waits(0)).toEqual({ args: LAUNCH, maxMs: 0 });
    expect(await waits(30)).toEqual({ args: LAUNCH, maxMs: 30_000 });
    expect(await waits(3_600)).toEqual({
      args: LAUNCH,
      maxMs: 120_000 - CHAT_TURN_SAFETY_MARGIN_MS,
    });
  });

  it("launches with no time left to wait: the run's end resumes the conversation", async () => {
    expect((await handedDown(LAUNCH, 22_000)).seen).toEqual([{ args: LAUNCH, maxMs: 0 }]);
  });

  it("refuses a `wait` that is no number of seconds, before any launch", async () => {
    for (const wait of [-1, 1.5, "0", null]) {
      const { seen, steps } = await handedDown({ ...LAUNCH, wait }, CHAT_TURN_DEADLINE_MS);
      expect(seen).toEqual([]);
      expect(steps).toMatchObject([
        { isError: true, payload: { code: "invalid_argument", arguments: ["wait"] } },
      ]);
    }
  });

  it("returns right after the launch with `wait: 0`, without reading the run", async () => {
    const calls: string[] = [];
    const steps: StartRunStep[] = [];
    for await (const step of startRunStepsWithinTurnBudget(
      { ...LAUNCH, wait: 0 },
      {
        origin: "https://test.local",
        headers: {},
        fetch: (async (input: string | URL | Request, init?: RequestInit) => {
          calls.push(`${init?.method} ${new URL(String(input)).pathname}`);
          return Response.json({ id: "run_1", status: "pending" }, { status: 201 });
        }) as typeof fetch,
        budget: { turnDeadlineAt: NOW + CHAT_TURN_DEADLINE_MS, now: () => NOW },
      },
    )) {
      steps.push(step);
    }
    expect(calls).toEqual(["POST /api/agents/@acme/writer/run"]);
    expect(steps.at(-1)?.payload).toMatchObject({ id: "run_1", status: "pending", done: false });
  });
});

describe("turn budget shown to the model (A5)", () => {
  it("states the real remaining time and step position", () => {
    const note = formatTurnBudgetNote({ remainingMs: 4 * 60_000 + 12_000, stepsUsed: 7 });
    expect(note).toContain("4m12s");
    expect(note).toContain(`step 7/${CHAT_MAX_STEPS}`);
  });

  it("renders sub-minute budgets without a minute component", () => {
    expect(formatTurnBudgetNote({ remainingMs: 22_000, stepsUsed: 12 })).toContain("22s left");
  });

  it("appends to the model channel of a Pi tool result, leaving `details` as-is", () => {
    const result = withTurnBudgetNote(
      { content: [{ type: "text", text: '{"id":"run_1"}' }], details: { id: "run_1" } },
      { deadlineAt: NOW + 90_000, stepCount: () => 5, now: () => NOW },
    );

    // The original model-visible payload is preserved; the note is appended.
    expect(result.content).toHaveLength(2);
    expect(result.content[0]).toEqual({ type: "text", text: '{"id":"run_1"}' });
    expect(blockText(result.content[1])).toContain("1m30s left");
    expect(blockText(result.content[1])).toContain(`step 5/${CHAT_MAX_STEPS}`);
    // `details` keeps the pre-note payload. That protects no UI: the UI parses
    // `content` — the very channel the note is appended to — and nothing
    // currently reads `details`.
    expect(result.details).toEqual({ id: "run_1" });
  });
});
