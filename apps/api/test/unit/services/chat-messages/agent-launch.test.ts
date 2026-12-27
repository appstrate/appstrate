// SPDX-License-Identifier: Apache-2.0

/**
 * An agent launch: an unreachable platform is a 502, and the replay of old launches is bounded.
 * The refusal of an agent the server does not serve is covered end to end by
 * `chat-message-commands.test.ts`.
 */

import { describe, it, expect } from "bun:test";
import type { TranscriptEntry } from "@appstrate/core/transcript";
import {
  AGENT_LAUNCH_REPLAY_BUDGET_CHARS,
  resolveAgentLaunch,
} from "../../../../src/services/chat-messages/agent-launch.ts";
import { buildConversationHistory } from "./conversation-history.ts";

const launchEntry = (
  id: string,
  instructions: string,
  name = "run-report",
  title = "Weekly report",
): TranscriptEntry => ({
  id,
  turn_id: "trn_1",
  kind: "message",
  role: "user",
  parts: [
    { type: "text", content: "for Q3" },
    { type: "agent_launch", name, title, instructions },
  ],
});

/** What the model reads of each stored launch, in order. */
function replayed(entries: TranscriptEntry[]): string[] {
  const { history } = buildConversationHistory(
    entries,
    { api: "anthropic-messages", provider: "anthropic", model: "claude-test" },
    {
      estimateTokens: () => 10,
      baseTokens: 0,
      userText: { fileDelivery: { image: false, pdf: false }, sent: new Map() },
    },
  );
  return history.map((message) =>
    (message.content as Array<{ type: string; text?: string }>)
      .map((part) => part.text ?? "")
      .join(""),
  );
}

async function statusOf(promise: Promise<unknown>): Promise<number | undefined> {
  return promise.then(
    () => undefined,
    (err: { status?: number }) => err.status,
  );
}

describe("resolveAgentLaunch failures", () => {
  it("answers an unreachable platform server with a 502", async () => {
    const open = async () => {
      throw new Error("connect refused");
    };
    const parts = [
      { type: "text", text: "for Q3" },
      { type: "data-agent-prompt", data: { name: "run-report", title: "Weekly report" } },
    ];
    const holding = Promise.resolve({ names: new Set(["start_run"]) });
    expect(await statusOf(resolveAgentLaunch(parts, open, holding))).toBe(502);
  });
});

describe("the replay budget of earlier launches", () => {
  const half = "x".repeat(AGENT_LAUNCH_REPLAY_BUDGET_CHARS / 2 + 1);

  it("keeps the most recent launches in full and stubs the older ones", () => {
    const [old, mid, recent] = replayed([
      launchEntry("1", half, "run-old", "Old agent"),
      launchEntry("2", half, "run-mid", "Mid agent"),
      launchEntry("3", "short launch", "run-new", "New agent"),
    ]);
    expect(recent).toBe("short launch");
    expect(mid).toBe(half);
    expect(old!.length).toBeLessThan(400);
    expect(old).toContain("Old agent");
    expect(old).toContain("run-old");
    expect(old).toContain("dropped");
  });

  it("bounds the total replayed text", () => {
    const texts = replayed(
      Array.from({ length: 20 }, (_, i) => launchEntry(String(i + 1), "y".repeat(20_000))),
    );
    const total = texts.reduce((sum, text) => sum + text.length, 0);
    expect(texts.filter((text) => text.length === 20_000)).toHaveLength(3);
    expect(total).toBeLessThan(AGENT_LAUNCH_REPLAY_BUDGET_CHARS + 20 * 400);
  });
});
