// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import { resolveAgentConfigurationSection } from "../agent-configuration-sections.ts";
import {
  resolveIntegrationConfigurationSection,
  resolveIntegrationDefinitionSection,
} from "../integration-settings-sections.ts";

const agent = (granted: string[], readsSchedules = false) => ({
  grants: (permission: string) => granted.includes(permission),
  readsSchedules,
});

describe("the section an agent's Configuration opens", () => {
  it("is the model for a reader who configures it, else the first section they open", () => {
    expect(resolveAgentConfigurationSection(null, agent(["agents:configure"]))).toBe("model");
    expect(resolveAgentConfigurationSection(null, agent(["integrations:read"]))).toBe(
      "connections",
    );
    expect(resolveAgentConfigurationSection(null, agent([], true))).toBe("schedules");
    // Nothing opened: the first section, its panel explains.
    expect(resolveAgentConfigurationSection(null, agent([]))).toBe("model");
  });

  it("is the one named when it is a Configuration section, locked or not", () => {
    expect(resolveAgentConfigurationSection("proxy", agent([]))).toBe("proxy");
    // A definition section is the sheet's: not opened here.
    expect(resolveAgentConfigurationSection("schema", agent(["agents:configure"]))).toBe("model");
  });
});

describe("the section an integration's Configuration opens", () => {
  it("is the Authentification unless the access or a tool review is asked for", () => {
    expect(resolveIntegrationConfigurationSection(null, { reviewsTools: true })).toBe(
      "authentication",
    );
    expect(resolveIntegrationConfigurationSection("access", { reviewsTools: false })).toBe(
      "access",
    );
    expect(resolveIntegrationConfigurationSection("tools", { reviewsTools: true })).toBe("tools");
    expect(resolveIntegrationConfigurationSection("tools", { reviewsTools: false })).toBe(
      "authentication",
    );
    // The files are the sheet's.
    expect(resolveIntegrationConfigurationSection("files", { reviewsTools: true })).toBe(
      "authentication",
    );
  });
});

describe("the section an integration's Définition opens", () => {
  it("opens the editor's sections only for whoever edits the draft", () => {
    expect(resolveIntegrationDefinitionSection(null, { hasDefinition: true })).toBe("identity");
    expect(resolveIntegrationDefinitionSection("source", { hasDefinition: true })).toBe("source");
    expect(resolveIntegrationDefinitionSection("source", { hasDefinition: false })).toBe(
      "functioning",
    );
    expect(resolveIntegrationDefinitionSection("tools", { hasDefinition: false })).toBe("tools");
  });
});
