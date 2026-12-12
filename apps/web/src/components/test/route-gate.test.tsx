// SPDX-License-Identifier: Apache-2.0

/**
 * A layout's gate and the page under it: `/o/:org/settings/billing`
 * without the billing module mounted the settings layout, whose own reads left
 * before the page's gate redirected and aborted them.
 */

import { describe, it, expect } from "bun:test";
import { RouteGate } from "../route-gate.tsx";
import { render } from "../../test/render.tsx";
import { installFakeStorage } from "../../test/fake-storage.ts";

// `RouteGate` reads the module flags off `window.__APP_CONFIG__`: none loaded.
installFakeStorage({ __APP_CONFIG__: { features: {}, trustedOrigins: [] } });

const layoutAt = (url: string) =>
  render(
    <RouteGate path="/o/:org/settings" pending={null}>
      <p>layout</p>
    </RouteGate>,
    { initialEntries: [url] },
  );

describe("RouteGate on a layout", () => {
  it("does not mount the layout for a page whose module is not loaded", () => {
    expect(layoutAt("/o/acme/settings/billing")).not.toContain("layout");
  });

  it("says the page does not exist here instead of redirecting", () => {
    const html = render(
      <RouteGate path="/o/:org/s/:space/chat" pending={null}>
        <p>chat</p>
      </RouteGate>,
      { initialEntries: ["/o/acme/s/all/chat"] },
    );
    expect(html).not.toContain("chat</p>");
    expect(html).toContain("Cette page n'existe pas ici.");
  });

  it("mounts it for a page that exists, whatever that page's own gate decides", () => {
    expect(layoutAt("/o/acme/settings/general")).toContain("layout");
    expect(layoutAt("/o/acme/settings")).toContain("layout");
  });
});
