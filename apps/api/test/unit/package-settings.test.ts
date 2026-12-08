// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import {
  EMPTY_ORG_SETTINGS,
  resolvePackageSettings,
  type OrgPackageSettings,
  type SpacePackageSettings,
} from "../../src/services/package-settings.ts";

const SPACE: SpacePackageSettings = { ...EMPTY_ORG_SETTINGS, locked: [] };
const ORG: OrgPackageSettings = EMPTY_ORG_SETTINGS;

describe("resolvePackageSettings", () => {
  it("is the space's row alone when the organization holds none", () => {
    const space: SpacePackageSettings = {
      modelId: "m-space",
      generationConfig: { temperature: 0.2 },
      proxyId: "p-space",
      runSize: "l",
      blockUserConnections: true,
      values: { a: 1 },
      locked: ["a"],
    };
    expect(resolvePackageSettings(space, null)).toEqual(space);
  });

  it("inherits every scalar the space does not set", () => {
    const org: OrgPackageSettings = {
      ...ORG,
      modelId: "m-org",
      generationConfig: { temperature: 0.5 },
      proxyId: "p-org",
      runSize: "s",
    };
    expect(resolvePackageSettings(null, org)).toMatchObject({
      modelId: "m-org",
      generationConfig: { temperature: 0.5 },
      proxyId: "p-org",
      runSize: "s",
      locked: [],
    });
    expect(resolvePackageSettings(SPACE, org).modelId).toBe("m-org");
  });

  it("lets the space's own value win", () => {
    const space = { ...SPACE, modelId: "m-space", proxyId: "none", runSize: "l" as const };
    const org = { ...ORG, modelId: "m-org", proxyId: "p-org", runSize: "s" as const };
    expect(resolvePackageSettings(space, org)).toMatchObject({
      modelId: "m-space",
      proxyId: "none",
      runSize: "l",
    });
  });

  it("takes the generation settings from the level that names the model", () => {
    const org = { ...ORG, modelId: "m-org", generationConfig: { temperature: 0.9 } };
    // The space names no model: its generation settings do not ride on the org's model.
    const space = { ...SPACE, generationConfig: { temperature: 0.1 } };
    expect(resolvePackageSettings(space, org).generationConfig).toEqual({ temperature: 0.9 });
    // The space names a model with no generation settings: none, not the org's.
    const naming = { ...SPACE, modelId: "m-space" };
    expect(resolvePackageSettings(naming, org).generationConfig).toBeNull();
  });

  it("keeps a space's generation settings when no level names a model", () => {
    const space = { ...SPACE, generationConfig: { temperature: 0.1 } };
    const org = { ...ORG, generationConfig: { temperature: 0.9 } };
    expect(resolvePackageSettings(space, org).generationConfig).toEqual({ temperature: 0.1 });
    expect(resolvePackageSettings(SPACE, org).generationConfig).toEqual({ temperature: 0.9 });
  });

  it("merges input values field by field and keeps the space's locks only", () => {
    const space = { ...SPACE, values: { a: "space" }, locked: ["a"] };
    const org = { ...ORG, values: { a: "org", b: "org" } };
    expect(resolvePackageSettings(space, org)).toMatchObject({
      values: { a: "space", b: "org" },
      locked: ["a"],
    });
  });

  it("blocks user connections when either level blocks", () => {
    const blocked = (space: boolean | null, org: boolean | null) =>
      resolvePackageSettings(
        space === null ? null : { ...SPACE, blockUserConnections: space },
        org === null ? null : { ...ORG, blockUserConnections: org },
      ).blockUserConnections;
    expect(blocked(null, null)).toBe(false);
    expect(blocked(false, false)).toBe(false);
    expect(blocked(true, null)).toBe(true);
    expect(blocked(false, true)).toBe(true);
    expect(blocked(null, true)).toBe(true);
  });
});
