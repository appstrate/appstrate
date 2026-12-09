// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { lowestPresetGranting } from "../lowest-preset";

const preset = (key: string, permissions: string[]) => ({
  kind: "preset" as const,
  key,
  permissions,
});

const catalog = [
  preset("admin", ["agents:read", "agents:run", "members:manage"]),
  preset("runner", ["agents:run"]),
  preset("viewer", ["agents:read"]),
  { kind: "custom" as const, key: "tiny", permissions: ["members:manage"] },
];

describe("lowestPresetGranting", () => {
  it("returns the preset with the smallest permission set", () => {
    expect(lowestPresetGranting(["agents:run"], catalog)?.key).toBe("runner");
  });

  it("returns admin for a permission only admin holds", () => {
    expect(lowestPresetGranting(["members:manage"], catalog)?.key).toBe("admin");
  });

  it("accepts any of the needs", () => {
    expect(lowestPresetGranting(["members:manage", "agents:run"], catalog)?.key).toBe("runner");
  });

  it("breaks ties by catalogue order", () => {
    expect(lowestPresetGranting(["agents:read", "agents:run"], catalog)?.key).toBe("runner");
    expect(lowestPresetGranting(["agents:read", "agents:run"], [...catalog].reverse())?.key).toBe(
      "viewer",
    );
  });

  it("ignores custom bundles even when smaller", () => {
    expect(lowestPresetGranting(["members:manage"], catalog)?.kind).toBe("preset");
  });

  it("returns null for empty needs, unread catalogue, or an ungranted permission", () => {
    expect(lowestPresetGranting([], catalog)).toBeNull();
    expect(lowestPresetGranting(["agents:run"], undefined)).toBeNull();
    expect(lowestPresetGranting(["nobody:has"], catalog)).toBeNull();
  });
});
