// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { chatPaths } from "../src/openapi.ts";

describe("the chat's OpenAPI paths", () => {
  it("declare the dashboard's own session on every operation, and its refusal", () => {
    const operations = Object.values(chatPaths).flatMap((path) => Object.values(path));
    expect(operations.length).toBeGreaterThan(0);
    for (const { operationId, security, responses } of operations) {
      expect({ operationId, security }).toEqual({ operationId, security: [{ cookieAuth: [] }] });
      expect(responses["403"].description, operationId).toContain("dashboard_session_required");
    }
  });
});
