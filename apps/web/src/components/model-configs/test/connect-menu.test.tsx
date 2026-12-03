// SPDX-License-Identifier: Apache-2.0

/** « Connecter » on a page that lists several configurations: each button names its own. */

import { describe, it, expect } from "bun:test";
import i18n, { i18nReady } from "../../../i18n.ts";
import settingsFr from "../../../locales/fr/settings.json";
import { render } from "../../../test/render.tsx";
import { ConnectButton } from "../connect-menu.tsx";

await i18nReady;
await i18n.changeLanguage("fr");

describe("ConnectButton", () => {
  it("reads « Connecter » and is named after its configuration", () => {
    const html = render(<ConnectButton label="Mistral" onConnect={() => {}} />);
    expect(html).toContain(`>${settingsFr["modelConfigs.connect.action"]}<`);
    expect(html).toContain('aria-label="Connecter « Mistral »"');
  });
});
