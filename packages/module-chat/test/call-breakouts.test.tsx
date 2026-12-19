// SPDX-License-Identifier: Apache-2.0

/**
 * What a call keeps in view under its activity's line (`CallBreakout`): #2491's connect card for
 * both connect operations of `invoke_operation`, the connect cards of a `run_and_wait` refused for
 * a missing connection; nothing for any other call. SSR only.
 */

import { describe, expect, it } from "bun:test";
import type { ToolCallItem } from "@appstrate/ui/transcript/rows";

import { renderConnectCard } from "./connect-card-render.tsx";
import { CallBreakout } from "../src/ui/call-breakouts.tsx";

function callItem(
  name: string,
  args: unknown,
  response: unknown,
  extra: Partial<ToolCallItem> = {},
): ToolCallItem {
  return {
    kind: "tool",
    id: "tool:call_1",
    entryId: "e_call",
    responseEntryId: response === undefined ? null : "e_response",
    callId: "call_1",
    name,
    arguments: args,
    lookup: false,
    ...(response === undefined
      ? {}
      : {
          response: {
            type: "tool_call_response",
            id: "call_1",
            response,
            is_error: false,
          },
        }),
    state: response === undefined ? "running" : "success",
    live: false,
    ...extra,
  } as ToolCallItem;
}

function breakout(operationId: string, offer: Record<string, string>): string {
  const args = { operation_id: operationId, path_params: { packageId: "@appstrate/gmail" } };
  const item = callItem("invoke_operation", args, {
    output: { ok: true },
    connectOffers: [offer],
  });
  return renderConnectCard(<CallBreakout item={item} />);
}

describe("an invoke_operation's connect card", () => {
  it("draws the card for the headless OAuth start", () => {
    const html = breakout("initiateIntegrationOAuth", {
      connect_url: "https://accounts.example.com/o/oauth2/auth?state=s1",
      state: "s1",
    });
    expect(html).toContain("connect.start");
  });

  it("draws the card for the hosted connect portal", () => {
    const html = breakout("initiateIntegrationConnect", {
      connect_url: "https://app/api/integrations/connect/start?token=t",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(html).toContain("connect.start");
  });

  it.each([undefined, { packageId: "not a package id" }])(
    "draws nothing for a connect kickoff naming no integration (%j)",
    (path_params) => {
      const item = callItem(
        "invoke_operation",
        { operation_id: "initiateIntegrationConnect", path_params },
        { connectOffers: [{ connect_url: "https://app/c?t=1" }] },
      );
      expect(renderConnectCard(<CallBreakout item={item} />)).toBe("");
    },
  );

  it("draws nothing while the kickoff's input is still being written", () => {
    const item = callItem(
      "invoke_operation",
      { operation_id: "initiateIntegrationConnect", path_params: { packageId: "@appstrate/gm" } },
      undefined,
      { entryId: null, live: true },
    );
    expect(renderConnectCard(<CallBreakout item={item} />)).toBe("");
  });

  it("draws nothing for another operation", () => {
    const html = breakout("listIntegrations", {
      connect_url: "https://app/api/integrations/connect/start?token=t",
    });
    expect(html).toBe("");
  });
});

describe("a run_and_wait's connect cards", () => {
  const refused = {
    connectOffers: [{ connect_url: "https://app/c?t=1", packageId: "@appstrate/gmail" }],
  };

  it("draws a card per offer once the call settled", () => {
    const item = callItem("run_and_wait", { scope: "@acme", name: "digest" }, refused);
    expect(renderConnectCard(<CallBreakout item={item} />)).toContain("connect.start");
  });

  it("withholds them while the call runs", () => {
    const item = callItem("run_and_wait", { scope: "@acme", name: "digest" }, refused, {
      state: "running",
    });
    expect(renderConnectCard(<CallBreakout item={item} />)).toBe("");
  });

  it("keeps nothing for a call of another tool", () => {
    expect(renderConnectCard(<CallBreakout item={callItem("get_me", {}, { ok: true })} />)).toBe(
      "",
    );
  });
});
