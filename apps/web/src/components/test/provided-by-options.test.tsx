// SPDX-License-Identifier: Apache-2.0

/**
 * « Qui fournit la connexion »: both sides, each with what it entails, the chosen one checked.
 */

import { describe, it, expect } from "bun:test";
import i18n, { i18nReady } from "../../i18n.ts";
import settingsFr from "../../locales/fr/settings.json";
import { render } from "../../test/render.tsx";
import { ProvidedByOptions } from "../model-configs/provided-by-options.tsx";

await i18nReady;
await i18n.changeLanguage("fr");

const radioOf = (html: string, value: string) =>
  new RegExp(`<button[^>]*id="[^"]*-provided-by-${value}"[^>]*>`).exec(html)?.[0] ?? "";

describe("ProvidedByOptions", () => {
  const html = render(<ProvidedByOptions value="members" onValueChange={() => {}} />);

  it("names both sides and what each entails", () => {
    for (const key of [
      "modelConfigs.side.legend",
      "modelConfigs.side.organization.label",
      "modelConfigs.side.organization.description",
      "modelConfigs.side.members.label",
      "modelConfigs.side.members.description",
      "modelConfigs.side.organization.unattended",
      "modelConfigs.side.organization.defaultModel",
      "modelConfigs.side.members.unattended",
      "modelConfigs.side.members.defaultModel",
    ] as const) {
      expect(html).toContain(settingsFr[key]);
    }
  });

  it("checks the chosen side only", () => {
    expect(radioOf(html, "members")).toContain('aria-checked="true"');
    expect(radioOf(html, "organization")).toContain('aria-checked="false"');
  });
});
