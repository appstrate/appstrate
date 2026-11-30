// SPDX-License-Identifier: Apache-2.0

/**
 * Unit tests for `deriveConfigLabel` — the default name of a configuration, or of a connection
 * of it: a gateway is named after its host, because every endpoint behind one provider entry
 * otherwise shares the provider's name. An unregistered id stands for its own name here.
 */

import { describe, it, expect } from "bun:test";
import { deriveConfigLabel } from "../../src/services/model-configs.ts";

const PROVIDER = "acme-gateway";

describe("deriveConfigLabel", () => {
  it("names a gateway after its host, port included", () => {
    expect(deriveConfigLabel(PROVIDER, "http://localhost:11434/v1")).toBe(
      `localhost:11434 · ${PROVIDER}`,
    );
    expect(deriveConfigLabel(PROVIDER, "https://llm.example.test/v1")).toBe(
      `llm.example.test · ${PROVIDER}`,
    );
  });

  it("falls back to the provider's name without an endpoint, or with one that does not parse", () => {
    for (const baseUrl of [null, "", "not a url"]) {
      expect(deriveConfigLabel(PROVIDER, baseUrl)).toBe(PROVIDER);
    }
  });
});
