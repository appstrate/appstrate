// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import {
  boundRunLogData,
  runLogDataSchema,
  packagePersistenceContentSchema,
  inputValuesSchema,
  inputSettingsSchema,
} from "../../src/lib/jsonb-schemas.ts";

const KB = 1024;

/**
 * Build a JSON object whose `JSON.stringify` length exceeds `targetBytes`.
 * Each key is `kN` (≥2 bytes) and the value is a 1-byte numeric, so the
 * stringified record grows linearly.
 */
function payloadLargerThan(targetBytes: number): Record<string, number> {
  const obj: Record<string, number> = {};
  let i = 0;
  while (Buffer.byteLength(JSON.stringify(obj), "utf8") <= targetBytes) {
    obj[`k${i++}`] = 1;
  }
  return obj;
}

describe("inputValuesSchema", () => {
  it("accepts an empty object", () => {
    expect(inputValuesSchema.safeParse({}).success).toBe(true);
  });

  it("accepts arbitrary nested JSON", () => {
    expect(
      inputValuesSchema.safeParse({ query: "users", filters: { active: true, age: [18, 99] } })
        .success,
    ).toBe(true);
  });

  it("accepts payloads under the 16 KB cap", () => {
    expect(inputValuesSchema.safeParse(payloadLargerThan(8 * KB)).success).toBe(true);
  });

  it("rejects payloads larger than the 16 KB cap", () => {
    const result = inputValuesSchema.safeParse(payloadLargerThan(16 * KB));
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toMatch(/max is 16384/);
  });

  it("rejects non-JSON values (Date, function) at any nesting level", () => {
    expect(inputValuesSchema.safeParse({ when: new Date() }).success).toBe(false);
    expect(inputValuesSchema.safeParse({ fn: () => null }).success).toBe(false);
    expect(inputValuesSchema.safeParse({ nested: { d: new Date() } }).success).toBe(false);
  });

  it("rejects non-finite numbers (NaN / Infinity)", () => {
    expect(inputValuesSchema.safeParse({ x: NaN }).success).toBe(false);
    expect(inputValuesSchema.safeParse({ x: Infinity }).success).toBe(false);
  });

  it("rejects undefined values inside arrays", () => {
    // JSON.stringify silently drops `undefined` in arrays — schema must reject
    // up front so the rejection is visible at the write boundary.
    expect(inputValuesSchema.safeParse({ list: [1, undefined, 3] }).success).toBe(false);
  });
});

describe("inputSettingsSchema (16 KB cap)", () => {
  it("accepts the column's empty default", () => {
    expect(inputSettingsSchema.safeParse({ values: {}, locked: [] }).success).toBe(true);
  });

  it("accepts a fat but realistic document", () => {
    // A 25-field agent whose longest field holds a 4 KB instruction template,
    // every field locked: 6 630 bytes, i.e. 2.4× of headroom under the cap.
    // File-typed fields never contribute bytes — the schema form stores an
    // `upload://upl_…` URI (~40 bytes), never the file itself.
    const values: Record<string, unknown> = { instructions: "x".repeat(4 * KB) };
    for (let i = 0; i < 24; i++) values[`field_${i}`] = "some short default value";
    const result = inputSettingsSchema.safeParse({ values, locked: Object.keys(values) });
    expect(result.success).toBe(true);
  });

  it("rejects a document larger than the 16 KB cap", () => {
    const result = inputSettingsSchema.safeParse({
      values: payloadLargerThan(16 * KB),
      locked: [],
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.message).toMatch(/max is 16384/);
  });

  it("rejects a document blown up by `locked` alone", () => {
    // `locked` is never pruned to the schema's declared properties, so it is
    // an unbounded write vector in its own right, not just a companion to
    // `values`. The cap is on the whole document for exactly that reason.
    const locked = Array.from({ length: 2000 }, (_, i) => `field_name_number_${i}`);
    expect(inputSettingsSchema.safeParse({ values: {}, locked }).success).toBe(false);
  });

  it("rejects non-JSON values and a missing member", () => {
    expect(inputSettingsSchema.safeParse({ values: { d: new Date() }, locked: [] }).success).toBe(
      false,
    );
    expect(inputSettingsSchema.safeParse({ values: {} }).success).toBe(false);
  });
});

describe("runLogDataSchema (regression — 32 KB cap)", () => {
  it("rejects payloads larger than 32 KB", () => {
    expect(runLogDataSchema.safeParse(payloadLargerThan(32 * KB)).success).toBe(false);
  });
});

describe("boundRunLogData — a run log row is cut to fit, never dropped", () => {
  const fits = (data: Record<string, unknown>) => runLogDataSchema.safeParse(data).success;

  it("returns a payload under the cap as is", () => {
    const data = { tool: "read", args: { path: "a" } };
    expect(boundRunLogData(data)).toBe(data);
  });

  it("keeps every key and cuts the oversized value with the tool-result marker", () => {
    const data = {
      tool: "write",
      toolCallId: "c1",
      args: { path: "big.txt", content: "a".repeat(40 * KB) },
    };
    const bounded = boundRunLogData(data);
    expect(fits(bounded)).toBe(true);
    expect(bounded.tool).toBe("write");
    expect(bounded.toolCallId).toBe("c1");
    expect(bounded.args).toMatchObject({ __truncated: true, reason: "size" });
    expect((bounded.args as { preview: string }).preview).toStartWith('{"path":"big.txt"');
  });

  it("cuts an oversized string value with its own marker", () => {
    const bounded = boundRunLogData({ event: "x", text: "b".repeat(40 * KB) });
    expect(fits(bounded)).toBe(true);
    expect(bounded.event).toBe("x");
    expect(bounded.text as string).toEndWith(`…(truncated, ${40 * KB} bytes)`);
  });

  it("cuts only the values it must, largest first", () => {
    const data = { a: "x".repeat(20 * KB), b: "y".repeat(20 * KB), small: "z".repeat(512) };
    const bounded = boundRunLogData(data);
    expect(fits(bounded)).toBe(true);
    expect(bounded.small).toBe(data.small);
    expect([bounded.a, bounded.b].filter((v) => v !== data.a && v !== data.b)).toHaveLength(1);
  });

  it("falls back to one marker of the whole payload when no value cut can fit it", () => {
    const bounded = boundRunLogData(payloadLargerThan(64 * KB));
    expect(fits(bounded)).toBe(true);
    expect(bounded).toMatchObject({ __truncated: true, reason: "size" });
  });
});

describe("packagePersistenceContentSchema (regression — 64 KB cap, any JSON value)", () => {
  it("accepts a plain string (note() tool path)", () => {
    expect(packagePersistenceContentSchema.safeParse("a memory note").success).toBe(true);
  });

  it("accepts a structured object (checkpoint / pinned slot)", () => {
    expect(packagePersistenceContentSchema.safeParse({ key: "value", n: 1 }).success).toBe(true);
  });

  it("rejects payloads larger than 64 KB", () => {
    expect(packagePersistenceContentSchema.safeParse(payloadLargerThan(64 * KB)).success).toBe(
      false,
    );
  });
});
