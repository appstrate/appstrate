// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { lowestPresetGranting } from "../lowest-preset";

const role = (kind: "preset" | "custom", key: string, permissions: string[]) => ({
  kind,
  key,
  permissions,
});
const preset = (key: string, permissions: string[]) => role("preset", key, permissions);

// The space presets' shape: runner ⊂ operator, viewer = operator's reads, runner ⊄ viewer.
const ADMIN = preset("admin", [
  "agents:read",
  "agents:run",
  "agents:write",
  "integrations:connect",
  "integrations:read",
  "members:manage",
]);
const OPERATOR = preset("operator", [
  "agents:read",
  "agents:run",
  "integrations:connect",
  "integrations:read",
]);
const RUNNER = preset("runner", ["agents:run", "integrations:connect"]);
const VIEWER = preset("viewer", ["agents:read", "integrations:read"]);
const catalog = [ADMIN, OPERATOR, RUNNER, VIEWER];
const NOBODY = { permissions: [] };

describe("lowestPresetGranting", () => {
  it("returns the smallest preset holding the need", () => {
    expect(lowestPresetGranting(["agents:run"], NOBODY, catalog)?.key).toBe("runner");
    expect(lowestPresetGranting(["members:manage"], NOBODY, catalog)?.key).toBe("admin");
  });

  it("never suggests a preset that removes a right the reader holds", () => {
    // A runner refused agents:read: viewer would drop agents:run, operator keeps it.
    expect(lowestPresetGranting(["agents:read"], RUNNER, catalog)?.key).toBe("operator");
    // A viewer refused integrations:connect: runner would drop agents:read, operator keeps it.
    expect(lowestPresetGranting(["integrations:connect"], VIEWER, catalog)?.key).toBe("operator");
  });

  it("suggests admin to a custom role broader than every other preset", () => {
    const broad = role("custom", "broad", [...OPERATOR.permissions, "agents:write"]);
    expect(lowestPresetGranting(["members:manage"], broad, catalog)?.key).toBe("admin");
  });

  it("returns null when no preset holds the reader's rights and the need", () => {
    const odd = role("custom", "odd", ["secrets:read"]);
    expect(lowestPresetGranting(["agents:run"], odd, catalog)).toBeNull();
  });

  it("accepts any of the needs", () => {
    expect(lowestPresetGranting(["members:manage", "agents:run"], NOBODY, catalog)?.key).toBe(
      "runner",
    );
  });

  it("breaks ties by catalogue order", () => {
    const needs = ["agents:read", "agents:run"];
    expect(lowestPresetGranting(needs, NOBODY, catalog)?.key).toBe("runner");
    expect(lowestPresetGranting(needs, NOBODY, [...catalog].reverse())?.key).toBe("viewer");
  });

  it("ignores custom bundles even when smaller", () => {
    const tiny = role("custom", "tiny", ["members:manage"]);
    expect(lowestPresetGranting(["members:manage"], NOBODY, [...catalog, tiny])?.key).toBe("admin");
  });

  it("returns null for empty needs, an unread catalogue or role entry, or an ungranted permission", () => {
    expect(lowestPresetGranting([], NOBODY, catalog)).toBeNull();
    expect(lowestPresetGranting(["agents:run"], NOBODY, undefined)).toBeNull();
    expect(lowestPresetGranting(["agents:run"], undefined, catalog)).toBeNull();
    expect(lowestPresetGranting(["nobody:has"], NOBODY, catalog)).toBeNull();
  });
});
