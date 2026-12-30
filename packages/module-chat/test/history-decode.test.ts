// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import { loadHistory, stopSession } from "../src/ui/sessions.ts";
import { requestAnswering, transportOver } from "./fake-request.ts";
import { agentConversationRow } from "./test-host.ts";

const json = (body: unknown) => () => Response.json(body);

describe("loadHistory", () => {
  it("reads the conversation's row, its skills apart: its transcript is read elsewhere", async () => {
    const request = requestAnswering(
      json({
        object: "chat_session",
        id: "chs_1",
        title: "Plan",
        generating: false,
        active_runs: 0,
        model_id: null,
        generation: null,
        unread: false,
        updatedAt: "2026-12-01T10:00:00.000Z",
        createdAt: "2026-12-01T09:00:00.000Z",
        spaceId: "spc_a",
        restricted: false,
        space_ids: ["spc_a"],
        usage: { input_tokens: 3, output_tokens: 4 },
        cost: 0.02,
        cost_pricing_status: "priced",
        skill_discovery: true,
        pins: [],
        head_turn_id: "trn_2",
        versions: [{ turn_id: "trn_1", turn_ids: ["trn_1", "trn_9"] }],
      }),
    );

    const loaded = await loadHistory(transportOver(request), "chs_1");
    expect(loaded).toEqual({
      object: "chat_session",
      id: "chs_1",
      title: "Plan",
      generating: false,
      active_runs: 0,
      model_id: null,
      generation: null,
      unread: false,
      updatedAt: "2026-12-01T10:00:00.000Z",
      createdAt: "2026-12-01T09:00:00.000Z",
      spaceId: "spc_a",
      restricted: false,
      space_ids: ["spc_a"],
      usage: { input_tokens: 3, output_tokens: 4 },
      cost: 0.02,
      cost_pricing_status: "priced",
      skills: { skillDiscovery: true, pins: [] },
      head_turn_id: "trn_2",
      versions: [{ turn_id: "trn_1", turn_ids: ["trn_1", "trn_9"] }],
    });
    expect(request.calls.map((c) => c.path)).toEqual(["/api/orgs/org_1/chat/sessions/chs_1"]);
  });

  it("carries the session's skills as the server reports them: verdict and size per pin", async () => {
    const pins = [
      { id: "@scope/a", status: "injected", chars: null },
      { id: "@scope/b", status: "over_budget", chars: null },
      { id: "@scope/c", status: null, chars: null },
    ];
    const request = requestAnswering(
      json({ object: "chat_session", id: "chs_1", skill_discovery: false, pins }),
    );

    const loaded = await loadHistory(transportOver(request), "chs_1");
    expect(loaded).toMatchObject({ skills: { skillDiscovery: false, pins } });
  });

  it("hands over a conversation with an agent as served, and reads nothing else of it", async () => {
    const request = requestAnswering(json(agentConversationRow()));
    expect(await loadHistory(transportOver(request), "chs_9")).toEqual(agentConversationRow());
    expect(request.calls).toHaveLength(1);
  });

  it("reports a conversation the caller does not have (404) as null, not as an empty one", async () => {
    const request = requestAnswering(() => new Response(null, { status: 404 }));
    expect(await loadHistory(transportOver(request), "chs_gone")).toBeNull();
  });

  it("rethrows other refusals as the host raised them", async () => {
    const request = requestAnswering(() => new Response(null, { status: 500 }));
    await expect(loadHistory(transportOver(request), "chs_x")).rejects.toMatchObject({
      status: 500,
    });
  });
});

describe("stopSession", () => {
  it("posts an explicit stop to the active conversation", async () => {
    const request = requestAnswering(() => new Response(null, { status: 204 }));

    await stopSession(transportOver(request), "chs_1");

    expect(request.calls).toHaveLength(1);
    expect(request.calls[0]?.path).toBe("/api/orgs/org_1/chat/sessions/chs_1/stop");
    expect(request.calls[0]?.init?.method).toBe("POST");
  });

  it("throws when the server refuses the stop", async () => {
    const request = requestAnswering(() => new Response(null, { status: 500 }));
    await expect(stopSession(transportOver(request), "chs_1")).rejects.toMatchObject({
      status: 500,
    });
  });
});
