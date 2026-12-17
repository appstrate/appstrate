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
import { memberSpaceClient, renderInSpace, testSpace } from "../../test/space-context.ts";
import type { RoutePath } from "../../lib/route-access.ts";
import type { StudioRest } from "../../lib/addresses.ts";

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

/**
 * A package's content answers from any space where it is placed and the reader holds its read
 * (RBAC spec §6.8): its page opens in a space that grants nothing of it, its per-space parts
 * gating themselves.
 */
describe("RouteGate on a package's page", () => {
  const pageIn = (path: RoutePath, rest: StudioRest, spaces: readonly unknown[]) =>
    renderInSpace(
      <RouteGate path={path} pending={null}>
        <p>page</p>
      </RouteGate>,
      { spanning: false, queryClient: memberSpaceClient(spaces), rest },
    );
  const readerIn = (permission: string) => [
    testSpace("spc_a", ["spaces:read"]),
    testSpace("spc_b", [permission]),
  ];

  it("opens a skill's page in a space without `skills:read` when another space grants it", () => {
    const html = pageIn(
      "/o/:org/s/:space/skills/:scope/:name",
      "skills/@acme/notes",
      readerIn("skills:read"),
    );
    expect(html).toContain("<p>page</p>");
  });

  it("opens an agent's and an integration's page the same way", () => {
    expect(
      pageIn(
        "/o/:org/s/:space/agents/:scope/:name",
        "agents/@acme/reporter",
        readerIn("agents:read"),
      ),
    ).toContain("<p>page</p>");
    expect(
      pageIn(
        "/o/:org/s/:space/integrations/:scope/:name",
        "integrations/@acme/mail",
        readerIn("integrations:read"),
      ),
    ).toContain("<p>page</p>");
  });

  it("refuses it when no space of the reader's grants the read", () => {
    const html = pageIn(
      "/o/:org/s/:space/skills/:scope/:name",
      "skills/@acme/notes",
      readerIn("agents:read"),
    );
    expect(html).not.toContain("<p>page</p>");
    expect(html).toContain("Vous n'avez pas accès à cette page.");
  });

  it("keeps a space's list to that space's role", () => {
    const html = pageIn("/o/:org/s/:space/skills", "skills", readerIn("skills:read"));
    expect(html).not.toContain("<p>page</p>");
  });
});
