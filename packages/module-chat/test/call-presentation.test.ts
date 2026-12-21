// SPDX-License-Identifier: Apache-2.0

/**
 * How a chat turn learns what each forwarded call is: the platform's announcement, stamped on the
 * `tool_call` part before the call ends, with the response's own presentation as the fallback.
 */

import { describe, expect, it } from "bun:test";
import {
  TOOL_PRESENTATION_META_KEY,
  type ToolPresentation,
} from "@appstrate/core/mcp-presentation";
import type { TranscriptEntryBody } from "@appstrate/core/transcript";
import { createCallPresentations, presentedCalls } from "../src/pi-chat/call-presentation.ts";
import { chatToolResponse } from "../src/pi-chat/tool-response.ts";

type AssistantEntry = Extract<TranscriptEntryBody, { kind: "message"; role: "assistant" }>;

const OPERATION = { call: "operation", method: "GET", tag: "Agents" } satisfies ToolPresentation;
const SANDBOX = {
  call: "remote_tool",
  title: "bash",
  subject: { kind: "integration", id: "@appstrate/sandbox", display_name: "Sandbox" },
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

const pending = async (promise: Promise<unknown>): Promise<boolean> => {
  const mark = Symbol();
  return (await Promise.race([promise, Promise.resolve(mark)])) === mark;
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
    calls.heard("c2", announcement(SANDBOX));
    expect((await stamped).parts).toEqual([
      entry.parts[0]!,
      { ...entry.parts[1]!, presentation: OPERATION },
      { ...entry.parts[2]!, presentation: SANDBOX },
    ]);
  });

  it("waits for no call the platform does not serve", () => {
    const calls = forwarded();
    const entry = message(["r1", "run_and_wait"], ["r2", "read_resource"]);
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
    expect(calls.ended("c1")).toBeUndefined();
    expect(await stamped).toEqual(entry);
  });

  it("keeps the first announcement, and reads a malformed one as none", async () => {
    const calls = forwarded();
    const stamped = presentedCalls(message(["c1", "invoke_operation"], ["c2", "search"]), calls);
    calls.heard("c1", announcement(OPERATION));
    calls.heard("c1", announcement(SANDBOX));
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

  it("waits afresh for a call id a provider gives twice in a turn", async () => {
    const calls = forwarded();
    calls.heard("dup", announcement(OPERATION));
    calls.ended("dup");
    const again = presentedCalls(message(["dup", "call_integration_tool"]), calls);
    calls.heard("dup", announcement(SANDBOX));
    expect(((await again) as AssistantEntry).parts[1]).toMatchObject({ presentation: SANDBOX });
  });
});

describe("a response's presentation", () => {
  const result = { content: [{ type: "text", text: "ok" }], presentation: SANDBOX };

  it("is recorded only for a call that was not stamped when made", () => {
    const calls = forwarded();
    calls.heard("c1", announcement(SANDBOX));
    const stamped = calls.ended("c1") !== undefined;
    expect(chatToolResponse(result, false, stamped)).not.toHaveProperty("presentation");
    expect(chatToolResponse(result, false, calls.ended("c2") !== undefined)).toMatchObject({
      presentation: SANDBOX,
    });
  });
});
