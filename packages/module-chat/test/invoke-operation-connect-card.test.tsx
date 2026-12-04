// SPDX-License-Identifier: Apache-2.0

/**
 * #2491: both connect operations of `invoke_operation` draw the connect card the
 * engine's offer is for; any other operation draws none. SSR only.
 */

import { describe, expect, it } from "bun:test";
import { parsePartialJsonObject } from "assistant-stream/utils";

import { renderConnectCard } from "./connect-card-render.tsx";
import { InvokeOperationBreakout, type ToolPartProps } from "../src/ui/tool-uis.tsx";

function breakout(operationId: string, offer: Record<string, string>): string {
  const args = { operation_id: operationId, path_params: { packageId: "@appstrate/gmail" } };
  const props = {
    type: "tool-call",
    toolCallId: "call_1",
    toolName: "invoke_operation",
    args,
    result: { output: { ok: true }, connectOffers: [offer] },
    status: { type: "complete" },
  } as unknown as ToolPartProps;
  return renderConnectCard(<InvokeOperationBreakout {...props} />);
}

describe("InvokeOperationBreakout connect card", () => {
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
      const props = {
        type: "tool-call",
        toolCallId: "call_1",
        toolName: "invoke_operation",
        args: { operation_id: "initiateIntegrationConnect", path_params },
        result: { connectOffers: [{ connect_url: "https://app/c?t=1" }] },
        status: { type: "complete" },
      } as unknown as ToolPartProps;
      expect(renderConnectCard(<InvokeOperationBreakout {...props} />)).toBe("");
    },
  );

  it("draws nothing while the kickoff's input is still streaming", () => {
    const props = {
      type: "tool-call",
      toolCallId: "call_1",
      toolName: "invoke_operation",
      // What assistant-ui's converter hands over for an `input-streaming` part.
      args: parsePartialJsonObject(
        '{"operation_id":"initiateIntegrationConnect","path_params":{"packageId":"@appstrate/gm',
      ),
      status: { type: "running" },
    } as unknown as ToolPartProps;
    expect(renderConnectCard(<InvokeOperationBreakout {...props} />)).toBe("");
  });

  it("draws nothing for another operation", () => {
    const html = breakout("listIntegrations", {
      connect_url: "https://app/api/integrations/connect/start?token=t",
    });
    expect(html).toBe("");
  });
});
