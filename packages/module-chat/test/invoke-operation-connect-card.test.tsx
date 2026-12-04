// SPDX-License-Identifier: Apache-2.0

/**
 * #2491: both connect operations of `invoke_operation` draw the connect card the
 * engine's offer is for; any other operation draws none. SSR only.
 */

import { describe, expect, it } from "bun:test";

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

  it("draws nothing for a connect kickoff naming no integration", () => {
    const props = {
      type: "tool-call",
      toolCallId: "call_1",
      toolName: "invoke_operation",
      args: { operation_id: "initiateIntegrationConnect" },
      result: { connectOffers: [{ connect_url: "https://app/c?t=1" }] },
      status: { type: "complete" },
    } as unknown as ToolPartProps;
    expect(renderConnectCard(<InvokeOperationBreakout {...props} />)).toBe("");
  });

  it("draws nothing while the kickoff's input is still streaming", () => {
    const args = {
      operation_id: "initiateIntegrationConnect",
      path_params: { packageId: "@appstrate/gm" },
    };
    const props = {
      type: "tool-call",
      toolCallId: "call_1",
      toolName: "invoke_operation",
      args,
      inputStreaming: true,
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
