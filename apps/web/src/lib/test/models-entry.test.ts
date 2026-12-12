// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { orgPath } from "../addresses.ts";
import { modelsEntry } from "../models-entry.ts";

const path = (rest: Parameters<typeof orgPath>[1]) => orgPath("acme", rest);

describe("where a reader configures the organization's models", () => {
  it("is the organization's settings when they reach them", () => {
    expect(modelsEntry(path, () => true)).toBe("/o/acme/settings/models");
  });

  it("is their own keys when the settings are out of reach", () => {
    expect(modelsEntry(path, (target) => target === "/o/acme/me/models")).toBe("/o/acme/me/models");
  });

  it("is nowhere when neither opens", () => {
    expect(modelsEntry(path, () => false)).toBeNull();
  });
});
