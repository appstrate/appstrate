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
import { ConnectMethodBody, ConnectSteps } from "../credential-form-modal.tsx";
import type { ConnectChoice, ConnectChoices } from "../../lib/model-configs.ts";
import { providerEntryFixture } from "../../test/model-config-fixtures.ts";

await i18nReady;
await i18n.changeLanguage("fr");

const choices = (owner: ConnectChoice["owner"]): ConnectChoices => [
  { owner, provider: providerEntryFixture("anthropic", "Anthropic") },
  { owner, provider: providerEntryFixture("claude-code", "Claude Code (Anthropic)", "oauth2") },
];

const body = (owner: ConnectChoice["owner"]) =>
  render(<ConnectMethodBody choices={choices(owner)} onPick={() => {}} onCancel={() => {}} />);

describe("ConnectMethodBody", () => {
  it("offers each way to connect, the subscription without naming a command", () => {
    const html = body("org");
    expect(html).toContain(settingsFr["modelConfigs.connect.apiKey"]);
    expect(html).toContain("Abonnement Claude Code (Anthropic)");
    expect(html).toContain(settingsFr["modelConfigs.connect.method.apiKey"]);
    expect(html).toContain(settingsFr["modelConfigs.connect.method.subscription"]);
    expect(html).not.toContain("npx");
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
        onCancel={() => {}}
        onSkip={() => {}}
      />,
    );
    expect(withSkip).toContain(later);
  });
});

describe("ConnectSteps", () => {
  const config = { id: "cfg_1", label: "Anthropic" };
  const keyOnly: ConnectChoices = [
    { owner: "org", provider: providerEntryFixture("anthropic", "Anthropic") },
  ];
  const steps = (props: Partial<Parameters<typeof ConnectSteps>[0]> = {}) =>
    render(
      <ConnectSteps
        config={config}
        choices={keyOnly}
        onConnected={() => {}}
        onCancel={() => {}}
        {...props}
      />,
    );

  it("opens the key form at once with one way to connect, saying who pays there", () => {
    const html = steps();
    expect(html).not.toContain(settingsFr["modelConfigs.connect.method.legend"]);
    expect(html).toContain('type="password"');
    expect(html).toContain(settingsFr["modelConfigs.payer.org"]);
  });

  it("offers « Connecter plus tard » on the key form only when a host can go on without it", () => {
    const later = settingsFr["modelConfigs.connect.later"];
    expect(steps()).not.toContain(later);
    expect(steps({ onSkip: () => {} })).toContain(later);
  });

  it("asks first with several ways, saying who pays on the tiles and not yet asking the key", () => {
    const html = steps({ choices: choices("org") });
    expect(html).toContain(settingsFr["modelConfigs.connect.method.legend"]);
    expect(html).toContain(settingsFr["modelConfigs.payer.org"]);
    expect(html).not.toContain('type="password"');
  });

  it("dismisses with « Annuler » by default and « Fermer » when the configuration exists", () => {
    const dismiss = (html: string, label: string) =>
      expect(html).toMatch(new RegExp(`<button[^>]*type="button"[^>]*>${label}</button>`));
    dismiss(steps(), "Annuler");
    dismiss(steps({ dismissLabel: "close" }), "Fermer");
    expect(steps({ dismissLabel: "close" })).not.toContain(">Annuler<");
    dismiss(steps({ choices: choices("org") }), "Annuler");
    dismiss(steps({ choices: choices("org"), dismissLabel: "close" }), "Fermer");
  });
});
