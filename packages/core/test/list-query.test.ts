// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { Hono } from "hono";
import { z } from "zod";
import { ApiError } from "../src/api-errors.ts";
import { parseStrictQuery } from "../src/list-query.ts";
import { spaceRoleReferenceSchema } from "../src/permissions.ts";

/** What `schema` reads from `query`, or the refusal's code and parameter. */
async function read(schema: z.ZodType, query: string): Promise<unknown> {
  let answer: unknown;
  const app = new Hono().get("/", (c) => {
    try {
      answer = parseStrictQuery(c, schema);
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
      answer = { status: err.status, code: err.code, param: err.param };
    }
    return c.body(null);
  });
  await app.request(`/?${query}`);
  return answer;
}

const refused = (param: string) => ({ status: 400, code: "invalid_request", param });

describe("parseStrictQuery", () => {
  const schema = z.strictObject({ kind: z.enum(["a", "b"]).optional() });

  it("reads the declared parameters", async () => {
    expect(await read(schema, "kind=a")).toEqual({ kind: "a" });
    expect(await read(schema, "")).toEqual({});
  });

  it("names the invalid or unknown parameter", async () => {
    expect(await read(schema, "kind=c")).toEqual(refused("kind"));
    expect(await read(schema, "kind=a&Kind=a")).toEqual(refused("Kind"));
  });

  it("names the query when the refusal is on the combination", async () => {
    expect(await read(spaceRoleReferenceSchema, "")).toEqual(refused("query"));
  });
});
