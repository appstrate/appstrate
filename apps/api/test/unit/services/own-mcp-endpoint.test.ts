// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { getEnv } from "@appstrate/env";
import {
  inProcessMcpFetch,
  ownMcpEndpoint,
} from "../../../src/services/credential-proxy/own-mcp-endpoint.ts";

const app = new URL(getEnv().APP_URL);
const origin = app.origin;
const otherPort = String(Number(app.port || (app.protocol === "https:" ? 443 : 80)) + 1);
const SPACE = "spc_01234567-89ab-cdef-0123-456789abcdef";

describe("ownMcpEndpoint", () => {
  it("names the organization and space endpoints of APP_URL", () => {
    expect(ownMcpEndpoint(`${origin}/api/mcp/o/org_1`)).toEqual({ orgId: "org_1" });
    expect(ownMcpEndpoint(`${origin}/api/mcp/o/org_1/`)).toEqual({ orgId: "org_1" });
    expect(ownMcpEndpoint(`${origin}/api/mcp/o/org_1/s/${SPACE}`)).toEqual({
      orgId: "org_1",
      spaceId: SPACE,
    });
  });

  it("refuses every other spelling", () => {
    const lookalikes = [
      `${app.protocol}//${app.hostname}.evil.test:${app.port}/api/mcp/o/org_1`,
      `${app.protocol}//evil.${app.hostname}:${app.port}/api/mcp/o/org_1`,
      `${app.protocol}//${app.hostname}:${otherPort}/api/mcp/o/org_1`,
      `${app.protocol === "https:" ? "http:" : "https:"}//${app.host}/api/mcp/o/org_1`,
      `${app.protocol}//user:pass@${app.host}/api/mcp/o/org_1`,
      `${app.protocol}//${app.host.toUpperCase()}/api/mcp/o/org_1`,
      `${origin}/api/mcp/o/org_1?space=x`,
      `${origin}/api/mcp/o/org_1#frag`,
      `${origin}/api/mcp/o/org_1/tools`,
      `${origin}/api/mcp/o/org_1/s/not-a-space`,
      `${origin}/api/mcp/o/org_1/s/${SPACE}/x`,
      `${origin}/api/mcp/o/x/../org_1`,
      `${origin}/api/mcp`,
      `${origin}/api/runs/inline`,
      "not a url",
    ];
    for (const href of lookalikes) expect(ownMcpEndpoint(href)).toBeUndefined();
  });
});

describe("inProcessMcpFetch", () => {
  it("refuses a URL other than the endpoint it was made for, sending nothing", async () => {
    const send = inProcessMcpFetch(`${origin}/api/mcp/o/org_1`, {
      runId: "run_1",
      toolCallId: null,
    });
    expect(send(`${origin}/api/mcp/o/org_2`, { method: "POST" })).rejects.toThrow(
      "Only the platform's own MCP endpoint is served in-process",
    );
  });
});
