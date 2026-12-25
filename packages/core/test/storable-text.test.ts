// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import { z } from "zod";
import { ApiError } from "../src/api-errors.ts";
import { readJsonBody, type ReadJsonBodyOptions } from "../src/request-body.ts";
import { isStorableText, unstorableTextErrors } from "../src/storable-text.ts";

const NUL = "a\u0000b";
const LONE = "a\uD800b";

describe("isStorableText", () => {
  it("refuses a NUL and an unpaired surrogate, and nothing else", () => {
    expect([NUL, LONE, "\uDC00"].map(isStorableText)).toEqual([false, false, false]);
    expect(["", "é", "👍", "\u0001\t\n\u007F", "\uFFFD"].every(isStorableText)).toBe(true);
  });
});

describe("unstorableTextErrors", () => {
  const fields = (value: unknown, root?: string) =>
    unstorableTextErrors(value, root).map(({ field }) => field);

  it("names each value and each key at fault by its path", () => {
    expect(
      fields({ a: NUL, b: [{ c: "ok" }, { c: LONE }], d: { [NUL]: 1 }, e: null, f: 2 }),
    ).toEqual(["a", `d.${NUL}`, "b[1].c"]);
  });

  it("names the value itself by the root field", () => {
    expect(fields(NUL)).toEqual(["body"]);
    expect(fields(NUL, "name")).toEqual(["name"]);
  });

  it("walks a value nested deeper than the call stack", () => {
    let deep: unknown = NUL;
    for (let depth = 0; depth < 100_000; depth++) deep = [deep];
    expect(fields(deep)).toHaveLength(1);
  });
});

describe("readJsonBody", () => {
  const schema = z.looseObject({
    id: z.string().optional(),
    name: z
      .string()
      .overwrite((text) => text.replaceAll("\u0000", "\uFFFD"))
      .optional(),
  });

  /** The body the route reads, or the fields its refusal names. */
  async function read(body: unknown, opts?: ReadJsonBodyOptions) {
    const app = new Hono();
    app.post("/", async (c) => c.json(await readJsonBody(c, schema, opts)));
    app.onError((err, c) => {
      if (!(err instanceof ApiError)) throw err;
      return c.json({ status: err.status, code: err.code, fieldErrors: err.fieldErrors });
    });
    const res = await app.request("/", { method: "POST", body: JSON.stringify(body) });
    return res.json();
  }

  it("refuses unstorable text with a 400 naming the field", async () => {
    expect(await read({ id: NUL, other: { deep: LONE } })).toMatchObject({
      status: 400,
      code: "validation_failed",
      fieldErrors: [
        { field: "id", code: "invalid_format" },
        { field: "other.deep", code: "invalid_format" },
      ],
    });
  });

  it("reads the text its schema made storable", async () => {
    expect(await read({ name: NUL })).toEqual({ name: "a\uFFFDb" });
  });

  it("takes the fields of `asReceived` as sent, and those only", async () => {
    expect(await read({ relayed: { text: NUL } }, { asReceived: ["relayed"] })).toEqual({
      relayed: { text: NUL },
    });
    expect(await read({ relayed: NUL, id: NUL }, { asReceived: ["relayed"] })).toMatchObject({
      fieldErrors: [{ field: "id" }],
    });
  });
});
