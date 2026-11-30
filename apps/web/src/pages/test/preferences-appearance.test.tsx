// SPDX-License-Identifier: Apache-2.0

/**
 * The Appearance tab: its chat group (following the turn's activity) shows only where the chat
 * module is on, its switch reading the preference, on by default.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { installThemeEnv } from "../../test/theme-env.ts";

// The tab's theme select reaches the theme store (`matchMedia`, the document root); its user, the
// auth client (`location`).
installThemeEnv({ location: { origin: "http://localhost" } });

const { PreferencesAppearancePage } = await import("../preferences/appearance.tsx");
const { setActivityAutoOpenEnabled } = await import("@appstrate/module-chat/preferences");
const { render } = await import("../../test/render.tsx");
const i18nModule = await import("../../i18n.ts");

await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");

function page(chat: boolean): string {
  window.__APP_CONFIG__ = { features: chat ? { chat: true } : {}, trustedOrigins: [] } as never;
  return render(<PreferencesAppearancePage />);
}

/** The switch's opening tag. */
function switchTag(html: string): string {
  const tag = /<button[^>]*role="switch"[^>]*>/.exec(html)?.[0];
  if (!tag) throw new Error("no switch");
  return tag;
}

afterEach(() => setActivityAutoOpenEnabled(false));

describe("PreferencesAppearancePage", () => {
  it("offers to follow the turn's activity in the chat, off by default", () => {
    const html = page(true);
    expect(html).toContain("Déplier l'activité pendant le tour");
    expect(switchTag(html)).toContain('aria-checked="false"');
  });

  it("reads the preference once turned on", () => {
    setActivityAutoOpenEnabled(true);
    expect(switchTag(page(true))).toContain('aria-checked="true"');
  });

  it("draws no chat group without the chat module", () => {
    const html = page(false);
    expect(html).not.toContain("Déplier l'activité pendant le tour");
    expect(html).not.toContain('role="switch"');
  });
});
