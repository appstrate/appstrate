// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import {
  INTEGRATION_CALLS_MAX_PER_BATCH,
  integrationCallRecordSchema,
  integrationCallsBodySchema,
  toolsObservedSchema,
} from "../src/sidecar-types.ts";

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

  it("ties `credential_revision` to a 2xx and `required_scopes` to a 403 through a connection", () => {
    const revision = "0123456789abcdef";
    expect(
      integrationCallRecordSchema.safeParse({ ...record, credential_revision: revision }).success,
    ).toBe(true);
    expect(
      integrationCallRecordSchema.safeParse({
        ...record,
        outcome: "500",
        credential_revision: revision,
      }).success,
    ).toBe(false);
    expect(
      integrationCallRecordSchema.safeParse({
        ...record,
        outcome: "403",
        required_scopes: ["read"],
      }).success,
    ).toBe(true);
    expect(
      integrationCallRecordSchema.safeParse({ ...record, required_scopes: ["read"] }).success,
    ).toBe(false);
  });
});

describe("integrationCallsBodySchema", () => {
  it("caps a batch at INTEGRATION_CALLS_MAX_PER_BATCH", () => {
    const body = (n: number) => ({ calls: Array.from({ length: n }, () => record) });
    expect(
      integrationCallsBodySchema.safeParse(body(INTEGRATION_CALLS_MAX_PER_BATCH)).success,
    ).toBe(true);
    expect(
      integrationCallsBodySchema.safeParse(body(INTEGRATION_CALLS_MAX_PER_BATCH + 1)).success,
    ).toBe(false);
    expect(integrationCallsBodySchema.safeParse(body(0)).success).toBe(false);
  });
});

describe("toolsObservedSchema", () => {
  it("sends `tools` and `truncated` together or not at all", () => {
    expect(toolsObservedSchema.safeParse({ unavailable: [] }).success).toBe(true);
    expect(
      toolsObservedSchema.safeParse({ tools: [], truncated: false, unavailable: [] }).success,
    ).toBe(true);
    expect(toolsObservedSchema.safeParse({ tools: [], unavailable: [] }).success).toBe(false);
  });
});
