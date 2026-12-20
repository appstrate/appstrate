// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import {
  agentConfigurationSections,
  agentDeclares,
  resolveAgentConfigurationSection,
} from "../agent-configuration-sections.ts";
import {
  resolveIntegrationConfigurationSection,
  resolveIntegrationDefinitionSection,
} from "../integration-settings-sections.ts";

const agent = (granted: string[], readsSchedules = false) => ({
  grants: (permission: string) => granted.includes(permission),
  readsSchedules,
});

const ALL = { integrations: true, inputs: true, sandboxed: true };

describe("the section an agent's Configuration opens", () => {
  it("is the model for a reader who configures it, else the first section they open", () => {
    expect(resolveAgentConfigurationSection(null, agent(["agents:configure"]), ALL)).toBe("model");
    expect(resolveAgentConfigurationSection(null, agent(["integrations:read"]), ALL)).toBe(
      "connections",
    );
    expect(resolveAgentConfigurationSection(null, agent([], true), ALL)).toBe("schedules");
    // Nothing opened: the first section, its panel explains.
    expect(resolveAgentConfigurationSection(null, agent([]), ALL)).toBe("model");
  });

  it("is the one named when it is a Configuration section, locked or not", () => {
    expect(resolveAgentConfigurationSection("proxy", agent([]), ALL)).toBe("proxy");
    // A definition section is the sheet's: not opened here.
    expect(resolveAgentConfigurationSection("schema", agent(["agents:configure"]), ALL)).toBe(
      "model",
    );
  });

  it("lists a section only when the agent has something to configure in it", () => {
    const ids = (declares: { integrations: boolean; inputs: boolean; sandboxed: boolean }) =>
      agentConfigurationSections(declares).map((item) => item.id);
    expect(ids(ALL)).toEqual(["model", "proxy", "size", "inputs", "connections", "schedules"]);
    expect(ids({ integrations: false, inputs: true, sandboxed: true })).toEqual([
      "model",
      "proxy",
      "size",
      "inputs",
      "schedules",
    ]);
    expect(ids({ integrations: true, inputs: false, sandboxed: true })).toEqual([
      "model",
      "proxy",
      "size",
      "connections",
      "schedules",
    ]);
    // The run size sizes the sandbox: an agent without one has none to set.
    expect(ids({ ...ALL, sandboxed: false })).toEqual([
      "model",
      "proxy",
      "inputs",
      "connections",
      "schedules",
    ]);
  });

  it("treats a hidden section as an unknown name", () => {
    const none = { integrations: false, inputs: false, sandboxed: false };
    expect(resolveAgentConfigurationSection("connections", agent(["agents:configure"]), none)).toBe(
      "model",
    );
    expect(resolveAgentConfigurationSection("inputs", agent(["agents:configure"]), none)).toBe(
      "model",
    );
    expect(resolveAgentConfigurationSection("size", agent(["agents:configure"]), none)).toBe(
      "model",
    );
    // The first section the reader opens skips a hidden one too.
    expect(resolveAgentConfigurationSection(null, agent(["integrations:read"], true), none)).toBe(
      "schedules",
    );
  });

  it("reads what an agent declares from its detail", () => {
    const wrapper = (properties: object) => ({ schema: { type: "object", properties } });
    expect(
      agentDeclares({ dependencies: { integrations: [] }, input: wrapper({}) as never }, false),
    ).toEqual({ integrations: false, inputs: false, sandboxed: false });
    expect(
      agentDeclares(
        {
          dependencies: { integrations: [{}] },
          input: wrapper({ city: { type: "string" } }) as never,
        },
        true,
      ),
    ).toEqual({ integrations: true, inputs: true, sandboxed: true });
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
    // The tools are the sheet's « Outils » tab, not a section of the Définition.
    expect(resolveIntegrationDefinitionSection("tools", { hasDefinition: true })).toBe("identity");
    expect(resolveIntegrationDefinitionSection("tools", { hasDefinition: false })).toBe(
      "functioning",
    );
  });
});
