// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { agentSectionInOverview, resolveAgentSettingsSection } from "../agent-settings-sections.ts";
import {
  integrationSectionInOverview,
  resolveIntegrationSettingsSection,
} from "../integration-settings-sections.ts";

const agent = (
  granted: string[],
  extra: Partial<{ isSystem: boolean; canEditDefinition: boolean }> = {},
) => ({
  grants: (permission: string) => granted.includes(permission),
  readsSchedules: false,
  canEditDefinition: false,
  isSystem: false,
  ...extra,
});

describe("the section an agent's settings open", () => {
  it("is the model for a reader who configures it, else the first section they open", () => {
    expect(resolveAgentSettingsSection(null, agent(["agents:configure", "agents:read"]))).toBe(
      "model",
    );
    expect(resolveAgentSettingsSection(null, agent(["agents:read"]))).toBe("files");
    expect(resolveAgentSettingsSection(null, agent([], { canEditDefinition: true }))).toBe(
      "general",
    );
    // Nothing opened: the first section, its panel explains.
    expect(resolveAgentSettingsSection(null, agent([]))).toBe("files");
  });

  it("is the one named when it applies, locked or not", () => {
    expect(resolveAgentSettingsSection("proxy", agent([]))).toBe("proxy");
    // A system agent has no versions.
    expect(
      resolveAgentSettingsSection("versions", agent(["agents:configure"], { isSystem: true })),
    ).toBe("model");
  });
});

describe("the section an integration's settings open", () => {
  const grants = { canConfigure: true, isOwned: false, hasDefinition: false };
  it("is the Authentification for a reader who configures it, else the files", () => {
    expect(resolveIntegrationSettingsSection(null, grants)).toBe("authentication");
    expect(resolveIntegrationSettingsSection(null, { ...grants, canConfigure: false })).toBe(
      "files",
    );
    expect(resolveIntegrationSettingsSection("access", grants)).toBe("access");
    expect(resolveIntegrationSettingsSection("access", { ...grants, canConfigure: false })).toBe(
      "files",
    );
  });

  it("opens the versions and the definition only where they exist", () => {
    expect(resolveIntegrationSettingsSection("versions", grants)).toBe("authentication");
    expect(resolveIntegrationSettingsSection("versions", { ...grants, isOwned: true })).toBe(
      "versions",
    );
    expect(resolveIntegrationSettingsSection("source", { ...grants, hasDefinition: true })).toBe(
      "source",
    );
  });
});

describe("a section in « Tous les espaces »", () => {
  it("is the way into a space for every agent setting kept per space, its content otherwise", () => {
    for (const section of ["model", "proxy", "inputs", "connections"]) {
      expect(agentSectionInOverview(section, true)).toBe("enter");
      expect(agentSectionInOverview(section, false)).toBe("content");
    }
    for (const section of ["schedules", "files", "versions", "general", "schema", "skills"]) {
      expect(agentSectionInOverview(section, true)).toBe("content");
    }
  });

  it("is the way into a space for an integration's Authentification and Accès only", () => {
    expect(integrationSectionInOverview("authentication", true)).toBe("enter");
    expect(integrationSectionInOverview("access", true)).toBe("enter");
    expect(integrationSectionInOverview("authentication", false)).toBe("content");
    for (const section of ["files", "versions", "tools", "functioning", "identity"] as const) {
      expect(integrationSectionInOverview(section, true)).toBe("content");
    }
  });
});
