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

  const accepts = (fields: Record<string, unknown>) =>
    integrationCallRecordSchema.safeParse({ ...record, ...fields }).success;

  it("bounds each field", () => {
    for (const fields of [
      { call_id: undefined },
      { call_id: "not-a-uuid" },
      { called_at: undefined },
      { called_at: "yesterday" },
      { method: "G".repeat(2049) },
      { method: "GET /" },
      { host: "" },
      { host: "a".repeat(2049) },
      { host: "api.example.com/path with space" },
      { duration_ms: -1 },
    ]) {
      expect(accepts(fields)).toBe(false);
    }
  });

  it("takes any three-digit status, a failure code after dispatch, or `cancelled`", () => {
    for (const outcome of ["200", "999", "upstream_timeout", "cancelled"]) {
      expect(accepts({ outcome })).toBe(true);
    }
    for (const outcome of ["20", "2000", "upstream_refused"]) {
      expect(accepts({ outcome })).toBe(false);
    }
  });

  it("takes the tool of a tools/call, its name and its verdict each optional", () => {
    for (const tool of [{}, { name: "echo" }, { error: false }, { name: "echo", error: true }]) {
      expect(accepts({ tool })).toBe(true);
    }
    for (const tool of [
      { name: "" },
      { name: "t".repeat(129) },
      { name: "ec\0ho" },
      { error: "yes" },
      { title: "Echo" },
    ]) {
      expect(accepts({ tool })).toBe(false);
    }
  });
});
