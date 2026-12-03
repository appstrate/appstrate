// SPDX-License-Identifier: Apache-2.0

/**
 * « Comment vous connecter ? », the step every « Connecter » opens when a configuration accepts
 * several ways (an Anthropic configuration: a key or a Claude Code subscription). Read through its
 * body (the dialog chrome is a portal, which renders nothing without a DOM): one tile per way,
 * each saying who pays, and nothing chosen for the caller.
 */

import { describe, it, expect } from "bun:test";
import i18n, { i18nReady } from "../../i18n.ts";
import settingsFr from "../../locales/fr/settings.json";
import { render } from "../../test/render.tsx";
import { ConnectMethodBody } from "../credential-form-modal.tsx";
import type { ConnectChoice } from "../../lib/model-configs.ts";
import type { ProviderRegistryEntry } from "../../hooks/use-model-provider-credentials.ts";

await i18nReady;
await i18n.changeLanguage("fr");

const provider = (
  providerId: string,
  displayName: string,
  authMode: "api_key" | "oauth2",
): ProviderRegistryEntry => ({
  providerId,
  config_provider_id: "anthropic",
  displayName,
  iconUrl: "anthropic",
  description: null,
  docsUrl: null,
  apiShape: "anthropic-messages",
  defaultBaseUrl: "https://api.anthropic.com",
  baseUrlOverridable: false,
  authMode,
  featured: true,
  live_model_search: false,
  models: [],
});

const choices = (owner: ConnectChoice["owner"]): ConnectChoice[] => [
  { owner, provider: provider("anthropic", "Anthropic", "api_key") },
  { owner, provider: provider("claude-code", "Claude Code (Anthropic)", "oauth2") },
];

const body = (owner: ConnectChoice["owner"]) =>
  render(<ConnectMethodBody choices={choices(owner)} onPick={() => {}} onClose={() => {}} />);

describe("ConnectMethodBody", () => {
  it("offers each way to connect, the subscription by its connect-helper command", () => {
    const html = body("org");
    expect(html).toContain(settingsFr["modelConfigs.connect.apiKey"]);
    expect(html).toContain("Abonnement Claude Code (Anthropic)");
    expect(html).toContain(settingsFr["modelConfigs.connect.method.apiKey"]);
    expect(html).toContain("npx @appstrate/connect-helper");
  });

  it("says who pays on each tile: an organization subscription serves less than its key", () => {
    const html = body("org");
    expect(html).toContain(settingsFr["modelConfigs.payer.org"]);
    expect(html).toContain(settingsFr["modelConfigs.payer.orgSubscription"].slice(0, 40));
    expect(body("user")).toContain(settingsFr["modelConfigs.payer.user"].slice(0, 40));
  });

  it("chooses nothing for the caller: no tile ticked, « Continuer » off", () => {
    const html = body("org");
    expect(html).not.toContain('aria-checked="true"');
    expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled=""[^>]*>Continuer<\/button>/);
  });

  it("offers « Connecter plus tard » only when a host can go on without a connection", () => {
    const later = settingsFr["modelConfigs.connect.later"];
    expect(body("org")).not.toContain(later);
    const withSkip = render(
      <ConnectMethodBody
        choices={choices("org")}
        onPick={() => {}}
        onClose={() => {}}
        onSkip={() => {}}
      />,
    );
    expect(withSkip).toContain(later);
  });
});
