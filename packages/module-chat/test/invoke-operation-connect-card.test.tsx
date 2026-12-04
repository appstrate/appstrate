// SPDX-License-Identifier: Apache-2.0

/**
 * #2491: both connect operations of `invoke_operation` draw the connect card the
 * engine's offer is for; any other operation draws none. SSR only.
 */

import { describe, expect, it } from "bun:test";

import { renderConnectCard } from "./connect-card-render.tsx";
import { InvokeOperationBreakout, type ToolPartProps } from "../src/ui/tool-uis.tsx";

/** The stamp the server puts on a call: `connect` for a connect operation, none for another. */
const callKindFor = (operationId: string) =>
  operationId.startsWith("initiateIntegration")
    ? { kind: "connect", packageId: "@appstrate/gmail" }
    : undefined;

function breakout(operationId: string, offer: Record<string, string>): string {
  const props = {
    type: "tool-call",
    toolCallId: "call_1",
    toolName: "invoke_operation",
    args: { operation_id: operationId, path_params: { packageId: "@appstrate/gmail" } },
    argsText: "",
    result: { output: { ok: true }, connectOffers: [offer] },
    status: { type: "complete" },
    providerMetadata: { appstrate: { callKind: callKindFor(operationId) } },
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

  it("reads the kind from the stamp: the same operation unstamped draws nothing", () => {
    const props = {
      type: "tool-call",
      toolCallId: "call_1",
      toolName: "invoke_operation",
      args: { operation_id: "initiateIntegrationConnect" },
      argsText: "",
      result: { connectOffers: [{ connect_url: "https://app/c?t=1" }] },
      status: { type: "complete" },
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
