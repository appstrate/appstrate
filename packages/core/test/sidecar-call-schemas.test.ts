// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { integrationCallRecordSchema } from "../src/sidecar-types.ts";

const record = {
  call_id: "01900000-0000-7000-8000-000000000000",
  called_at: "2026-03-01T10:00:00.000Z",
  integration_id: "@test/integ",
  connection_id: "11111111-1111-4111-8111-111111111111",
  method: "GET",
  host: "api.example.com",
  outcome: "200",
  duration_ms: 12,
};

describe("integrationCallRecordSchema", () => {
  it("accepts a record and refuses a field it does not know", () => {
    expect(integrationCallRecordSchema.safeParse(record).success).toBe(true);
    expect(integrationCallRecordSchema.safeParse({ ...record, extra: 1 }).success).toBe(false);
  });

  it("takes a tool's name and error with `mcp_method` tools/call alone", () => {
    const accepts = (fields: Record<string, unknown>) =>
      integrationCallRecordSchema.safeParse({ ...record, ...fields }).success;
    const mcp_method = "tools/call";
    expect(accepts({ mcp_method })).toBe(true);
    expect(accepts({ mcp_method, tool_name: "echo", tool_error: true })).toBe(true);
    expect(accepts({ tool_name: "echo" })).toBe(false);
    expect(accepts({ tool_error: false })).toBe(false);
    expect(accepts({ mcp_method: "tools/list" })).toBe(false);
    for (const tool_name of ["", "t".repeat(129), "ec\0ho"]) {
      expect(accepts({ mcp_method, tool_name })).toBe(false);
    }
  });
});
