// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import {
  createLoopbackStrategy,
  mintLoopbackToken,
  mintMcpLoopbackToken,
} from "../src/loopback-token.ts";

const identity = { userId: "u_1", email: "a@b.c", name: "Ada", orgId: "org_1", orgRole: "member" };

const acts: Array<{ sessionId: string; spaceId: string }> = [];
const strategy = createLoopbackStrategy({
  async onChatSpaceAct(session, spaceId) {
    acts.push({ sessionId: session.id, spaceId });
  },
});

const verify = (token: string) =>
  strategy.authenticate({
    headers: new Headers({ authorization: `Bearer ${token}` }),
  } as never);

describe("loopback token issuer", () => {
  it("a run's token verifies and names the run, not a chat session", async () => {
    const res = await verify(
      mintMcpLoopbackToken({ ...identity, permissions: ["agents:run"], runId: "run_1" }),
    );
    expect(res).not.toBeNull();
    expect(res!.extra).toEqual({ runId: "run_1" });
    expect(res!.permissions).toEqual(["agents:run"]);
  });

  it("a run's inference token verifies with the inference scope", async () => {
    const res = await verify(mintLoopbackToken(identity, { runId: "run_1" }));
    expect(res!.firstPartyLoopback).toBe(true);
    expect(res!.extra).toEqual({ runId: "run_1" });
  });

  it("a chat turn's token keeps its session and its space-act hook", async () => {
    const res = await verify(
      mintMcpLoopbackToken({
        ...identity,
        permissions: [],
        chatSessionId: "chat_1",
        spaceIds: ["spc_1"],
      }),
    );
    expect(res!.extra?.chatSessionId).toBe("chat_1");
    expect(res!.extra?.runId).toBeUndefined();
    const act = res!.extra?.beforeMcpSpaceAct as (spaceId: string) => Promise<void>;
    await act("spc_1");
    expect(acts).toEqual([{ sessionId: "chat_1", spaceId: "spc_1" }]);
    await expect(act("spc_2")).rejects.toThrow("Space outside the turn");
  });

  it("a run's token carries no space-act hook", async () => {
    const res = await verify(
      mintMcpLoopbackToken({ ...identity, permissions: [], runId: "run_1", spaceIds: ["spc_1"] }),
    );
    expect(res!.extra?.beforeMcpSpaceAct).toBeUndefined();
  });

  it("refuses a signed token naming both a chat session and a run", async () => {
    // The minters' types forbid both; the cast reaches the signer, the verifier still refuses.
    const both = { ...identity, permissions: [], chatSessionId: "chat_1", runId: "run_1" };
    expect(await verify(mintMcpLoopbackToken(both as never))).toBeNull();
  });
});
