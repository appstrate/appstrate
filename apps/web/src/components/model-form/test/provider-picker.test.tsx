// SPDX-License-Identifier: Apache-2.0

/** The service picker of « Ajouter une configuration », read through its trigger. */

import { describe, it, expect } from "bun:test";
import i18n, { i18nReady } from "../../../i18n.ts";
import settingsFr from "../../../locales/fr/settings.json";
import { render } from "../../../test/render.tsx";
import { providerEntryFixture } from "../../../test/model-config-fixtures.ts";
import { ProviderPicker } from "../provider-picker.tsx";

await i18nReady;
await i18n.changeLanguage("fr");

describe("ProviderPicker", () => {
  it("keeps the connect hint out of the shown value", () => {
    const registry = [
      providerEntryFixture("anthropic", "Anthropic"),
      providerEntryFixture("claude-code", "Claude Code (Anthropic)", "oauth2"),
    ];
    const html = render(
      <ProviderPicker registry={registry} providerId="anthropic" onChange={() => {}} />,
    );
    expect(html).toContain("Anthropic");
    expect(html).not.toContain(settingsFr["models.form.connectModes.both"]);
  });
});
