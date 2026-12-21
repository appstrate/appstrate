// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { apiCallRequestJsonSchema } from "@appstrate/afps-runtime/resolvers";
import { API_METHODS } from "@appstrate/core/api-access";

describe("an agent's api_call limit", () => {
  // `core` cannot depend on the runtime, so the list is written twice.
  it("names exactly the methods api_call takes", () => {
    const { method } = apiCallRequestJsonSchema.properties as Record<string, { enum: string[] }>;
    expect<string[]>([...API_METHODS].sort()).toEqual([...method!.enum].sort());
  });
});
