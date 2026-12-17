// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import { chatToolResponse } from "../src/pi-chat/tool-response.ts";

describe("chatToolResponse", () => {
  it("stores what the model read, never the result's details", () => {
    const record = chatToolResponse(
      "search",
      {
        content: [{ type: "text", text: "complet" }],
        persistedContent: [{ type: "text", text: "réduit" }],
        details: { raw: "secret" },
      },
      false,
    );
    expect(record.response).toEqual({ content: [{ type: "text", text: "réduit" }] });
    expect(JSON.stringify(record)).not.toContain("secret");
  });

  it("lifts the presentation and the spaces the call acted in out of the response", () => {
    const record = chatToolResponse(
      "invoke",
      {
        content: [{ type: "text", text: "ok" }],
        presentation: { kind: "card" },
        actedSpaceIds: ["spc_1"],
      },
      false,
    );
    expect(record.presentation).toEqual({ kind: "card" } as never);
    expect(record.actedSpaceIds).toEqual(["spc_1"]);
    expect(record.response).toEqual({ content: [{ type: "text", text: "ok" }] });
  });

  it("stores a failure as its text", () => {
    // What Pi reports for a tool that threw.
    const record = chatToolResponse(
      "invoke",
      { content: [{ type: "text", text: "refusé" }], details: {} },
      true,
    );
    expect(record.response).toBe("refusé");
    expect(record.presentation).toBeUndefined();
  });
});
