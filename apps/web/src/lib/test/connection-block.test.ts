// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { connectionCreationBlocked } from "../connection-block";

describe("connectionCreationBlocked", () => {
  const rule = (
    spaceBlocks: boolean,
    orgBlocks: boolean,
    configuresSpace: boolean,
    configuresOrg: boolean,
  ) => connectionCreationBlocked({ spaceBlocks, orgBlocks, configuresSpace, configuresOrg });

  it("blocks nobody when neither level blocks", () => {
    expect(rule(false, false, false, false)).toBe(false);
  });

  it("lets a space configurer past the space's block only", () => {
    expect(rule(true, false, true, false)).toBe(false);
    expect(rule(true, false, false, true)).toBe(true);
    expect(rule(true, false, false, false)).toBe(true);
  });

  it("lets an organization configurer past the organization's block only", () => {
    expect(rule(false, true, false, true)).toBe(false);
    expect(rule(false, true, true, false)).toBe(true);
    expect(rule(false, true, false, false)).toBe(true);
  });

  it("needs both lifts when both levels block", () => {
    expect(rule(true, true, true, true)).toBe(false);
    expect(rule(true, true, true, false)).toBe(true);
    expect(rule(true, true, false, true)).toBe(true);
  });
});
