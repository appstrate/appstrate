// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import settingsEn from "../../locales/en/settings.json";
import settingsFr from "../../locales/fr/settings.json";
import {
  agentCreationWithIntegrationPath,
  buildChatCreationDraft,
  chatHandoffState,
  readChatHandoff,
  type CreationResource,
} from "../creation-handoff.ts";

const resources: CreationResource[] = ["agent", "skill", "integration"];
const frenchChatDrafts: Record<CreationResource, string> = {
  agent:
    "Aide-moi à créer un nouvel agent Appstrate. Commence par me poser les questions nécessaires.",
  skill:
    "Aide-moi à créer un nouveau skill Appstrate. Commence par me poser les questions nécessaires.",
  integration:
    "Aide-moi à créer une nouvelle intégration Appstrate. Commence par me poser les questions nécessaires.",
};
const dictionaries = { en: settingsEn, fr: settingsFr } as const;

function translator(locale: keyof typeof dictionaries) {
  const dictionary = dictionaries[locale] as Record<string, string>;
  return (key: string, values: Record<string, string> = {}) => {
    const message = dictionary[key];
    if (!message) throw new Error(`Missing ${locale} translation: ${key}`);
    return Object.entries(values).reduce(
      (result, [name, value]) => result.split(`{{${name}}}`).join(value),
      message,
    );
  };
}

describe("creation handoff", () => {
  it.each(resources)("builds a short, specific Chat draft for %s", (resource) => {
    expect(buildChatCreationDraft(resource, translator("fr"))).toBe(frenchChatDrafts[resource]);
  });

  it("accepts only a non-empty composer draft from router state", () => {
    const state = chatHandoffState({ draft: "Create an agent" });
    expect(readChatHandoff(state)).toEqual({ draft: "Create an agent" });
    expect(readChatHandoff({ composerDraft: "" }).draft).toBeUndefined();
    expect(readChatHandoff({ composerDraft: 42 }).draft).toBeUndefined();
  });

  it("carries an agent by package and space, with or without a draft", () => {
    const agent = { packageId: "@acme/reporter", spaceId: "spc_a" };
    expect(readChatHandoff(chatHandoffState({ agent }))).toEqual({ agent });
    expect(readChatHandoff(chatHandoffState({ agent, draft: "Bonjour" }))).toEqual({
      agent,
      draft: "Bonjour",
    });
  });

  it("reads nothing from another state, nor from an agent without its space", () => {
    for (const state of [
      null,
      "x",
      { contextTab: "files" },
      { composerAgent: { packageId: "@a/b" } },
    ])
      expect(readChatHandoff(state)).toEqual({});
  });

  it("mentions the preselected integration in the agent draft only", () => {
    const gmail = { id: "@acme/gmail", name: "Gmail" };
    expect(buildChatCreationDraft("agent", translator("fr"), gmail)).toBe(
      `${frenchChatDrafts.agent} Il utilise l’intégration Gmail (@acme/gmail).`,
    );
    expect(buildChatCreationDraft("skill", translator("fr"), gmail)).toBe(frenchChatDrafts.skill);
    expect(buildChatCreationDraft("agent", translator("en"), gmail)).toEndWith(
      "It uses the Gmail integration (@acme/gmail).",
    );
  });

  it("builds the agent creation address with the integration encoded", () => {
    expect(agentCreationWithIntegrationPath("/o/acme/s/all/agents", "@scope/name")).toBe(
      "/o/acme/s/all/agents?create=agent&integration=%40scope%2Fname",
    );
  });
});
