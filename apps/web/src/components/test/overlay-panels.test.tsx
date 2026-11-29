// SPDX-License-Identifier: Apache-2.0

import { describe, it, expect } from "bun:test";
import { i18nReady } from "../../i18n.ts";
import { OverlayPanelSkeleton } from "../loading-skeletons.tsx";
import { PANEL_BAR_HEIGHT, PanelLayout } from "../panel-layout.tsx";
import { RailHeader } from "../settings/rail-shell.tsx";
import { LibraryBig } from "lucide-react";
import { render } from "../../test/render.tsx";

await i18nReady;

// A dialog renders into a portal, which `renderToStaticMarkup` drops: a
// panel that opened a dialog of its own would come out empty here. These
// assertions therefore pin the invariant #2008 broke — the panes are plain
// content, so the one dialog (`OverlayFrame`) stays open while they change.
describe("panel overlay panes", () => {
  it("draw the skeleton in place, with no dialog of their own", () => {
    for (const list of [true, false]) {
      const html = render(<OverlayPanelSkeleton list={list} />);
      expect(html).toContain("<aside");
      expect(html).toContain('role="status"');
      expect(html).not.toContain('role="dialog"');
    }
  });

  it("lay the rail and the page out as the skeleton does", () => {
    const html = render(
      <PanelLayout rail={<nav>la-rail</nav>} contentHeader={() => null}>
        <p>la-page</p>
      </PanelLayout>,
    );
    expect(html).toContain("<aside");
    expect(html).toContain("la-rail");
    expect(html).toContain("la-page");
    expect(html).not.toContain('role="dialog"');
  });

  it("line the rail's header and the content band up at one fixed height", () => {
    // Fixed, not grown from content: a back button or a stuck border must not push the band
    // past the rail's header (#2459).
    const band = render(
      <PanelLayout rail={null} contentHeader={() => <button type="button">retour</button>}>
        <p>la-page</p>
      </PanelLayout>,
    );
    const header = render(<RailHeader icon={LibraryBig} title="Catalogue" />);
    for (const html of [band, header]) {
      expect(html).toContain(PANEL_BAR_HEIGHT);
      expect(html).not.toMatch(/min-h-(8|14)\b/);
    }
    expect(band).not.toContain("py-3");
  });
});
