// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { clientToolSchema } from "../src/client-tools.ts";

describe("clientToolSchema", () => {
  const accepts = (value: unknown) => clientToolSchema.safeParse(value).success;

  it("takes a name, a JSON Schema, an optional description and `strict`, and nothing else", () => {
    const tool = { name: "ask_question", parameters: { type: "object" } };
    expect(accepts(tool)).toBe(true);
    expect(accepts({ ...tool, description: "Asks." })).toBe(true);
    expect(accepts({ ...tool, strict: true })).toBe(true);
    expect(accepts({ ...tool, strict: "yes" })).toBe(false);
    expect(accepts({ ...tool, name: "" })).toBe(false);
    expect(accepts({ name: "ask_question" })).toBe(false);
    expect(accepts({ ...tool, parameters: "object" })).toBe(false);
    expect(accepts({ ...tool, type: "function" })).toBe(false);
  });
});
