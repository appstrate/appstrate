// SPDX-License-Identifier: Apache-2.0

/**
 * How a chat turn learns what each forwarded call is: the platform's announcement, stamped on the
 * `tool_call` part before the call ends.
 */

import { describe, expect, it } from "bun:test";
import {
  TOOL_PRESENTATION_META_KEY,
  type ToolPresentation,
} from "@appstrate/core/mcp-presentation";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import {
  createCallPresentations,
  presentedCalls,
} from "../../../../src/services/chat-messages/call-presentation.ts";

type AssistantEntry = Extract<TranscriptEntryBody, { kind: "message"; role: "assistant" }>;

const OPERATION = { call: "operation", method: "GET", tag: "Agents" } satisfies ToolPresentation;
const REMOTE = {
  call: "remote_tool",
  title: "Search issues",
  subject: { kind: "integration", id: "@acme/tracker", display_name: "Tracker" },
} satisfies ToolPresentation;

const announcement = (presentation: unknown) => ({
  progress: 0,
  _meta: { [TOOL_PRESENTATION_META_KEY]: presentation },
});

const message = (...calls: [id: string, name: string][]): AssistantEntry => ({
  kind: "message",
  role: "assistant",
  parts: [
    { type: "text", content: "Je regarde." },
    ...calls.map(([id, name]) => ({ type: "tool_call" as const, id, name, arguments: {} })),
  ],
});

/** Whether `promise` is still unsettled once every microtask queued so far has run. */
const pending = async (promise: Promise<unknown>): Promise<boolean> => {
  const mark = Symbol();
  return (await Promise.race([promise, Bun.sleep(0).then(() => mark)])) === mark;
};

const forwarded = () =>
  createCallPresentations(new Set(["invoke_operation", "call_integration_tool", "search"]));

describe("presentedCalls", () => {
  it("stamps each call once the platform has announced them all", async () => {
    const calls = forwarded();
    const entry = message(["c1", "invoke_operation"], ["c2", "call_integration_tool"]);
    const stamped = presentedCalls(entry, calls) as Promise<AssistantEntry>;
    calls.heard("c1", announcement(OPERATION));
    expect(await pending(stamped)).toBe(true);
    calls.heard("c2", announcement(REMOTE));
    expect<unknown[]>((await stamped).parts).toEqual([
      entry.parts[0]!,
      { ...entry.parts[1]!, presentation: OPERATION },
      { ...entry.parts[2]!, presentation: REMOTE },
    ]);
  });

  it("waits for no call the platform does not serve", () => {
    const calls = forwarded();
    const entry = message(["r1", "start_run"], ["r2", "read_resource"]);
    expect(presentedCalls(entry, calls)).toBe(entry);
  });

  it("leaves a call unstamped when only its result will say, or it ended unannounced", async () => {
    const calls = forwarded();
    const entry = message(["s1", "search"], ["c1", "invoke_operation"]);
    const stamped = presentedCalls(entry, calls) as Promise<AssistantEntry>;
    calls.heard("s1", announcement(null));
    // Progress of the call's own work announces nothing.
    calls.heard("c1", { progress: 1, message: "Run launched" });
    expect(await pending(stamped)).toBe(true);
    calls.ended("c1");
    expect(await stamped).toEqual(entry);
  });

  it("keeps the first announcement, and reads a malformed one as none", async () => {
    const calls = forwarded();
    const stamped = presentedCalls(message(["c1", "invoke_operation"], ["c2", "search"]), calls);
    calls.heard("c1", announcement(OPERATION));
    calls.heard("c1", announcement(REMOTE));
    calls.heard("c2", announcement({ call: "operation" }));
    const [, first, second] = ((await stamped) as AssistantEntry).parts;
    expect(first).toMatchObject({ presentation: OPERATION });
    expect(second).not.toHaveProperty("presentation");
  });

  it("stores the message as it stands once the turn is over", async () => {
    const calls = forwarded();
    const entry = message(["c1", "invoke_operation"]);
    const stamped = presentedCalls(entry, calls);
    calls.close();
    expect(await stamped).toEqual(entry);
    // A message settled after the close waits for nothing either.
    expect(await presentedCalls(message(["c2", "search"]), calls)).toEqual(
      message(["c2", "search"]),
    );
  });

  it("waits afresh for a call id a later message of the turn carries again", async () => {
    const calls = forwarded();
    const first = presentedCalls(message(["dup", "invoke_operation"]), calls);
    calls.heard("dup", announcement(OPERATION));
    calls.ended("dup");
    expect(((await first) as AssistantEntry).parts[1]).toMatchObject({ presentation: OPERATION });
    const again = presentedCalls(message(["dup", "call_integration_tool"]), calls);
    expect(await pending(again as Promise<AssistantEntry>)).toBe(true);
    calls.heard("dup", announcement(REMOTE));
    expect(((await again) as AssistantEntry).parts[1]).toMatchObject({ presentation: REMOTE });
  });

  it("settles every part of a message that carries one call id twice", async () => {
    const calls = forwarded();
    const entry = message(["dup", "invoke_operation"], ["dup", "invoke_operation"]);
    const stamped = presentedCalls(entry, calls) as Promise<AssistantEntry>;
    calls.heard("dup", announcement(OPERATION));
    const [, first, second] = (await stamped).parts;
    expect(first).toMatchObject({ presentation: OPERATION });
    expect(second).toMatchObject({ presentation: OPERATION });
  });

  it("waits for no call of a message that failed or was stopped: the loop runs none", () => {
    const calls = forwarded();
    for (const finish_reason of ["error", "cancelled"] as const) {
      const entry = { ...message(["c1", "invoke_operation"]), finish_reason };
      expect(presentedCalls(entry, calls)).toBe(entry);
    }
  });
});
