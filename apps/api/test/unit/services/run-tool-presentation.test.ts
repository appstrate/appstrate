// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { withToolIntegration } from "@appstrate/mcp-transport";
import type { ToolSource, ToolSourceDefinition } from "@appstrate/runner-pi";
import { presentedSource } from "../../../src/services/run-loop/tool-sources/presentation.ts";
import { integrationIdentity } from "../../../src/services/tool-presentation.ts";

const ID = "@acme/docs";

function source(real: readonly ToolSourceDefinition[]): ToolSource {
  return {
    integrationId: ID,
    required: false,
    announced: [],
    ready: Promise.resolve(real),
    call: async () => ({ content: [] }),
  };
}

const identity = integrationIdentity(ID, { name: ID, display_name: "Docs", icon: "lucide:book" });

describe("presentedSource", () => {
  it("presents an api_call as a proxied request with its method and the integration", () => {
    const presented = presentedSource(source([]), "api_call", identity);
    const presentation = presented.present!("docs__api_call", { method: "post", target: "x" });
    expect(presentation).toMatchObject({
      call: "proxied_request",
      method: "POST",
      subject: { kind: "integration", id: ID, display_name: "Docs", icon: "lucide:book" },
    });
  });

  it("presents a remote tool by its title there, once the source is ready", async () => {
    const descriptor = withToolIntegration(
      { name: "docs__search", inputSchema: { type: "object" } },
      ID,
      { name: "search", title: "Search the docs", inputSchema: { type: "object" } },
    );
    const real = [{ descriptor, fingerprint: "f" }];
    const presented = presentedSource(source(real), "remote_tool", undefined);
    await presented.ready;
    expect(presented.present!("docs__search", {})).toEqual({
      call: "remote_tool",
      title: "Search the docs",
      subject: { kind: "integration", id: ID },
    });
  });

  it("falls back to the exposed name for a tool it does not know", () => {
    const presented = presentedSource(source([]), "remote_tool", identity);
    expect(presented.present!("docs__unknown", {})).toMatchObject({
      call: "remote_tool",
      title: "docs__unknown",
    });
  });
});
