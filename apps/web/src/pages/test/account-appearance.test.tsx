// SPDX-License-Identifier: Apache-2.0

/**
 * The Appearance tab: its activity group (following the work as it happens) reads the preference,
 * off by default, with or without the chat module: a run's Journal follows it too.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { installThemeEnv } from "../../test/theme-env.ts";

// The tab's theme select reaches the theme store (`matchMedia`, the document root); its user, the
// auth client (`location`).
installThemeEnv({ location: { origin: "http://localhost" } });

const { AccountAppearancePage } = await import("../account/appearance.tsx");
const { setActivityAutoOpenEnabled } = await import("@appstrate/ui/transcript/activity-auto-open");
const { render } = await import("../../test/render.tsx");
const i18nModule = await import("../../i18n.ts");

await i18nModule.i18nReady;
await i18nModule.default.changeLanguage("fr");

function page(chat: boolean): string {
  window.__APP_CONFIG__ = { features: chat ? { chat: true } : {}, trustedOrigins: [] } as never;
  return render(<AccountAppearancePage />);
}

/** The switch's opening tag. */
function switchTag(html: string): string {
  const tag = /<button[^>]*role="switch"[^>]*>/.exec(html)?.[0];
  if (!tag) throw new Error("no switch");
  return tag;
}

afterEach(() => setActivityAutoOpenEnabled(false));

describe("AccountAppearancePage", () => {
  it("offers to follow the activity in progress, off by default", () => {
    const html = page(true);
    expect(html).toContain("Déplier l'activité en cours");
    expect(switchTag(html)).toContain('aria-checked="false"');
  });

  it("reads the preference once turned on", () => {
    setActivityAutoOpenEnabled(true);
    expect(switchTag(page(true))).toContain('aria-checked="true"');
  });

  it("offers it without the chat module too: a run's Journal follows it", () => {
    const html = page(false);
    expect(html).toContain("Déplier l'activité en cours");
    expect(switchTag(html)).toContain('aria-checked="false"');
  });
});
