// SPDX-License-Identifier: Apache-2.0

/**
 * The shell bars' edge (the Work sidebar, the Account and Organization rails): one separator, named
 * and bounded for assistive technology, at the one width every shell shares. That the first paint
 * uses the stored width is the store's own test (`stores/test/sidebar-store.test.ts`): a string
 * render paints the store's creation-time state, which another suite may have made first.
 */

import { describe, expect, it } from "bun:test";
import { installFakeStorage } from "../../test/fake-storage.ts";

installFakeStorage({
  __APP_CONFIG__: { features: {}, trustedOrigins: [] },
  location: { pathname: "/", origin: "http://localhost" },
  innerWidth: 1440,
  addEventListener: () => {},
  removeEventListener: () => {},
  matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
});

const { default: i18n, i18nReady } = await import("../../i18n.ts");
const { render } = await import("../../test/render.tsx");
const { ShellBarResizeHandle } = await import("../shell-bar-resize-handle.tsx");
const { RailLayout } = await import("../rail-layout.tsx");

await i18nReady;
await i18n.changeLanguage("fr");

/** The opening tag of the separator in `html`. */
function separator(html: string): string {
  const at = html.indexOf('role="separator"');
  expect(at).toBeGreaterThan(-1);
  return html.slice(html.lastIndexOf("<", at), html.indexOf(">", at) + 1);
}

describe("the shell bars' resize handle", () => {
  it("is a focusable vertical separator, named, bounded and controlling its bar", () => {
    const tag = separator(render(<ShellBarResizeHandle controls="app-sidebar" />));
    expect(tag).toContain('aria-orientation="vertical"');
    expect(tag).toContain('aria-label="Redimensionner le menu latéral"');
    expect(tag).toContain('aria-controls="app-sidebar"');
    expect(tag).toContain('tabindex="0"');
    // The default width, between 200 and 360 px (30% of a 1440 px window is past the ceiling).
    expect(tag).toContain('aria-valuenow="256"');
    expect(tag).toContain('aria-valuemin="200"');
    expect(tag).toContain('aria-valuemax="360"');
    // Under a fine pointer from `md` up only.
    expect(tag).toContain("desktop-pointer:block");
    expect(tag).toContain("cursor-col-resize");
  });

  it("edges the Account and Organization rail, which reads the shared width", () => {
    const html = render(
      <RailLayout identity={null} returnTo={null} rail={null} back={null}>
        <p>page</p>
      </RailLayout>,
    );
    expect(html).toContain("--sidebar-width:min(256px, max(256px, 30vw))");
    const aside = html.slice(html.indexOf("<aside"), html.indexOf("</aside>"));
    expect(aside).toContain('id="shell-rail"');
    expect(aside).toContain("w-(--sidebar-width)");
    expect(separator(aside)).toContain('aria-controls="shell-rail"');
  });
});
